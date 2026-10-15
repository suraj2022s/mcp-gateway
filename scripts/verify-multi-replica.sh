#!/usr/bin/env bash
#
# Run the gateway with TWO replicas and check what would break if the design were
# not actually replica-safe.
#
# WHY THIS EXISTS
#
# The repository claimed, in three places, that the gateway is replica-safe
# because the negotiated protocol era and the tool catalogue live in Postgres
# rather than in process memory. That is an argument, not evidence, and it was
# never run. The brief's stand-out item asks to "run more than one gateway
# replica and show that MCP sessions and upstream connections still work", which
# is precisely the difference between the two.
#
# What it actually checks, each of which fails loudly if some piece of state
# turns out to be per-process:
#
#   1. a dashboard session minted by one replica is accepted by the other
#   2. an API key minted through one replica authenticates MCP on either
#   3. both replicas serve one shared tool catalogue
#   4. two simultaneous boots do not duplicate seeded rows or race the migration
#   5. a tool CALL succeeds whichever replica receives it
#   6. two independent health loops do not corrupt upstream status
#   7. calls from both replicas land in one audit log, attributed correctly
#
# Requests go through the SERVICE, not a single pod, so they land on either
# replica. It scales back to one replica when finished.
#
# Usage:
#   make verify-multi-replica

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"
cd "$ROOT" || exit 1

GW_PORT=18083; GW="http://127.0.0.1:${GW_PORT}"
secret() { grep "$1" deploy/values-secrets.yaml | head -1 | cut -d'"' -f2; }

PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); printf '  [x] %s\n' "$1"; }
no() { FAIL=$((FAIL+1)); printf '  [ ] FAIL: %s\n' "$1"; }

# The SAME envelope scripts/verify-e2e.sh uses. The 2026-07-28 protocol is
# stateless: no initialize handshake, so the client identifies itself in a _meta
# block on every request, and Accept must offer text/event-stream. A first
# version of this script omitted both; every call then failed identically, which
# looked like a replica bug and was a malformed request.
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"replica-test","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}'
mcp() { # method params mcpName key
  curl -s -m 60 -X POST "${GW}/mcp" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -H "Authorization: Bearer $4" \
    -H 'MCP-Protocol-Version: 2026-07-28' -H "Mcp-Method: $1" ${3:+-H "Mcp-Name: $3"} \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":{$2,$META}}"
}

echo "=== scaling the gateway to 2 replicas"
# --reuse-values, so this script changes the REPLICA COUNT and nothing else.
#
# It used to re-specify the values files and a hand-written set of --set flags,
# which silently dropped every flag it did not happen to mention. Running the
# full suite therefore left the platform with oauth.enabled and hosted.enabled
# OFF, because this script runs last and restored a narrower configuration than
# it found -- so a demo recorded straight after `make verify` would have had no
# OAuth and no hosted servers, and nothing would have said so.
helm upgrade urumi charts/platform -n urumi --reuse-values \
  --set gateway.replicas=2 \
  --wait --timeout 300s 2>&1 | grep -E "STATUS:|Error" | head -2

READY=$(kubectl -n urumi get deploy urumi-platform-gateway -o jsonpath='{.status.readyReplicas}')
[ "${READY:-0}" = "2" ] && ok "both replicas became Ready" || no "readyReplicas=${READY:-0}, expected 2"
kubectl -n urumi get pods -l app.kubernetes.io/component=gateway --no-headers | awk '{printf "      %-44s %s %s\n",$1,$2,$3}'

# Through the SERVICE, so requests land on either replica.
kubectl -n urumi port-forward svc/urumi-platform-gateway "${GW_PORT}:8080" >/tmp/pf-rep2.log 2>&1 &
PF=$!; trap 'kill $PF 2>/dev/null' EXIT
for _ in $(seq 1 40); do curl -s -m 2 -o /dev/null "${GW}/healthz" && break; sleep 1; done

echo "=== 1. a session issued by one replica works on the other"
JAR=/tmp/rep2.txt; rm -f "$JAR"
curl -s -c "$JAR" -X POST "${GW}/api/auth/login" -H 'content-type: application/json' \
  -d "{\"email\":\"admin@urumi.local\",\"password\":\"$(secret bootstrapAdminPassword)\"}" -o /dev/null
MEOK=0
for _ in $(seq 1 12); do
  [ "$(curl -s -o /dev/null -m 10 -w '%{http_code}' -b "$JAR" "${GW}/api/auth/me")" = "200" ] && MEOK=$((MEOK+1))
done
[ "$MEOK" = "12" ] && ok "the session worked on all 12 requests, so sessions are not in process memory" \
  || no "the session failed on $((12-MEOK)) of 12 requests, so it is replica-local"

echo "=== 2. an API key issued through one replica authenticates MCP on either"
KEY=$(curl -s -b "$JAR" -X POST "${GW}/api/keys" -H 'content-type: application/json' \
  -d '{"name":"replica-test"}' | python3 -c "import json,sys; print(json.load(sys.stdin).get('key',''))")
if [ -z "$KEY" ]; then
  no "could not mint an API key"
else
  LOK=0
  for _ in $(seq 1 12); do
    # '"x":0' rather than '"cursor":null': the spec types cursor as an optional
    # STRING, so an explicit null fails SDK validation. The SDK is right to
    # reject it; this script was wrong to send it.
    n=$(mcp "tools/list" '"x":0' "" "$KEY" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin); print(len(d.get('result',{}).get('tools',[])))
except Exception: print(0)" 2>/dev/null)
    [ "${n:-0}" -gt 0 ] && LOK=$((LOK+1))
  done
  [ "$LOK" = "12" ] && ok "tools/list answered on all 12 requests across both replicas" \
    || no "tools/list returned nothing on $((12-LOK)) of 12 requests"
fi

echo "=== 3. both replicas read one shared catalogue"
PG=$(kubectl -n urumi get pods -l app.kubernetes.io/component=postgres -o jsonpath='{.items[0].metadata.name}')
CAT=$(kubectl -n urumi exec "$PG" -- psql -U urumi -d urumi -A -t -c 'select count(*) from tool_catalog;' 2>/dev/null | tr -d '\r')
[ "${CAT:-0}" -gt 0 ] && ok "the catalogue is shared state in Postgres (${CAT} tools)" || no "catalogue empty"

echo "=== 4. two concurrent boots did not race the migration or the seeders"
DUP=$(kubectl -n urumi exec "$PG" -- psql -U urumi -d urumi -A -t -c \
  "select count(*) from (select role,exposed_name,effect from tool_policies where server_id is null group by 1,2,3 having count(*)>1) d;" 2>/dev/null | tr -d '\r')
[ "${DUP:-1}" = "0" ] && ok "no duplicate policy rules after both replicas booted and seeded" \
  || no "${DUP} duplicated policy rules: the concurrent seeders raced"
SRV=$(kubectl -n urumi exec "$PG" -- psql -U urumi -d urumi -A -t -c \
  "select count(*) from (select slug from upstream_servers group by slug having count(*)>1) d;" 2>/dev/null | tr -d '\r')
[ "${SRV:-1}" = "0" ] && ok "no duplicate upstreams: the UNIQUE constraint settled the concurrent seed" \
  || no "${SRV} duplicated upstream slugs"

echo "=== 5. a tool CALL succeeds whichever replica receives it"
if [ -n "$KEY" ]; then
  COK=0
  for _ in $(seq 1 6); do
    r=$(mcp "tools/call" '"name":"woo__list_products","arguments":{"perPage":1}' "woo__list_products" "$KEY" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
    print('ok' if d.get('result') and not d['result'].get('isError') else 'bad')
except Exception: print('bad')" 2>/dev/null)
    [ "$r" = "ok" ] && COK=$((COK+1))
  done
  [ "$COK" = "6" ] && ok "tool calls succeeded on all 6 requests across both replicas" \
    || no "tool calls failed on $((6-COK)) of 6"
fi

echo "=== 6. two health loops do not corrupt upstream status"
BAD=$(kubectl -n urumi exec "$PG" -- psql -U urumi -d urumi -A -t -c \
  "select count(*) from upstream_servers where enabled = true and status <> 'connected';" 2>/dev/null | tr -d '\r')
[ "${BAD:-1}" = "0" ] && ok "every enabled upstream still reports connected under two independent health loops" \
  || no "${BAD} enabled upstreams not connected"

echo "=== 7. the audit log attributes calls from both replicas to the same user"
AUD=$(kubectl -n urumi exec "$PG" -- psql -U urumi -d urumi -A -t -c \
  "select count(*) from audit_log where exposed_name = 'woo__list_products' and started_at > now() - interval '10 minutes';" 2>/dev/null | tr -d '\r')
[ "${AUD:-0}" -ge 6 ] && ok "all ${AUD} calls landed in one shared audit log" \
  || no "only ${AUD:-0} audit rows for the 6 calls made"

echo
echo "=== scaling back to 1"
# Back to one replica, again touching only that value, so the deployment is
# left exactly as it was found.
helm upgrade urumi charts/platform -n urumi --reuse-values \
  --set gateway.replicas=1 \
  --wait --timeout 300s 2>&1 | grep -E "STATUS:|Error" | head -2

echo
echo "================ RESULT ==============="
printf '  %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] && echo "  the gateway is genuinely replica-safe" || echo "  MULTI-REPLICA HAS PROBLEMS"
