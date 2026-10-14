#!/usr/bin/env bash
#
# Repair cluster egress on a network whose real path MTU is below 1500.
#
# WHY THIS EXISTS
#
# On a mobile hotspot, a VPN, or any tunnelled uplink, the usable path MTU is
# commonly 1300-1400 rather than 1500. WSL, Docker and k3d all configure 1500
# regardless, and Path MTU Discovery cannot correct it because the ICMP
# "fragmentation needed" replies that would signal the smaller path are usually
# filtered. The result is a failure that looks like anything except an MTU
# problem:
#
#   - DNS resolves fine, because queries are small
#   - TCP connects succeed, because SYN packets are small
#   - TLS handshakes and real responses hang, because certificate and data
#     packets exceed the path and are silently dropped
#   - it looks intermittent, because whether a given host fails depends on how
#     large its certificate chain and responses happen to be
#
# On this project that presented as the chat agent reporting it could not reach
# the model provider, and the two `everything` upstreams failing their startup
# probes because `npx` could not finish downloading their package. Nothing in
# the cluster was misconfigured: the NetworkPolicy permitted the traffic, DNS
# worked, and routing was intact.
#
# WHAT IT DOES
#
# 1. Measures the real path MTU with DF-set pings, rather than assuming a value.
# 2. Lowers the MTU on the WSL uplink, the Docker bridges and the k3d nodes.
# 3. Clamps TCP MSS on each node's uplink and FORWARD chain, which fixes pods
#    that are ALREADY RUNNING. Their interfaces keep the MTU they were created
#    with, so without the clamp they keep advertising a segment size too large
#    for the path and the fix appears not to work.
#
# None of this persists. WSL restores eth0 on boot, and a k3d node restart
# resets both its MTU and its iptables rules, so re-run after either.
#
# Usage:
#   scripts/fix-low-mtu-network.sh              # detect, then apply
#   scripts/fix-low-mtu-network.sh --probe-only # measure and report, change nothing
#   CLUSTER=urumi scripts/fix-low-mtu-network.sh
#
# Must run as root, because it changes interface MTUs and iptables:
#   sudo bash scripts/fix-low-mtu-network.sh                       # Linux
#   wsl -d Ubuntu -u root -- bash /path/to/repo/scripts/fix-low-mtu-network.sh   # Windows

set -uo pipefail

CLUSTER="${CLUSTER:-urumi}"
PROBE_TARGET="${PROBE_TARGET:-1.1.1.1}"
PROBE_ONLY=false
[[ "${1:-}" == "--probe-only" ]] && PROBE_ONLY=true

say() { printf '%s\n' "$*"; }

if [[ "$(id -u)" != 0 && "$PROBE_ONLY" == false ]]; then
  say "This changes interface MTUs and iptables, so it needs root:"
  say "  wsl -d Ubuntu -u root -- bash $0"
  exit 2
fi

# ---------------------------------------------------------------- measure
#
# Walk down from 1500 and take the first size that survives with DF set. Probing
# beats assuming: a hotspot, a corporate VPN and a clean ethernet link all want
# different numbers, and picking one too small costs throughput on every later
# connection.
say "=== measuring the real path MTU to ${PROBE_TARGET}"
PATH_MTU=0
for total in 1500 1480 1450 1420 1400 1380 1350 1320 1300 1280 1250 1200; do
  payload=$((total - 28))
  if ping -c 1 -W 3 -M 'do' -s "$payload" "$PROBE_TARGET" >/dev/null 2>&1; then
    PATH_MTU=$total
    say "    ${total} bytes: OK"
    break
  fi
  say "    ${total} bytes: dropped"
done

if [[ "$PATH_MTU" == 0 ]]; then
  say "Could not measure a path MTU. Either ICMP is blocked entirely or there is"
  say "no route at all; check plain connectivity before assuming this is MTU."
  exit 1
fi

if [[ "$PATH_MTU" -ge 1500 ]]; then
  say "Path MTU is ${PATH_MTU}. Nothing to repair, so the fault is elsewhere."
  exit 0
fi

# Flannel's VXLAN encapsulation costs 50 bytes, so the overlay has to sit that
# far below the uplink. The MSS allows a further 40 for the IP and TCP headers,
# plus a little slack for any option the path adds.
NODE_MTU="$PATH_MTU"
OVERLAY_MTU=$((PATH_MTU - 50))
CLAMP_MSS=$((PATH_MTU - 60))

say ""
say "    path MTU     ${PATH_MTU}"
say "    node MTU     ${NODE_MTU}"
say "    overlay MTU  ${OVERLAY_MTU}   (VXLAN costs 50)"
say "    TCP MSS      ${CLAMP_MSS}"

if [[ "$PROBE_ONLY" == true ]]; then
  say ""
  say "--probe-only, so nothing was changed."
  exit 0
fi

# ---------------------------------------------------------------- WSL side
say ""
say "=== WSL uplink and Docker bridges"
ip link set dev eth0 mtu "$NODE_MTU" 2>/dev/null \
  && say "    eth0 -> ${NODE_MTU}" \
  || say "    eth0 unchanged (not present?)"

for b in $(ip -o link show | awk -F': ' '/ br-|docker0/{print $2}' | cut -d'@' -f1); do
  ip link set dev "$b" mtu "$NODE_MTU" 2>/dev/null && say "    ${b} -> ${NODE_MTU}"
done

# ---------------------------------------------------------------- k3d nodes
say ""
say "=== k3d nodes for cluster '${CLUSTER}'"
NODES="$(docker ps --format '{{.Names}}' 2>/dev/null | grep "^k3d-${CLUSTER}-" | grep -v serverlb)"
if [[ -z "$NODES" ]]; then
  say "    no running nodes found; is the cluster up?"
  exit 1
fi

for n in $NODES; do
  say "    ${n}"
  docker exec "$n" ip link set dev eth0 mtu "$NODE_MTU" 2>/dev/null \
    && say "      eth0 -> ${NODE_MTU}"
  for i in flannel.1 cni0; do
    docker exec "$n" ip link set dev "$i" mtu "$OVERLAY_MTU" 2>/dev/null \
      && say "      ${i} -> ${OVERLAY_MTU}"
  done

  # The clamp is what repairs pods that are already running. Added idempotently:
  # -C tests for the rule first, so re-running does not stack duplicates.
  docker exec "$n" sh -c "
    for chain in 'POSTROUTING -o eth0' 'FORWARD'; do
      iptables -t mangle -C \$chain -p tcp --tcp-flags SYN,RST SYN \
        -j TCPMSS --set-mss ${CLAMP_MSS} 2>/dev/null ||
      iptables -t mangle -A \$chain -p tcp --tcp-flags SYN,RST SYN \
        -j TCPMSS --set-mss ${CLAMP_MSS}
    done
  " 2>/dev/null && say "      TCP MSS clamped to ${CLAMP_MSS}"
done

# Same clamp on the WSL side, for traffic Docker forwards itself.
iptables -t mangle -C FORWARD -p tcp --tcp-flags SYN,RST SYN \
  -j TCPMSS --set-mss "$CLAMP_MSS" 2>/dev/null ||
iptables -t mangle -A FORWARD -p tcp --tcp-flags SYN,RST SYN \
  -j TCPMSS --set-mss "$CLAMP_MSS" 2>/dev/null
say "    WSL FORWARD clamped to ${CLAMP_MSS}"

# ---------------------------------------------------------------- verify
say ""
say "=== verifying egress from a pod, which is what actually matters"
KUBECTL="$(command -v kubectl || echo /root/.local/bin/kubectl)"
if [[ ! -x "$KUBECTL" ]]; then
  for c in /home/*/.local/bin/kubectl; do [[ -x "$c" ]] && KUBECTL="$c" && break; done
fi

# A kubeconfig as well as the binary.
#
# This script has to run as root to change interfaces and iptables, and root has
# no kubeconfig: the cluster was created by an ordinary user. Without this the
# verification step ran kubectl successfully, connected to nothing, found no pod
# and printed "skipping" — a silent skip that hid whether the fix had worked at
# all, which is the one thing this step exists to report.
if [[ -z "${KUBECONFIG:-}" || ! -r "${KUBECONFIG:-}" ]]; then
  for c in /root/.kube/config /home/*/.kube/config; do
    if [[ -r "$c" ]]; then export KUBECONFIG="$c"; break; fi
  done
fi

if [[ -x "$KUBECTL" && -n "${KUBECONFIG:-}" ]]; then
  POD="$("$KUBECTL" -n urumi get pods -l app.kubernetes.io/component=gateway \
    -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)"
  if [[ -n "$POD" ]]; then
    for i in 1 2 3; do
      "$KUBECTL" -n urumi exec "$POD" -c gateway -- node -e "
        const t = Date.now();
        fetch('https://api.anthropic.com/v1/models', {
          headers: { 'x-api-key': 'probe', 'anthropic-version': '2023-06-01' },
          signal: AbortSignal.timeout(20000),
        })
          .then(r => console.log('    try ${i}: reached the API, HTTP ' + r.status +
            ' in ' + (Date.now() - t) + 'ms (401 is correct for this probe key)'))
          .catch(e => { let c = e, d = 0, code; while (c && d++ < 5) { if (c.code) { code = c.code; break } c = c.cause }
            console.log('    try ${i}: FAILED ' + (code || e.message) + ' after ' + (Date.now() - t) + 'ms') });
      " 2>/dev/null | tail -1
    done
  else
    say "    no gateway pod found; skipping"
  fi
else
  # Loud, not silent. A verification step that quietly skips is worse than no
  # verification step, because the output then looks like success.
  say "    CANNOT VERIFY: kubectl=${KUBECTL:-not found} kubeconfig=${KUBECONFIG:-none}"
  say "    The MTU and iptables changes above were applied; this only means the"
  say "    pod-level check did not run. Re-check by hand with:"
  say "      kubectl -n urumi exec deploy/urumi-platform-gateway -c gateway -- \\"
  say "        node -e \"fetch('https://api.anthropic.com/v1/models').then(r=>console.log(r.status)).catch(e=>console.log('FAIL',e.cause?.code))\""
fi

say ""
say "Done. Re-run this after restarting WSL or the k3d cluster, because neither"
say "the interface MTUs nor the iptables rules survive a restart."
