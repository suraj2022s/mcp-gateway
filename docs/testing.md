# Testing

Five layers, each one justified by something that actually broke. Run them all:

```bash
make check-brief       # all 66 deliverables the brief names are present
make check-docs        # the traceability matrix still matches the suite
make lint              # charts render, and 186 manifest invariants hold
make test              # 183 unit tests across both services
make verify-cold-start # the gateway seeds itself from an EMPTY database
make verify            # 29 end-to-end assertions against the live cluster
```

`check-brief` is a completeness check, the others are correctness checks. It
proves a requirement is present and wired up; it does not prove it works. Both
kinds are needed, and the distinction matters: the two requirements that turned
out to be missing were both ones everyone *believed* were met.

| Layer | Checks | Needs a cluster | Catches |
| --- | --- | --- | --- |
| Documentation | traceability key vs. suite | no | a matrix that points at the wrong assertion |
| Manifests | 186 across 4 renders | no | a workload losing its probes, limits or non-root, under **production** values too |
| Unit | 85 | no | naming, policy, crypto, time windows, timeouts, seed parsing |
| Cold start | 11 | yes | anything that only works because this cluster accumulated state by hand |
| End to end | 29 | yes | the brief's definition of done, driven like a real client |

## The failure mode these are built around

Every serious bug found late in this project had the same shape: **it worked only
because the development cluster had been set up by hand, months of commits ago.**
The tests passed, the demo worked, and the one path nobody re-ran was the first
one a reviewer would take.

Three of them, in the order they were found:

1. **Nothing registered the upstream servers.** The chart deployed the fx and
   reference workloads, but a row in `upstream_servers` was only ever created by
   `POST /api/servers`. A fresh install came up with every pod healthy and an
   empty dashboard, and `make verify` failed its "all upstreams report Connected"
   assertion because there were none. The brief asks specifically that an admin
   open the dashboard and see the WooCommerce server already registered.

2. **The read-only default for members was never applied on a fresh install.** It
   derived the write tools from the tool catalogue at boot, when the catalogue is
   still empty, and its gate (*no policies exist*) could never be true again
   afterwards, because the hazardous-tool denials had already inserted rows. So a
   fresh install gave members **no write restriction at all**, while the
   dashboard, the threat model and the traceability matrix all said members were
   read-only by default.

3. **The hazardous-tool denial inserted duplicates.** It ran from two places
   milliseconds apart. Each read the existing rules, each saw its rule absent,
   and each inserted. Read-then-write is not a uniqueness check when two callers
   can interleave.

Number 2 is the one worth dwelling on. It was a **security control that the
documentation described and the code could not produce**, and the end-to-end
suite asserted it passing, because the rules happened to be in the development
database from back when the ordering worked.

This is a known shape rather than a novel one. Published post-mortems of seeding
bugs land on the same three rules, and all three are now encoded here:

- Test the seed **and a rerun** against a real database.
- Check the **actual** unique constraint, not a proxy for it.
- Run the whole flow from an **empty** database, because that is where
  "works on my machine" surfaces.

## Layer by layer

### 1. Documentation, `make check-docs`

`scripts/check-traceability.py` asserts that the assertion key in
[traceability.md](traceability.md) mirrors `scripts/verify-e2e.sh` row for row,
and that no reference points past the end of the key.

This exists because the key was regenerated once after two assertions were
inserted, without the references below it being moved, so everything from E12 up
pointed two assertions too low. Looking up "revoking a key takes effect at once"
sent the reader to the environment-dumping refusal. Nothing failed; the document
was simply, confidently wrong.

It is explicit about its limit: E15 and E17 are both valid numbers, so it catches
staleness and dangling references, never misattribution. After inserting an
assertion, re-read the rows whose numbers moved.

### 2. Manifests, part of `make lint`

`scripts/check-manifests.py` renders **both charts under both local and
production values** and asserts, per container:

- a readiness and a liveness probe, except on init containers and Jobs, where
  Kubernetes ignores them
- resource requests and limits, which a `ResourceQuota` also requires
- `runAsNonRoot`, with one recorded exception: the `wordpress` container, because
  the official image's entrypoint fixes ownership on its content volume before
  dropping to `www-data`
- no secret-shaped environment variable carrying a literal value instead of a
  `secretKeyRef`

and across the release: default-deny NetworkPolicies, persistent storage for the
store, no Ingress or NodePort reaching the MCP server, `SEED_SERVERS` registering
at least three upstreams including `woo`, and no API key or private key appearing
in any non-Secret manifest.

The production rows are the point. Those manifests are never applied locally, so
a regression in them is otherwise invisible. Writing this layer immediately found
one: the `wait-for-db` init container dropped all capabilities but never declared
`runAsNonRoot`, and relied on inheriting a uid that only one of its two parent
pods set.

It uses `helm template` and PyYAML rather than `helm-unittest` or
`chart-testing`, which would do the same job, so the repository stays runnable
with nothing installed beyond `helm` and `python3`.

### 3. Unit, `make test`

85 tests, no cluster, no network.

The ones worth knowing about:

- `naming.test.ts` — the collision scheme, including that display parsing splits
  on the **first** `__` and that the hash fallback is deterministic
- `seed-servers.test.ts` — `SEED_SERVERS` parsing: invalid JSON throws at boot
  rather than seeding nothing, a missing field names the field *and the index*,
  and a literal `credential` in an entry is dropped rather than carried through
- `upstream-deadline.test.ts` — no per-operation deadline may be tighter than the
  shared transport one, across five configurations
- `upstream-headers.test.ts` — the client's `Authorization` is stripped and never
  forwarded, the upstream's own credential is injected server-side, redirects are
  refused
- `security.test.ts` — key hashing, and that two malformed hashes do not compare
  equal
- `time.test.ts` (woo-mcp) — "today" in the store's timezone, not UTC

### 4. Cold start, `make verify-cold-start`

`scripts/verify-cold-start.sh` empties the three tables the gateway is supposed
to populate for itself, restarts it, and asserts the end state: every configured
upstream registered and connected, the catalogue populated, the credentialed
upstream's secret taken from its environment variable and stored encrypted,
members denied write tools, no duplicate rules, and the unique index present.

Then it boots a **second** time and asserts nothing changed, which is what
catches a seeder that is not idempotent. Finally it disables a server, restarts,
and asserts it stayed disabled, because a seeder that reconciled toward the chart
would silently undo an operator's decision at the next rollout.

It touches only state the gateway recreates: `upstream_servers`, `tool_catalog`
and `tool_policies`. Users, API keys, sessions and the audit log are untouched,
as is everything in the store namespace. An admin's own edits to a seeded server
are discarded, which is the one reason not to run it against something you care
about.

**This is the layer that would have caught all three bugs above.** It is the one
to run before recording a demo or handing the repository to anyone.

### 5a. The dashboard actually renders, `npm run verify:render`

`services/dashboard/verify-render.mjs`. Opens the dashboard in a real headless
Chromium, signs in, walks every link in the navigation, and fails on a
Content-Security-Policy violation, a page error, a failed request or an empty
`#root`.

It exists because nothing else here opens the page. The 29 end-to-end
assertions are HTTP statuses and JSON bodies, so a dashboard that returns 200
and renders a blank screen passes every one of them. That is not hypothetical:
the CSP added to the nginx config could have blocked the bundle, and the only
symptom would have been an empty `<div id="root">` that no curl-based check can
see.

The navigation is DISCOVERED rather than listed. The first version guessed the
labels and silently visited three views out of six, missing "API keys" and
"Audit log" -- which are the two with the most inline styles, and therefore the
two that matter most to `style-src`.

```bash
cd services/dashboard && npm run verify:render
```

It skips cleanly, rather than failing, when playwright-core or a browser binary
is absent; `npx playwright install chromium` provides the latter. Not in CI, for
the same reason as the two below it: a live cluster and a browser binary.

### 5. End to end, `make verify`

`scripts/verify-e2e.sh`, 29 assertions, every item in the brief's definition of
done. It drives the system the way a real client does: HTTP to the storefront,
the REST API for admin actions, and raw MCP over Streamable HTTP for tool calls.
Nothing reaches into the database to make an assertion pass.
[traceability.md](traceability.md) maps each requirement to the assertion that
proves it.

**Four of those assertions cost money**, and it is worth knowing which. The chat
agent checks make real multi-turn calls to a real model provider; the catalogue
is about 22 KB of tool schemas and it goes in every round, up to six of them, so
one pass through that section is a few tens of cents on Opus. Nothing once, and
not nothing when the suite is run a dozen times in an afternoon:

```bash
SKIP_AGENT=true make verify     # 25 assertions, no billable calls
make verify                     # all 29, including the agent
```

Iterate with the first and use the second when the answer about the agent is the
one you actually need. The failure mode this exists to prevent is specific: an
emptied balance surfaces as three failing agent assertions that read exactly like
a bug in the agent, and are a billing message wrapped in a 400.

Two details that cost time to get right, and would silently weaken the suite if
reverted:

- The chat assertions use a 180 second timeout, not the default 30. A model turn
  with tool rounds legitimately takes 25 seconds, and one slow round failing the
  check teaches people to ignore it.
- The "all upstreams Connected" assertion waits up to 120 seconds for the health
  loop to settle, because the suite deliberately kills an upstream pod later on,
  and a second run started soon after the first was otherwise asserting against a
  pod still coming back.

## The multi-store bonus

Its own failure modes, and how each is checked.

`test/stores.test.ts` covers the two pieces that fail silently. The keyed lock:
same store serialised, different stores parallel, a failed operation still
releasing the lock. And the secret derivation: stable across retries, distinct
per store and per purpose, and restricted to an alphabet safe in a `--set`
argument.

Everything else needed a real cluster and a deliberately hostile test, because
three of the four bugs found here only appear on a path a successful run never
takes:

| Test | What it exposed |
| --- | --- |
| Provision a brand new store | The bootstrap Job, as a `post-install` hook, deadlocked against woo-mcp's readiness probe. Invisible on any store that had ever been bootstrapped. |
| Kill the gateway mid-provision | Helm leaves the release in `pending-install`, which refuses every retry with "another operation is in progress" about a process that no longer exists. |
| Kill it, then let the retry run | The bootstrap script was not idempotent against a half-installed plugin directory left in the surviving volume: `wp plugin install` refused to overwrite it and the Job errored. |
| Delete a store | Tools, registration, namespace, volumes and release all gone, and the agent can no longer call it. |
| Reach across stores | A provisioned store's MCP pod is blocked from another store's database and WordPress. |

The second and third are the interesting ones. Neither is reachable by any amount
of normal use: you have to kill the process at the wrong moment on purpose. That
is now a documented step rather than an accident.

## Multiple replicas

`make verify-multi-replica` scales the gateway to two replicas and makes nine
assertions through the Service, so requests land on either pod. It exists because
this repository claimed replica-safety in three places as an argument from where
the state lives, and never once ran it.

What it checks is chosen so that any piece of accidentally per-process state
fails loudly: a session minted by one replica accepted by the other, an API key
minted through one authenticating MCP on either, one shared catalogue, two
simultaneous boots neither duplicating seeded rows nor racing the migration, a
tool call succeeding whichever replica receives it, two health loops not
corrupting upstream status, and both replicas' calls in one audit log.

Writing it found two bugs in the test and none in the gateway, which is worth
recording because both were instructive. The first sent `cursor: null` to
`tools/list`; the spec types that field as an optional string, so the SDK
correctly rejected it and twelve identical failures looked like a replica fault.
The second queried `audit_log.tool` for a prefixed name, when that column holds
the upstream's own name and `exposed_name` holds the prefixed one.

## What is not covered

- **No load or soak testing.** The timeout and rate-limit code paths are unit
  tested but never driven at volume.
- **Load and soak testing.** The timeout and rate-limit paths are unit tested but
  never driven at volume.
- **No chaos beyond one pod kill.** Killing Postgres, or partitioning the gateway
  from an upstream mid-call, is not exercised.
- **The production charts are rendered, never applied.** Layer 2 asserts their
  content; no VPS has run them.
- **Store provisioning has no automated assertion in the suite.** It is verified
  by the scripted walkthrough in the demo script and by the unit tests above; the
  end-to-end suite does not create a store, because doing so costs minutes and
  leaves a namespace behind on any failure.
- **Concurrent provisioning is tested at the lock, not in the cluster.** Two
  stores coming up at once is covered by a unit test of the keyed lock, not by
  actually provisioning two at the same time.
- **A cancelled tool call keeps running inside woo-mcp.** Known and documented in
  [STATUS.md](../STATUS.md), not asserted.
