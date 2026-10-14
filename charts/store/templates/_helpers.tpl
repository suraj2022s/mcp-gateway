{{/*
Naming helpers. Every name is prefixed with the release so several stores can
coexist, even though in practice each store gets its own namespace.
*/}}

{{- define "store.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "store.fullname" -}}
{{- printf "%s-%s" .Release.Name (include "store.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
The labels that do NOT identify a workload: provenance only.

Split out because a metadata block that already includes a component's
selectorLabels gets name and instance from there, and including the full label
set alongside it emitted those two keys TWICE. Identical values, so nothing
misbehaved and `helm lint` was happy, but duplicate keys make the document
invalid YAML: kubeconform rejects all four affected resources, and so would
`kubectl apply --validate=strict` or anything else with a strict parser.

Use `store.labels` where a resource has no component, and
`store.<component>.selectorLabels` plus this where it has one.
*/}}
{{- define "store.commonLabels" -}}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: urumi-platform
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{- define "store.labels" -}}
app.kubernetes.io/name: {{ include "store.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{ include "store.commonLabels" . }}
{{- end -}}

{{- define "store.wordpress.selectorLabels" -}}
app.kubernetes.io/name: {{ include "store.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: wordpress
{{- end -}}

{{- define "store.mariadb.selectorLabels" -}}
app.kubernetes.io/name: {{ include "store.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: mariadb
{{- end -}}

{{- define "store.mcp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "store.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: woo-mcp
{{- end -}}

{{/* Service names, used for in-cluster DNS. */}}
{{- define "store.mariadb.service" -}}
{{- printf "%s-mariadb" (include "store.fullname" .) -}}
{{- end -}}

{{- define "store.wordpress.service" -}}
{{- printf "%s-wordpress" (include "store.fullname" .) -}}
{{- end -}}

{{- define "store.mcp.service" -}}
{{- printf "%s-woo-mcp" (include "store.fullname" .) -}}
{{- end -}}

{{- define "store.secretName" -}}
{{- printf "%s-secrets" (include "store.fullname" .) -}}
{{- end -}}

{{- define "store.mcpSecretName" -}}
{{- printf "%s-mcp-credentials" (include "store.fullname" .) -}}
{{- end -}}

{{/*
The browser-facing origin. WordPress stores this as WP_HOME/WP_SITEURL, and it
must match what the browser actually uses or WordPress issues canonical
redirects that break probes, assets and the REST API.
*/}}
{{- define "store.siteUrl" -}}
{{- if .Values.store.externalPort -}}
{{- printf "%s://%s:%s" .Values.store.scheme .Values.store.host .Values.store.externalPort -}}
{{- else -}}
{{- printf "%s://%s" .Values.store.scheme .Values.store.host -}}
{{- end -}}
{{- end -}}

{{/*
Host header value for probes and in-cluster REST calls. Port included when
non-standard, because WordPress compares host AND port when deciding whether to
redirect to its canonical URL.
*/}}
{{- define "store.hostHeader" -}}
{{- if .Values.store.externalPort -}}
{{- printf "%s:%s" .Values.store.host .Values.store.externalPort -}}
{{- else -}}
{{- .Values.store.host -}}
{{- end -}}
{{- end -}}

{{/*
Wait until the database is ready, without credentials.

A plain TCP connect to the MariaDB *Service* is a meaningful readiness check,
not a lazy one: a Service only routes to pods that pass their readiness probe,
and MariaDB's readiness probe is `healthcheck.sh --connect --innodb_initialized`.
So the connection succeeding means MariaDB is up AND InnoDB is initialised.

We do NOT use `mariadb-admin ping` here. It requires authentication and exits
non-zero with "Access denied", which makes the wait loop forever even though the
server is perfectly healthy. Passing credentials instead would put the root
password on a command line, where it would show up in `kubectl describe pod` —
the leak this chart avoids everywhere else.
*/}}
{{- define "store.waitForDb" -}}
- name: wait-for-db
  image: "{{ .Values.image.mariadb.repository }}:{{ .Values.image.mariadb.tag }}"
  imagePullPolicy: IfNotPresent
  command:
    - bash
    - -c
    - |
      host={{ include "store.mariadb.service" . }}
      echo "waiting for ${host}:3306 to accept connections (implies MariaDB passed readiness)"
      for i in $(seq 1 150); do
        if (exec 3<>/dev/tcp/${host}/3306) 2>/dev/null; then
          echo "database reachable after ${i} attempt(s)"
          exit 0
        fi
        sleep 2
      done
      echo "timed out waiting for ${host}:3306" >&2
      exit 1
  securityContext:
    allowPrivilegeEscalation: false
    # Declared here rather than inherited. This helper is included by BOTH the
    # bootstrap Job, whose pod pins uid 33, and the WordPress Deployment, whose
    # pod sets only fsGroup — so inheriting would give the two copies different
    # identities, and in the WordPress pod it would fall back to whatever the
    # MariaDB image defaults to. It needs no filesystem access: it opens a TCP
    # socket and exits.
    runAsUser: 33
    runAsGroup: 33
    runAsNonRoot: true
    capabilities:
      drop: ["ALL"]
  resources:
    requests: { cpu: 10m, memory: 32Mi }
    limits:   { cpu: 100m, memory: 64Mi }
{{- end -}}

{{/*
Refuse a WordPress replica count this chart cannot actually serve.

wp-content is a ReadWriteOnce PVC, and WordPress writes to it: plugin and theme
installs, uploads, and the bootstrap. A second replica therefore cannot mount it
on another node, so it sits Pending with `volume node affinity conflict` and no
hint as to why; scheduled onto the SAME node it shares the directory and two
WordPress instances race on plugin files instead.

Serving WordPress from more than one replica needs shared storage with a
ReadWriteMany access mode (NFS, EFS, Longhorn) or media offloaded to object
storage, which is a deployment decision rather than a values tweak. Failing the
render is the honest response: the alternative is an install that looks like it
worked and a pod that never starts.

MariaDB is the same shape for a different reason: a second replica would be a
second process writing one data directory, which corrupts it.
*/}}
{{- define "store.requireSingleWriter" -}}
{{- if gt (int .Values.wordpress.replicas) 1 -}}
{{- fail (printf "wordpress.replicas is %d, but wp-content is a ReadWriteOnce PVC that WordPress writes to, so a second replica cannot mount it. Serving more than one replica needs ReadWriteMany storage or offloaded media; see charts/store/templates/_helpers.tpl." (int .Values.wordpress.replicas)) -}}
{{- end -}}
{{- if gt (int .Values.mariadb.replicas) 1 -}}
{{- fail (printf "mariadb.replicas is %d. Two MariaDB processes writing one data directory corrupts it. Use a managed database or a replication-aware chart instead." (int .Values.mariadb.replicas)) -}}
{{- end -}}
{{- end -}}

{{/*
Fail fast on missing secrets rather than silently installing something
unreachable or insecure. `make bootstrap` generates these.
*/}}
{{- define "store.requireSecrets" -}}
{{- if not .Values.secrets.mariadbRootPassword -}}
{{- fail "secrets.mariadbRootPassword is required — run `make bootstrap` to generate deploy/values-secrets.yaml, then pass it with -f" -}}
{{- end -}}
{{- if not .Values.secrets.mariadbPassword -}}
{{- fail "secrets.mariadbPassword is required — run `make bootstrap`" -}}
{{- end -}}
{{- if not .Values.secrets.wpAdminPassword -}}
{{- fail "secrets.wpAdminPassword is required — run `make bootstrap`" -}}
{{- end -}}
{{- if not .Values.secrets.wpAuthKey -}}
{{- fail "WordPress salts are required (secrets.wpAuthKey …) — run `make bootstrap`. Without them the image generates random salts per container and every pod restart logs you out." -}}
{{- end -}}
{{- end -}}
