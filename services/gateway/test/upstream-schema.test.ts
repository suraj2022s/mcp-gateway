/**
 * Tests that the upstream request schemas can actually be BUILT.
 *
 * WHY A TEST FOR SOMETHING THE TYPE CHECKER SHOULD CATCH
 *
 * It does not catch it. Adding `.refine()` to the shared upstream object, so
 * that a POST must carry exactly one of `url` or `image`, broke the PATCH
 * endpoint at runtime: PATCH derives its schema with `.partial()`, and Zod
 * throws ".partial() cannot be used on object schemas containing refinements".
 * Zod's types permit the call, so `tsc --noEmit` was clean and the failure only
 * appeared as a 500 from a request nobody was looking at.
 *
 * The way it surfaced is the instructive part. The end-to-end suite reported
 * "disabling a server did not remove its tools", which reads as a bug in the
 * tool-visibility filter. The tools were still listed because the disable
 * request had failed, and the real cause was three layers away from the symptom.
 *
 * So the schema construction is asserted directly here, where a failure names
 * itself, rather than only through the behaviour it breaks.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';

/**
 * The shapes from src/http/api.ts, in the same arrangement.
 *
 * Reproduced rather than imported because they are built inside
 * createApiRouter, which needs a Config and a Db. What is under test is the
 * ARRANGEMENT — a plain base that PATCH narrows, and a refined wrapper that
 * POST validates — so reproducing that arrangement tests the thing that broke.
 */
const envKey = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, 'must be a plain environment variable name');

const upstreamBase = z.object({
  slug: z.string().min(2).max(20),
  name: z.string().min(1).max(100),
  url: z.string().url().optional(),
  image: z.string().min(3).max(300).optional(),
  enabled: z.boolean().default(true),
  credentialHeader: z.string().max(100).optional(),
  credential: z.string().max(4000).optional(),
  callTimeoutMs: z.number().int().min(1000).max(120000).default(30000),
  port: z.number().int().min(1).max(65535).optional(),
  path: z.string().startsWith('/').max(200).optional(),
  env: z.record(envKey, z.string().max(2000)).optional(),
  secretEnv: z.record(envKey, z.string().max(4000)).optional(),
  allowEgress: z.boolean().default(false),
  probePath: z.string().startsWith('/').max(200).optional(),
  command: z.array(z.string().min(1).max(500)).max(20).optional(),
  args: z.array(z.string().min(1).max(500)).max(50).optional(),
});

const upstreamInput = upstreamBase.refine(
  (b) => Boolean(b.url) !== Boolean(b.image),
  { message: 'give either a url, for a server you run, or an image, for one this platform runs' },
);

test('the PATCH schema can be derived from the base, which is what broke', () => {
  // The exact expression the PATCH route uses. It THREW before the base and the
  // refined schema were separated.
  assert.doesNotThrow(() => upstreamBase.partial().omit({ slug: true }));
});

test('.partial() on the REFINED schema throws, which is why they are separate', () => {
  // Pinned so nobody "simplifies" the two schemas back into one. This asserts
  // the Zod behaviour the separation exists to avoid.
  assert.throws(
    // No @ts-expect-error here, and that absence is the point: the type checker
    // raises nothing at all for this call. Zod's types permit `.partial()` on a
    // refined schema and only the runtime refuses it, which is precisely the gap
    // this file exists to cover. A directive here would itself be an error --
    // which is how it was found, once the tests started being type-checked.
    () => upstreamInput.partial(),
    /refinement/i,
  );
});

test('a PATCH may legitimately carry neither url nor image', () => {
  // The reason the refinement must not apply to PATCH: editing a server's
  // enabled flag says nothing about its source, which was fixed at creation.
  const patch = upstreamBase.partial().omit({ slug: true });
  const r = patch.safeParse({ enabled: false });
  assert.ok(r.success, 'disabling a server must parse');
});

test('a PATCH may change one field alone', () => {
  const patch = upstreamBase.partial().omit({ slug: true });
  for (const body of [
    { enabled: true },
    { name: 'Renamed' },
    { callTimeoutMs: 5000 },
    { credential: 'rotated-secret' },
  ]) {
    assert.ok(patch.safeParse(body).success, `${JSON.stringify(body)} must parse`);
  }
});

test('a PATCH cannot change the slug', () => {
  // The slug namespaces every tool name, so renaming it would rename tools an
  // agent has already learned. omit() is what enforces that.
  const patch = upstreamBase.partial().omit({ slug: true });
  const r = patch.safeParse({ slug: 'renamed' });
  // Unknown keys are stripped rather than rejected, so the assertion is that
  // the slug does not survive into the parsed output.
  assert.ok(r.success);
  assert.equal((r.data as Record<string, unknown>).slug, undefined);
});

test('POST requires exactly one of url or image', () => {
  const ok = { slug: 'srv', name: 'S' };
  assert.ok(upstreamInput.safeParse({ ...ok, url: 'http://a.svc:1/mcp' }).success, 'url alone');
  assert.ok(upstreamInput.safeParse({ ...ok, image: 'img:1' }).success, 'image alone');
  assert.ok(
    !upstreamInput.safeParse({ ...ok, url: 'http://a.svc:1/mcp', image: 'img:1' }).success,
    'both must be refused',
  );
  assert.ok(!upstreamInput.safeParse(ok).success, 'neither must be refused');
});

test('an environment variable name that would corrupt a helm --set key is refused', () => {
  // These become `--set-string env.KEY=value`, so a dot, comma or equals in the
  // key would change which value Helm thinks it is setting.
  const base = { slug: 'srv', name: 'S', image: 'img:1' };
  for (const bad of ['a.b', 'a=b', 'a,b', 'a b', '1abc', '']) {
    assert.ok(
      !upstreamInput.safeParse({ ...base, env: { [bad]: 'v' } }).success,
      `env key ${JSON.stringify(bad)} must be refused`,
    );
  }
  assert.ok(upstreamInput.safeParse({ ...base, env: { NODE_ENV: 'production' } }).success);
});
