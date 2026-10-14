#!/usr/bin/env bash
# shellcheck disable=SC2319
#
# Every assertion below is `<test-expression>; chk $?`. ShellCheck warns that a
# `$?` following a condition may not be the status you meant, which is a fair
# warning in general and not true here: the `$?` is read immediately, while
# building chk's arguments, so it is the status of the test list that precedes
# it. For an `a && b` list that is b's status when a succeeded and a's when it
# did not, which is exactly "did both hold".
#
# Disabled for the file rather than per line because there are nine of them and
# one explanation is easier to keep honest than nine directives. If this pattern
# ever grows a command between the test and the chk, the warning becomes real --
# so do not do that.
#
# Audit every deliverable the assignment brief names, against the repository and
# the live cluster.
#
# WHY THIS EXISTS
#
# "Is everything done?" was answered three times from memory and was wrong twice.
# The brief lists sixty-odd separate obligations across four layers, two sets of
# user stories, a definition of done, five groups of mandatory requirements, a
# bonus section and a deliverables list. Nobody holds that in their head, and a
# requirement that is merely *believed* to be met is how two of them came to be
# missing: nothing registered the upstream servers on a fresh install, and there
# was no list of attempted stand-out items.
#
# So each line here checks a fact rather than asserting one. It is deliberately
# shallow: it proves a thing EXISTS and is wired up, not that it behaves
# correctly. `make verify`, `make verify-cold-start` and the unit tests are what
# prove behaviour. Read this as a completeness check against the brief, and those
# as correctness checks against reality.
#
# Needs a live cluster for the handful of kubectl lines; everything else is
# repository-only.
#
# Usage:
#   make check-brief
#   bash scripts/check-brief.sh
export PATH="$HOME/.local/bin:$PATH"
# Derive the repository root from this script's own location, so it works from
# any checkout and any working directory. The other scripts here use the same
# pattern; an absolute path would only ever be right on one machine.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf '  [x] %s\n' "$1"; }
no()  { FAIL=$((FAIL+1)); printf '  [ ] MISSING: %s\n' "$1"; }
chk() { if [ "$1" = "0" ]; then ok "$2"; else no "$2"; fi; }

echo "===================== THE FOUR LAYERS"
test -d charts/store/templates && test -f charts/store/templates/wordpress.yaml; chk $? "1. WooCommerce store on Kubernetes"
test -d services/woo-mcp/src/tools; chk $? "2. WooCommerce MCP server, written here"
test -d services/gateway/src/mcp && test -d services/dashboard/src; chk $? "3. Gateway + React dashboard"
test -f services/gateway/src/agent/chat.ts; chk $? "4. Chat agent"

echo "===================== ADMIN USER STORIES"
grep -q "router.get('/servers'" services/gateway/src/http/api.ts; chk $? "see registered servers with status and tools"
grep -q "seedServers" charts/platform/values.yaml; chk $? "the Woo MCP server is ALREADY registered on a fresh install"
grep -q "router.post('/servers'" services/gateway/src/http/api.ts && \
  grep -q "router.patch('/servers/:id'" services/gateway/src/http/api.ts && \
  grep -q "router.delete('/servers/:id'" services/gateway/src/http/api.ts; chk $? "add, edit, disable and remove a server"
grep -q "router.post('/members'" services/gateway/src/http/api.ts && \
  grep -q "router.post('/keys/:id/revoke'" services/gateway/src/http/api.ts; chk $? "invite members, issue and revoke keys"
grep -q "router.get('/audit'" services/gateway/src/http/api.ts; chk $? "audit log of every tool call"

echo "===================== MEMBER USER STORIES"
grep -q "router.post('/keys'" services/gateway/src/http/api.ts; chk $? "generate my own API key"
grep -q "describeSecret" services/gateway/src/http/api.ts; chk $? "never see upstream credentials (write-only)"

echo "===================== MANDATORY: KUBERNETES AND HELM"
test -f deploy/k3d-cluster.yaml; chk $? "runs on local Kubernetes (k3d)"
test -f deploy/values-prod.yaml && test -f deploy/values-platform-prod.yaml && test -f scripts/vps-install.sh; chk $? "deployable to a k3s VPS with the same charts"
test -z "$(find . -iname 'kustomization*' -not -path '*/node_modules/*' 2>/dev/null)"; chk $? "Helm only, no Kustomize"
test -f deploy/values-local.yaml && test -f deploy/values-prod.yaml; chk $? "local/prod differences handled by values"
kubectl get pvc -A --no-headers 2>/dev/null | grep -q mariadb; chk $? "store database on persistent storage"
kubectl get pvc -A --no-headers 2>/dev/null | grep -q wp-content; chk $? "WordPress content on persistent storage"
kubectl get ingress -A --no-headers 2>/dev/null | grep -q shop; chk $? "storefront exposed through Ingress"
kubectl get ingress -A --no-headers 2>/dev/null | grep -q app; chk $? "dashboard exposed through Ingress"
grep -q "localtest.me" README.md; chk $? "local domain approach documented"
python3 scripts/check-manifests.py >/dev/null 2>&1; chk $? "probes + requests/limits on every workload, asserted in 4 renders"
test -f deploy/values-secrets.yaml.example && git check-ignore -q deploy/values-secrets.yaml; chk $? "no hardcoded secrets; credentials in Secrets"

echo "===================== MANDATORY: WOOCOMMERCE MCP SERVER"
test ! -d services/woo-mcp/node_modules/@automattic 2>/dev/null; chk $? "written here, not an installed server"
grep -q "createMcpHandler" services/woo-mcp/src/index.ts; chk $? "MCP over Streamable HTTP"
for t in list_products create_product list_orders get_order update_order_status; do
  grep -rq "'$t'" services/woo-mcp/src/tools/ || { no "tool $t"; continue; }; ok "tool $t"
done
kubectl -n store-a get svc -l app.kubernetes.io/component=woo-mcp -o jsonpath='{.items[0].spec.type}' 2>/dev/null | grep -q ClusterIP; chk $? "not reachable from outside the cluster (ClusterIP, no Ingress)"
grep -qi "Application Password" docs/system-design.md; chk $? "documents how it talks to the store, and why"

echo "===================== MANDATORY: GATEWAY"
grep -q "credential_ciphertext" services/gateway/src/db/schema.sql; chk $? "optional static credential per upstream"
grep -q "POST /mcp" services/gateway/src/index.ts; chk $? "one MCP endpoint"
grep -q "exposedToolName" services/gateway/src/mcp/naming.ts; chk $? "documented tool-name collision scheme"
grep -q "allSettled" services/gateway/src/mcp/upstream.ts; chk $? "a dead upstream cannot break the others"
grep -q "transportDeadlineFor" services/gateway/src/mcp/upstream.ts; chk $? "calls have timeouts"
N=$(kubectl -n urumi exec "$(kubectl -n urumi get pods -l app.kubernetes.io/component=postgres -o jsonpath='{.items[0].metadata.name}')" -- psql -U urumi -d urumi -A -t -c 'select count(*) from upstream_servers;' 2>/dev/null | tr -d '\r')
[ "${N:-0}" -ge 3 ]; chk $? "at least three upstream servers (have ${N:-0})"

echo "===================== MANDATORY: TEAM AND ACCESS"
grep -q "role IN ('admin', 'member')" services/gateway/src/db/schema.sql; chk $? "two roles"
grep -q "key_hash" services/gateway/src/db/schema.sql; chk $? "API keys stored hashed"
grep -q "revoked_at" services/gateway/src/db/schema.sql; chk $? "keys revocable"
for col in user_email server_slug tool started_at duration_ms outcome; do
  grep -q "  $col" services/gateway/src/db/schema.sql || grep -q "$col " services/gateway/src/db/schema.sql
done; chk $? "audit log records user, server, tool, timestamp, duration, outcome"
test -f services/dashboard/src/views/Audit.tsx; chk $? "audit log visible in the dashboard"

echo "===================== MANDATORY: CHAT AGENT"
grep -q "invocations" services/gateway/src/agent/chat.ts; chk $? "shows which tools it called"
grep -q "actor IN ('mcp', 'chat')" services/gateway/src/db/schema.sql; chk $? "acts as the logged-in user, attributable"
grep -q "llm-api-key" charts/platform/templates/gateway.yaml; chk $? "LLM key is a Kubernetes Secret"

echo "===================== BONUS: MULTI-STORE"
test -f services/gateway/src/stores/provisioner.ts; chk $? "provisioner"
test -f services/dashboard/src/views/Stores.tsx; chk $? "create and delete from the dashboard"
grep -q "provisioning', 'ready', 'failed', 'deleting" services/gateway/src/db/schema.sql; chk $? "status Provisioning / Ready / Failed"
grep -q "KeyedLock" services/gateway/src/stores/provisioner.ts; chk $? "several stores at once"
grep -q "create-namespace" services/gateway/src/stores/provisioner.ts; chk $? "own namespace per store, provisioned through Helm"
grep -q "createUpstream" services/gateway/src/stores/provisioner.ts; chk $? "automatic MCP registration"
grep -q "deleteNamespaceAndWait" services/gateway/src/stores/provisioner.ts; chk $? "clean teardown of namespace and volumes"
test -f charts/store/templates/guardrails.yaml; chk $? "ResourceQuota and LimitRange per store namespace"
grep -q "maxPerUser" services/gateway/src/config.ts; chk $? "maximum stores per user"
grep -q "timeoutMs" services/gateway/src/config.ts; chk $? "provisioning timeout"
grep -q "async reconcile" services/gateway/src/stores/provisioner.ts; chk $? "recovery after a restart mid-provision"
test -f charts/platform/templates/rbac.yaml; chk $? "least-privilege RBAC for the provisioner"

echo "===================== DELIVERABLES"
grep -q "## Local setup" README.md; chk $? "README: local setup"
grep -qi "Production, on a VPS" README.md; chk $? "README: VPS setup"
grep -qi "Place an order" README.md; chk $? "README: how to place an order"
grep -qi "Connect an external MCP client" README.md; chk $? "README: how to connect an MCP client"
grep -qi "Use the chat agent" README.md; chk $? "README: how to use the chat agent"
test -f docs/system-design.md; chk $? "system design and tradeoffs note"
test -f docs/threat-model.md; chk $? "threat model note"
grep -q "Bonus and stand-out items" README.md; chk $? "list of bonus/stand-out items attempted and where"
test -f docs/demo-script.md; chk $? "demo video script (recording is the user's step)"

echo
echo "===================== RESULT"
printf '  %d delivered, %d missing\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] && echo "  every item the brief names is present" || echo "  SOMETHING IS MISSING"
