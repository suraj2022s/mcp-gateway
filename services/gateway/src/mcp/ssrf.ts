/**
 * Guard on URLs an admin registers as upstream servers.
 *
 * THE THREAT
 *
 * An admin pastes a URL and the gateway fetches it server-side. That is a
 * server-side request forgery primitive: the URL could point at a cloud
 * metadata endpoint (169.254.169.254, which hands out instance credentials), at
 * the Kubernetes API, or at an internal service that trusts anything on the pod
 * network. Obot shipped exactly this as GHSA-jgh3-fggc-mcpm, and the Docker MCP
 * gateway as CVE-2026-76093.
 *
 * WHY AN ALLOWLIST AND NOT A BLOCKLIST
 *
 * The MCP security guidance says to block private and link-local ranges. We
 * cannot simply do that: our own upstreams ARE private cluster addresses, so a
 * blanket RFC1918 block would forbid the product's main use case. Inverting it
 * is both safer and simpler. Only two kinds of destination are permitted:
 *
 *   1. in-cluster service names, by DNS suffix (.svc.cluster.local, .svc)
 *   2. public HTTPS, with every private, loopback, link-local and metadata
 *      address rejected after resolution
 *
 * WHY THE CHECK RUNS ON EVERY CONNECTION
 *
 * A name that resolves to a public address at registration can resolve to
 * 169.254.169.254 a second later. That is DNS rebinding, and a check performed
 * once at registration does nothing against it. So the check runs on EVERY
 * outbound connection rather than only when an admin saves the form.
 *
 * WHAT THIS DOES NOT DO, STATED PLAINLY
 *
 * It does NOT pin the resolved address. We resolve the name and judge the
 * address, then hand the original URL to `fetch`, which resolves it again. A
 * record that changes between those two lookups is not caught. That is a
 * genuine time-of-check-to-time-of-use window, and re-checking per connection
 * narrows it rather than closing it.
 *
 * Closing it properly means dialling the vetted IP directly while preserving
 * the Host header and TLS SNI, which in Node means a custom dispatcher with its
 * own `lookup`. That is worth doing and is not done; it is recorded as a known
 * gap in docs/threat-model.md rather than papered over here.
 *
 * What actually contains the residual risk is the egress NetworkPolicy on the
 * gateway pod, which permits only port 443 to public addresses and excludes
 * every private range. So even a successful rebind cannot reach a private
 * address, because the network refuses it independently of this code.
 *
 * A second honest limit: an in-cluster name is allowed by DNS SUFFIX without
 * being resolved at all, so something like `kubernetes.default.svc` satisfies
 * this guard. Again it is the egress policy that stops it, not this function.
 *
 * WHY CHECKS ON EVERY FETCH
 *
 * Obot's advisory fired during background reconciliation, not at registration.
 * Health probes and catalog refreshes fetch the URL too, so the guard has to sit
 * where the connection is made rather than where the form is submitted.
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class SsrfBlocked extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlocked';
  }
}

/** Addresses that must never be reachable, whatever the allowlist says. */
const DENIED_V4 = [
  { cidr: '169.254.0.0/16', why: 'link-local, includes cloud metadata endpoints' },
  { cidr: '127.0.0.0/8', why: 'loopback' },
  { cidr: '0.0.0.0/8', why: 'this host' },
  { cidr: '100.64.0.0/10', why: 'carrier-grade NAT' },
  { cidr: '192.0.0.0/24', why: 'IETF protocol assignments' },
  { cidr: '198.18.0.0/15', why: 'benchmarking' },
  { cidr: '224.0.0.0/4', why: 'multicast' },
  { cidr: '240.0.0.0/4', why: 'reserved' },
];

const PRIVATE_V4 = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];

const DENIED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.internal',
  'metadata',
  'instance-data',
  'localhost',
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(base);
  if (a === null || b === null) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

export interface SsrfPolicy {
  /** DNS suffixes treated as in-cluster and therefore allowed. */
  allowSuffixes: string[];
  /** Whether public HTTPS destinations are allowed at all. */
  allowPublicHttps: boolean;
}

export interface CheckedTarget {
  url: URL;
  /** The address the URL resolved to, to be pinned for the actual connection. */
  resolvedAddress: string | undefined;
  kind: 'in-cluster' | 'public';
}

/**
 * Validate a URL before anything connects to it.
 *
 * Call this on registration AND on every outbound connection. It is cheap
 * relative to the request that follows.
 */
export async function assertSafeUpstreamUrl(raw: string, policy: SsrfPolicy): Promise<CheckedTarget> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfBlocked(`not a valid absolute URL: ${JSON.stringify(raw)}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfBlocked(`only http and https are allowed, got "${url.protocol}"`);
  }

  // Credentials embedded in a URL would be logged and are never needed; a
  // credential belongs in the server's encrypted credential field.
  if (url.username || url.password) {
    throw new SsrfBlocked('credentials embedded in the URL are not allowed; use the credential field');
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, '');

  if (DENIED_HOSTNAMES.has(host)) {
    throw new SsrfBlocked(`host "${host}" is blocked`);
  }

  // In-cluster destination, identified by DNS suffix. A short service name with
  // no dot is also in-cluster by definition.
  const isClusterSuffix =
    policy.allowSuffixes.some((s) => host.endsWith(s)) || !host.includes('.');
  if (isClusterSuffix && isIP(host) === 0) {
    return { url, resolvedAddress: undefined, kind: 'in-cluster' };
  }

  if (!policy.allowPublicHttps) {
    throw new SsrfBlocked(
      `"${host}" is not an allowed in-cluster name, and public upstreams are disabled`,
    );
  }
  if (url.protocol !== 'https:') {
    throw new SsrfBlocked(`external upstreams must use https, got "${url.protocol}"`);
  }

  // Resolve, then judge the ADDRESS rather than the name. A literal IP is
  // judged directly.
  let addresses: string[];
  if (isIP(host) !== 0) {
    addresses = [host];
  } else {
    try {
      const results = await lookup(host, { all: true, verbatim: true });
      addresses = results.map((r) => r.address);
    } catch (err) {
      // Fail closed. A resolution failure must not be treated as "probably fine".
      throw new SsrfBlocked(
        `could not resolve "${host}" (${(err as Error).message}); refusing to connect`,
      );
    }
  }
  if (addresses.length === 0) {
    throw new SsrfBlocked(`"${host}" resolved to no addresses`);
  }

  for (const addr of addresses) {
    if (isIP(addr) === 6) {
      const lower = addr.toLowerCase();
      // Loopback, link-local and unique-local IPv6, plus v4-mapped forms.
      if (lower === '::1' || lower.startsWith('fe80') || lower.startsWith('fc') || lower.startsWith('fd')) {
        throw new SsrfBlocked(`"${host}" resolves to a non-routable IPv6 address (${addr})`);
      }
      if (lower.startsWith('::ffff:')) {
        const mapped = lower.slice('::ffff:'.length);
        if (isIP(mapped) === 4) assertPublicV4(host, mapped);
      }
      continue;
    }
    assertPublicV4(host, addr);
  }

  return { url, resolvedAddress: addresses[0], kind: 'public' };
}

function assertPublicV4(host: string, addr: string): void {
  for (const d of DENIED_V4) {
    if (inCidr(addr, d.cidr)) {
      throw new SsrfBlocked(`"${host}" resolves to ${addr}, which is ${d.why}`);
    }
  }
  for (const cidr of PRIVATE_V4) {
    if (inCidr(addr, cidr)) {
      throw new SsrfBlocked(
        `"${host}" resolves to the private address ${addr}. Register in-cluster servers by ` +
          `their Kubernetes Service name instead, which is allowed explicitly.`,
      );
    }
  }
}
