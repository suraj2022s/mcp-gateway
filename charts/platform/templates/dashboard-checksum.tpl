{{/*
Hash input for the dashboard pod annotation.

A template that hashes the file it lives in recurses until Helm gives up, which
is why the nginx config's hash input is isolated here instead.
*/}}
{{- define "platform.dashboardChecksumInput" -}}
{{ .Values.image.dashboard.tag }}
{{- end -}}
