/**
 * The smallest possible in-cluster Kubernetes client: delete a namespace, and
 * ask whether one still exists.
 *
 * WHY NOT kubectl, AND WHY NOT @kubernetes/client-node
 *
 * Teardown needs exactly one API verb that Helm does not provide: deleting the
 * namespace, which is what takes the Secrets and the PersistentVolumeClaims with
 * it. Shipping a kubectl binary for one DELETE means another binary to pin,
 * checksum and keep patched, and the official client library pulls in a
 * dependency tree far larger than two requests.
 *
 * So: the service account credentials Kubernetes already mounts into every pod,
 * and node:https from the standard library. Global fetch would be tidier, but
 * trusting a custom CA through it means importing undici's Agent, and undici
 * ships inside Node without being importable, so that would be a new dependency
 * for one TLS option. node:https takes a `ca` directly.
 *
 *   /var/run/secrets/kubernetes.io/serviceaccount/token      bearer token
 *   /var/run/secrets/kubernetes.io/serviceaccount/ca.crt     the API server's CA
 *
 * The token is re-read on every call rather than cached. Projected service
 * account tokens expire and are rotated in place by the kubelet, so a token read
 * once at startup stops working after an hour and the failure looks like a
 * permissions problem rather than a stale read.
 *
 * WHAT IT DELIBERATELY WILL NOT DO
 *
 * It never removes a finalizer. A namespace stuck in Terminating is almost
 * always a finalizer waiting on a controller, and forcing past it is how
 * volumes, certificates and cloud resources get orphaned with nothing left to
 * point at them. A namespace that will not terminate is reported as a failure
 * for a human to look at, which is the whole reason the store's row survives a
 * failed teardown.
 */

import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { log } from '../log.js';

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
const TOKEN_PATH = `${SA_DIR}/token`;
const CA_PATH = `${SA_DIR}/ca.crt`;

export class KubeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'KubeError';
    this.status = status;
  }
}

export class KubeClient {
  private readonly host: string;
  private readonly port: string;
  /** The API server's CA, read once: the trust anchor does not rotate in place. */
  private readonly ca: string | undefined;
  private readonly available: boolean;

  constructor() {
    this.host = process.env.KUBERNETES_SERVICE_HOST ?? '';
    this.port = process.env.KUBERNETES_SERVICE_PORT ?? '443';

    try {
      this.ca = readFileSync(CA_PATH, 'utf8');
    } catch {
      this.ca = undefined;
    }

    this.available = Boolean(this.host && this.ca);
  }

  /** False outside a cluster, which is how tests and local runs skip this path. */
  get inCluster(): boolean {
    return this.available;
  }

  private token(): string {
    // Re-read every time: projected tokens are rotated in place.
    return readFileSync(TOKEN_PATH, 'utf8').trim();
  }

  private call(
    method: 'GET' | 'DELETE' | 'PATCH',
    path: string,
    timeoutMs: number,
    patch?: { contentType: string; body: string },
  ): Promise<{ status: number; body: string }> {
    if (!this.available) return Promise.reject(new KubeError(0, 'not running in a cluster'));

    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          host: this.host,
          port: this.port,
          path,
          method,
          // The CA is pinned explicitly, so verification stays ON. This is the
          // one place where a convenient `rejectUnauthorized: false` would
          // silently turn an authenticated channel into an unauthenticated one.
          ca: this.ca,
          rejectUnauthorized: true,
          headers: {
            authorization: `Bearer ${this.token()}`,
            accept: 'application/json',
            ...(patch
              ? {
                  'content-type': patch.contentType,
                  'content-length': Buffer.byteLength(patch.body),
                }
              : {}),
          },
          timeout: timeoutMs,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          // Capped: an API error body can be large, and this text ends up in a
          // status a human reads.
          res.on('data', (chunk) => {
            if (body.length < 4000) body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );

      req.on('timeout', () => {
        req.destroy(new KubeError(0, `${method} ${path} timed out after ${timeoutMs}ms`));
      });
      req.on('error', (err) =>
        reject(err instanceof KubeError ? err : new KubeError(0, String(err.message))),
      );
      if (patch) req.write(patch.body);
      req.end();
    });
  }

  /**
   * Start deleting a namespace.
   *
   * Returns once the API server has accepted the request, which is NOT once the
   * namespace is gone: deletion is asynchronous and the namespace sits in
   * Terminating while its contents are removed. 404 counts as success, because
   * a retry after a crash should converge rather than fail.
   */
  async deleteNamespace(name: string, timeoutMs = 30_000): Promise<void> {
    const { status, body } = await this.call(
      'DELETE',
      `/api/v1/namespaces/${encodeURIComponent(name)}`,
      timeoutMs,
    );
    if (status === 404) {
      log.debug('namespace already gone', { namespace: name });
      return;
    }
    if (status >= 400) {
      throw new KubeError(status, `deleting namespace ${name} returned ${status}: ${body.slice(0, 300)}`);
    }
  }

  /**
   * Add labels to a namespace.
   *
   * A strategic-merge patch, so it adds the labels without touching any others.
   * This exists for one reason: the gateway's egress NetworkPolicy has to permit
   * traffic to store namespaces whose names are not known when the chart is
   * rendered, and a namespaceSelector can match a label but not a name prefix.
   * Helm's --create-namespace does not label what it creates, so the label is
   * applied here, once, right after the release installs.
   */
  async labelNamespace(
    name: string,
    labels: Record<string, string>,
    timeoutMs = 15_000,
  ): Promise<void> {
    const body = JSON.stringify({ metadata: { labels } });
    const { status, body: text } = await this.call(
      'PATCH',
      `/api/v1/namespaces/${encodeURIComponent(name)}`,
      timeoutMs,
      { contentType: 'application/strategic-merge-patch+json', body },
    );
    if (status >= 400) {
      throw new KubeError(status, `labelling namespace ${name} returned ${status}: ${text.slice(0, 300)}`);
    }
  }

  /** True while the namespace still exists, in any phase including Terminating. */
  async namespaceExists(name: string, timeoutMs = 15_000): Promise<boolean> {
    const { status } = await this.call(
      'GET',
      `/api/v1/namespaces/${encodeURIComponent(name)}`,
      timeoutMs,
    );
    if (status === 404) return false;
    if (status >= 400) throw new KubeError(status, `reading namespace ${name} returned ${status}`);
    return true;
  }

  /**
   * Delete, then wait for it to actually be gone.
   *
   * Polling rather than watching, because this runs once per teardown and a
   * watch stream is more machinery than a loop that runs for at most a couple of
   * minutes. Returns false on timeout instead of throwing, so the caller can
   * record "still terminating" as the store's reason: that is a real state an
   * operator needs to see, not an exception.
   */
  async deleteNamespaceAndWait(
    name: string,
    opts: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? 180_000;
    const intervalMs = opts.intervalMs ?? 3_000;

    await this.deleteNamespace(name);

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.namespaceExists(name).catch(() => true))) return true;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    return false;
  }
}
