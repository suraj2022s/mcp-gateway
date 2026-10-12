/**
 * Running an MCP server from a container image an admin supplies.
 *
 * WHAT THIS IS
 *
 * The stand-out item asks: "Let an admin add a server by container image instead
 * of URL. The platform deploys it into the cluster with its own Secret, limits
 * and NetworkPolicy, and removes it cleanly."
 *
 * So `POST /api/servers` takes `image` in place of `url`. This installs one Helm
 * release of charts/hosted-mcp, derives the in-cluster address of the Service it
 * created, and hands that back as the upstream's URL. From that point the server
 * is an ordinary upstream: the same discovery, the same tool-definition hashing,
 * the same policy, the same audit. Deleting it uninstalls the release first and
 * then removes the registration.
 *
 * THE SECURITY POSTURE, STATED PLAINLY
 *
 * The image is a string someone typed into a form. This feature is, in one
 * sentence, "run code we did not write, inside our cluster, on an admin's word".
 * That is a genuinely large thing to agree to, which is why it is OFF by default
 * and behind its own flag rather than riding along with store provisioning.
 *
 * What the chart does about it is in charts/hosted-mcp/templates/server.yaml:
 * no egress unless explicitly granted, ingress from the gateway's namespace
 * only, non-root, read-only root filesystem, all capabilities dropped, no
 * ServiceAccount token mounted, explicit limits. What it does NOT do, also
 * written down: no image signature verification and no seccomp profile beyond
 * the runtime default.
 *
 * WHY HELM AND NOT THE KUBERNETES API
 *
 * The same reason as store provisioning: one definition of the thing, and
 * teardown for free. Four objects created by hand through the API would need
 * four deletions by hand, each with its own "already gone" case.
 *
 * CONCURRENCY AND RETRIES
 *
 * The same keyed lock the store provisioner uses, for the same reason: Helm
 * takes no lock on a release, so two operations on one release can interleave.
 * `helm upgrade --install` means a retry converges rather than failing with
 * "release already exists".
 */

import { spawn } from 'node:child_process';
import type { Config } from '../config.js';
import type { Db, UpstreamRow } from '../db/index.js';
import { log } from '../log.js';
import { KeyedLock } from './provisioner.js';

export interface HostedRequest {
  slug: string;
  name: string;
  image: string;
  /** Container port, if the image does not listen on the default. */
  port?: number;
  /** MCP path, if the image does not serve /mcp. */
  path?: string;
  /** Plain environment for the server. */
  env?: Record<string, string>;
  /** Environment that must travel through a Secret rather than the pod spec. */
  secretEnv?: Record<string, string>;
  /** Whether this server may reach the internet. Default false, deliberately. */
  allowEgress?: boolean;
  /** An HTTP health path, if the image has one. A TCP probe is used otherwise. */
  probePath?: string;
  /** Entrypoint override, for an image that ships a package rather than a server. */
  command?: string[];
  args?: string[];
}

export interface HostedResult {
  ok: boolean;
  /** The in-cluster URL the upstream should be registered at, when ok. */
  url?: string;
  /** The Helm release that now runs it, when ok. */
  release?: string;
  error?: string;
}

/** Helm release name for a hosted server. One place, so teardown agrees. */
export function hostedReleaseName(slug: string): string {
  return `mcp-${slug}`;
}

export class HostedServerManager {
  private readonly cfg: Config;
  private readonly db: Db;
  private readonly locks = new KeyedLock();

  constructor(cfg: Config, db: Db) {
    this.cfg = cfg;
    this.db = db;
  }

  get enabled(): boolean {
    return this.cfg.hosted.enabled;
  }

  /**
   * Run helm with a hard deadline.
   *
   * No shell, so an image name or an environment value can never be read as
   * shell syntax. The values are validated before they reach here, but a command
   * injection should not be one regex away.
   */
  private run(args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
    return new Promise((resolve) => {
      const child = spawn(this.cfg.stores.helmBinary, args, {
        shell: false,
        env: {
          ...process.env,
          HELM_CACHE_HOME: '/tmp/.helm',
          HELM_CONFIG_HOME: '/tmp/.helm',
          HELM_DATA_HOME: '/tmp/.helm',
        },
      });
      let out = '';
      const cap = (chunk: unknown) => {
        if (out.length < 8000) out += String(chunk);
      };
      child.stdout.on('data', cap);
      child.stderr.on('data', cap);

      let timedOut = false;
      const kill = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(kill);
        resolve({ ok: false, out: String(err) });
      });
      child.on('close', (code) => {
        clearTimeout(kill);
        if (timedOut) {
          resolve({ ok: false, out: `timed out after ${Math.round(timeoutMs / 1000)}s` });
        } else {
          resolve({ ok: code === 0, out });
        }
      });
    });
  }

  /** The address of the Service the chart creates. */
  private urlFor(slug: string, port: number, path: string): string {
    const release = hostedReleaseName(slug);
    const p = path.startsWith('/') ? path : `/${path}`;
    return `http://${release}.${this.cfg.hosted.namespace}.svc.cluster.local:${port}${p}`;
  }

  /**
   * Install the release and return the URL to register it at.
   *
   * Synchronous from the caller's point of view, unlike store provisioning,
   * because it is fast enough to hold an HTTP request: one small image pull and
   * one pod, where a store is WordPress, MariaDB and a bootstrap. If an image
   * pull makes it slow, `--wait` bounds it at hosted.timeoutMs and the caller
   * gets a clear failure rather than a hung request.
   */
  async install(req: HostedRequest): Promise<HostedResult> {
    if (!this.enabled) {
      return { ok: false, error: 'hosted MCP servers are not enabled in this deployment' };
    }

    const port = req.port ?? this.cfg.hosted.port;
    const path = req.path ?? this.cfg.hosted.path;
    const release = hostedReleaseName(req.slug);

    const args = [
      'upgrade',
      '--install',
      release,
      this.cfg.hosted.chartPath,
      '--namespace',
      this.cfg.hosted.namespace,
      '--set',
      `slug=${req.slug}`,
      // --set-string for the image: a tag like `1.20` would otherwise be parsed
      // as a number and `redis:7.0` could lose its trailing zero.
      '--set-string',
      `image=${req.image}`,
      '--set',
      `port=${port}`,
      '--set-string',
      `path=${path}`,
      '--set-string',
      `gatewayNamespace=${this.cfg.hosted.namespace}`,
      '--set',
      `allowEgress=${req.allowEgress === true}`,
      '--wait',
      '--timeout',
      `${Math.round(this.cfg.hosted.timeoutMs / 1000)}s`,
    ];

    if (req.probePath) args.push('--set-string', `probe.httpPath=${req.probePath}`);
    // --set-json, not --set: Helm splits a --set list on commas, so an argument
    // containing one would silently become two. JSON has no such ambiguity.
    if (req.command?.length) args.push('--set-json', `command=${JSON.stringify(req.command)}`);
    if (req.args?.length) args.push('--set-json', `args=${JSON.stringify(req.args)}`);
    // Keys are validated as environment-variable names before this, so neither
    // a key nor a value can inject another --set.
    for (const [k, v] of Object.entries(req.env ?? {})) {
      args.push('--set-string', `env.${k}=${v}`);
    }
    for (const [k, v] of Object.entries(req.secretEnv ?? {})) {
      args.push('--set-string', `secretEnv.${k}=${v}`);
    }

    log.info('installing hosted MCP server', {
      slug: req.slug,
      image: req.image,
      release,
      allowEgress: req.allowEgress === true,
    });

    const r = await this.locks.run(req.slug, () => this.run(args, this.cfg.hosted.timeoutMs));
    if (!r.ok) {
      const last = r.out.trim().split('\n').filter(Boolean).pop() ?? '';
      // Left installed rather than rolled back: a failed release whose pod is
      // crash-looping is diagnosable with `kubectl logs`, where one that has been
      // deleted tells you nothing. The caller reports the failure and an admin
      // can delete it.
      log.warn('hosted MCP server failed to start', { slug: req.slug, err: last.slice(0, 300) });
      return {
        ok: false,
        error:
          `the image did not come up within ${Math.round(this.cfg.hosted.timeoutMs / 1000)}s: ` +
          `${last.slice(0, 300)}. The release is left in place so you can read its logs: ` +
          `kubectl -n ${this.cfg.hosted.namespace} logs -l urumi.dev/hosted-slug=${req.slug}`,
      };
    }

    const url = this.urlFor(req.slug, port, path);
    log.info('hosted MCP server running', { slug: req.slug, url });
    return { ok: true, url, release };
  }

  /**
   * Remove the release behind a hosted upstream.
   *
   * Idempotent: a missing release is success, because this may be a second
   * attempt. The namespace is NOT deleted, unlike store teardown, because
   * hosted servers share the platform's own namespace; `helm uninstall` removing
   * its four objects is the whole job.
   */
  async uninstall(server: UpstreamRow): Promise<{ ok: boolean; error?: string }> {
    if (server.source !== 'image') return { ok: true };

    const release = server.hosted_release || hostedReleaseName(server.slug);
    log.info('uninstalling hosted MCP server', { slug: server.slug, release });

    const r = await this.locks.run(server.slug, () =>
      this.run(
        ['uninstall', release, '--namespace', this.cfg.hosted.namespace, '--wait', '--timeout', '120s'],
        this.cfg.hosted.timeoutMs,
      ),
    );

    if (!r.ok && !/not found/i.test(r.out)) {
      const last = r.out.trim().split('\n').filter(Boolean).pop() ?? '';
      return { ok: false, error: `helm uninstall failed: ${last.slice(0, 300)}` };
    }
    return { ok: true };
  }

  /**
   * Reconcile on boot: a hosted upstream whose release is gone.
   *
   * The row says the platform runs this server; the cluster is the authority on
   * whether it does. A release removed out of band (an operator ran `helm
   * uninstall`, or the namespace was rebuilt) leaves a registration pointing at
   * a Service that does not exist, which the health loop then reports as
   * unreachable forever with no explanation of why.
   *
   * It re-installs rather than deregisters, because the admin's intent was
   * recorded when they created it and nothing has withdrawn that intent.
   */
  async reconcile(): Promise<void> {
    if (!this.enabled) return;

    const all = await this.db.listUpstreams();
    const hosted = all.filter((s) => s.source === 'image' && s.image);
    if (hosted.length === 0) return;

    const list = await this.run(
      ['list', '--namespace', this.cfg.hosted.namespace, '-q'],
      60_000,
    );
    if (!list.ok) {
      log.warn('could not list helm releases; skipping hosted reconciliation');
      return;
    }
    const present = new Set(list.out.split('\n').map((x) => x.trim()).filter(Boolean));

    for (const s of hosted) {
      const release = s.hosted_release || hostedReleaseName(s.slug);
      if (present.has(release)) continue;
      log.warn('hosted server is registered but its release is gone; re-installing', {
        slug: s.slug,
        release,
      });
      const r = await this.install({ slug: s.slug, name: s.name, image: s.image! });
      if (!r.ok) {
        // recordHealth rather than a status setter of its own: it is the same
        // method the health loop uses, so the dashboard shows this the same way
        // it shows any other unreachable upstream.
        await this.db
          .recordHealth(
            s.id,
            'unreachable',
            `its release is missing and re-installing failed: ${r.error}`,
            s.consecutive_failures + 1,
          )
          .catch(() => undefined);
      }
    }
  }
}
