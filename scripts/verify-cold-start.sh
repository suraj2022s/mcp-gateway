#!/usr/bin/env bash
#
# Prove the gateway brings itself up correctly from an EMPTY database.
#
# WHY THIS EXISTS
#
# Every serious bug found late in this project was the same shape: something
# worked only because the development cluster had accumulated state by hand.
# The worst of them:
#
#   1. Nothing registered the upstream servers. The chart deployed the fx and
#      reference workloads, but a row in `upstream_servers` was only ever created
#      by POST /api/servers. A fresh install came up with every pod healthy and
#      an EMPTY dashboard, and verify-e2e.sh failed its "all upstreams report
#      Connected" assertion because there were none. The brief asks specifically
#      that an admin open the dashboard and see the WooCommerce server already
#      registered.
#
#   2. The read-only default for members was never applied on a fresh install.
#      It derived the write tools from the tool catalogue at boot, when the
#      catalogue is still empty, and its gate (`no policies exist`) could never
#      be true again afterwards because the hazardous-tool denials had inserted
#      rows. So a fresh install gave members NO write restriction while the
#      dashboard, the threat model and the traceability matrix all said they were
#      read-only by default.
#
#   3. The hazardous-tool denial inserted duplicates. It ran from two places
#      milliseconds apart, each read the existing rules, each saw its rule
#      absent, and each inserted. Read-then-write is not a uniqueness check when
#      two callers interleave.
#
# None of those could be caught by the existing suite, because the suite ran
# against a database where the right rows already happened to be present. The
# fix is this script: empty the tables the gateway is supposed to populate for
# itself, restart it, and assert the end state. Then do it a second time and
# assert nothing changed, which is what catches a seeder that is not idempotent.
#
# WHAT IT TOUCHES
#
# Only state the gateway recreates for itself: upstream_servers, tool_catalog and
# tool_policies. Users, API keys, sessions and the audit log are left alone, as
# is everything in the store namespace. An admin's own edits to a seeded server
# ARE discarded, which is the one reason not to run this against something you
# care about.
#
# Usage:
#   scripts/verify-cold-start.sh
#   GATEWAY_NS=urumi scripts/verify-cold-start.sh

set -uo pipefail

GATEWAY_NS="${GATEWAY_NS:-urumi}"
SETTLE="${SETTLE:-25}"

PASS=0
FAIL=0
ok()   { PASS=$((PASS+1)); printf '  \033[32mPASS\033[0m  %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  \033[31mFAIL\033[0m  %s\n        %s\n' "$1" "$2"; }
note() { printf '        %s\n' "$1"; }

command -v kubectl >/dev/null || { echo 'kubectl is required' >&2; exit 2; }

GW_DEPLOY="$(kubectl -n "$GATEWAY_NS" get deploy -l app.kubernetes.io/component=gateway \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)"
PG_POD="$(kubectl -n "$GATEWAY_NS" get pods -l app.kubernetes.io/component=postgres \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)"

if [[ -z "$GW_DEPLOY" || -z "$PG_POD" ]]; then
  echo "could not find the gateway deployment or the postgres pod in namespace ${GATEWAY_NS}" >&2
  exit 2
fi

# -A tuples-only so the value is usable without trimming a header.
psql() { kubectl -n "$GATEWAY_NS" exec "$PG_POD" -- psql -U urumi -d urumi -A -t -c "$1" 2>/dev/null | tr -d '\r'; }

restart_gateway() {
  kubectl -n "$GATEWAY_NS" rollout restart "deploy/$GW_DEPLOY" >/dev/null 2>&1
  kubectl -n "$GATEWAY_NS" rollout status "deploy/$GW_DEPLOY" --timeout=240s >/dev/null 2>&1
  # The upstream discovery that fills the catalogue runs after the port is
  # listening, and the member default waits on the catalogue, so the end state
  # is not observable the instant the rollout reports ready.
  sleep "$SETTLE"
}

# How many servers the chart told this deployment to register. The assertions
# below compare against this rather than a hardcoded 4, so the script keeps
# working when an upstream is disabled through values.
SEED_JSON="$(kubectl -n "$GATEWAY_NS" get deploy "$GW_DEPLOY" \
  -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="SEED_SERVERS")].value}' 2>/dev/null)"
EXPECTED="$(printf '%s' "$SEED_JSON" | python3 -c 'import json,sys
raw = sys.stdin.read().strip()
print(len(json.loads(raw)) if raw else 0)' 2>/dev/null || echo 0)"

echo "=== cold-start verification in namespace ${GATEWAY_NS}"
note "gateway deployment: ${GW_DEPLOY}"
note "SEED_SERVERS configures ${EXPECTED} upstream server(s)"

if [[ "$EXPECTED" -lt 1 ]]; then
  bad "SEED_SERVERS is configured" \
    "the gateway has no SEED_SERVERS, so a fresh install would come up with an empty dashboard"
  echo
  echo "  ${PASS} passed, ${FAIL} failed"
  exit 1
fi

echo
echo "=== emptying the tables the gateway must populate for itself"
psql "DELETE FROM tool_policies; DELETE FROM tool_catalog; DELETE FROM upstream_servers;" >/dev/null
BEFORE_SERVERS="$(psql 'SELECT count(*) FROM upstream_servers;')"
BEFORE_POLICIES="$(psql 'SELECT count(*) FROM tool_policies;')"
note "upstream_servers=${BEFORE_SERVERS}  tool_policies=${BEFORE_POLICIES}"
if [[ "$BEFORE_SERVERS" == "0" && "$BEFORE_POLICIES" == "0" ]]; then
  ok "the database is empty, which is the state a reviewer's first install starts in"
else
  bad "tables emptied" "upstream_servers=${BEFORE_SERVERS} tool_policies=${BEFORE_POLICIES}"
fi

echo
echo "=== first boot"
restart_gateway

# ---------------------------------------------------------------- bug 1
N_SERVERS="$(psql 'SELECT count(*) FROM upstream_servers;')"
if [[ "$N_SERVERS" == "$EXPECTED" ]]; then
  ok "the gateway registered all ${EXPECTED} upstream servers by itself"
else
  bad "upstreams self-registered" \
    "expected ${EXPECTED} rows in upstream_servers, found ${N_SERVERS:-0}"
fi

N_CONNECTED="$(psql "SELECT count(*) FROM upstream_servers WHERE status = 'connected';")"
if [[ "$N_CONNECTED" == "$EXPECTED" ]]; then
  ok "all ${EXPECTED} report connected, so the seeded URLs and credentials are right"
else
  bad "seeded upstreams connect" "${N_CONNECTED:-0} of ${EXPECTED} connected"
  note "$(psql "SELECT slug || '=' || status || coalesce(' (' || status_reason || ')', '') FROM upstream_servers ORDER BY slug;" | tr '\n' ' ')"
fi

N_TOOLS="$(psql 'SELECT count(*) FROM tool_catalog;')"
if [[ "${N_TOOLS:-0}" -gt 0 ]]; then
  ok "tool discovery populated the catalogue (${N_TOOLS} tools)"
else
  bad "catalogue populated" "tool_catalog is empty, so tools/list would return nothing"
fi

# A seeded credential must be stored encrypted, never in plaintext. The column
# holds ciphertext, so the test is that an entry configured WITH a credential has
# one at all: a seeder that silently dropped it would leave this null and the
# server would fail to connect, which the assertion above would also catch.
N_CRED_EXPECTED="$(printf '%s' "$SEED_JSON" | python3 -c 'import json,sys
raw = sys.stdin.read().strip()
print(sum(1 for e in json.loads(raw) if e.get("credentialFromEnv")) if raw else 0)' 2>/dev/null || echo 0)"
N_CRED="$(psql 'SELECT count(*) FROM upstream_servers WHERE credential_ciphertext IS NOT NULL;')"
if [[ "${N_CRED:-0}" == "$N_CRED_EXPECTED" ]]; then
  ok "the ${N_CRED_EXPECTED} credentialed upstream(s) got their secret from the env var, stored encrypted"
else
  bad "seeded credentials" "expected ${N_CRED_EXPECTED} rows with a credential, found ${N_CRED:-0}"
fi

# ---------------------------------------------------------------- bug 2
#
# The security-relevant one. Members must be denied write tools by default, and
# this is derived from the catalogue, so it can only be asserted after discovery.
WRITE_DENIALS="$(psql "SELECT count(*) FROM tool_policies
  WHERE role = 'member' AND effect = 'deny'
    AND (exposed_name LIKE '%create%' OR exposed_name LIKE '%update%'
         OR exposed_name LIKE '%delete%' OR exposed_name LIKE '%write%');")"
if [[ "${WRITE_DENIALS:-0}" -gt 0 ]]; then
  ok "members are denied write tools by default (${WRITE_DENIALS} rules), derived after discovery"
  note "$(psql "SELECT string_agg(exposed_name, ', ' ORDER BY exposed_name) FROM tool_policies WHERE role='member' AND effect='deny' AND (exposed_name LIKE '%create%' OR exposed_name LIKE '%update%');")"
else
  bad "member read-only default" \
    "no member write denials exist, so a fresh install leaves members able to call write tools"
fi

# ---------------------------------------------------------------- bug 3
DUPES="$(psql "SELECT count(*) FROM (
  SELECT role, exposed_name, effect FROM tool_policies
  WHERE server_id IS NULL
  GROUP BY 1,2,3 HAVING count(*) > 1) d;")"
if [[ "${DUPES:-1}" == "0" ]]; then
  ok "no duplicate policy rules, so the concurrent seeders did not race"
else
  bad "no duplicate policies" "${DUPES} rule(s) exist more than once"
fi

HAS_INDEX="$(psql "SELECT count(*) FROM pg_indexes WHERE indexname = 'tool_policies_global_uniq';")"
if [[ "${HAS_INDEX:-0}" == "1" ]]; then
  ok "the unique index exists, so duplicates are impossible rather than merely unlikely"
else
  bad "unique index present" \
    "tool_policies_global_uniq is missing; uniqueness would rest on read-then-write again"
fi

# ---------------------------------------------- idempotency: boot it again
#
# The published post-mortems of this bug class all land on the same test: run the
# seeder twice against a real database, and assert the second run adds nothing.
echo
echo "=== second boot, with the database already seeded"
S1="$(psql 'SELECT count(*) FROM upstream_servers;')"
P1="$(psql 'SELECT count(*) FROM tool_policies;')"
restart_gateway
S2="$(psql 'SELECT count(*) FROM upstream_servers;')"
P2="$(psql 'SELECT count(*) FROM tool_policies;')"

if [[ "$S1" == "$S2" ]]; then
  ok "re-booting added no duplicate servers (${S2})"
else
  bad "server seeding is idempotent" "upstream_servers went from ${S1} to ${S2} on a restart"
fi

if [[ "$P1" == "$P2" ]]; then
  ok "re-booting added no duplicate policies (${P2})"
else
  bad "policy seeding is idempotent" "tool_policies went from ${P1} to ${P2} on a restart"
fi

# An admin's decision must survive a restart. Disabling a seeded server and
# restarting must NOT re-enable it, because a seeder that reconciled toward the
# chart would silently undo an operator's change at the next rollout.
echo
echo "=== an admin's edit survives a restart"
FIRST_SLUG="$(psql 'SELECT slug FROM upstream_servers ORDER BY slug LIMIT 1;')"
psql "UPDATE upstream_servers SET enabled = false, status = 'disabled' WHERE slug = '${FIRST_SLUG}';" >/dev/null
restart_gateway
STILL_OFF="$(psql "SELECT enabled FROM upstream_servers WHERE slug = '${FIRST_SLUG}';")"
if [[ "$STILL_OFF" == "f" ]]; then
  ok "a disabled server stayed disabled across a restart (${FIRST_SLUG})"
else
  bad "admin edits survive seeding" \
    "${FIRST_SLUG} was re-enabled by the seeder, which would undo an operator's decision"
fi

# Leave the cluster as the rest of the suite expects it.
psql "UPDATE upstream_servers SET enabled = true, status = 'unknown' WHERE slug = '${FIRST_SLUG}';" >/dev/null
restart_gateway
RESTORED="$(psql "SELECT count(*) FROM upstream_servers WHERE status = 'connected';")"
note "restored ${FIRST_SLUG}; ${RESTORED} of ${EXPECTED} connected again"

echo
echo "================ RESULT ==============="
printf '  %d passed, %d failed\n' "$PASS" "$FAIL"
if [[ "$FAIL" -gt 0 ]]; then
  echo "  cold start is BROKEN: a reviewer's first install would not look like this one"
  exit 1
fi
echo "  a fresh install reaches the same state this cluster is in"
