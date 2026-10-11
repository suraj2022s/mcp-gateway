{{- define "platform.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "platform.fullname" -}}
{{- printf "%s-%s" .Release.Name (include "platform.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "platform.labels" -}}
app.kubernetes.io/name: {{ include "platform.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: urumi-platform
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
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
