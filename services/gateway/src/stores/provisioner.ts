/**
 * Store provisioning: one Helm release of charts/store per store, each in its
 * own namespace.
 *
 * WHY HELM, AND WHY FROM THIS POD
 *
 * The brief allows "Helm or the Kubernetes API". Helm wins here for one reason
 * that outweighs everything else: it is the SAME chart that installs the first
 * store. Provisioning store-b runs the identical templates as store-a, so the
 * per-namespace NetworkPolicies, the ResourceQuota and LimitRange, the probes,
 * the resource limits and the idempotent WordPress bootstrap all come along
 * unchanged. Reimplementing those manifests against the Kubernetes API would
 * create a second definition of a store that drifts from the first the moment
 * either is edited.
 *
 * The cost is that this pod carries a helm binary and a ServiceAccount that can
 * create namespaces. Helm 3 has no Tiller, so it acts purely with this pod's own
 * permissions, which makes the ServiceAccount the whole security story: see
 * charts/platform/templates/rbac.yaml, where it is scoped to the resources a
 * store is made of rather than granted cluster-admin.
 *
 * WHY THE CLI AND NOT A LIBRARY
 *
 * Helm's supported embedding route is its Go SDK, and there is no equivalent for
 * Node. Shelling out to a pinned CLI is the honest option. Its usual drawback,
 * N+1 subprocesses to read release metadata, does not apply because state is
 * read from Postgres rather than from Helm.
 *
 * CONCURRENCY
 *
 * Helm does not lock releases. Two operations on the same release can interleave
 * and produce a mixed result, and the fix the Helm maintainers point to is a
 * per-release lock in the calling application. So: a keyed lock per store slug.
 * Different stores provision in parallel, which the brief asks for; the same
 * store never has two operations in flight, which is what keeps a double-click
 * on Delete from racing an install.
 *
 * RESTART SAFETY
 *
 * Every operation is idempotent, because it may run again after this process
 * dies mid-flight. `helm upgrade --install` is re-runnable by construction, and
 * teardown treats "already gone" as success. On boot, reconcile() settles any
 * row left mid-transition: the cluster is the source of truth for what exists,
 * this table is the source of truth for what the platform believes, and the
 * reconciler resolves a disagreement rather than trusting the row.
 */

import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import type { Config } from '../config.js';
import type { Db, StoreRow } from '../db/index.js';
import { log } from '../log.js';
import { KubeClient } from './kube.js';

export interface ProvisionRequest {
  slug: string;
  name: string;
  ownerUserId: string;
  ownerEmail: string;
}

/** What a finished helm/kubectl invocation tells us. */
interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Serialise work per key, run different keys in parallel.
 *
 * A plain Map of promises: each new task for a key chains onto the previous one,
 * so the lock releases even when the task throws. Bounded in size by deleting
 * the entry once the chain is the one that settled, which stops the map growing
 * with every store ever provisioned.
 */
export class KeyedLock {
  private readonly chains = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    // .catch here, not .then: a failed predecessor must not cancel the successor.
    const next = previous.catch(() => undefined).then(task);
    this.chains.set(key, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.chains.get(key) === next) this.chains.delete(key);
      });
    return next;
  }

  get busy(): number {
    return this.chains.size;
  }
}

/**
 * Per-store secrets, derived rather than stored or randomised.
 *
 * Every store needs its own MariaDB root password, MariaDB user password and
 * WordPress admin password. Three options, and only one of them works:
 *
 *   Share one set across every store. Rejected: the brief asks for per-store
 *   Secrets, and one leaked password would open every store's database.
 *
 *   Generate random values per attempt. Rejected, and this is the subtle one.
 *   Provisioning retries with `helm upgrade --install`, so a second attempt would
 *   hand MariaDB a NEW root password while its data directory still holds the
 *   old one, initialised on first boot and never re-read. The database would
 *   then reject the application it just told to use the new password, and the
 *   failure would look like a transient connection error.
 *
 *   Derive them from a key plus the store slug. Chosen: distinct per store,
 *   identical on every retry, and nothing extra to persist or back up.
 *
 * HMAC with the platform's credential key. The key already exists, already lives
 * only in the Kubernetes Secret, and is already the thing whose compromise would
 * expose upstream credentials, so this adds no new secret to manage.
 *
 * The rotation consequence, stated plainly: rotating CREDENTIAL_ENCRYPTION_KEY
 * changes what these derive to. An already-provisioned store is unaffected,
 * because the provisioner never upgrades a store that reached `ready` — the
 * derived values are only re-applied when a FAILED store is retried, and a
 * failed store has no database worth preserving. A store caught mid-rotation
 * should be deleted and created again.
 */
/**
 * Every `secrets.*` value charts/store requires.
 *
 * Taken from the chart rather than from memory:
 *
 *   grep -rhoE '\.Values\.secrets\.[a-zA-Z0-9_]+' charts/store/templates | sort -u
 *
 * The eight WordPress salts matter more than they look. The chart supplies them
 * explicitly so that sessions survive a pod restart; the official image would
 * otherwise invent new ones per container and log every admin out. Deriving them
 * per store means two stores never share a session-signing key, so a cookie from
 * one is meaningless at the other.
 */
export const STORE_SECRET_KEYS = [
  'mariadbRootPassword',
  'mariadbPassword',
  'wpAdminPassword',
  // The WordPress Application Password the store's MCP server authenticates
  // with. The bootstrap Job registers this exact value in WordPress and woo-mcp
  // reads the same Secret key, so both sides agree by construction.
  'mcpAppPassword',
  'wpAuthKey',
  'wpSecureAuthKey',
  'wpLoggedInKey',
  'wpNonceKey',
  'wpAuthSalt',
  'wpSecureAuthSalt',
  'wpLoggedInSalt',
  'wpNonceSalt',
] as const;

export function deriveStoreSecret(credentialKey: Buffer, slug: string, purpose: string): string {
  // Base64url, so the value is safe in a --set argument, a shell-free argv entry
  // and a MySQL password alike: no quotes, no backslashes, no '=' padding that
  // Helm would read as part of a key=value pair.
  return createHmac('sha256', credentialKey)
    .update(`urumi-store/${slug}/${purpose}`)
    .digest('base64url')
    .slice(0, 32);
}

export class StoreProvisioner {
  private readonly cfg: Config;
  private readonly db: Db;
  private readonly locks = new KeyedLock();
  private readonly kube = new KubeClient();
  /** Called after a store reaches ready or is removed, so the catalog follows. */
  private onChange: (() => void) | undefined;

  constructor(cfg: Config, db: Db) {
    this.cfg = cfg;
    this.db = db;
  }

  setChangeHandler(fn: () => void): void {
    this.onChange = fn;
  }

  get enabled(): boolean {
    return this.cfg.stores.enabled;
  }

  /** How many operations are in flight, for the dashboard and for tests. */
  get inFlight(): number {
    return this.locks.busy;
  }

  // ------------------------------------------------------------------ helpers

  /**
   * Run a command with a hard deadline.
   *
   * SIGTERM first, then SIGKILL, because helm in the middle of an install should
   * get the chance to stop cleanly. The deadline exists because a hung helm would
   * otherwise hold a lock for this store forever, which is worse than a failure.
   */
  private run(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, {
        // No shell: arguments are passed as an array, so a store slug can never
        // be interpreted as shell syntax. The slug is validated anyway, but a
        // command injection should not be one regex away.
        shell: false,
        env: { ...process.env, HELM_CACHE_HOME: '/tmp/.helm', HELM_CONFIG_HOME: '/tmp/.helm', HELM_DATA_HOME: '/tmp/.helm' },
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;
      // Cap what is retained: a helm failure can print a whole rendered manifest,
      // and this text ends up in a status_reason a human reads.
      const cap = (current: string, chunk: string) =>
        current.length > 8000 ? current : current + chunk;

      child.stdout.on('data', (d) => (stdout = cap(stdout, String(d))));
      child.stderr.on('data', (d) => (stderr = cap(stderr, String(d))));

      const kill = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 5000).unref();
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(kill);
        resolve({ ok: false, code: null, stdout, stderr: String(err), timedOut });
      });

      child.on('close', (code) => {
        clearTimeout(kill);
        resolve({ ok: code === 0 && !timedOut, code, stdout, stderr, timedOut });
      });
    });
  }

  /** The one-line reason a human sees in the dashboard. */
  private reasonFrom(r: RunResult, what: string): string {
    if (r.timedOut) {
      return `${what} exceeded the ${Math.round(this.cfg.stores.timeoutMs / 1000)}s provisioning timeout`;
    }
    const text = (r.stderr || r.stdout).trim();
    // helm's useful line is usually the last one; the rest is context.
    const last = text.split('\n').filter(Boolean).pop() ?? '';
    return `${what} failed (exit ${r.code ?? '?'}): ${last.slice(0, 400)}`;
  }

  private hostFor(slug: string): string {
    return this.cfg.stores.hostTemplate.replace('{slug}', slug);
  }

  // ------------------------------------------------------------------ create

  /**
   * Record the store, then provision it in the background.
   *
   * The row is written first and returned immediately, so the dashboard shows
   * `provisioning` straight away rather than holding an HTTP request open for
   * the minutes a WordPress bootstrap takes. The brief asks for exactly this:
   * a list with a Provisioning / Ready / Failed status.
   */
  async create(req: ProvisionRequest): Promise<StoreRow> {
    const namespace = `${this.cfg.stores.namespacePrefix}${req.slug}`;
    const row = await this.db.createStore({
      slug: req.slug,
      name: req.name,
      namespace,
      host: this.hostFor(req.slug),
      ownerUserId: req.ownerUserId,
      ownerEmail: req.ownerEmail,
    });

    void this.locks
      .run(req.slug, () => this.install(row))
      .catch((err) => log.warn('provisioning threw', { slug: req.slug, err: String(err) }));

    return row;
  }

  /**
   * Clear a Helm release left locked by a killed process.
   *
   * THE FAILURE THIS FIXES
   *
   * Helm takes no lock, but it does record a release's state, and a process
   * killed partway through an install leaves that state at `pending-install`.
   * Every later attempt then refuses immediately with:
   *
   *   Error: UPGRADE FAILED: another operation (install/upgrade/rollback)
   *   is in progress
   *
   * Which is exactly what the reconciler runs into. Killing the gateway
   * mid-provision and watching it come back produced a store whose pods were all
   * running, whose bootstrap Job was running, and whose retry could not proceed,
   * so it went straight to `failed` with a message about an operation that no
   * longer exists anywhere.
   *
   * WHY UNINSTALL, AND WHY ONLY HERE
   *
   * `helm rollback` is the usual remedy, but it needs a previous revision to
   * roll back TO, and a first install has none. So the release is removed and
   * installed again. That is safe precisely because this runs only on the resume
   * path: a store that never reached `ready` has no data anyone has used, and the
   * per-store secrets are derived rather than random, so the rebuilt store gets
   * the same credentials as the half-built one.
   *
   * It is NOT called on a normal install. A store that reached `ready` is never
   * upgraded by the provisioner, so there is no path where this could discard a
   * working store.
   */
  private async clearPendingRelease(store: StoreRow): Promise<void> {
    const status = await this.run(
      this.cfg.stores.helmBinary,
      ['status', store.slug, '--namespace', store.namespace, '-o', 'json'],
      60_000,
    );
    // No release at all is the common case: the previous process died before
    // Helm wrote anything.
    if (!status.ok) return;

    let state = '';
    try {
      state = String((JSON.parse(status.stdout) as { info?: { status?: string } })?.info?.status ?? '');
    } catch {
      return;
    }
    if (!state.startsWith('pending')) return;

    log.warn('clearing a Helm release left locked by an interrupted install', {
      slug: store.slug,
      state,
    });
    const un = await this.run(
      this.cfg.stores.helmBinary,
      ['uninstall', store.slug, '--namespace', store.namespace, '--wait', '--timeout', '180s'],
      this.cfg.stores.timeoutMs,
    );
    if (!un.ok && !/not found/i.test(un.stderr)) {
      // Logged, not thrown: the install that follows will fail with its own
      // message, and two errors for one cause is worse than one.
      log.warn('could not clear the locked release; the retry will likely fail', {
        slug: store.slug,
        err: un.stderr.slice(0, 200),
      });
    }
  }

  /**
   * Install or re-install the release, then register its MCP server.
   *
   * `helm upgrade --install` rather than `helm install`, so a retry after a
   * crash mid-install converges instead of failing with "release already
   * exists". That is the whole of the retry-safety requirement: the operation is
   * the same shape whether it is the first attempt or the fourth.
   */
  private async install(store: StoreRow, opts: { resume?: boolean } = {}): Promise<void> {
    // A resumed attempt may be following a process that was killed mid-install,
    // which leaves the Helm release locked. See clearPendingRelease.
    if (opts.resume) await this.clearPendingRelease(store);

    // Derived, not random: see deriveStoreSecret for why a retry must produce the
    // same values. Passed with --set rather than written to a values file so they
    // never touch this container's filesystem; they travel as argv to a process
    // spawned without a shell, and the chart turns them into the store's own
    // Kubernetes Secret.
    const secretFor = (purpose: string) =>
      deriveStoreSecret(this.cfg.credentialKey, store.slug, purpose);

    const args = [
      'upgrade',
      '--install',
      store.slug,
      this.cfg.stores.chartPath,
      '--namespace',
      store.namespace,
      '--create-namespace',
      '--set',
      `store.host=${store.host}`,
      // Every secret the chart requires, derived from one mapping so none can be
      // forgotten. The list is the chart's own: grep for `.Values.secrets.` in
      // charts/store/templates. A missing one fails the render with a clear
      // message rather than installing something broken, which is how the eight
      // WordPress salts were found after the first four were added.
      ...STORE_SECRET_KEYS.flatMap((key) => ['--set', `secrets.${key}=${secretFor(key)}`]),
      // Guardrails ON for provisioned stores, which is what they exist for: a
      // ceiling per namespace so one store cannot starve the cluster, and
      // defaults so a pod that forgets to ask still gets limits. The first store
      // leaves them off because it is installed by hand with the whole cluster
      // to itself.
      '--set',
      'resourceQuota.enabled=true',
      '--set',
      'limitRange.enabled=true',
      '--wait',
      '--timeout',
      `${Math.round(this.cfg.stores.timeoutMs / 1000)}s`,
    ];

    for (const extra of this.cfg.stores.extraValuesFiles) args.push('-f', extra);

    log.info('provisioning store', { slug: store.slug, namespace: store.namespace });
    const started = Date.now();
    const r = await this.run(this.cfg.stores.helmBinary, args, this.cfg.stores.timeoutMs);

    if (!r.ok) {
      const reason = this.reasonFrom(r, 'helm upgrade --install');
      log.warn('store provisioning failed', { slug: store.slug, reason });
      await this.db.setStoreStatus(store.id, 'failed', reason);
      return;
    }

    // Label the namespace so the gateway's own egress NetworkPolicy can select
    // it. Without this the release is up and healthy and every tool call to it
    // times out, which is the most confusing possible failure: the store looks
    // fine, and only the gateway cannot reach it.
    if (this.kube.inCluster) {
      try {
        await this.kube.labelNamespace(store.namespace, {
          'app.kubernetes.io/part-of': 'urumi-store',
          'urumi.dev/store-slug': store.slug,

          // Pod Security Admission.
          //
          // BASELINE, not restricted, and the reason is WordPress. The official
          // image starts as root: Apache binds port 80 and the entrypoint
          // chowns wp-content before dropping privileges. Under `restricted`
          // the API server refuses the pod outright, so enforcing it here would
          // mean the store never starts. The API server was asked rather than
          // guessed -- a server-side dry-run of the restricted label reports
          // WordPress violating allowPrivilegeEscalation, capabilities,
          // runAsNonRoot and seccompProfile, while MariaDB and woo-mcp were
          // short only seccompProfile, which the charts now set.
          //
          // `warn` and `audit` are set to restricted anyway. That keeps the gap
          // VISIBLE -- an admin creating a store sees exactly which workload
          // falls short -- instead of letting baseline read as though it were
          // the ceiling. The platform namespace, which has no WordPress in it,
          // does enforce restricted.
          'pod-security.kubernetes.io/enforce': 'baseline',
          'pod-security.kubernetes.io/warn': 'restricted',
          'pod-security.kubernetes.io/audit': 'restricted',
        });
      } catch (err) {
        const reason =
          `installed, but labelling namespace ${store.namespace} failed, so the gateway ` +
          `cannot reach it: ${String(err).slice(0, 250)}`;
        log.warn('store namespace labelling failed', { slug: store.slug, reason });
        await this.db.setStoreStatus(store.id, 'failed', reason);
        return;
      }
    }

    // Register the store's MCP server, which is the "without manual steps" half
    // of the requirement. The slug is shared with the store, so its tools are
    // exposed as `<slug>__list_orders` and it is obvious which store a call acts
    // on.
    const url = this.cfg.stores.mcpUrlTemplate
      .replace('{slug}', store.slug)
      .replace('{namespace}', store.namespace);

    let upstreamId: string | null = null;
    try {
      const existing = await this.db.findUpstreamBySlug(store.slug);
      if (existing) {
        upstreamId = existing.id;
      } else {
        const created = await this.db.createUpstream({
          slug: store.slug,
          name: store.name,
          url,
          enabled: true,
          // No credential: a store's MCP server is reachable only from this
          // namespace, enforced by the NetworkPolicy the chart installs. The
          // network is the control, not a shared bearer token.
          credentialHeader: null,
          credentialCiphertext: null,
          callTimeoutMs: this.cfg.defaultCallTimeoutMs,
        });
        upstreamId = created.id;
      }
    } catch (err) {
      // The release is up but unregistered. Failing the store would be wrong,
      // because its resources exist and a retry can register it; so it is marked
      // failed with a reason that says exactly that, and teardown still works.
      const reason = `installed, but registering its MCP server failed: ${String(err).slice(0, 300)}`;
      log.warn('store registration failed', { slug: store.slug, reason });
      await this.db.setStoreStatus(store.id, 'failed', reason);
      return;
    }

    await this.db.markStoreReady(store.id, upstreamId);
    log.info('store ready', {
      slug: store.slug,
      namespace: store.namespace,
      host: store.host,
      ms: Date.now() - started,
    });
    this.onChange?.();
  }

  // ------------------------------------------------------------------ delete

  /** Mark for teardown, then tear down in the background. */
  async destroy(store: StoreRow): Promise<void> {
    await this.db.setStoreStatus(store.id, 'deleting', 'teardown in progress');
    void this.locks
      .run(store.slug, () => this.uninstall(store))
      .catch((err) => log.warn('teardown threw', { slug: store.slug, err: String(err) }));
  }

  /**
   * Remove the release, the namespace and the MCP registration.
   *
   * Order matters. The registration goes FIRST, so the moment teardown starts no
   * client is offered tools for a store that is being destroyed; a tool call
   * landing on a half-deleted store would otherwise fail in a confusing way.
   * Then the release, then the namespace, which takes the Secrets and the
   * PersistentVolumeClaims with it.
   *
   * "Already gone" counts as success at every step, because this may be a second
   * attempt after a crash. The one thing it will NOT do is force a namespace
   * past a stuck finalizer: that is how volumes and other external resources get
   * orphaned invisibly. A namespace that will not terminate leaves the store in
   * `failed` with a reason, so a human can look at it.
   */
  private async uninstall(store: StoreRow): Promise<void> {
    log.info('tearing down store', { slug: store.slug, namespace: store.namespace });

    if (store.upstream_id) {
      await this.db.deleteUpstream(store.upstream_id).catch(() => undefined);
      this.onChange?.();
    } else {
      // Registered under the store's own slug, so it is findable even if the
      // link column was never written.
      const orphan = await this.db.findUpstreamBySlug(store.slug).catch(() => undefined);
      if (orphan) {
        await this.db.deleteUpstream(orphan.id).catch(() => undefined);
        this.onChange?.();
      }
    }

    const un = await this.run(
      this.cfg.stores.helmBinary,
      ['uninstall', store.slug, '--namespace', store.namespace, '--wait', '--timeout', '120s'],
      this.cfg.stores.timeoutMs,
    );
    // A missing release is the expected state on a retry.
    if (!un.ok && !/not found|release: not found/i.test(un.stderr)) {
      const reason = this.reasonFrom(un, 'helm uninstall');
      log.warn('store teardown failed', { slug: store.slug, reason });
      await this.db.setStoreStatus(store.id, 'failed', reason);
      return;
    }

    // The namespace, which takes the Secrets and the PersistentVolumeClaims with
    // it. Helm removes the objects it created; only deleting the namespace
    // removes the namespace itself and anything created inside it since.
    if (this.kube.inCluster) {
      let gone: boolean;
      try {
        gone = await this.kube.deleteNamespaceAndWait(store.namespace);
      } catch (err) {
        const reason = `deleting namespace ${store.namespace} failed: ${String(err).slice(0, 300)}`;
        log.warn('store namespace deletion failed', { slug: store.slug, reason });
        await this.db.setStoreStatus(store.id, 'failed', reason);
        return;
      }
      if (!gone) {
        // Almost always a finalizer waiting on a controller. Reported rather
        // than forced, because forcing past a finalizer is how volumes and
        // certificates get orphaned with nothing left pointing at them. The row
        // survives so a human can see there is something to look at.
        const reason =
          `namespace ${store.namespace} is still Terminating. Something is holding a ` +
          `finalizer; check with: kubectl get namespace ${store.namespace} -o jsonpath='{.spec.finalizers}'`;
        log.warn('store namespace did not terminate', { slug: store.slug, reason });
        await this.db.setStoreStatus(store.id, 'failed', reason);
        return;
      }
    } else {
      log.warn('not in a cluster, so the namespace was not deleted', {
        slug: store.slug,
        namespace: store.namespace,
      });
    }

    await this.db.deleteStore(store.id);
    log.info('store deleted', { slug: store.slug, namespace: store.namespace });
    this.onChange?.();
  }

  // --------------------------------------------------------------- reconcile

  /**
   * Settle every row left mid-transition by a previous process.
   *
   * This is the recovery requirement, and the reason the schema stores
   * `started_at` rather than relying on an in-process timer: a timer dies with
   * the process that set it, whereas a timestamp survives and can be compared to
   * the clock on the next boot.
   *
   * A `provisioning` row whose deadline has passed is failed with a reason. One
   * still inside its deadline is resumed, because `helm upgrade --install`
   * converges whether or not the previous attempt got partway. A `deleting` row
   * is always resumed, since teardown is idempotent and leaving a namespace
   * behind is the worse outcome.
   */
  async reconcile(): Promise<void> {
    if (!this.enabled) return;

    const pending = await this.db.listStoresByStatus(['provisioning', 'deleting']);
    if (pending.length === 0) return;

    log.info('reconciling stores left mid-transition', { count: pending.length });

    for (const store of pending) {
      const age = Date.now() - new Date(store.started_at).getTime();

      if (store.status === 'deleting') {
        void this.locks
          .run(store.slug, () => this.uninstall(store))
          .catch((err) => log.warn('reconcile teardown threw', { slug: store.slug, err: String(err) }));
        continue;
      }

      if (age > this.cfg.stores.timeoutMs) {
        const reason =
          `provisioning did not finish within ` +
          `${Math.round(this.cfg.stores.timeoutMs / 1000)}s and was interrupted by a restart. ` +
          `Delete the store and create it again; the namespace may still exist.`;
        log.warn('failing a store that outlived its provisioning timeout', {
          slug: store.slug,
          ageMs: age,
        });
        await this.db.setStoreStatus(store.id, 'failed', reason);
        continue;
      }

      log.info('resuming provisioning after a restart', { slug: store.slug, ageMs: age });
      void this.locks
        .run(store.slug, () => this.install(store, { resume: true }))
        .catch((err) => log.warn('reconcile install threw', { slug: store.slug, err: String(err) }));
    }
  }
}
