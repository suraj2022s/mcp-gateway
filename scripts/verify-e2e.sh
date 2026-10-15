#!/usr/bin/env bash
#
# End-to-end verification against the LIVE cluster.
#
# Every assertion in the brief's definition of done, as one command. Prints a
# pass/fail table and exits non-zero if anything fails, so it is usable in CI
# and as a pre-flight check before each demo take.
#
# It deliberately drives the system the way a real client does: HTTP to the
# storefront, the REST API for admin actions, and raw MCP over Streamable HTTP
# for tool calls. Nothing reaches into the database to make an assertion pass.
#
# Usage:
#   scripts/verify-e2e.sh
#   KEEP_GOING=true scripts/verify-e2e.sh    # run every check even after a failure

set -uo pipefail

GATEWAY_NS="${GATEWAY_NS:-urumi}"
STORE_NS="${STORE_NS:-store-a}"
STORE_RELEASE="${STORE_RELEASE:-store-a}"
STORE_HOST="${STORE_HOST:-shop.localtest.me:8080}"
SECRETS="${SECRETS:-deploy/values-secrets.yaml}"
TRAEFIK="${TRAEFIK:-http://127.0.0.1:8080}"
GW_PORT="${GW_PORT:-18099}"
GW="http://127.0.0.1:${GW_PORT}"

PASS=0
FAIL=0
RESULTS=()

ok()   { PASS=$((PASS+1)); RESULTS+=("PASS  $1"); printf '  \033[32mPASS\033[0m  %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); RESULTS+=("FAIL  $1 -- $2"); printf '  \033[31mFAIL\033[0m  %s\n        %s\n' "$1" "$2"; }
note() { printf '        %s\n' "$1"; }

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing required tool: $1" >&2; exit 2; }; }
need kubectl; need curl; need python3

secret() { grep "$1" "$SECRETS" | head -1 | cut -d'"' -f2; }

# ----------------------------------------------------------------- plumbing

PF_PID=""
cleanup() { [[ -n "$PF_PID" ]] && kill "$PF_PID" 2>/dev/null; }
trap cleanup EXIT

echo "=== opening a port-forward to the gateway"
kubectl -n "$GATEWAY_NS" port-forward "deploy/$(kubectl -n "$GATEWAY_NS" get deploy -l app.kubernetes.io/component=gateway -o jsonpath='{.items[0].metadata.name}')" "${GW_PORT}:8080" >/tmp/verify-pf.log 2>&1 &
PF_PID=$!
for _ in $(seq 1 40); do curl -s -m 2 -o /dev/null "${GW}/healthz" && break; sleep 1; done

ADMIN_PW="$(secret bootstrapAdminPassword)"
JAR=/tmp/verify-cookies.txt
rm -f "$JAR"

api() { # method path [body]
  # API_TIMEOUT overrides the per-request limit. Most calls are admin actions
  # that answer in milliseconds, but a chat turn runs a real model with tool
  # rounds and legitimately takes tens of seconds, so it sets its own. A limit
  # tighter than the work is a test that fails for the wrong reason.
  local m="$1" p="$2" b="${3:-}" t="${API_TIMEOUT:-30}"
  if [[ -n "$b" ]]; then
    curl -s -m "$t" -b "$JAR" -X "$m" "${GW}${p}" -H 'content-type: application/json' -d "$b"
  else
    curl -s -m "$t" -b "$JAR" -X "$m" "${GW}${p}"
  fi
}

# Raw MCP over Streamable HTTP, 2026-07-28 envelope.
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"verify-e2e","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}'
mcp() { # method params mcpName key
  curl -s -m 60 -X POST "${GW}/mcp" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -H "Authorization: Bearer $4" \
    -H 'MCP-Protocol-Version: 2026-07-28' -H "Mcp-Method: $1" ${3:+-H "Mcp-Name: $3"} \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":{$2,$META}}"
}
# Pull the JSON out of either a plain body or an SSE frame.
unwrap() { python3 -c "
import sys
raw=sys.stdin.read()
for l in raw.splitlines():
    if l.startswith('data: '):
        print(l[6:]); break
else:
    print(raw)
"; }

echo "=== logging in as admin"
LOGIN="$(curl -s -m 20 -c "$JAR" -X POST "${GW}/api/auth/login" -H 'content-type: application/json' \
  -d "{\"email\":\"admin@urumi.local\",\"password\":\"${ADMIN_PW}\"}")"
if ! grep -q '"role":"admin"' <<<"$LOGIN"; then
  echo "could not log in as admin; aborting: ${LOGIN:0:200}" >&2
  exit 2
fi

echo
echo "================ STORE ================"

# 1. Storefront is public to a logged-out visitor.
HOME_HTML="$(curl -s -m 25 -H "Host: ${STORE_HOST}" "${TRAEFIK}/")"
HOME_CODE="$(curl -s -m 25 -o /dev/null -w '%{http_code}' -H "Host: ${STORE_HOST}" "${TRAEFIK}/")"
if [[ "$HOME_CODE" == "200" ]]; then
  if grep -qi 'coming soon' <<<"$HOME_HTML"; then
    bad "storefront is public" "it returned 200 but shows the Coming Soon splash, so visitors see no shop"
  else
    ok "storefront returns 200 to a logged-out visitor, with no Coming Soon splash"
  fi
else
  bad "storefront is public" "HTTP ${HOME_CODE} from ${TRAEFIK} with Host ${STORE_HOST}"
fi

# 2. Products are visible on the storefront without logging in.
if grep -qE 'woocommerce-loop-product|add_to_cart_button|product_type_simple' <<<"$HOME_HTML"; then
  ok "products are rendered on the storefront for a logged-out visitor"
else
  bad "products visible logged out" "no product markup in the front-page HTML"
fi

# 3. A Cash-on-Delivery order can be placed through the Store API.
CO="$(bash scripts/checkout-cod.sh --host "${STORE_HOST}" --base "${TRAEFIK}" 2>&1)"
NEW_ORDER="$(grep -oE 'order_id: +[0-9]+' <<<"$CO" | grep -oE '[0-9]+' | head -1)"
if [[ -n "$NEW_ORDER" ]]; then
  ok "Cash-on-Delivery checkout created order ${NEW_ORDER}"
else
  bad "COD checkout" "$(tail -3 <<<"$CO" | tr '\n' ' ')"
fi

echo
echo "============== GATEWAY ================"

# 4. Every registered upstream reports Connected.
# Wait for the health loop to settle before asserting, rather than racing it.
#
# This matters because the suite kills an upstream pod later on, to prove one
# dead server does not take the others down. A second run started soon after the
# first therefore begins while that pod is still coming back, and a single
# immediate read would report it unconnected and fail a check about something
# the product does correctly. The product's own recovery window is the bound:
# HEALTH_INTERVAL_MS is 30 s and UNHEALTHY_THRESHOLD is 3, so 120 s is past the
# worst case. A genuinely dead upstream still fails, just 120 s later.
SETTLE_DEADLINE=$((SECONDS + 120))
while :; do
  SERVERS="$(api GET /api/servers)"
  read -r TOTAL CONNECTED SLUGS <<<"$(python3 -c "
import sys,json
d=json.load(sys.stdin)
s=d['servers']
print(len(s), sum(1 for x in s if x['status']=='connected'), ','.join(x['slug'] for x in s))
" <<<"$SERVERS")"
  [[ "$TOTAL" == "$CONNECTED" ]] && break
  (( SECONDS >= SETTLE_DEADLINE )) && break
  printf '        waiting for upstreams to settle (%s of %s connected)\r' "$CONNECTED" "$TOTAL"
  sleep 5
done
if [[ "$TOTAL" -ge 3 && "$TOTAL" == "$CONNECTED" ]]; then
  ok "all ${TOTAL} upstreams report Connected (${SLUGS})"
elif [[ "$TOTAL" -lt 3 ]]; then
  bad "at least three upstreams" "only ${TOTAL} registered; the brief requires three"
else
  bad "all upstreams Connected" "${CONNECTED} of ${TOTAL} connected"
fi

# 5. Both protocol eras are in use, which proves negotiation rather than luck.
ERAS="$(python3 -c "
import sys,json
d=json.load(sys.stdin)
print(','.join(sorted({str(x['protocolEra']) for x in d['servers']})))
" <<<"$SERVERS")"
if [[ "$ERAS" == *modern* && "$ERAS" == *legacy* ]]; then
  ok "gateway negotiated BOTH protocol eras across upstreams (${ERAS})"
else
  bad "both protocol eras" "only saw: ${ERAS}"
fi

# 6. Tool-name collisions are resolved: two servers, same tool name.
COLLIDE="$(python3 -c "
import sys,json
d=json.load(sys.stdin)
names=[t['exposedName'] for s in d['servers'] for t in s['tools']]
echoes=sorted(n for n in names if n.endswith('__echo'))
print(len(echoes), ','.join(echoes))
" <<<"$SERVERS")"
read -r ECHO_COUNT ECHO_NAMES <<<"$COLLIDE"
if [[ "${ECHO_COUNT:-0}" -ge 2 ]]; then
  ok "identical upstream tool names coexist without collision (${ECHO_NAMES})"
else
  note "skipped: fewer than two servers expose a tool named 'echo'"
fi

# 7. An upstream credential is never returned by the API.
if grep -q '"credential"' <<<"$SERVERS" && ! grep -qF "$(secret fxApiToken)" <<<"$SERVERS"; then
  ok "upstream credentials are never returned by the API (write-only)"
else
  bad "credentials stay server-side" "the fx token appeared in an API response"
fi

echo
echo "========= EXTERNAL MCP CLIENT ========="

# Mint a fresh key for user B.
USERB_ID="$(api GET /api/members | python3 -c "
import sys,json
for m in json.load(sys.stdin).get('members',[]):
    if m['email']=='userb@urumi.local': print(m['id']); break
")"
if [[ -z "$USERB_ID" ]]; then
  api POST /api/members '{"email":"userb@urumi.local","password":"user-b-password-123","role":"member"}' >/dev/null
  USERB_ID="$(api GET /api/members | python3 -c "
import sys,json
for m in json.load(sys.stdin)['members']:
    if m['email']=='userb@urumi.local': print(m['id']); break
")"
fi
KEYJSON="$(api POST /api/keys "{\"name\":\"verify-e2e\",\"userId\":\"${USERB_ID}\"}")"
KEY_B="$(python3 -c "import sys,json;print(json.load(sys.stdin).get('key',''))" <<<"$KEYJSON")"
KEY_B_ID="$(python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))" <<<"$KEYJSON")"

# 8. A member sees tools from every enabled server through one endpoint.
LIST="$(mcp "tools/list" '"x":0' "" "$KEY_B" | unwrap)"
TOOLN="$(python3 -c "
import sys,json
d=json.load(sys.stdin)
r=d.get('result',{})
tools=r.get('tools',[])
print(len(tools), len({t['name'].split('__')[0] for t in tools}), r.get('cacheScope'))
" <<<"$LIST")"
read -r N_TOOLS N_SERVERS CACHE_SCOPE <<<"$TOOLN"
if [[ "${N_TOOLS:-0}" -gt 0 && "${N_SERVERS:-0}" -ge 3 ]]; then
  ok "user B sees ${N_TOOLS} tools spanning ${N_SERVERS} servers through one endpoint"
else
  bad "aggregated tool list" "got ${N_TOOLS:-0} tools from ${N_SERVERS:-0} servers"
fi

# 9. tools/list is spec-compliant for the 2026 revision.
if [[ "$CACHE_SCOPE" == "private" ]]; then
  ok "tools/list returns cacheScope private, so a shared cache cannot leak one member's list to another"
else
  bad "cacheScope private" "got '${CACHE_SCOPE}'"
fi

# 10. Today's orders, answered through the gateway, in the store's timezone.
ORD="$(mcp "tools/call" '"name":"woo__list_orders","arguments":{"period":"today"}' "woo__list_orders" "$KEY_B" | unwrap)"
ORDCHK="$(python3 -c "
import sys,json
d=json.load(sys.stdin)
r=d.get('result',{})
if r.get('isError'): print('ERR', (r.get('content') or [{}])[0].get('text','')[:160]); raise SystemExit
sc=r.get('structuredContent') or {}
tz=sc.get('store_timezone'); cnt=sc.get('count')
w=(sc.get('window') or {}).get('from_utc','')
print('OK', cnt, tz, w)
" <<<"$ORD")"
if [[ "$ORDCHK" == OK* ]]; then
  read -r _ CNT TZ FROM <<<"$ORDCHK"
  if [[ "${CNT:-0}" -ge 1 ]]; then
    ok "user B asked for today's orders and got ${CNT}, windowed in ${TZ} from ${FROM}"
  else
    bad "today's orders" "the tool worked but returned 0 orders, though one was just placed"
  fi
else
  bad "today's orders" "${ORDCHK}"
fi

# 11. A single prompt's worth of work spanning two different upstreams.
FX="$(mcp "tools/call" '"name":"fx__convert_currency","arguments":{"amount":1000,"from":"INR","to":"EUR"}' "fx__convert_currency" "$KEY_B" | unwrap)"
if python3 -c "
import sys,json
r=json.load(sys.stdin).get('result',{})
sys.exit(0 if (not r.get('isError') and (r.get('structuredContent') or {}).get('converted') is not None) else 1)
" <<<"$FX"; then
  ok "a second upstream answered in the same session, so one prompt can span two servers"
else
  bad "two-upstream path" "fx__convert_currency did not return a conversion"
fi

echo
echo "========== TEAM AND CONTROL ==========="

# A member must not be able to read upstream configuration.
#
# This was a real finding: /api/servers originally returned the full record to
# every authenticated caller, so a member could read every upstream URL, every
# credential hint, and the complete unfiltered catalogue including tools policy
# forbids them. It never let them CALL anything, but it is exactly the
# reconnaissance an attacker wants.
MEMBER_JAR=/tmp/verify-member.txt
rm -f "$MEMBER_JAR"
curl -s -m 20 -c "$MEMBER_JAR" -X POST "${GW}/api/auth/login" -H 'content-type: application/json' \
  -d '{"email":"userb@urumi.local","password":"user-b-password-123"}' >/dev/null
MEMBER_VIEW="$(curl -s -m 25 -b "$MEMBER_JAR" "${GW}/api/servers")"
LEAKS="$(python3 -c "
import sys, json
d = json.load(sys.stdin)
bad = []
for s in d.get('servers', []):
    for field in ('url', 'credential', 'statusReason', 'changed'):
        if field in s:
            bad.append(f\"{s['slug']}.{field}\")
print(','.join(bad))
" <<<"$MEMBER_VIEW")"
CLUSTER_DNS="$(grep -c 'svc.cluster.local' <<<"$MEMBER_VIEW" || true)"
if [[ -z "$LEAKS" && "$CLUSTER_DNS" == "0" ]]; then
  ok "a member cannot read upstream URLs, credential state or the unfiltered catalogue"
else
  bad "member sees only a reduced server view" "leaked fields: ${LEAKS:-none}; cluster DNS occurrences: ${CLUSTER_DNS}"
fi

# Hazardous tools are denied to EVERY role, admin included.
#
# The reference server has a tool that returns every environment variable and
# another that fetches arbitrary URLs. Exposing either to a model that also
# holds order data is the lethal-trifecta shape. A chart comment claimed these
# were denied by policy while nothing implemented it; this asserts the control
# rather than the comment.
HAZARD="$(mcp "tools/call" '"name":"everything-a__get-env","arguments":{}' "everything-a__get-env" "$KEY_B" | unwrap)"
if python3 -c "
import sys, json
r = json.load(sys.stdin).get('result', {})
txt = ((r.get('content') or [{}])[0].get('text') or '').lower()
sys.exit(0 if r.get('isError') and 'not permitted' in txt else 1)
" <<<"$HAZARD"; then
  ok "an environment-dumping tool is refused for every role, not merely hidden"
else
  bad "hazardous tools denied" "everything-a__get-env was not refused"
fi

# 12. A member cannot use a write tool, and is told why.
DENY="$(mcp "tools/call" '"name":"woo__create_product","arguments":{"name":"verify-should-fail","price":1}' "woo__create_product" "$KEY_B" | unwrap)"
if python3 -c "
import sys,json
r=json.load(sys.stdin).get('result',{})
txt=((r.get('content') or [{}])[0].get('text') or '').lower()
sys.exit(0 if r.get('isError') and 'not permitted' in txt else 1)
" <<<"$DENY"; then
  ok "a member is refused a write tool, on the CALL and not merely hidden from the list"
else
  bad "write tool denied for member" "the call was not refused"
fi

# 13. Revoking a key takes effect on the very next call.
api POST "/api/keys/${KEY_B_ID}/revoke" '{}' >/dev/null
REVOKED_CODE="$(curl -s -m 30 -o /dev/null -w '%{http_code}' -X POST "${GW}/mcp" \
  -H 'Content-Type: application/json' -H "Authorization: Bearer ${KEY_B}" \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/list' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{\"x\":0,$META}}")"
if [[ "$REVOKED_CODE" == "401" ]]; then
  ok "a revoked key is rejected with 401 on its very next call"
else
  bad "key revocation" "expected 401 after revoking, got ${REVOKED_CODE}"
fi

# Issue a fresh key for the remaining checks.
KEY_B="$(api POST /api/keys "{\"name\":\"verify-e2e-2\",\"userId\":\"${USERB_ID}\"}" | python3 -c "import sys,json;print(json.load(sys.stdin)['key'])")"

# 14. Disabling a server removes its tools from the aggregated list.
FX_ID="$(python3 -c "
import sys,json
for s in json.load(sys.stdin)['servers']:
    if s['slug']=='fx': print(s['id']); break
" <<<"$SERVERS")"
api PATCH "/api/servers/${FX_ID}" '{"enabled":false}' >/dev/null
sleep 2
AFTER="$(mcp "tools/list" '"x":0' "" "$KEY_B" | unwrap | python3 -c "
import sys,json
tools=json.load(sys.stdin).get('result',{}).get('tools',[])
print(sum(1 for t in tools if t['name'].startswith('fx__')))
")"
if [[ "${AFTER:-1}" == "0" ]]; then
  ok "disabling a server removed its tools from the aggregated list"
else
  bad "disable removes tools" "${AFTER} fx tools still listed"
fi

# 15. And a call to a disabled server's tool is refused, not merely hidden.
DIS="$(mcp "tools/call" '"name":"fx__list_rates","arguments":{}' "fx__list_rates" "$KEY_B" | unwrap)"
if python3 -c "
import sys,json
r=json.load(sys.stdin).get('result',{})
sys.exit(0 if r.get('isError') else 1)
" <<<"$DIS"; then
  ok "calling a disabled server's tool is refused, so a client with a stale list cannot reach it"
else
  bad "disabled tool rejected on call" "the call succeeded"
fi
api PATCH "/api/servers/${FX_ID}" '{"enabled":true}' >/dev/null

# 16. Killing one upstream pod leaves the others working.
VICTIM="$(kubectl -n "$GATEWAY_NS" get pod -l app.kubernetes.io/component=everything-a -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)"
if [[ -n "$VICTIM" ]]; then
  kubectl -n "$GATEWAY_NS" delete pod "$VICTIM" --wait=false >/dev/null 2>&1
  sleep 3
  STILL="$(mcp "tools/call" '"name":"woo__list_products","arguments":{"per_page":1}' "woo__list_products" "$KEY_B" | unwrap)"
  if python3 -c "
import sys,json
r=json.load(sys.stdin).get('result',{})
sys.exit(0 if not r.get('isError') else 1)
" <<<"$STILL"; then
    ok "with one upstream pod deleted, a tool call to a DIFFERENT server still succeeded"
  else
    bad "isolation of upstream failure" "a call to another server failed while one pod was down"
  fi
else
  note "skipped: no everything-a pod to kill"
fi

echo
echo "============= CHAT AGENT =============="

# The agent runs as the logged-in dashboard user by connecting to the gateway's
# own /mcp endpoint, so these checks exercise the same auth, policy and audit
# path as an external client. Skipped when no model key is configured, rather
# than failing: the rest of the system does not depend on it.
# SKIP_AGENT=true opts out of the three checks below, which are the only ones
# in this suite that cost money.
#
# Each agent check is a real multi-turn call to a real model provider. The
# catalogue is about 22 KB of tool schemas and it goes in every round, up to
# six of them, so one full run of this section is a few tens of cents on Opus.
# That is nothing once, and it is not nothing when the suite is run a dozen
# times in an afternoon of iterating -- which is exactly how an account gets
# emptied, with the first symptom being three failures that look like a bug in
# the agent and are actually a billing message.
#
# So: iterate with SKIP_AGENT=true, and run the full suite when the answer
# about the agent is the one you actually need.
if [[ "${SKIP_AGENT:-false}" == "true" ]]; then
  note "chat agent checks skipped: SKIP_AGENT=true, so no billable model calls were made"
elif ! grep -q 'llmApiKey: ""' "$SECRETS"; then
  # A model call with tool rounds takes tens of seconds, so this one does not
  # use the default 30 s limit.
  CHAT="$(API_TIMEOUT=180 api POST /api/chat '{"message":"How many orders came in today, and what is the total revenue?"}')"
  # The reply is carried through to the failure line. When the model provider
  # rate-limits or errors, the agent reports that IN the reply and sets
  # stoppedBecause=error; without the text, such a failure is indistinguishable
  # from the agent ignoring its tools, which are opposite problems.
  CHATCHK="$(python3 -c "
import sys, json
raw = sys.stdin.read()
if not raw.strip():
    print('ERR empty response: the request hit the curl timeout or the gateway closed it')
    raise SystemExit
try:
    d = json.loads(raw)
except Exception as e:
    print('ERR unparseable response:', str(e)[:80], raw[:120].replace(chr(10), ' ')); raise SystemExit
if 'reply' not in d:
    print('ERR', json.dumps(d)[:200]); raise SystemExit
tools = [i['tool'] for i in d.get('invocations', [])]
reply = ' '.join((d.get('reply') or '').split())[:240] or '(empty reply)'
print('OK', d.get('stoppedBecause'), (d.get('actingAs') or {}).get('email'), ','.join(tools) or 'none', reply)
" <<<"$CHAT")"
  if [[ "$CHATCHK" == OK* ]]; then
    read -r _ STOPPED ACTING TOOLS REPLY <<<"$CHATCHK"
    if [[ "$STOPPED" == "answered" && "$TOOLS" == *woo__list_orders* ]]; then
      ok "the chat agent answered by calling ${TOOLS}, acting as ${ACTING}"
    else
      bad "chat agent answers from tools" "stopped=${STOPPED} tools=${TOOLS} | ${REPLY}"
    fi
  else
    bad "chat agent" "${CHATCHK}"
  fi

  # The two-upstream requirement, driven by the model rather than hardcoded.
  CROSS="$(API_TIMEOUT=180 api POST /api/chat '{"message":"What was today'"'"'s order revenue converted to EUR?"}')"
  CROSSCHK="$(python3 -c "
import sys, json
raw = sys.stdin.read()
if not raw.strip():
    print('|empty response: the request hit the curl timeout or the gateway closed it')
    raise SystemExit
try:
    d = json.loads(raw)
except Exception as e:
    print('|unparseable response:', str(e)[:80]); raise SystemExit
slugs = ','.join(sorted({i['tool'].split('__')[0] for i in d.get('invocations', [])}))
why = ' '.join((d.get('reply') or '').split())[:240] or '(empty reply)'
print('%s|%s' % (slugs, why))
" <<<"$CROSS")"
  CROSSTOOLS="${CROSSCHK%%|*}"
  CROSSWHY="${CROSSCHK#*|}"
  if [[ "$CROSSTOOLS" == *woo* && "$CROSSTOOLS" == *fx* ]]; then
    ok "one prompt made the agent use two different upstreams (${CROSSTOOLS})"
  else
    bad "two-upstream prompt via the agent" "only used: ${CROSSTOOLS:-none} | ${CROSSWHY}"
  fi

  # The definition of done asks specifically for this: "Ask the agent to create a
  # product with a name and price. The product appears on the storefront." It is
  # the agent's only WRITE path, and it is checked end to end rather than by
  # trusting the tool's own reply: the product is looked for in public storefront
  # HTML, fetched with no cookie, which is the same thing a visitor would see.
  #
  # Run as the admin, because create_product is a write tool and the member role
  # is denied it. That denial is asserted separately against user B.
  PNAME="Verify Widget $(date +%s)"
  PMADE="$(API_TIMEOUT=180 api POST /api/chat "$(python3 -c "
import json, sys
print(json.dumps({'message': 'Create a product named \"%s\" priced at 249. Then confirm it was created.' % sys.argv[1]}))
" "$PNAME")")"
  PTOOLS="$(python3 -c "
import sys, json
raw = sys.stdin.read()
try:
    d = json.loads(raw)
except Exception:
    print('|could not parse the chat response'); raise SystemExit
tools = ','.join(i['tool'] for i in d.get('invocations', [])) or 'none'
why = ' '.join((d.get('reply') or '').split())[:200] or '(empty reply)'
print('%s|%s' % (tools, why))
" <<<"$PMADE")"
  PTOOLS_USED="${PTOOLS%%|*}"
  PWHY="${PTOOLS#*|}"

  if [[ "$PTOOLS_USED" == *woo__create_product* ]]; then
    # WooCommerce's product search is a public page, so this proves the product
    # is really published rather than merely created.
    PQ="$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote_plus(sys.argv[1]))" "$PNAME")"
    FOUND=""
    # -L matters: WordPress answers a product search that matches exactly one
    # item with a 302 to that product's permalink, so without following the
    # redirect the body is empty and the check fails on a product that is
    # actually live. Following it works for both cases, a redirect to the single
    # product and a listing page with several matches.
    for _ in 1 2 3 4 5 6; do
      SHTML="$(curl -sL -m 25 -H "Host: ${STORE_HOST}" "${TRAEFIK}/?s=${PQ}&post_type=product")"
      if grep -qF "$PNAME" <<<"$SHTML"; then FOUND=yes; break; fi
      sleep 2
    done
    if [[ -n "$FOUND" ]]; then
      ok "the agent created a product and it is live on the storefront (${PNAME})"
    else
      bad "agent-created product on the storefront" \
        "the agent called woo__create_product but '${PNAME}' is not in public storefront search HTML"
    fi
  else
    bad "agent creates a product" "tools used: ${PTOOLS_USED} | ${PWHY}"
  fi

  # Its calls must be attributable, which is the whole point of the agent
  # connecting as the user rather than as itself.
  CHAT_AUDIT="$(api GET '/api/audit?limit=200' | python3 -c "
import sys, json
e = json.load(sys.stdin).get('entries', [])
c = [x for x in e if x.get('actor') == 'chat']
print(len(c), (c[0].get('user_email') if c else 'none'))
")"
  read -r N_CHAT CHAT_WHO <<<"$CHAT_AUDIT"
  if [[ "${N_CHAT:-0}" -ge 2 && "$CHAT_WHO" == *@* ]]; then
    ok "the agent's ${N_CHAT} calls are in the audit log as actor 'chat', attributed to ${CHAT_WHO}"
  else
    bad "chat calls audited" "found ${N_CHAT:-0} chat entries (user ${CHAT_WHO})"
  fi
else
  note "chat agent checks skipped: secrets.llmApiKey is empty"
fi

echo
echo "============== DASHBOARD =============="

# The dashboard is served by its own pod, while /api and /mcp on the same host
# must reach the gateway. That split is what lets a member paste ONE URL into a
# client, so it is worth asserting rather than assuming.
APP_HOST="${APP_HOST:-app.localtest.me:8080}"
DASH_CODE="$(curl -s -m 20 -o /tmp/verify-dash.html -w '%{http_code}' -H "Host: ${APP_HOST}" "${TRAEFIK}/")"
if [[ "$DASH_CODE" == "200" ]] && grep -q 'id="root"' /tmp/verify-dash.html; then
  ok "the dashboard is served at the platform host"
else
  bad "dashboard served" "HTTP ${DASH_CODE} from ${TRAEFIK} with Host ${APP_HOST}"
fi

API_VIA_INGRESS="$(curl -s -m 20 -o /dev/null -w '%{http_code}' -H "Host: ${APP_HOST}" "${TRAEFIK}/api/auth/me")"
MCP_VIA_INGRESS="$(curl -s -m 20 -o /dev/null -w '%{http_code}' -X POST -H "Host: ${APP_HOST}" \
  -H 'content-type: application/json' -d '{}' "${TRAEFIK}/mcp")"
if [[ "$API_VIA_INGRESS" == "401" && "$MCP_VIA_INGRESS" == "401" ]]; then
  ok "/api and /mcp on the same host reach the gateway and refuse anonymous callers (401, 401)"
else
  bad "ingress path routing" "/api gave ${API_VIA_INGRESS}, /mcp gave ${MCP_VIA_INGRESS}; both should be 401"
fi

echo
echo "============== ISOLATION =============="

# 17. The store's MCP server is unreachable from an unrelated namespace.
# `kubectl run --rm` prints its own "pod deleted" line on stdout, so the HTTP
# code is extracted rather than taking the whole output.
PROBE_RAW="$(kubectl run "verify-probe-$RANDOM" --rm -i --restart=Never --image=curlimages/curl:8.11.1 \
  -n default --command --timeout=90s -- \
  curl -s -m 6 -o /dev/null -w '%{http_code}' \
  "http://${STORE_RELEASE}-store-woo-mcp.${STORE_NS}.svc.cluster.local:3000/healthz" 2>/dev/null)"
PROBE="$(grep -oE '^[0-9]{3}' <<<"$PROBE_RAW" | head -1)"
if [[ "$PROBE" != "200" ]]; then
  # 000 is curl's code for "could not connect", which is what a NetworkPolicy
  # drop looks like from the client side.
  ok "the store's MCP server is NOT reachable from an unrelated namespace (curl code '${PROBE:-000}')"
else
  bad "MCP server internal-only" "a pod in 'default' reached it, so NetworkPolicy is not holding"
fi

# 18. It has no Ingress and no NodePort at all.
EXPOSED="$(kubectl -n "$STORE_NS" get ingress -o json 2>/dev/null | python3 -c "
import sys,json
d=json.load(sys.stdin)
hits=[]
for i in d.get('items',[]):
    for r in i['spec'].get('rules',[]):
        for p in (r.get('http') or {}).get('paths',[]):
            if 'mcp' in (p.get('backend',{}).get('service',{}).get('name') or ''): hits.append(i['metadata']['name'])
print(len(hits))
")"
NODEPORTS="$(kubectl -n "$STORE_NS" get svc -o jsonpath='{.items[*].spec.type}' 2>/dev/null | tr ' ' '\n' | grep -c NodePort || true)"
if [[ "${EXPOSED:-0}" == "0" && "${NODEPORTS:-0}" == "0" ]]; then
  ok "the store's MCP server has no Ingress and no NodePort"
else
  bad "no external exposure" "ingress hits=${EXPOSED} nodeports=${NODEPORTS}"
fi

echo
echo "============== AUDIT LOG =============="

# 19. Every call above is attributed to the user who made it.
AUDIT="$(api GET '/api/audit?limit=200')"
AUDCHK="$(python3 -c "
import sys,json
d=json.load(sys.stdin)
e=d.get('entries',[])
b=[x for x in e if (x.get('user_email') or '')=='userb@urumi.local']
outcomes=sorted({x['outcome'] for x in b})
tools=sorted({x['tool'] for x in b})
print(len(e), len(b), ','.join(outcomes), '|', ','.join(tools[:6]))
" <<<"$AUDIT")"
read -r A_TOTAL A_USERB A_OUTCOMES _ _ <<<"$AUDCHK"
if [[ "${A_USERB:-0}" -ge 3 ]]; then
  ok "the audit log holds ${A_TOTAL} entries, ${A_USERB} attributed to user B (outcomes: ${A_OUTCOMES})"
else
  bad "audit attribution" "only ${A_USERB:-0} entries attributed to user B"
fi

# 20. Denials are recorded, not just successes.
if [[ "$A_OUTCOMES" == *denied* ]]; then
  ok "refused calls are recorded as 'denied', so an attempt is auditable, not just a success"
else
  bad "denials audited" "no 'denied' outcome found for user B (saw: ${A_OUTCOMES})"
fi

# 21. The audit log stores an argument digest, not raw arguments.
if ! grep -q 'verify-should-fail' <<<"$AUDIT"; then
  ok "the audit log stores an argument digest, not raw arguments, so it is not a second copy of customer data"
else
  bad "arguments not stored verbatim" "raw argument text was found in the audit log"
fi

echo
echo "================ RESULT ==============="
printf '  %d passed, %d failed\n' "$PASS" "$FAIL"
if [[ "$FAIL" -gt 0 ]]; then
  echo
  echo "  failures:"
  printf '    %s\n' "${RESULTS[@]}" | grep '^    FAIL' || true
  exit 1
fi
echo "  all checks passed"
