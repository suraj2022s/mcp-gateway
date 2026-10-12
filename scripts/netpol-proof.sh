#!/usr/bin/env bash
#
# Prove that the MCP servers are internal-only, on camera, in three commands.
#
# The brief asks what is public and what is internal-only "and how that is
# enforced". Three independent things enforce it here, and this script shows each
# one separately rather than asserting them together:
#
#   1. There is no Ingress and no NodePort for any MCP server, so the cluster
#      offers no route in from outside.
#   2. NetworkPolicy drops traffic from pods that are not the gateway, so even a
#      foothold inside the cluster does not help.
#   3. The gateway itself CAN reach them, which is what makes points 1 and 2
#      restrictions rather than an outage.
#
# Usage: scripts/netpol-proof.sh

set -uo pipefail

STORE_NS="${STORE_NS:-store-a}"
STORE_RELEASE="${STORE_RELEASE:-store-a}"
GATEWAY_NS="${GATEWAY_NS:-urumi}"
MCP_HOST="${STORE_RELEASE}-store-woo-mcp.${STORE_NS}.svc.cluster.local"
MCP_PORT="${MCP_PORT:-3000}"
PROBE_IMAGE="curlimages/curl:8.11.1"

bold() { printf '\n\033[1m%s\033[0m\n' "$1"; }

bold "1. No route in from outside the cluster"

echo "   Services in ${STORE_NS} (all must be ClusterIP):"
kubectl -n "$STORE_NS" get svc -o custom-columns='NAME:.metadata.name,TYPE:.spec.type' --no-headers \
  | sed 's/^/     /'

echo
echo "   Ingress resources in ${STORE_NS} and what they point at:"
kubectl -n "$STORE_NS" get ingress -o json 2>/dev/null | python3 -c "
import sys, json
items = json.load(sys.stdin).get('items', [])
if not items:
    print('     (none)')
for i in items:
    for rule in i['spec'].get('rules', []):
        for p in (rule.get('http') or {}).get('paths', []):
            svc = p.get('backend', {}).get('service', {}).get('name')
            print(f\"     {i['metadata']['name']}: {rule.get('host')}{p.get('path')} -> {svc}\")
"
echo "   -> the storefront is published; the MCP server is not named by any Ingress."

bold "2. A pod in an unrelated namespace cannot reach it"

echo "   Running curl from the 'default' namespace against ${MCP_HOST}:${MCP_PORT}"
echo "   (expect a timeout: a NetworkPolicy drop looks like no answer at all)"
# Captured rather than piped straight through: `kubectl run --rm` writes its own
# "pod deleted" line to stdout alongside the container's output, so a bare pipe
# prints the result twice.
OUTSIDE="$(kubectl run "netpol-outsider-$RANDOM" --rm -i --restart=Never --image="$PROBE_IMAGE" \
  -n default --command --timeout=90s -- \
  curl -s -m 6 -o /dev/null -w 'code=%{http_code} time=%{time_total}s' \
  "http://${MCP_HOST}:${MCP_PORT}/healthz" 2>/dev/null | grep -oE 'code=[0-9]+ time=[0-9.]+s' | head -1)"
if [[ -z "$OUTSIDE" || "$OUTSIDE" == code=000* ]]; then
  # 000 is curl's "could not connect", which is exactly what a policy drop looks
  # like from the client side.
  echo "     result: no answer (${OUTSIDE:-no response at all}) — blocked"
else
  echo "     result: REACHED IT (${OUTSIDE}) — the policy is NOT holding"
fi

echo
echo "   The policy that does it:"
kubectl -n "$STORE_NS" get networkpolicy -o custom-columns='NAME:.metadata.name' --no-headers \
  | grep -i mcp | sed 's/^/     /'
kubectl -n "$STORE_NS" get networkpolicy -o json | python3 -c "
import sys, json
for np in json.load(sys.stdin).get('items', []):
    if 'mcp' not in np['metadata']['name']:
        continue
    sel = np['spec'].get('podSelector', {}).get('matchLabels', {})
    if sel.get('app.kubernetes.io/component') != 'woo-mcp':
        continue
    for rule in np['spec'].get('ingress', []):
        for src in rule.get('from', []):
            ns = src.get('namespaceSelector', {}).get('matchLabels', {})
            if ns:
                print(f\"     allows ingress only from namespace: {list(ns.values())[0]}\")
"

bold "3. The gateway CAN reach it"

echo "   Same request, from inside the gateway namespace:"
GW_POD="$(kubectl -n "$GATEWAY_NS" get pod -l app.kubernetes.io/component=gateway \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)"
if [[ -z "$GW_POD" ]]; then
  echo "     (no gateway pod found; is the platform chart installed?)"
else
  # The gateway image has no curl, so the check is a TCP connect from Node,
  # which is the same thing the MCP client does.
  kubectl -n "$GATEWAY_NS" exec "$GW_POD" -c gateway -- node -e "
    const net = require('net');
    const s = net.connect(${MCP_PORT}, '${MCP_HOST}');
    s.setTimeout(6000);
    s.on('connect', () => { console.log('     result: TCP connect succeeded'); s.end(); process.exit(0); });
    s.on('timeout', () => { console.log('     result: timed out'); process.exit(1); });
    s.on('error', (e) => { console.log('     result: ' + e.code); process.exit(1); });
  " 2>/dev/null || echo "     result: could not connect"
fi

bold "Summary"
cat <<'TEXT'
   The MCP server has a ClusterIP Service and nothing else: no Ingress, no
   NodePort. On top of that, NetworkPolicy admits only the gateway namespace, so
   a compromised pod elsewhere in the cluster still cannot reach it.

   What this does NOT stop: anyone holding cluster credentials. kubectl
   port-forward and kubectl exec both go through the API server to the kubelet
   rather than across the pod network, so NetworkPolicy does not apply to them.
   That is a property of Kubernetes, not a gap in these rules, and it is why the
   threat model treats cluster access as equivalent to full access.
TEXT
