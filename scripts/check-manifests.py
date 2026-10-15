#!/usr/bin/env python3
"""
Assert the mandatory Kubernetes requirements against the RENDERED manifests, for
every values combination the project ships.

WHY THIS EXISTS

Several of the brief's mandatory requirements are properties of the manifests
rather than of the running system:

    "Readiness and liveness checks on every workload, and resource requests and
     limits."
    "No hardcoded secrets in source code. Credentials live in Kubernetes
     Secrets."
    "It is not reachable from outside the cluster."

Those were checked by reading the charts and by looking at the live cluster. Both
are the wrong place to check. Reading does not scale past the first few reviews,
and the live cluster only proves the LOCAL values: a workload could lose its
probes under production values and nothing would notice, because the production
path is never run here.

This renders every chart under every values file and asserts the properties
directly. It needs no cluster, so it belongs in `make lint` and runs in seconds.

It is deliberately separate from `helm lint`, which checks that a chart is
well-formed, not that it satisfies this project's requirements. Adding a
chart-testing or helm-unittest dependency would do the same job; a script keeps
the repo runnable with nothing installed beyond helm and python.

Usage:
    python3 scripts/check-manifests.py
    python3 scripts/check-manifests.py --verbose
"""

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SECRETS = ROOT / 'deploy' / 'values-secrets.yaml'
VERBOSE = '--verbose' in sys.argv

# Every chart, under every values file it is meant to support. The production
# rows are the point: those manifests are never applied locally, so a regression
# in them is invisible without this.
RENDERS = [
    ('store', 'local', ['charts/store', '-f', 'deploy/values-local.yaml']),
    ('store', 'prod', ['charts/store', '-f', 'deploy/values-prod.yaml']),
    ('platform', 'local', ['charts/platform', '-f', 'deploy/values-platform-local.yaml']),
    ('platform', 'prod', ['charts/platform', '-f', 'deploy/values-platform-prod.yaml']),
]

# WordPress runs as root because the official image's entrypoint fixes ownership
# on its content volume before dropping to www-data to serve requests. Recorded
# here rather than waived silently, so the exception is reviewable and anything
# NEW that runs as root still fails.
#
# Keyed on the CONTAINER name, not the workload. An earlier version keyed it on
# the workload's component label, which waived every container in the WordPress
# pod including its wait-for-db init container, and that one had genuinely not
# declared non-root. An exception should cover exactly what it names.
ROOT_ALLOWED = {'wordpress'}

# Every container sets seccompProfile: RuntimeDefault, with no exceptions.
#
# PSA `restricted` requires it and the platform namespace enforces restricted.
# WordPress is exempt from ROOT_ALLOWED because it must start as root to bind
# port 80, but seccomp is an ORTHOGONAL control -- RuntimeDefault is the
# runtime's ordinary profile and a root process runs under it perfectly well --
# so there is no reason to waive it anywhere, and no exemption set to drift.
#
# Written as a check rather than left to the charts because the first version of
# this assertion found a container nobody had thought about: the WordPress pod's
# wait-for-db init container, which a pod-level setting now covers.

# Workloads whose Service must never be publicly reachable. The brief requires it
# of the MCP server specifically.
INTERNAL_ONLY = {'woo-mcp'}

failures = []
checks = 0


def fail(where, msg):
    failures.append('%s: %s' % (where, msg))


def check(where, condition, msg):
    global checks
    checks += 1
    if not condition:
        fail(where, msg)
    elif VERBOSE:
        print('  ok   %s: %s' % (where, msg))


def render(args):
    """helm template, as JSON documents."""
    cmd = ['helm', 'template', 'release'] + args + ['-f', str(SECRETS)]
    # check=False stated explicitly: the return code is inspected below, and a
    # non-zero helm exit is a RESULT here rather than an exception. Leaving it
    # implicit reads the same as forgetting it, which is how a failed render
    # gets mistaken for an empty one.
    proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        return None, proc.stderr.strip().splitlines()[:3]
    # Convert YAML stream to JSON without a yaml dependency, via helm's own
    # ability to emit... it cannot, so parse the stream minimally with PyYAML if
    # present, else fall back to a text-mode subset of the checks.
    try:
        import yaml
    except ImportError:
        return 'NOYAML', proc.stdout
    docs = [d for d in yaml.safe_load_all(proc.stdout) if d]
    return docs, proc.stdout


def containers_of(doc):
    """Every container in a workload doc, with its pod spec."""
    kind = doc.get('kind')
    if kind not in ('Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob'):
        return []
    spec = doc.get('spec', {})
    if kind == 'CronJob':
        pod = spec.get('jobTemplate', {}).get('spec', {}).get('template', {}).get('spec', {})
    else:
        pod = spec.get('template', {}).get('spec', {})
    out = []
    for c in pod.get('containers', []) or []:
        out.append((pod, c, False))
    for c in pod.get('initContainers', []) or []:
        out.append((pod, c, True))
    return out


def component(doc, container):
    labels = (doc.get('metadata', {}).get('labels') or {})
    return labels.get('app.kubernetes.io/component') or container.get('name', '?')


def check_render(chart, profile, docs, raw):
    where = '%s/%s' % (chart, profile)

    workloads = 0
    for doc in docs:
        kind = doc.get('kind')
        name = doc.get('metadata', {}).get('name', '?')

        # ---- probes, requests and limits on every workload ---------------
        for pod, c, is_init in containers_of(doc):
            comp = component(doc, c)
            label = '%s/%s' % (name, c.get('name'))

            # An init container is short-lived by definition: a readiness probe
            # on one is meaningless, and Kubernetes ignores a liveness probe
            # there. Resources still apply, and matter more than usual, because a
            # ResourceQuota rejects any pod whose containers omit them.
            if not is_init:
                workloads += 1
                # A Job runs to completion, so a readiness probe has nothing to
                # gate and a liveness probe would restart work that is finishing.
                if kind != 'Job':
                    check(where, c.get('readinessProbe'), '%s has a readiness probe' % label)
                    check(where, c.get('livenessProbe'), '%s has a liveness probe' % label)

            res = c.get('resources') or {}
            check(where, res.get('requests'), '%s sets resource requests' % label)
            check(where, res.get('limits'), '%s sets resource limits' % label)

            # ---- non-root ------------------------------------------------
            sc = (c.get('securityContext') or {})
            pod_sc = (pod.get('securityContext') or {})
            non_root = sc.get('runAsNonRoot', pod_sc.get('runAsNonRoot'))
            if c.get('name') not in ROOT_ALLOWED:
                check(
                    where,
                    non_root is True,
                    '%s runs as non-root (add it to ROOT_ALLOWED only with a reason)' % label,
                )

            # ---- seccomp, which is what PSA restricted turns on ----------
            seccomp = sc.get('seccompProfile') or pod_sc.get('seccompProfile') or {}
            check(
                where,
                seccomp.get('type') == 'RuntimeDefault',
                '%s sets seccompProfile RuntimeDefault, which PSA restricted requires'
                % label,
            )

            # ---- no plaintext secrets in env ------------------------------
            for env in c.get('env', []) or []:
                key = (env.get('name') or '').upper()
                if not any(w in key for w in ('PASSWORD', 'SECRET', 'TOKEN', 'PEPPER', 'KEY')):
                    continue
                # An allowlisted few are not secrets despite the name.
                if key in ('LLM_MODEL', 'API_KEY_HEADER', 'CREDENTIAL_HEADER'):
                    continue
                check(
                    where,
                    'value' not in env or env.get('valueFrom'),
                    '%s env %s comes from a Secret, not a literal value' % (label, key),
                )

        # ---- the MCP server must not be publicly reachable -------------
        if kind == 'Ingress':
            rules = doc.get('spec', {}).get('rules', []) or []
            for rule in rules:
                for path in (rule.get('http', {}) or {}).get('paths', []) or []:
                    svc = ((path.get('backend') or {}).get('service') or {}).get('name', '')
                    for internal in INTERNAL_ONLY:
                        check(
                            where,
                            internal not in svc,
                            'no Ingress path routes to %s (%s)' % (internal, svc),
                        )

        if kind == 'Service':
            comp = (doc.get('metadata', {}).get('labels') or {}).get(
                'app.kubernetes.io/component', ''
            )
            if comp in INTERNAL_ONLY:
                stype = doc.get('spec', {}).get('type', 'ClusterIP')
                check(
                    where,
                    stype == 'ClusterIP',
                    '%s Service is ClusterIP, not %s' % (comp, stype),
                )

    check(where, workloads > 0, 'renders at least one workload (%d found)' % workloads)

    # ---- default-deny NetworkPolicy ------------------------------------
    netpols = [d for d in docs if d.get('kind') == 'NetworkPolicy']
    check(where, len(netpols) > 0, 'ships NetworkPolicies (%d)' % len(netpols))
    deny_all = [
        d for d in netpols
        if not (d.get('spec', {}).get('podSelector') or {})
        and not d.get('spec', {}).get('ingress')
        and not d.get('spec', {}).get('egress')
    ]
    check(where, len(deny_all) > 0, 'has a default-deny NetworkPolicy selecting every pod')

    # ---- persistent storage for the store ------------------------------
    if chart == 'store':
        pvcs = [
            d for d in docs
            if d.get('kind') == 'PersistentVolumeClaim'
            or (d.get('kind') == 'StatefulSet' and d.get('spec', {}).get('volumeClaimTemplates'))
        ]
        check(where, len(pvcs) >= 2, 'the database and wp-content use persistent storage (%d claims)' % len(pvcs))

    # ---- the gateway seeds its upstreams -------------------------------
    if chart == 'platform':
        seed = None
        for doc in docs:
            for _pod, c, _init in containers_of(doc):
                for env in c.get('env', []) or []:
                    if env.get('name') == 'SEED_SERVERS':
                        seed = env.get('value')
        check(where, seed is not None, 'the gateway is given SEED_SERVERS')
        if seed:
            try:
                entries = json.loads(seed)
            except (ValueError, TypeError) as exc:
                fail(where, 'SEED_SERVERS is not valid JSON: %s' % exc)
                entries = []
            check(where, len(entries) >= 3, 'SEED_SERVERS registers at least 3 upstreams (%d)' % len(entries))
            slugs = [e.get('slug') for e in entries]
            check(where, 'woo' in slugs, 'the WooCommerce server is seeded as a first-class upstream')
            # A seeded credential must name an env var, never carry the secret.
            for e in entries:
                check(
                    where,
                    'credential' not in e,
                    'seed entry %s carries no literal credential' % e.get('slug'),
                )

    # ---- no obvious secret literals anywhere in the output -------------
    # The Secret object itself legitimately contains values, so it is skipped;
    # everything else must reference it.
    for doc in docs:
        if doc.get('kind') == 'Secret':
            continue
        blob = json.dumps(doc)
        for pattern, what in (
            (r'sk-ant-[A-Za-z0-9_-]{20,}', 'an Anthropic API key'),
            (r'-----BEGIN [A-Z ]*PRIVATE KEY', 'a private key'),
        ):
            if re.search(pattern, blob):
                fail(where, '%s appears in a %s manifest' % (what, doc.get('kind')))


def main():
    if not SECRETS.exists():
        print('deploy/values-secrets.yaml is missing. Run `make bootstrap` first.')
        return 2

    try:
        import yaml  # noqa: F401
    except ImportError:
        print('PyYAML is required: pip install pyyaml')
        return 2

    for chart, profile, args in RENDERS:
        docs, raw = render(args)
        if docs is None:
            fail('%s/%s' % (chart, profile), 'helm template failed: %s' % ' '.join(raw))
            continue
        print('=== %s, %s values' % (chart, profile))
        check_render(chart, profile, docs, raw)

    print()
    if failures:
        print('%d of %d manifest checks FAILED:' % (len(failures), checks))
        for f in failures:
            print('  - %s' % f)
        return 1
    print('all %d manifest checks passed across %d renders' % (checks, len(RENDERS)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
