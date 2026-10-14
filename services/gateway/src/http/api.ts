/**
 * The dashboard's REST API.
 *
 * Separate from the MCP endpoint on purpose: the MCP endpoint speaks JSON-RPC
 * to agents, this speaks ordinary REST to a React app. Mixing them would make
 * both harder to reason about.
 *
 * A rule applied throughout: an upstream credential is WRITE-ONLY. No response
 * from this API ever contains one, not even to an admin, because the brief
 * requires that credentials never reach the browser. Reads return only whether
 * a credential is set plus a four-character tail so a human can tell two apart.
 */

import { Router, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Config, Role } from '../config.js';
import type { Db } from '../db/index.js';
import { log } from '../log.js';
import { generateApiKey } from '../auth/keys.js';
import { hashPassword, verifyPassword, generateSessionToken, hashSessionToken } from '../auth/password.js';
import { encryptSecret, describeSecret } from '../crypto/secretbox.js';
import { validateSlug } from '../mcp/naming.js';
import { assertSafeUpstreamUrl, SsrfBlocked } from '../mcp/ssrf.js';
import type { UpstreamManager } from '../mcp/upstream.js';
import type { StoreProvisioner } from '../stores/provisioner.js';
import type { HostedServerManager } from '../stores/hosted.js';
import { hostedReleaseName } from '../stores/hosted.js';
import { describeUpstreamError } from '../mcp/upstream.js';
import { PolicyEngine } from '../auth/policy.js';
import { requireAnyAuth, requireAdmin, SESSION_COOKIE } from './auth.js';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function fail(res: Response, status: number, message: string, detail?: unknown): void {
  res.status(status).json({ error: message, ...(detail === undefined ? {} : { detail }) });
}

/**
 * Read a route parameter as a single string.
 *
 * Express 5 types params as `string | string[]`, because a pattern can bind
 * repeats. Ours never do, but taking the first element is both type-correct and
 * the safe reading: a caller who sends a repeated segment gets one value rather
 * than a stringified array used as a database key.
 */
function param(req: Request, name: string): string {
  const raw = (req.params as Record<string, string | string[] | undefined>)[name];
  if (Array.isArray(raw)) return raw[0] ?? '';
  return raw ?? '';
}

/** Turn a zod failure into something a UI can show next to a field. */
function parseBody<T extends z.ZodTypeAny>(
  schema: T,
  req: Request,
  res: Response,
): z.infer<T> | undefined {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    fail(
      res,
      400,
      'invalid request body',
      parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
    return undefined;
  }
  return parsed.data;
}

export interface ApiDeps {
  cfg: Config;
  db: Db;
  upstreams: UpstreamManager;
  policy: PolicyEngine;
  notifyToolsChanged: () => void;
  reloadPolicy: () => Promise<void>;
  /** Absent when multi-store provisioning is disabled, which is the default. */
  stores?: StoreProvisioner;
  /** Absent when running servers from images is disabled, which is the default. */
  hosted?: HostedServerManager;
}

export function createApiRouter(deps: ApiDeps): Router {
  const { cfg, db, upstreams, policy, stores, hosted } = deps;
  const router = Router();
  const auth = requireAnyAuth(db, cfg);

  // --------------------------------------------------------------- session

  router.post('/auth/login', async (req, res) => {
    const body = parseBody(
      z.object({ email: z.string().email(), password: z.string().min(1) }),
      req,
      res,
    );
    if (!body) return;

    const user = await db.findUserByEmail(body.email);
    // Verify a dummy hash when the user does not exist, so a missing account
    // and a wrong password take the same time and cannot be distinguished.
    const stored =
      user?.password_hash ??
      'scrypt$131072$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const ok = await verifyPassword(body.password, stored);

    if (!user || !ok) {
      log.info('failed login', { email: body.email });
      fail(res, 401, 'invalid email or password');
      return;
    }

    const { token, hash } = generateSessionToken();
    await db.createSession(user.id, hash, new Date(Date.now() + SESSION_TTL_MS));

    res.cookie?.(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: SESSION_TTL_MS,
      // Not `secure` locally, because the demo runs over plain HTTP on
      // localtest.me. values-prod.yaml turns this on with TLS.
      secure: process.env.COOKIE_SECURE === 'true',
    });
    // Fallback when the cookie helper is unavailable.
    if (!res.cookie) {
      res.setHeader(
        'Set-Cookie',
        `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
      );
    }
    res.json({ user: { id: user.id, email: user.email, role: user.role } });
  });

  router.post('/auth/logout', auth, async (req, res) => {
    const cookie = req.headers.cookie ?? '';
    const m = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(cookie);
    if (m) await db.deleteSession(hashSessionToken(decodeURIComponent(m[1])));
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });

  router.get('/auth/me', auth, (req, res) => {
    res.json({ user: req.principal });
  });

  // --------------------------------------------------------------- servers

  /**
   * The server list, scoped to what the caller should see.
   *
   * A member gets a REDUCED view, which matters: they need to know which
   * servers exist and whether they are healthy to make sense of the tools they
   * can call, but they have no business knowing the upstream URLs, whether a
   * credential is configured, or that tools exist which they are denied.
   *
   * Returning the full record to everyone was the original behaviour and it was
   * wrong. A member could read every upstream URL, every credential hint, and
   * the complete unfiltered catalogue including tools policy forbids them. None
   * of that let them CALL anything, because tools/call re-checks policy, but it
   * is exactly the reconnaissance an attacker wants and it contradicts the
   * brief's requirement that members never see upstream configuration.
   */
  router.get('/servers', auth, async (req, res) => {
    const isAdmin = req.principal?.role === 'admin';
    const servers = await db.listUpstreams();
    const catalog = await db.listCatalog();

    res.json({
      servers: servers.map((s) => {
        const all = catalog.filter((c) => c.server_id === s.id);
        // A member sees only the tools their role may actually use, through the
        // same policy engine that filters tools/list. One source of truth.
        const tools = isAdmin
          ? all
          : policy.filter(req.principal!.role, all, (t) => ({
              exposedName: t.exposed_name,
              serverId: t.server_id,
            }));

        const base = {
          id: s.id,
          slug: s.slug,
          name: s.name,
          enabled: s.enabled,
          // Presented exactly as the brief asks: Connected / Unreachable / Disabled.
          status: s.enabled ? s.status : 'disabled',
          protocolEra: s.protocol_era,
          toolCount: tools.length,
          tools: tools.map((t) => ({
            exposedName: t.exposed_name,
            originalName: t.original_name,
            description: t.description,
            changedPending: t.changed_pending,
            annotations: t.annotations,
          })),
        };

        if (!isAdmin) return base;

        return {
          ...base,
          url: s.url,
          statusReason: s.status_reason,
          lastProbeAt: s.last_probe_at,
          callTimeoutMs: s.call_timeout_ms,
          // Write-only field: never the credential itself, even for an admin.
          credential: {
            header: s.credential_header,
            ...describeSecret(s.credential_ciphertext, cfg.credentialKey),
          },
          // Exposed so an admin re-approving a changed tool definition can see
          // WHAT changed. Without this the Approve button is a blind click on
          // text with no baseline, which is not a meaningful review.
          changed: all
            .filter((t) => t.changed_pending)
            .map((t) => ({
              originalName: t.original_name,
              exposedName: t.exposed_name,
              currentDescription: t.description,
              previousDescription: t.previous_description,
              previousSha256: t.previous_sha256,
              currentSha256: t.definition_sha256,
            })),
        };
      }),
    });
  });

  /**
   * An environment variable name, for a hosted server's env and secretEnv.
   *
   * Narrow on purpose. These become `--set-string env.KEY=value` arguments to
   * helm, so a key containing a dot, a comma or an equals sign would change
   * which value helm thinks it is setting. The values are passed as separate
   * argv entries to a process spawned without a shell, so they need no such
   * restriction.
   */
  const envKey = z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, 'must be a plain environment variable name');

  /*
   * The base object, and the refined version, kept SEPARATE.
   *
   * PATCH builds its schema with `upstreamInput.partial().omit(...)`, and Zod
   * throws at runtime on `.partial()` applied to a schema carrying a
   * refinement: ".partial() cannot be used on object schemas containing
   * refinements". Adding the either-url-or-image refine() directly to this
   * object therefore broke editing a server with a 500, while the TYPE CHECK
   * passed, because Zod's types permit the call that throws. Only the
   * end-to-end suite caught it, as "disabling a server did not remove its
   * tools" — the tools stayed because the disable request never succeeded.
   *
   * So: `upstreamBase` is the plain object that PATCH narrows, and
   * `upstreamInput` is the refined one that POST validates.
   */
  const upstreamBase = z
    .object({
      slug: z.string().min(2).max(20),
      name: z.string().min(1).max(100),
      // EITHER a url (we call it) OR an image (we run it). Checked below,
      // because zod cannot express "exactly one of these" as cleanly as a
      // sentence can.
      url: z.string().url().optional(),
      image: z.string().min(3).max(300).optional(),
      enabled: z.boolean().default(true),
      credentialHeader: z.string().max(100).optional(),
      credential: z.string().max(4000).optional(),
      // Defaulted from configuration rather than a literal, so
      // UPSTREAM_CALL_TIMEOUT_MS is the deadline new servers actually get. It was
      // a hardcoded 30000 here, which made that setting dead configuration: the
      // column is NOT NULL so the fallback in UpstreamManager never fired.
      callTimeoutMs: z.number().int().min(1000).max(120000).default(cfg.defaultCallTimeoutMs),

      // Hosted-only fields, ignored for a url server.
      port: z.number().int().min(1).max(65535).optional(),
      path: z.string().startsWith('/').max(200).optional(),
      env: z.record(envKey, z.string().max(2000)).optional(),
      secretEnv: z.record(envKey, z.string().max(4000)).optional(),
      // Default false in the schema as well as the chart, so an omitted field
      // can never be read as "yes".
      allowEgress: z.boolean().default(false),
      probePath: z.string().startsWith('/').max(200).optional(),
      // An entrypoint override, which many MCP servers need because they ship
      // as a package rather than a runnable image. Capped in length and count
      // so a request cannot build an unbounded argv.
      command: z.array(z.string().min(1).max(500)).max(20).optional(),
      args: z.array(z.string().min(1).max(500)).max(50).optional(),
    });

  /**
   * Exactly one of url or image.
   *
   * On POST only: a PATCH legitimately supplies neither, because it is editing a
   * server whose source was fixed when it was created.
   */
  const upstreamInput = upstreamBase.refine(
    (b) => Boolean(b.url) !== Boolean(b.image),
    { message: 'give either a url, for a server you run, or an image, for one this platform runs' },
  );

  router.post('/servers', auth, requireAdmin, async (req, res) => {
    const body = parseBody(upstreamInput, req, res);
    if (!body) return;

    const slugCheck = validateSlug(body.slug);
    if (!slugCheck.ok) {
      fail(res, 400, slugCheck.reason);
      return;
    }
    if (await db.findUpstreamBySlug(body.slug)) {
      fail(res, 409, `the slug "${body.slug}" is already in use; slugs must be unique because they namespace tool names`);
      return;
    }

    // -------------------------------------------------- a server we RUN
    //
    // An image rather than a URL. The platform installs it, then registers the
    // address of the Service it created, after which it is an ordinary upstream.
    let hostedUrl: string | undefined;
    let hostedRelease: string | undefined;

    if (body.image) {
      if (!hosted?.enabled) {
        return fail(
          res,
          501,
          'running an MCP server from a container image is not enabled in this deployment. ' +
            'Set hosted.enabled=true in the platform values, which also grants the gateway a ' +
            'ServiceAccount able to create workloads. Note what that means: the platform will ' +
            'run a container image an admin supplies.',
        );
      }
      const already = await db.countHostedUpstreams();
      if (already >= cfg.hosted.maxServers) {
        return fail(
          res,
          409,
          `this deployment already runs ${already} hosted servers and the limit is ` +
            `${cfg.hosted.maxServers}. Remove one, or raise hosted.maxServers.`,
        );
      }

      const r = await hosted.install({
        slug: body.slug,
        name: body.name,
        image: body.image,
        port: body.port,
        path: body.path,
        env: body.env,
        secretEnv: body.secretEnv,
        allowEgress: body.allowEgress,
        probePath: body.probePath,
        command: body.command,
        args: body.args,
      });
      if (!r.ok) {
        return fail(res, 502, r.error ?? 'the image could not be started');
      }
      hostedUrl = r.url;
      hostedRelease = r.release;
    } else {
      // ------------------------------------------- a server we merely CALL
      //
      // Validate the URL BEFORE storing it, so an obviously unsafe target is
      // rejected at the form rather than discovered by the health loop.
      try {
        await assertSafeUpstreamUrl(body.url!, {
          allowSuffixes: cfg.upstreamAllowSuffixes,
          allowPublicHttps: cfg.upstreamAllowPublicHttps,
        });
      } catch (err) {
        if (err instanceof SsrfBlocked) {
          fail(res, 400, `that URL is not allowed: ${err.message}`);
          return;
        }
        throw err;
      }
    }

    const created = await db.createUpstream({
      slug: body.slug,
      name: body.name,
      url: hostedUrl ?? body.url!,
      enabled: body.enabled,
      credentialHeader: body.credentialHeader ?? null,
      credentialCiphertext: body.credential
        ? encryptSecret(body.credential, cfg.credentialKey)
        : null,
      callTimeoutMs: body.callTimeoutMs,
      source: body.image ? 'image' : 'url',
      image: body.image ?? null,
      hostedRelease: hostedRelease ?? null,
    });

    log.info('upstream registered', { slug: created.slug, by: req.principal?.userEmail });

    // Probe and discover immediately so the dashboard shows a real status
    // instead of "unknown" until the next loop tick.
    void (async () => {
      await upstreams.probe(created).catch(() => undefined);
      const fresh = await db.findUpstream(created.id);
      if (fresh?.enabled) {
        await upstreams.refreshCatalog(fresh).catch((err) =>
          log.warn('initial catalog refresh failed', {
            slug: fresh.slug,
            reason: describeUpstreamError(err).reason,
          }),
        );
      }
      deps.notifyToolsChanged();
    })();

    res.status(201).json({ id: created.id, slug: created.slug });
  });

  router.patch('/servers/:id', auth, requireAdmin, async (req, res) => {
    const existing = await db.findUpstream(param(req, 'id'));
    if (!existing) {
      fail(res, 404, 'no such server');
      return;
    }

    const body = parseBody(
      // upstreamBase, not upstreamInput: see the comment on the two schemas.
      upstreamBase.partial().omit({ slug: true }),
      req,
      res,
    );
    if (!body) return;

    if (body.url) {
      try {
        await assertSafeUpstreamUrl(body.url, {
          allowSuffixes: cfg.upstreamAllowSuffixes,
          allowPublicHttps: cfg.upstreamAllowPublicHttps,
        });
      } catch (err) {
        if (err instanceof SsrfBlocked) {
          fail(res, 400, `that URL is not allowed: ${err.message}`);
          return;
        }
        throw err;
      }
    }

    const patch: Parameters<Db['updateUpstream']>[1] = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.url !== undefined) patch.url = body.url;
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    if (body.callTimeoutMs !== undefined) patch.callTimeoutMs = body.callTimeoutMs;
    if (body.credentialHeader !== undefined) patch.credentialHeader = body.credentialHeader;
    // An empty string clears the credential; absent leaves it untouched.
    if (body.credential !== undefined) {
      patch.credentialCiphertext =
        body.credential === '' ? null : encryptSecret(body.credential, cfg.credentialKey);
    }

    const updated = await db.updateUpstream(existing.id, patch);
    // The connection may now carry a stale URL or credential.
    await upstreams.dropConnection(existing.id);

    log.info('upstream updated', {
      slug: existing.slug,
      by: req.principal?.userEmail,
      fields: Object.keys(patch),
    });

    // Enabling or disabling changes the visible tool set for every client.
    deps.notifyToolsChanged();

    if (updated?.enabled) {
      void upstreams
        .probe(updated)
        .then(() => db.findUpstream(updated.id))
        .then((fresh) => (fresh?.enabled ? upstreams.refreshCatalog(fresh) : undefined))
        .then(() => deps.notifyToolsChanged())
        .catch(() => undefined);
    }

    res.json({ ok: true });
  });

  router.delete('/servers/:id', auth, requireAdmin, async (req, res) => {
    const existing = await db.findUpstream(param(req, 'id'));
    if (!existing) {
      fail(res, 404, 'no such server');
      return;
    }
    await upstreams.dropConnection(existing.id);

    /*
     * A server the platform RUNS has to be torn down, not merely forgotten.
     *
     * Order matters, and it is the opposite of what feels natural. The release
     * goes FIRST, while the row still exists: if the uninstall fails, the
     * registration survives and the server stays visible in the dashboard with a
     * real error. Deleting the row first and then failing to uninstall would
     * leave a Deployment, a Service, a Secret and a NetworkPolicy running in the
     * cluster with nothing left in the platform that knows about them.
     */
    if (existing.source === 'image') {
      if (!hosted?.enabled) {
        return fail(
          res,
          409,
          `${existing.slug} is a hosted server, but running images is now disabled in this ` +
            `deployment, so its release cannot be removed. Re-enable hosted.enabled to delete ` +
            `it, or remove it by hand: helm -n ${cfg.hosted.namespace} uninstall ` +
            `${existing.hosted_release || hostedReleaseName(existing.slug)}`,
        );
      }
      const r = await hosted.uninstall(existing);
      if (!r.ok) {
        return fail(
          res,
          502,
          `could not remove the workload behind ${existing.slug}, so its registration was kept ` +
            `rather than orphaning it: ${r.error}`,
        );
      }
    }

    // The catalog rows go with it, by ON DELETE CASCADE.
    await db.deleteUpstream(existing.id);
    log.info('upstream removed', {
      slug: existing.slug,
      source: existing.source,
      by: req.principal?.userEmail,
    });
    deps.notifyToolsChanged();
    res.json({ ok: true });
  });

  /** Re-approve a tool whose definition changed upstream after approval. */
  router.post('/servers/:id/tools/:tool/approve', auth, requireAdmin, async (req, res) => {
    const ok = await db.approveTool(param(req, 'id'), param(req, 'tool'));
    if (!ok) {
      fail(res, 404, 'no such tool on that server');
      return;
    }
    log.info('tool definition re-approved', {
      serverId: param(req, 'id'),
      tool: param(req, 'tool'),
      by: req.principal?.userEmail,
    });
    deps.notifyToolsChanged();
    res.json({ ok: true });
  });

  // --------------------------------------------------------------- members

  // ----------------------------------------------------------------- stores
  //
  // The multi-store bonus. Every route refuses with 501 when provisioning is
  // disabled, rather than 404: the feature exists, this deployment has not been
  // given the ServiceAccount that can create namespaces.

  /** Reserved because they are this platform's own namespaces, not stores. */
  const RESERVED_STORE_SLUGS = new Set(['urumi', 'platform', 'gateway', 'default', 'store']);

  function storesEnabled(res: Response): StoreProvisioner | undefined {
    if (!stores?.enabled) {
      fail(
        res,
        501,
        'multi-store provisioning is not enabled in this deployment. Set stores.enabled=true ' +
          'in the platform values, which also grants the gateway a ServiceAccount that can ' +
          'create namespaces.',
      );
      return undefined;
    }
    return stores;
  }

  /** What the dashboard shows. No secrets, and the same shape for both roles. */
  function storeView(row: Awaited<ReturnType<typeof db.listStores>>[number]) {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      namespace: row.namespace,
      // Scheme included so the dashboard can link it directly.
      url: `http://${row.host}`,
      host: row.host,
      status: row.status,
      statusReason: row.status_reason,
      ownerEmail: row.owner_email,
      // The tool prefix is the slug, which is the whole point of sharing it.
      toolPrefix: `${row.slug}__`,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  router.get('/stores', auth, async (_req, res) => {
    if (!storesEnabled(res)) return;
    const rows = await db.listStores();
    res.json({ stores: rows.map(storeView), inFlight: stores?.inFlight ?? 0 });
  });

  router.post('/stores', auth, requireAdmin, async (req, res) => {
    const provisioner = storesEnabled(res);
    if (!provisioner) return;

    const body = parseBody(
      z.object({
        slug: z.string().min(2).max(20),
        name: z.string().min(1).max(100).optional(),
      }),
      req,
      res,
    );
    if (!body) return;

    const slug = body.slug.toLowerCase();

    // The slug is load-bearing in four places at once: the namespace, the Helm
    // release name, the Ingress hostname label and the MCP tool prefix. The tool
    // grammar is the strictest of the four, so validating against it covers the
    // rest. Rejecting here rather than at install time means a bad name fails in
    // the form instead of halfway through provisioning.
    const check = validateSlug(slug);
    if (!check.ok) {
      return fail(res, 400, `invalid store slug: ${check.reason}`);
    }
    if (RESERVED_STORE_SLUGS.has(slug)) {
      return fail(res, 400, `"${slug}" is reserved for the platform's own namespaces`);
    }
    // A store registers an upstream under its slug, so a collision with an
    // existing server would make tool names ambiguous.
    if (await db.findUpstreamBySlug(slug)) {
      return fail(res, 409, `an MCP server is already registered under the slug "${slug}"`);
    }

    const principal = req.principal!;
    if (principal.role !== 'admin') {
      // Unreachable behind requireAdmin; kept so the ceiling is enforced by this
      // function rather than by the middleware stack above it.
      return fail(res, 403, 'only an admin may create a store');
    }
    const owned = await db.countStoresByOwner(principal.userId);
    if (owned >= cfg.stores.maxPerUser) {
      return fail(
        res,
        409,
        `you already own ${owned} stores, and the limit is ${cfg.stores.maxPerUser}. ` +
          `Delete one, or raise stores.maxPerUser in the platform values.`,
      );
    }

    try {
      const row = await provisioner.create({
        slug,
        name: body.name || `Store ${slug}`,
        ownerUserId: principal.userId,
        ownerEmail: principal.userEmail,
      });
      log.info('store creation requested', {
        slug,
        namespace: row.namespace,
        by: principal.userEmail,
      });
      // 202, not 201: the row exists but the store does not yet. The dashboard
      // polls for Provisioning -> Ready.
      res.status(202).json({ store: storeView(row) });
    } catch (err) {
      // The UNIQUE constraints on slug and namespace are what actually settle
      // two concurrent creates of the same name, because checking first and
      // inserting second is a race.
      if (/duplicate key|unique/i.test(String(err))) {
        return fail(res, 409, `a store with the slug "${slug}" already exists`);
      }
      throw err;
    }
  });

  router.delete('/stores/:id', auth, requireAdmin, async (req, res) => {
    const provisioner = storesEnabled(res);
    if (!provisioner) return;

    const row = await db.findStore(param(req, 'id'));
    if (!row) return fail(res, 404, 'no such store');

    if (row.status === 'deleting') {
      // Idempotent: a second Delete click is not an error, and must not start a
      // second teardown.
      return res.status(202).json({ store: storeView(row) });
    }

    await provisioner.destroy(row);
    log.info('store deletion requested', {
      slug: row.slug,
      namespace: row.namespace,
      by: req.principal!.userEmail,
    });

    const after = await db.findStore(row.id);
    res.status(202).json({ store: after ? storeView(after) : storeView(row) });
  });

  router.get('/members', auth, requireAdmin, async (_req, res) => {
    const users = await db.listUsers();
    res.json({
      members: users.map((u) => ({
        id: u.id,
        email: u.email,
        role: u.role,
        createdAt: u.created_at,
      })),
    });
  });

  router.post('/members', auth, requireAdmin, async (req, res) => {
    const body = parseBody(
      z.object({
        email: z.string().email(),
        password: z.string().min(12, 'use at least 12 characters'),
        role: z.enum(['admin', 'member']).default('member'),
      }),
      req,
      res,
    );
    if (!body) return;

    if (await db.findUserByEmail(body.email)) {
      fail(res, 409, 'a member with that email already exists');
      return;
    }
    const user = await db.createUser(body.email, await hashPassword(body.password), body.role as Role);
    log.info('member invited', { email: user.email, role: user.role, by: req.principal?.userEmail });
    res.status(201).json({ id: user.id, email: user.email, role: user.role });
  });

  router.delete('/members/:id', auth, requireAdmin, async (req, res) => {
    if (param(req, 'id') === req.principal?.userId) {
      fail(res, 400, 'you cannot remove your own account');
      return;
    }
    await db.deleteUser(param(req, 'id'));
    log.info('member removed', { id: param(req, 'id'), by: req.principal?.userEmail });
    res.json({ ok: true });
  });

  // ------------------------------------------------------------------ keys

  router.get('/keys', auth, async (req, res) => {
    // A member sees only their own keys; an admin sees everyone's, because
    // revoking a departing colleague's key is an admin task.
    const scope = req.principal?.role === 'admin' ? undefined : req.principal?.userId;
    const keys = await db.listApiKeys(scope);
    res.json({
      keys: keys.map((k) => ({
        id: k.id,
        name: k.name,
        email: k.email,
        prefix: k.prefix,
        createdAt: k.created_at,
        lastUsedAt: k.last_used_at,
        revokedAt: k.revoked_at,
      })),
    });
  });

  router.post('/keys', auth, async (req, res) => {
    const body = parseBody(
      z.object({
        name: z.string().min(1).max(60).default('default'),
        userId: z.string().uuid().optional(),
      }),
      req,
      res,
    );
    if (!body) return;

    // Only an admin may mint a key for somebody else.
    let targetUserId = req.principal!.userId;
    if (body.userId && body.userId !== targetUserId) {
      if (req.principal?.role !== 'admin') {
        fail(res, 403, 'only an admin can create a key for another member');
        return;
      }
      if (!(await db.findUserById(body.userId))) {
        fail(res, 404, 'no such member');
        return;
      }
      targetUserId = body.userId;
    }

    const generated = generateApiKey(cfg.apiKeyPepper);
    const row = await db.createApiKey(targetUserId, body.name, generated.prefix, generated.hash);
    log.info('api key issued', { keyId: row.id, userId: targetUserId, by: req.principal?.userEmail });

    // The only time the plaintext is ever returned. Nothing stores it.
    res.status(201).json({
      id: row.id,
      name: row.name,
      key: generated.plaintext,
      warning: 'This is the only time this key is shown. Store it now.',
    });
  });

  router.post('/keys/:id/revoke', auth, async (req, res) => {
    const keys = await db.listApiKeys(
      req.principal?.role === 'admin' ? undefined : req.principal?.userId,
    );
    const target = keys.find((k) => k.id === param(req, 'id'));
    if (!target) {
      fail(res, 404, 'no such key');
      return;
    }
    const ok = await db.revokeApiKey(target.id);
    log.info('api key revoked', { keyId: target.id, by: req.principal?.userEmail, alreadyRevoked: !ok });
    // Revocation takes effect on the very next request: authentication reads
    // revoked_at from the database every time, with no cached decision.
    res.json({ ok: true, alreadyRevoked: !ok });
  });

  // ---------------------------------------------------------------- audit

  router.get('/audit', auth, async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 100) || 100, 500);
    const offset = Number(req.query.offset ?? 0) || 0;
    // Members see their own activity only. The full log is an admin view.
    const scope = req.principal?.role === 'admin' ? undefined : req.principal?.userId;
    const entries = await db.listAudit({ userId: scope, limit, offset });
    res.json({ entries, scope: scope ? 'self' : 'all' });
  });

  // -------------------------------------------------------------- policies

  router.get('/policies', auth, requireAdmin, async (_req, res) => {
    res.json({ policies: await db.listPolicies() });
  });

  router.post('/policies', auth, requireAdmin, async (req, res) => {
    const body = parseBody(
      z
        .object({
          role: z.enum(['admin', 'member']),
          serverId: z.string().uuid().nullable().default(null),
          exposedName: z.string().max(80).nullable().default(null),
          effect: z.enum(['allow', 'deny']),
        })
        .refine((v) => v.serverId !== null || v.exposedName !== null, {
          message: 'a rule must target either a server or a specific tool',
        }),
      req,
      res,
    );
    if (!body) return;

    const row = await db.createPolicy(
      body.role as Role,
      body.serverId,
      body.exposedName,
      body.effect,
    );
    await deps.reloadPolicy();
    // A permission change alters what each client can see.
    deps.notifyToolsChanged();
    log.info('policy created', { ...row, by: req.principal?.userEmail });
    res.status(201).json(row);
  });

  router.delete('/policies/:id', auth, requireAdmin, async (req, res) => {
    await db.deletePolicy(param(req, 'id'));
    await deps.reloadPolicy();
    deps.notifyToolsChanged();
    res.json({ ok: true });
  });

  // ----------------------------------------------------------------- tools

  /** The caller's own visible tool set, which the dashboard shows and the agent uses. */
  router.get('/tools', auth, async (req, res) => {
    const rows = await db.listCatalog();
    const usable = rows.filter((r) => r.enabled && r.approved && !r.changed_pending);
    const visible = policy.filter(req.principal!.role, usable, (r) => ({
      exposedName: r.exposed_name,
      serverId: r.server_id,
    }));
    res.json({
      tools: visible
        .map((t) => ({
          name: t.exposed_name,
          server: t.slug,
          description: t.description,
          inputSchema: t.input_schema,
          annotations: t.annotations,
        }))
        .sort((a, b) => (a.name < b.name ? -1 : 1)),
    });
  });

  return router;
}

/** Stable id helper, exported so routes and seeding agree. */
export const newId = randomUUID;
