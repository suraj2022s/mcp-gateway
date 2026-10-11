/**
 * Per-key rate limiting.
 *
 * Answers one part of the brief's threat model directly: what can one team
 * member do to another? Without a limit, a member can exhaust the gateway's
 * upstream connections or a store's REST capacity and degrade the service for
 * everyone else. A bucket keyed on the credential confines the damage.
 *
 * Deliberately in-process, with a documented consequence: with N replicas the
 * effective limit is N times the configured one. A shared Redis bucket would
 * fix that, and the same event-bus argument applies, but adding Redis to the
 * core for this is not worth the operational weight. The honest statement is in
 * the design note rather than a pretence that this is cluster-wide.
 *
 * The algorithm is a fixed window, chosen because it is trivially explainable
 * and the failure mode (a burst straddling a boundary can briefly reach twice
 * the limit) is acceptable here.
 */

import type { Request, Response, NextFunction } from 'express';
import { log } from '../log.js';

interface Bucket {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  // Explicit fields, not constructor parameter properties: Node's
  // type-stripping rejects those, and avoiding them lets the tests run
  // straight off the source.
  private readonly perMinute: number;
  private readonly windowMs: number;

  constructor(perMinute: number, windowMs = 60_000) {
    this.perMinute = perMinute;
    this.windowMs = windowMs;
    // Sweep stale buckets so a long-running process does not accumulate one
    // entry per key ever seen.
    const timer = setInterval(() => this.sweep(), this.windowMs);
    timer.unref();
  }

  private sweep(): void {
    const now = Date.now();
    for (const [k, b] of this.buckets) {
      if (b.resetAt <= now) this.buckets.delete(k);
    }
  }

  /** Returns remaining allowance, or null when the caller is over the limit. */
  take(key: string): { remaining: number; resetAt: number } | null {
    const now = Date.now();
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      const fresh = { count: 1, resetAt: now + this.windowMs };
      this.buckets.set(key, fresh);
      return { remaining: this.perMinute - 1, resetAt: fresh.resetAt };
    }
    if (existing.count >= this.perMinute) return null;
    existing.count += 1;
    return { remaining: this.perMinute - existing.count, resetAt: existing.resetAt };
  }
}

/**
 * Express middleware. Must run AFTER authentication, so the bucket is keyed on
 * a verified identity rather than on a spoofable header or a shared NAT address.
 */
export function rateLimit(limiter: RateLimiter) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const principal = req.principal;
    // Key on the API key where there is one, else the user. Two keys belonging
    // to the same person get separate buckets, which is what a user expects
    // when they issue a key per tool.
    const key = principal?.apiKeyId ?? principal?.userId;
    if (!key) {
      next();
      return;
    }

    const allowance = limiter.take(key);
    if (!allowance) {
      const retryAfter = 60;
      log.warn('rate limited', { userId: principal?.userId, keyId: principal?.apiKeyId });
      res
        .status(429)
        .set('Retry-After', String(retryAfter))
        .json({ error: 'rate limit exceeded', retry_after_seconds: retryAfter });
      return;
    }

    res.set('X-RateLimit-Remaining', String(allowance.remaining));
    next();
  };
}
