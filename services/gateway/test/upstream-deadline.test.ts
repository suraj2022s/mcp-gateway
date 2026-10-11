/**
 * Tests for the deadline a connection's transport carries.
 *
 * WHY THIS FILE EXISTS
 *
 * An audit of the code against docs/mcp-internals.md found that `connect()`
 * built the transport's fetch with `connectTimeoutMs` (3 s). The transport is
 * built once and cached with the connection, so that signal bounded every later
 * request on it — including every `tools/call`, whose documented deadline is
 * 30 s. The effective ceiling was therefore ten times tighter than the number in
 * the chart, the docs and the database column, and any upstream tool legitimately
 * taking more than three seconds failed as `errorClass: 'TIMEOUT'`.
 *
 * Nothing in the suite caught it, and nothing could have: the slowest tool call
 * in the whole demo was 246 ms, so no test and no run ever approached the
 * boundary. That is the interesting part — a timeout set three times too tight
 * is invisible until traffic is slower than the mistake.
 *
 * WHY IT IS NOT A TIMING TEST
 *
 * The honest way to test a timeout looks like "make the upstream slow, assert it
 * was not cut off early". That needs the stub to complete a real MCP handshake
 * before the slow request, because `connect()` is bounded separately and fails
 * fast by design. A stub that speaks enough of the protocol to get there is far
 * more machinery than the invariant deserves, and the result would be a test
 * that fails on a loaded CI box rather than on a real regression.
 *
 * So the computation is a pure exported function and the invariant is asserted
 * directly: no per-operation deadline may be tighter than the shared transport
 * one. That is the property the bug violated, and it holds for every config.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { transportDeadlineFor } from '../dist/mcp/upstream.js';

/** Only the fields the computation reads. */
type Cfg = {
  defaultCallTimeoutMs: number;
  listTimeoutMs: number;
  healthTimeoutMs: number;
  connectTimeoutMs: number;
};

/** The shipped defaults, from charts/platform/values.yaml. */
const DEFAULTS: Cfg = {
  defaultCallTimeoutMs: 30_000,
  listTimeoutMs: 5_000,
  healthTimeoutMs: 10_000,
  connectTimeoutMs: 3_000,
};

test('the transport deadline is never tighter than any operation that uses it', () => {
  // The whole point. Every request on a cached connection carries this signal,
  // so if any per-operation deadline were larger, that operation could never
  // reach its own limit.
  const configs: { label: string; cfg: Cfg; serverTimeout: number }[] = [
    { label: 'shipped defaults', cfg: DEFAULTS, serverTimeout: 30_000 },
    {
      label: 'a generous per-server override',
      cfg: DEFAULTS,
      serverTimeout: 120_000, // the API's upper bound
    },
    {
      label: 'a tight per-server override, where health is the loosest',
      cfg: DEFAULTS,
      serverTimeout: 1_000, // the API's lower bound
    },
    {
      label: 'a deployment that raised the list timeout above the call timeout',
      cfg: { ...DEFAULTS, listTimeoutMs: 45_000 },
      serverTimeout: 30_000,
    },
    {
      label: 'a deployment that raised only the connect timeout',
      cfg: { ...DEFAULTS, connectTimeoutMs: 60_000 },
      serverTimeout: 2_000,
    },
  ];

  for (const { label, cfg, serverTimeout } of configs) {
    const deadline = transportDeadlineFor({ call_timeout_ms: serverTimeout }, cfg);
    // The EFFECTIVE call timeout, not both candidates: a per-server override
    // replaces the configured default rather than being bounded by it, which is
    // the whole point of the override. An earlier version of this test asserted
    // against both and failed on a 1 s override, correctly — the spec was wrong,
    // not the code.
    const effectiveCall = serverTimeout || cfg.defaultCallTimeoutMs;
    for (const [name, value] of [
      ['call (effective)', effectiveCall],
      ['list', cfg.listTimeoutMs],
      ['health', cfg.healthTimeoutMs],
      ['connect', cfg.connectTimeoutMs],
    ] as const) {
      assert.ok(
        deadline >= value,
        `${label}: the transport deadline (${deadline} ms) is tighter than the ` +
          `${name} deadline (${value} ms), so ${name} could never reach its own limit`,
      );
    }
  }
});

test('the regression itself: a 30 s call is not capped at the 3 s connect timeout', () => {
  // The exact shipped configuration, and the exact number the bug produced.
  const deadline = transportDeadlineFor({ call_timeout_ms: 30_000 }, DEFAULTS);
  assert.notEqual(deadline, DEFAULTS.connectTimeoutMs, 'this was the bug: the connect timeout won');
  assert.equal(deadline, 30_000);
});

test('a per-server call timeout raises the transport deadline with it', () => {
  // Per-server timeouts exist so one slow store does not force a long default on
  // everyone. That only works if the shared signal follows the override up.
  const deadline = transportDeadlineFor({ call_timeout_ms: 90_000 }, DEFAULTS);
  assert.equal(deadline, 90_000);
});

test('a zero per-server timeout falls back to the configured default', () => {
  // `call_timeout_ms` is NOT NULL DEFAULT 30000 in schema.sql and the API bounds
  // it to 1000-120000, so a 0 should not occur. The `||` fallback is kept for a
  // row written by hand or by a future migration, and this pins its behaviour:
  // fall back to the default, never to a deadline of zero, which would abort
  // every request on the connection instantly.
  const deadline = transportDeadlineFor({ call_timeout_ms: 0 }, DEFAULTS);
  assert.equal(deadline, DEFAULTS.defaultCallTimeoutMs);
  assert.ok(deadline > 0);
});

test('the deadline is a positive finite number for the shipped defaults', () => {
  // A NaN or Infinity here would disable the abort entirely, which is worse than
  // a tight timeout: a hung upstream would hold the connection open forever.
  const deadline = transportDeadlineFor({ call_timeout_ms: 30_000 }, DEFAULTS);
  assert.ok(Number.isFinite(deadline) && deadline > 0);
});
