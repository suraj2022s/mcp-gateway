#!/usr/bin/env bash
#
# Prove the COMMITTED TREE works for someone who is not you.
#
# WHY THIS EXISTS
#
# Every other check in this repository runs against the working directory, which
# is the one place where hidden local state cannot hurt you. The classic failures
# are invisible there by definition:
#
#   - a file the build needs that was never committed
#   - a script that is executable on disk but committed as mode 644
#   - an absolute path from one developer's machine
#   - CRLF line endings that break a shebang inside a container
#   - a tool that happens to be installed here and is not in the prerequisites
#   - an environment variable exported in one shell and documented nowhere
#
# Two of those were real here. scripts/check-brief.sh shipped with
# `cd /mnt/d/urimi` hardcoded, and every script was committed 644 while three
# documents tell the reader to run one directly.
#
# So this clones the tree into a directory that has never held the project, with
# a scrubbed environment, and runs what can be run without building the cluster.
#
# WHY IT CLONES LOCALLY RATHER THAN FROM GITHUB
#
# A local clone reproduces the committed tree exactly: same objects, same file
# modes, same line endings, nothing untracked. Cloning from the remote would add
# nothing except a dependency on credentials, and a private repository with a
# scrubbed HOME simply hangs waiting for a username.
#
# WHAT IT DOES NOT DO
#
# It does not build images or start a cluster, which take too long for a check
# meant to be run before a push. `make verify` covers that.
#
# Usage:
#   make check-fresh-clone
#   bash scripts/check-fresh-clone.sh

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# TMPDIR is honoured, and on a Windows+WSL machine it has to be set.
#
# WSL here has no Node, so the clone's `npm ci` and `npm test` run the WINDOWS
# npm through /mnt/c. That spawns cmd.exe, which cannot address a \wsl.localhost
# UNC path, so it silently falls back to the Windows directory and tsc then
# reports "the specified path does not exist: tsconfig.eslint.json" -- a message
# that looks like a missing file in the committed tree and is nothing of the
# kind. On Linux, including CI, none of this arises.
#
#   TMPDIR=/mnt/c/Users/<you>/AppData/Local/Temp bash scripts/check-fresh-clone.sh
#
# puts the clone somewhere both sides can see, and the check passes.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/freshclone-XXXXXX")"
CLONE="$WORK/repo"
FAKE_HOME="$WORK/home"
mkdir -p "$FAKE_HOME"

KEEP="${KEEP_CLONE:-false}"
cleanup() { [[ "$KEEP" == "true" ]] || rm -rf "$WORK"; }
trap cleanup EXIT

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf '  \033[32m[x]\033[0m %s\n' "$1"; }
no()   { FAIL=$((FAIL+1)); printf '  \033[31m[ ]\033[0m FAIL: %s\n' "$1"; }
skip() { printf '      skipped: %s\n' "$1"; }

echo "=== cloning the committed tree somewhere it has never been"
git clone --quiet "$ROOT" "$CLONE" || { echo "clone failed"; exit 1; }
cd "$CLONE" || exit 1
ok "clone succeeded"

# Scrub AFTER the clone: the clone needs this machine's git, the checks must not
# need anything of this machine's at all. HOME is redirected so a stray
# ~/.npmrc, kubeconfig or helm cache cannot quietly make something work.
NODE_BIN="$(dirname "$(command -v npm 2>/dev/null || echo /nonexistent/npm)")"
TOOL_BIN="$HOME/.local/bin"
export HOME="$FAKE_HOME"
export PATH="$TOOL_BIN:$NODE_BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
unset STORE_HOST APP_HOST SECRETS CLUSTER TAG WITH_WORDPRESS GATEWAY_NS STORE_NS \
      KUBECONFIG HELM_CACHE_HOME NODE_ENV 2>/dev/null || true

echo
echo "=== 1. the prerequisites the README names are the ones actually needed"
for t in docker kubectl helm k3d make python3 curl git; do
  command -v "$t" >/dev/null 2>&1 && ok "$t present" || no "$t MISSING and the README requires it"
done

echo
echo "=== 2. scripts are executable, as three documents instruct"
for f in scripts/*.sh scripts/*.py; do
  [[ -x "$f" ]] && ok "executable: $f" || no "committed without +x: $f"
done

echo
echo "=== 3. no CRLF in anything executed or mounted into a container"
CRLF=0
while IFS= read -r f; do
  file "$f" 2>/dev/null | grep -q CRLF && { no "CRLF: $f"; CRLF=$((CRLF+1)); }
done < <(git ls-files '*.sh' '*.yaml' '*.tpl' '*.php' 'Makefile' '**/Dockerfile')
[[ "$CRLF" == "0" ]] && ok "no CRLF line endings anywhere"

echo
echo "=== 4. no absolute path from anybody's machine"
# This file is excluded from its own scan. The pattern it searches FOR is a
# literal string on this very line, so including it would make the check report
# itself on every run, forever. Everything else in the tree is fair game.
HITS="$(git grep -lIE '/home/[a-z][a-z0-9_-]+/|/Users/[A-Za-z][A-Za-z0-9]*/|[A-Z]:\\\\|/mnt/[a-z]/[a-z]' \
  -- . ':(exclude)scripts/check-fresh-clone.sh' 2>/dev/null | head -5)"
if [[ -z "$HITS" ]]; then ok "no machine-specific absolute paths"
else no "machine-specific paths:"; echo "$HITS" | sed 's/^/          /'; fi

echo
echo "=== 5. every file the build references is committed"
MISS=0
for f in charts/store/Chart.yaml charts/platform/Chart.yaml Makefile \
         services/gateway/Dockerfile services/gateway/package-lock.json \
         services/gateway/src/db/schema.sql \
         services/woo-mcp/Dockerfile services/woo-mcp/package-lock.json \
         services/fx-mcp/Dockerfile services/dashboard/Dockerfile \
         services/wordpress/Dockerfile \
         deploy/values-secrets.yaml.example deploy/k3d-cluster.yaml; do
  [[ -f "$f" ]] || { no "not committed: $f"; MISS=1; }
done
[[ "$MISS" == "0" ]] && ok "nothing the build needs is missing"

echo
echo "=== 6. filenames that collide on a case-insensitive filesystem"
DUP="$(git ls-files | tr 'A-Z' 'a-z' | sort | uniq -d | head -5)"
if [[ -z "$DUP" ]]; then ok "no case-only collisions (safe on macOS and Windows)"
else no "case collisions:"; echo "$DUP" | sed 's/^/          /'; fi

echo
echo "=== 7. no path too long for Windows"
LONG="$(git ls-files | awk 'length($0) > 180' | head -3)"
if [[ -z "$LONG" ]]; then ok "no path over 180 characters"
else no "long paths:"; echo "$LONG" | sed 's/^/          /'; fi

echo
echo "=== 8. every make target the docs mention exists"
make help >/dev/null 2>&1 && ok "make help runs" || no "make help fails"
for t in bootstrap cluster-up images store-up platform-up verify lint test \
         check-brief check-docs check-manifests verify-cold-start; do
  make -n "$t" >/dev/null 2>&1 && ok "target exists: $t" || no "documented target missing: $t"
done

echo
echo "=== 9. make bootstrap generates every secret from nothing"
if make bootstrap >"$WORK/bootstrap.log" 2>&1 && [[ -f deploy/values-secrets.yaml ]]; then
  ok "bootstrap created deploy/values-secrets.yaml"
  LEFT="$(python3 - <<'PY'
import re
ex = open('deploy/values-secrets.yaml.example', encoding='utf-8').read()
got = open('deploy/values-secrets.yaml', encoding='utf-8').read()
want = set(re.findall(r'^\s{2,}([a-zA-Z][A-Za-z0-9]*):', ex, re.M))
have = dict(re.findall(r'^\s{2,}([a-zA-Z][A-Za-z0-9]*):\s*(.*)$', got, re.M))
bad = [k for k in sorted(want)
       if k != 'llmApiKey' and (k not in have or have[k].strip() in ('', '""', "''"))]
print(' '.join(bad))
PY
)"
  [[ -z "$LEFT" ]] && ok "every secret generated; only llmApiKey is left for the user" \
                   || no "not generated: $LEFT"

  # Running it a SECOND time must change nothing.
  #
  # This is a regression test for a real bug. The guard printed "already exists
  # - not overwriting" and called `exit 0`; Make runs each recipe line in its
  # OWN shell, so that exit ended only the guard, and Make carried on to the
  # next line and truncated the file anyway - signing off with "wrote
  # deploy/values-secrets.yaml". It announced the refusal and then did the very
  # thing it had refused.
  #
  # The file holds both database passwords, the WordPress salts, the API-key
  # pepper and the credential encryption key, so overwriting it orphans the
  # databases, locks you out of wp-admin and invalidates every issued gateway
  # API key. It is gitignored, so git cannot bring it back; the only other copy
  # is the live cluster's Secrets, and only while that cluster still exists.
  BEFORE="$(sha256sum deploy/values-secrets.yaml | cut -d' ' -f1)"
  AGAIN="$(make bootstrap 2>&1)"
  AFTER="$(sha256sum deploy/values-secrets.yaml | cut -d' ' -f1)"
  if [[ "$BEFORE" == "$AFTER" ]]; then
    ok "a second bootstrap leaves the file byte-identical"
  else
    no "A SECOND BOOTSTRAP OVERWROTE THE SECRETS FILE"
  fi
  if grep -q 'wrote ' <<<"$AGAIN"; then
    no "a refused bootstrap still claims it wrote the file"
  else
    ok "a refused bootstrap makes no false 'wrote' claim"
  fi
else
  no "make bootstrap failed"; tail -5 "$WORK/bootstrap.log" | sed 's/^/          /'
fi

echo
echo "=== 10. both charts render, and the manifest invariants hold"
make lint >"$WORK/lint.log" 2>&1 && ok "make lint passes" \
  || { no "make lint failed"; tail -8 "$WORK/lint.log" | sed 's/^/          /'; }

echo
echo "=== 11. the documentation checks pass"
make check-docs >"$WORK/docs.log" 2>&1 && ok "make check-docs passes" \
  || { no "make check-docs failed"; tail -4 "$WORK/docs.log" | sed 's/^/          /'; }

echo
echo "=== 12. unit tests from a clean dependency install"
if command -v npm >/dev/null 2>&1; then
  ( cd services/woo-mcp && npm ci --silent >"$WORK/npm.log" 2>&1 \
      && npm test >"$WORK/test.log" 2>&1 )
  if grep -qE '^# fail 0' "$WORK/test.log" 2>/dev/null; then
    ok "woo-mcp unit tests pass from a clean npm ci"
  else
    no "woo-mcp unit tests failed from a clean npm ci"
    tail -8 "$WORK/test.log" 2>/dev/null | sed 's/^/          /'
  fi
else
  # Not a failure. The README says Node is needed only to run the services
  # outside containers, and no make target in the documented path uses it.
  skip "no npm on PATH, which the README allows: the images build their own Node"
fi

echo
echo "================ RESULT ==============="
printf '  %d passed, %d failed\n' "$PASS" "$FAIL"
[[ "$KEEP" == "true" ]] && echo "  clone kept at: $CLONE"
if [[ "$FAIL" -gt 0 ]]; then
  echo "  A FRESH CLONE HAS PROBLEMS"
  exit 1
fi
echo "  the committed tree works on a machine that has never seen it"
