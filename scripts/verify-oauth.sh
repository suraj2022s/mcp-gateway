#!/usr/bin/env bash
#
# Drive the whole OAuth flow and check it against the MCP authorization
# specification's normative requirements.
#
# Run against the INGRESS, not a port-forward, because the issuer and the
# canonical resource URI are the host clients actually use, and an audience
# mismatch is the failure this is most likely to catch.
#
# Needs the platform deployed with oauth.enabled=true and oauth.publicUrl set:
#
#   helm upgrade urumi charts/platform -n urumi #     -f deploy/values-platform-local.yaml -f deploy/values-secrets.yaml #     --set host=app.localtest.me --set oauth.enabled=true #     --set oauth.publicUrl=http://app.localtest.me:8080
#
# 28 assertions, and the negative ones are the point: plain PKCE refused, a
# foreign resource refused, an unregistered redirect_uri answered with 400 rather
# than redirected to, a wrong code_verifier refused, a replayed code refused, a
# rotated refresh token dead, a revoked token failing on the next call.
#
# Usage:
#   make verify-oauth

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.local/bin:$PATH"
cd "$ROOT" || exit 1

PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); printf '  [x] %s\n' "$1"; }
no() { FAIL=$((FAIL+1)); printf '  [ ] FAIL: %s\n' "$1"; }

echo "=== build + deploy with oauth on"
docker build -f services/gateway/Dockerfile -t urumi/gateway:dev . 2>&1 | tail -1
k3d image import urumi/gateway:dev -c urumi 2>&1 | tail -1
helm upgrade urumi charts/platform -n urumi -f deploy/values-platform-local.yaml -f deploy/values-secrets.yaml \
  --set host=app.localtest.me --set stores.enabled=true --set hosted.enabled=true \
  --set oauth.enabled=true --set oauth.publicUrl=http://app.localtest.me:8080 \
  --wait --timeout 300s 2>&1 | grep -E "STATUS:|Error" | head -2
kubectl -n urumi rollout status deploy/urumi-platform-gateway --timeout=240s 2>&1 | tail -1

# Through the ingress, because the issuer must match the host clients use.
H="Host: app.localtest.me"
B="http://127.0.0.1:8080"

# WAIT FOR THE NEW CONFIG TO BE THE ONE ANSWERING.
#
# `helm --wait` and `rollout status` both report success as soon as the new pod
# is Ready, and neither says anything about the OLD one. A terminating pod stays
# in the Service's endpoints for the whole of its preStop drain -- which this
# chart sets deliberately, to avoid dropping requests during a rolling update --
# so for a few seconds after "successfully rolled out" the ingress will still
# round-robin some requests to a pod running the PREVIOUS configuration.
#
# If that previous configuration had oauth off, every discovery assertion below
# fails with a 404 that looks exactly like a missing route, and the failure count
# varies between runs because it depends on which pod answered. That is how this
# was found: a suite that had passed 28/28 reported 16 failures, then 17, with no
# code change in between.
#
# So poll the endpoint through the ingress until it actually serves the new
# config, rather than trusting the rollout to mean what it appears to mean.
# WAIT FOR THE OLD POD TO LEAVE THE SERVICE'S ENDPOINTS.
#
# `rollout status` reports success when the NEW pod is Ready and says nothing
# about the old one. The old pod is still in the EndpointSlice while it drains,
# so for a few seconds after "successfully rolled out" the ingress still sends a
# share of requests to a pod running the PREVIOUS image.
#
# The discovery poll below cannot catch this. It proves oauth is ENABLED, and an
# old pod that already had oauth enabled answers it perfectly well, so a CODE
# change walks straight past it. Observed directly: this suite reported 26 of 28
# immediately after a rebuild and 28 of 28 a minute later, with nothing changed.
#
# COUNTING PODS IS THE WRONG CHECK, which the first attempt at this got wrong. A
# terminating pod keeps its pod object for the whole termination grace period,
# so waiting for it to disappear wastes the entire grace period and tells you
# nothing about routing. What matters is whether it is still in the ENDPOINTS,
# which the EndpointSlice says directly via each endpoint's terminating
# condition.
printf '    waiting for draining endpoints to clear'
for _ in $(seq 1 30); do
  DRAINING="$(kubectl -n urumi get endpointslices       -l kubernetes.io/service-name=urumi-platform-gateway       -o jsonpath='{range .items[*].endpoints[*]}{.conditions.terminating}{"
"}{end}' 2>/dev/null       | grep -c true)"
  if [[ "${DRAINING:-0}" == "0" ]]; then
    printf ' ok
'
    break
  fi
  printf '.'
  sleep 2
done

printf '    waiting for oauth discovery to answer through the ingress'
for _ in $(seq 1 40); do
  if [[ "$(curl -s -o /dev/null -w '%{http_code}' -m 5 -H "$H"             "$B/.well-known/oauth-authorization-server" 2>/dev/null)" == "200" ]]; then
    printf ' ok
'
    break
  fi
  printf '.'
  sleep 2
done
secret() { grep "$1" deploy/values-secrets.yaml | head -1 | cut -d'"' -f2; }

echo
echo "=== 1. an unauthenticated /mcp returns 401 with a discoverable challenge"
HDR=$(curl -s -D - -o /dev/null -m 20 -X POST "$B/mcp" -H "$H" -H 'content-type: application/json' -d '{}' 2>/dev/null)
echo "$HDR" | grep -i "^www-authenticate" | sed 's/^/      /'
echo "$HDR" | grep -qi "resource_metadata=" && ok "WWW-Authenticate carries resource_metadata (RFC 9728, the only discovery path)" \
  || no "no resource_metadata, so a client cannot discover the authorization server"
echo "$HDR" | grep -qi 'scope="' && ok "it carries a scope hint, as the spec SHOULDs" || no "no scope hint"

echo
echo "=== 2. Protected Resource Metadata (a MUST for an MCP server)"
curl -s -m 20 "$B/.well-known/oauth-protected-resource" -H "$H" -o /tmp/prm.json \
  -w "      http=%{http_code}\n"
python3 -c "
import json
d=json.load(open('/tmp/prm.json'))
print('      resource:', d.get('resource'))
print('      authorization_servers:', d.get('authorization_servers'))
print('      scopes_supported:', d.get('scopes_supported'))
assert d.get('resource','').endswith('/mcp'), 'resource must be the canonical server URI'
assert d.get('authorization_servers'), 'must name an authorization server'
assert 'offline_access' not in (d.get('scopes_supported') or []), 'spec: SHOULD NOT advertise offline_access'
" && ok "PRM is well-formed, names an AS, and omits offline_access as the spec asks" || no "PRM is wrong"

echo
echo "=== 3. Authorization Server Metadata, at both discovery paths"
for path in /.well-known/oauth-authorization-server /.well-known/openid-configuration; do
  c=$(curl -s -o /tmp/asm.json -m 20 -w '%{http_code}' "$B$path" -H "$H")
  [ "$c" = "200" ] && ok "served at $path" || no "$path returned $c"
done
python3 -c "
import json
d=json.load(open('/tmp/asm.json'))
assert d['code_challenge_methods_supported']==['S256'], 'OAuth 2.1 forbids plain PKCE'
assert 'implicit' not in d['grant_types_supported'], 'OAuth 2.1 removes the implicit grant'
assert 'client_credentials' not in d['grant_types_supported'], 'no machine-to-machine tokens'
assert d['authorization_response_iss_parameter_supported'] is True
print('      grant_types:', d['grant_types_supported'])
print('      pkce:', d['code_challenge_methods_supported'])
" && ok "S256 only, no implicit, no client_credentials, iss advertised" || no "ASM is wrong"

echo
echo "=== 4. dynamic client registration (deprecated, kept for compatibility)"
curl -s -m 20 -X POST "$B/oauth/register" -H "$H" -H 'content-type: application/json' \
  -d '{"redirect_uris":["http://127.0.0.1:41234/callback"],"client_name":"Spec test client"}' -o /tmp/reg.json \
  -w "      http=%{http_code}\n"
CLIENT=$(python3 -c "import json; print(json.load(open('/tmp/reg.json')).get('client_id',''))")
[ -n "$CLIENT" ] && ok "registered, client_id=${CLIENT:0:18}..." || no "registration failed"

echo "=== a non-loopback http redirect_uri is refused"
c=$(curl -s -o /tmp/bad.json -m 20 -w '%{http_code}' -X POST "$B/oauth/register" -H "$H" \
  -H 'content-type: application/json' -d '{"redirect_uris":["http://evil.example.com/cb"]}')
[ "$c" = "400" ] && ok "http on a non-loopback host is refused ($c)" || no "accepted a non-loopback http redirect ($c)"

echo "=== a client secret is refused: public clients only"
c=$(curl -s -o /dev/null -m 20 -w '%{http_code}' -X POST "$B/oauth/register" -H "$H" \
  -H 'content-type: application/json' \
  -d '{"redirect_uris":["http://127.0.0.1:1/cb"],"token_endpoint_auth_method":"client_secret_basic"}')
[ "$c" = "400" ] && ok "a confidential client is refused ($c)" || no "accepted a confidential client ($c)"

echo
echo "=== 5. PKCE and the authorization request"
VERIFIER=$(python3 -c "import secrets,base64; print(base64.urlsafe_b64encode(secrets.token_bytes(48)).decode().rstrip('='))")
CHALLENGE=$(python3 -c "
import hashlib,base64,sys
v=sys.argv[1].encode()
print(base64.urlsafe_b64encode(hashlib.sha256(v).digest()).decode().rstrip('='))
" "$VERIFIER")
RES="http://app.localtest.me:8080/mcp"
Q="response_type=code&client_id=${CLIENT}&redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Fcallback&code_challenge=${CHALLENGE}&code_challenge_method=S256&resource=$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=''))" "$RES")&scope=mcp%3Aread%20mcp%3Awrite&state=xyz789"

echo "=== plain PKCE is refused"
LOC=$(curl -s -o /dev/null -D - -m 20 "$B/oauth/authorize?${Q/code_challenge_method=S256/code_challenge_method=plain}" -H "$H" 2>/dev/null | grep -i '^location' | head -1)
echo "$LOC" | grep -q "error=invalid_request" && ok "code_challenge_method=plain is refused, as OAuth 2.1 requires" || no "plain PKCE was accepted: $LOC"

echo "=== a wrong resource is refused (RFC 8707 audience)"
WRONGQ="${Q/$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=''))" "$RES")/$(python3 -c "import urllib.parse;print(urllib.parse.quote('https://someone-else.example.com/mcp',safe=''))")}"
LOC=$(curl -s -o /dev/null -D - -m 20 "$B/oauth/authorize?$WRONGQ" -H "$H" 2>/dev/null | grep -i '^location' | head -1)
echo "$LOC" | grep -q "error=invalid_target" && ok "a token for another resource is refused at authorize time" || no "accepted a foreign resource: $LOC"

echo "=== an unregistered redirect_uri is refused and NOT redirected to"
c=$(curl -s -o /tmp/or.json -m 20 -w '%{http_code}' "$B/oauth/authorize?${Q/127.0.0.1%3A41234/evil.example.com}" -H "$H")
[ "$c" = "400" ] && ok "an unregistered redirect_uri gets a 400, never a redirect (no open redirection)" || no "unregistered redirect_uri returned $c"

echo
echo "=== 6. consent requires a login, then issues a code"
JAR=/tmp/oauth-cookies.txt; rm -f "$JAR"
curl -s -o /dev/null -D - -m 20 "$B/oauth/authorize?$Q" -H "$H" 2>/dev/null | grep -i '^location' | grep -q "login=1" \
  && ok "an unauthenticated authorize request is sent to the dashboard login" || no "did not redirect to login"

curl -s -c "$JAR" -m 20 -X POST "$B/api/auth/login" -H "$H" -H 'content-type: application/json' \
  -d "{\"email\":\"admin@urumi.local\",\"password\":\"$(secret bootstrapAdminPassword)\"}" -o /dev/null
PAGE=$(curl -s -b "$JAR" -m 20 "$B/oauth/authorize?$Q" -H "$H")
echo "$PAGE" | grep -q "Authorize an MCP client" && ok "the consent page renders for a signed-in user" || no "no consent page"
echo "$PAGE" | grep -q "mcp:write" && ok "it names the scopes being granted" || no "scopes not shown"
echo "$PAGE" | grep -q "Spec test client" && ok "it names the client" || no "client not named"

LOC=$(curl -s -b "$JAR" -o /dev/null -D - -m 20 -X POST "$B/oauth/authorize" -H "$H" \
  -H 'content-type: application/x-www-form-urlencoded' --data "$Q" 2>/dev/null | grep -i '^location' | head -1)
CODE=$(echo "$LOC" | sed -n 's/.*[?&]code=\([^&]*\).*/\1/p' | tr -d '\r')
ISS=$(echo "$LOC" | sed -n 's/.*[?&]iss=\([^&]*\).*/\1/p' | tr -d '\r')
STATE=$(echo "$LOC" | sed -n 's/.*[?&]state=\([^&]*\).*/\1/p' | tr -d '\r')
[ -n "$CODE" ] && ok "approving issued an authorization code" || no "no code in: $LOC"
[ -n "$ISS" ] && ok "the response carries iss (RFC 9207), which we advertise" || no "no iss parameter"
[ "$STATE" = "xyz789" ] && ok "state is echoed back unchanged" || no "state was lost or altered"

echo
echo "=== 7. the token exchange"
# A SECOND code for the negative test, because a wrong verifier deliberately
# burns the code it was presented with: the gateway treats a mismatch as evidence
# the code leaked and destroys it. Reusing one code for both tests would have the
# negative case consume the positive case's code.
LOC2=$(curl -s -b "$JAR" -o /dev/null -D - -m 20 -X POST "$B/oauth/authorize" -H "$H"   -H 'content-type: application/x-www-form-urlencoded' --data "$Q" 2>/dev/null | grep -i '^location' | head -1)
CODE2=$(echo "$LOC2" | sed -n 's/.*[?&]code=\([^&]*\).*//p' | tr -d '
')

echo "=== a wrong code_verifier is refused (on a throwaway code)"
c=$(curl -s -o /tmp/badv.json -m 20 -w '%{http_code}' -X POST "$B/oauth/token" -H "$H" \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data "grant_type=authorization_code&code=${CODE2}&redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Fcallback&client_id=${CLIENT}&code_verifier=$(python3 -c "print('x'*48)")")
[ "$c" = "400" ] && ok "a wrong code_verifier is refused ($c), so an intercepted code is useless" || no "wrong verifier returned $c"

echo "=== the correct verifier gets a token"
curl -s -m 20 -X POST "$B/oauth/token" -H "$H" -H 'content-type: application/x-www-form-urlencoded' \
  --data "grant_type=authorization_code&code=${CODE}&redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Fcallback&client_id=${CLIENT}&code_verifier=${VERIFIER}&resource=$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=''))" "$RES")" \
  -o /tmp/tok.json -w "      http=%{http_code}\n"
TOKEN=$(python3 -c "import json; print(json.load(open('/tmp/tok.json')).get('access_token',''))")
REFRESH=$(python3 -c "import json; print(json.load(open('/tmp/tok.json')).get('refresh_token',''))")
SCOPE=$(python3 -c "import json; print(json.load(open('/tmp/tok.json')).get('scope',''))")
[ -n "$TOKEN" ] && ok "got an access token, scope=\"$SCOPE\"" || no "no token: $(head -c 200 /tmp/tok.json)"

echo "=== the code cannot be used twice"
c=$(curl -s -o /dev/null -m 20 -w '%{http_code}' -X POST "$B/oauth/token" -H "$H" \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data "grant_type=authorization_code&code=${CODE}&redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Fcallback&client_id=${CLIENT}&code_verifier=${VERIFIER}")
[ "$c" = "400" ] && ok "replaying the code is refused ($c): single use is enforced in one UPDATE" || no "code replay returned $c"

echo
echo "=== 8. the token actually works on /mcp"
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"oauth-test","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}'
N=$(curl -s -m 40 -X POST "$B/mcp" -H "$H" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' -H "Authorization: Bearer $TOKEN" \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/list' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{\"x\":0,$META}}" \
  | python3 -c "
import json,sys
try: print(len(json.load(sys.stdin).get('result',{}).get('tools',[])))
except Exception: print(0)")
[ "${N:-0}" -gt 0 ] && ok "tools/list with an OAuth token returned $N tools" || no "tools/list with the token returned nothing"

echo "=== a garbage bearer token is refused with a discoverable challenge"
HDR=$(curl -s -D - -o /dev/null -m 20 -X POST "$B/mcp" -H "$H" -H 'content-type: application/json' \
  -H "Authorization: Bearer not-a-real-token" -d '{}' 2>/dev/null)
echo "$HDR" | grep -q "^HTTP/1.1 401" && echo "$HDR" | grep -qi "resource_metadata" \
  && ok "an unknown token gets 401 plus the discovery challenge" || no "unexpected response to a bad token"

echo
echo "=== 9. refresh rotates and revokes the old token"
curl -s -m 20 -X POST "$B/oauth/token" -H "$H" -H 'content-type: application/x-www-form-urlencoded' \
  --data "grant_type=refresh_token&refresh_token=${REFRESH}&client_id=${CLIENT}" -o /tmp/ref.json \
  -w "      http=%{http_code}\n"
NEWTOK=$(python3 -c "import json; print(json.load(open('/tmp/ref.json')).get('access_token',''))")
[ -n "$NEWTOK" ] && ok "refresh issued a new access token" || no "refresh failed"
c=$(curl -s -o /dev/null -m 20 -w '%{http_code}' -X POST "$B/oauth/token" -H "$H" \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data "grant_type=refresh_token&refresh_token=${REFRESH}&client_id=${CLIENT}")
[ "$c" = "400" ] && ok "the old refresh token is dead ($c): rotation makes theft detectable" || no "the old refresh token still works ($c)"

echo
echo "=== 10. revocation is immediate"
curl -s -m 20 -X POST "$B/oauth/revoke" -H "$H" -H 'content-type: application/x-www-form-urlencoded' \
  --data "token=${NEWTOK}" -o /dev/null -w "      revoke http=%{http_code}\n"
c=$(curl -s -o /dev/null -m 20 -w '%{http_code}' -X POST "$B/mcp" -H "$H" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $NEWTOK" -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/list' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{\"x\":0,$META}}")
[ "$c" = "401" ] && ok "a revoked token fails on the very next call ($c)" || no "a revoked token still worked ($c)"

echo
echo "=== 11. API keys still work, so this COMPLEMENTS rather than replaces"
KEY=$(curl -s -b "$JAR" -m 20 -X POST "$B/api/keys" -H "$H" -H 'content-type: application/json' -d '{"name":"oauth-coexist"}' \
  | python3 -c "import json,sys; print(json.load(sys.stdin).get('key',''))")
N=$(curl -s -m 40 -X POST "$B/mcp" -H "$H" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' -H "Authorization: Bearer $KEY" \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/list' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{\"x\":0,$META}}" \
  | python3 -c "
import json,sys
try: print(len(json.load(sys.stdin).get('result',{}).get('tools',[])))
except Exception: print(0)")
[ "${N:-0}" -gt 0 ] && ok "an API key still lists $N tools on the same endpoint" || no "API keys broke"

echo
echo "=== 12. the audit log attributes OAuth calls to the person"
PG=$(kubectl -n urumi get pods -l app.kubernetes.io/component=postgres -o jsonpath='{.items[0].metadata.name}')
kubectl -n urumi exec "$PG" -- psql -U urumi -d urumi -A -F'|' -t -c \
  "select user_email, actor, count(*) from audit_log where started_at > now() - interval '5 minutes' group by 1,2;" 2>/dev/null | sed 's/^/      /'

echo
echo "================ RESULT ==============="
printf '  %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] && echo "  the OAuth flow conforms" || echo "  OAUTH HAS PROBLEMS"
