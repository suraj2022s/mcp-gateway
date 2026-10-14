{{- define "platform.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "platform.fullname" -}}
{{- printf "%s-%s" .Release.Name (include "platform.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
The labels that do NOT identify a workload: provenance only.

Split out for the same reason as the store chart's equivalent. A metadata block
that already includes a component's selectorLabels gets name and instance from
there, so including the full set alongside it emitted those two keys twice.
Identical values, so nothing misbehaved and helm lint was content, but duplicate
keys make the document invalid YAML and a strict parser rejects it.

Use `platform.labels` where a resource has no component, and
`platform.<component>.selectorLabels` plus this where it has one.
*/}}
{{- define "platform.commonLabels" -}}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: urumi-platform
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{- define "platform.labels" -}}
app.kubernetes.io/name: {{ include "platform.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{ include "platform.commonLabels" . }}
{{- end -}}

{{- define "platform.gateway.selectorLabels" -}}
app.kubernetes.io/name: {{ include "platform.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: gateway
{{- end -}}

{{- define "platform.dashboard.selectorLabels" -}}
app.kubernetes.io/name: {{ include "platform.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: dashboard
{{- end -}}

{{- define "platform.postgres.selectorLabels" -}}
app.kubernetes.io/name: {{ include "platform.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: postgres
{{- end -}}

{{- define "platform.fx.selectorLabels" -}}
app.kubernetes.io/name: {{ include "platform.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: fx-mcp
{{- end -}}

{{- define "platform.gateway.service" -}}
{{- printf "%s-gateway" (include "platform.fullname" .) -}}
{{- end -}}

{{- define "platform.dashboard.service" -}}
{{- printf "%s-dashboard" (include "platform.fullname" .) -}}
{{- end -}}

{{- define "platform.postgres.service" -}}
{{- printf "%s-postgres" (include "platform.fullname" .) -}}
{{- end -}}

{{- define "platform.fx.service" -}}
{{- printf "%s-fx-mcp" (include "platform.fullname" .) -}}
{{- end -}}

{{/*
The upstream MCP servers the gateway registers for itself on first boot.

WHY THIS EXISTS

The brief requires that an admin opening the dashboard sees "the WooCommerce MCP
server already registered as the first server". Until this helper, nothing
registered anything: `upstreams.yaml` deployed the fx and reference workloads,
but a row in `upstream_servers` was only ever created by POST /api/servers. A
fresh install therefore came up with every pod healthy and an EMPTY dashboard,
and `make verify` failed on its "all upstreams report Connected" assertion
because there were none. The system only looked complete because the servers had
been added by hand during development.

The in-cluster URLs are built here rather than written in values, because they
carry the release name: hand-writing `urumi-platform-fx-mcp` in a values file
breaks the moment someone installs the chart under another release name. Stores
are the exception and ARE listed in values, since they are separate releases in
their own namespaces that this chart cannot name.

Emitted as JSON for SEED_SERVERS. `credentialFromEnv` names an environment
variable the gateway reads at boot, so the credential travels through the Secret
and never appears in a values file or a ConfigMap.
*/}}
{{- define "platform.seedServers" -}}
{{- $out := list -}}
{{- range .Values.seedServers -}}
{{- $out = append $out . -}}
{{- end -}}
{{- if .Values.fxMcp.enabled -}}
{{- $url := printf "http://%s.%s.svc.cluster.local:%v/mcp" (include "platform.fx.service" .) .Release.Namespace .Values.fxMcp.port -}}
{{- $out = append $out (dict "slug" "fx" "name" "Currency rates" "url" $url "credentialHeader" "Authorization" "credentialFromEnv" "FX_API_TOKEN") -}}
{{- end -}}
{{- if .Values.everything.enabled -}}
{{- $root := . -}}
{{- range .Values.everything.instances -}}
{{- $svc := printf "%s-everything-%s" (include "platform.fullname" $root) .name -}}
{{- $url := printf "http://%s.%s.svc.cluster.local:%v/mcp" $svc $root.Release.Namespace $root.Values.everything.port -}}
{{- $out = append $out (dict "slug" (printf "everything-%s" .name) "name" (printf "Reference server %s" (upper .name)) "url" $url) -}}
{{- end -}}
{{- end -}}
{{- toJson $out -}}
{{- end -}}

{{- define "platform.secretName" -}}
{{- printf "%s-secrets" (include "platform.fullname" .) -}}
{{- end -}}

{{/* The browser-facing origin for the dashboard. */}}
{{- define "platform.appUrl" -}}
{{- if .Values.externalPort -}}
{{- printf "%s://%s:%s" .Values.scheme .Values.host .Values.externalPort -}}
{{- else -}}
{{- printf "%s://%s" .Values.scheme .Values.host -}}
{{- end -}}
{{- end -}}

{{/*
Fail at render time on missing secrets, rather than letting the gateway start
and then refuse at runtime. Both checks exist: this one gives a clear message
during `helm install`, and the gateway's own check covers a Secret edited
outside Helm.
*/}}
{{- define "platform.requireSecrets" -}}
{{- if not .Values.secrets.postgresPassword -}}
{{- fail "secrets.postgresPassword is required — run `make bootstrap` to generate deploy/values-secrets.yaml, then pass it with -f" -}}
{{- end -}}
{{- if not .Values.secrets.apiKeyPepper -}}
{{- fail "secrets.apiKeyPepper is required — run `make bootstrap`. Rotating it later invalidates every issued API key." -}}
{{- end -}}
{{- if not .Values.secrets.credentialEncryptionKey -}}
{{- fail "secrets.credentialEncryptionKey is required — run `make bootstrap`. It must be base64 of exactly 32 bytes (openssl rand -base64 32)." -}}
{{- end -}}
{{- if not .Values.secrets.bootstrapAdminPassword -}}
{{- fail "secrets.bootstrapAdminPassword is required — run `make bootstrap`" -}}
{{- end -}}
{{- if and .Values.fxMcp.enabled (not .Values.secrets.fxApiToken) -}}
{{- fail "secrets.fxApiToken is required when fxMcp.enabled — the fx server refuses to start unauthenticated. Run `make bootstrap`." -}}
{{- end -}}
{{- end -}}
