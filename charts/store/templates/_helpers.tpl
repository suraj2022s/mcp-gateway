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

{{- define "store.labels" -}}
app.kubernetes.io/name: {{ include "store.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: urumi-platform
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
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
