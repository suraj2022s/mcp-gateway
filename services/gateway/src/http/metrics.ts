/**
 * Prometheus metrics for tool calls: count, error rate and latency per server.
 *
 * WHY THIS IS HAND-ROLLED
 *
 * `prom-client` is the obvious dependency and it is deliberately not used. This
 * needs three metrics with two labels, exposed in a text format whose grammar is
 * a page long. A dependency would add a transitive tree, a supply-chain surface
 * and a version to track, in exchange for code that is shorter than its own
 * configuration. If this grew to exemplars, native histograms or a push gateway,
 * that trade would flip.
 *
 * WHY THE NUMBERS ARE READ FROM POSTGRES, NOT COUNTED IN MEMORY
 *
 * Every tool call already writes a row to `audit_log` with its duration and
 * outcome, because the brief requires that audit trail. In-process counters
 * would be a second, less reliable copy of the same facts: they reset on every
 * restart, they diverge per replica, and a scrape that lands on replica A sees
 * none of replica B's traffic. Reading the audit log instead means the metrics
 * agree with the audit log by construction, survive a restart, and are identical
 * whichever replica answers the scrape.
 *
 * The cost is that a scrape runs a query. It is bounded by a time window and
 * served from indexed columns, and the scrape interval is seconds rather than
 * milliseconds, so this is the right side of the trade at this scale. At a scale
 * where it is not, the fix is a materialised view rather than in-memory
 * counters.
 *
 * WHAT IT DOES NOT DO
 *
 * No authentication. The endpoint exposes counts and latencies, never arguments,
 * customer data or tool results, and it is unreachable from outside the cluster
 * because no Ingress routes to it. A deployment that scrapes across a trust
 * boundary should put that boundary in front of it.
 */

import type { Request, Response } from 'express';
import type { Db } from '../db/index.js';
import { log } from '../log.js';

/** Buckets in seconds. Chosen for THIS system's observed latencies. */
const BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

/** Prometheus label values escape backslash, newline and double quote. */
function esc(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

interface Row {
  server_slug: string | null;
  outcome: string;
  n: string;
  sum_ms: string;
}

interface BucketRow {
  server_slug: string | null;
  le: string;
  n: string;
}

/**
 * The window metrics are computed over.
 *
 * A counter in Prometheus is supposed to be monotonic for the process's
 * lifetime, and a windowed count is not that. This is stated in the HELP text
 * rather than hidden: `rate()` over a windowed gauge is wrong, and someone will
 * try it. The window exists so a single query stays cheap on a table that grows
 * forever; the audit log itself remains the complete record.
 */
const WINDOW = "interval '24 hours'";

export function createMetricsHandler(db: Db) {
  return async function metrics(_req: Request, res: Response): Promise<void> {
    try {
      const totals = await db.query<Row>(
        `SELECT server_slug, outcome, count(*)::text AS n,
                coalesce(sum(duration_ms), 0)::text AS sum_ms
           FROM audit_log
          WHERE started_at > now() - ${WINDOW}
          GROUP BY server_slug, outcome`,
      );

      // One row per bucket per server: a cumulative count of calls at or under
      // each threshold, which is what a Prometheus histogram's _bucket series is.
      const buckets = await db.query<BucketRow>(
        `SELECT server_slug, b.le::text AS le, count(a.*)::text AS n
           FROM (SELECT unnest($1::numeric[]) AS le) b
           LEFT JOIN audit_log a
             ON a.started_at > now() - ${WINDOW}
            AND a.duration_ms <= b.le * 1000
          GROUP BY server_slug, b.le
          ORDER BY server_slug, b.le`,
        [BUCKETS],
      );

      const out: string[] = [];

      out.push('# HELP urumi_tool_calls_total Tool calls in the last 24 hours, by server and outcome.');
      out.push('# TYPE urumi_tool_calls_total gauge');
      out.push('# NOTE Computed over a 24-hour window from the audit log, so it is NOT a');
      out.push('# NOTE monotonic counter. Do not apply rate(); use the value directly.');
      for (const r of totals) {
        out.push(
          `urumi_tool_calls_total{server="${esc(r.server_slug ?? 'unknown')}",outcome="${esc(r.outcome)}"} ${Number(r.n)}`,
        );
      }

      out.push('# HELP urumi_tool_call_duration_seconds_sum Total tool-call latency in the window, by server.');
      out.push('# TYPE urumi_tool_call_duration_seconds_sum gauge');
      const sumByServer = new Map<string, number>();
      const countByServer = new Map<string, number>();
      for (const r of totals) {
        const k = r.server_slug ?? 'unknown';
        sumByServer.set(k, (sumByServer.get(k) ?? 0) + Number(r.sum_ms) / 1000);
        countByServer.set(k, (countByServer.get(k) ?? 0) + Number(r.n));
      }
      for (const [server, sum] of sumByServer) {
        out.push(`urumi_tool_call_duration_seconds_sum{server="${esc(server)}"} ${sum.toFixed(3)}`);
      }

      out.push('# HELP urumi_tool_call_duration_seconds_count Tool calls counted for the latency sum.');
      out.push('# TYPE urumi_tool_call_duration_seconds_count gauge');
      for (const [server, n] of countByServer) {
        out.push(`urumi_tool_call_duration_seconds_count{server="${esc(server)}"} ${n}`);
      }

      out.push('# HELP urumi_tool_call_duration_seconds_bucket Cumulative tool calls at or under each latency bound.');
      out.push('# TYPE urumi_tool_call_duration_seconds_bucket gauge');
      for (const b of buckets) {
        if (b.server_slug === null && Number(b.n) === 0) continue;
        out.push(
          `urumi_tool_call_duration_seconds_bucket{server="${esc(b.server_slug ?? 'unknown')}",le="${b.le}"} ${Number(b.n)}`,
        );
      }

      // Upstream health, which is the other half of "why is this failing".
      // Straight from the table the dashboard reads, so the two cannot disagree.
      const servers = await db.listUpstreams();
      out.push('# HELP urumi_upstream_up Whether an upstream is connected: 1 connected, 0 otherwise.');
      out.push('# TYPE urumi_upstream_up gauge');
      for (const s of servers) {
        out.push(
          `urumi_upstream_up{server="${esc(s.slug)}",status="${esc(s.status)}"} ${s.status === 'connected' ? 1 : 0}`,
        );
      }

      out.push('# HELP urumi_upstream_consecutive_failures Consecutive failed health probes per upstream.');
      out.push('# TYPE urumi_upstream_consecutive_failures gauge');
      for (const s of servers) {
        out.push(
          `urumi_upstream_consecutive_failures{server="${esc(s.slug)}"} ${s.consecutive_failures}`,
        );
      }

      out.push('# HELP urumi_tools_total Tools currently in the aggregated catalogue, by server.');
      out.push('# TYPE urumi_tools_total gauge');
      const cat = await db.query<{ server_slug: string | null; n: string }>(
        `SELECT s.slug AS server_slug, count(c.*)::text AS n
           FROM upstream_servers s
           LEFT JOIN tool_catalog c ON c.server_id = s.id
          GROUP BY s.slug`,
      );
      for (const r of cat) {
        out.push(`urumi_tools_total{server="${esc(r.server_slug ?? 'unknown')}"} ${Number(r.n)}`);
      }

      res
        .status(200)
        .set('content-type', 'text/plain; version=0.0.4; charset=utf-8')
        .send(out.join('\n') + '\n');
    } catch (err) {
      // A scrape failing must not look like the service failing, so this answers
      // 503 with a reason rather than throwing into the error handler.
      log.warn('metrics scrape failed', { err: err instanceof Error ? err.message : String(err) });
      res.status(503).set('content-type', 'text/plain').send('# metrics unavailable\n');
    }
  };
}
