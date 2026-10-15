{{/*
The dashboard's nginx configuration, and the checksum that forces a pod restart
when it changes.

WHY THE CONFIG LIVES IN A NAMED TEMPLATE

Because the checksum has to hash the thing it claims to. This annotation was

  checksum/nginx: {{ include "platform.dashboardChecksumInput" . | sha256sum }}

and that helper hashed `.Values.image.dashboard.tag` -- the IMAGE TAG. So it
restarted the pod when the image changed, which Kubernetes already does on its
own because the image field is part of the pod spec, and it did nothing at all
when the nginx config changed, which is the only reason a checksum annotation
exists.

The consequence is worse than a no-op, because of how the config is mounted. It
goes in with `subPath`, and a subPath mount does NOT receive ConfigMap updates --
the file in a running container is frozen at creation. So editing this config
produced: a ConfigMap that updated, a pod template that did not change, no new
pod, `helm upgrade` reporting "deployed", `kubectl rollout status` reporting
"successfully rolled out", and nginx still serving the previous configuration.
Every signal said it had worked.

That is how it was found: six security headers were added here, the chart was
upgraded, and a scan of the running dashboard reported all six still missing.

Defining the config here and including it in BOTH places means the hash and the
file cannot drift. The image tag stays in the hash as well, which is harmless
and matches what the old helper's name suggested it did.
*/}}
{{- define "platform.dashboardNginxConf" -}}
server {
  listen 8080;
  server_name _;
  root /usr/share/nginx/html;
  index index.html;

  # The scan also found the exact nginx version in the Server header. There
  # is no reason to tell a stranger which build to look up.
  server_tokens off;

  # SECURITY HEADERS, REPEATED IN EVERY LOCATION THAT SETS ANY HEADER.
  #
  # nginx inherits add_header from an outer level ONLY IF the current level
  # declares no add_header of its own. Both /assets/ and /index.html set
  # Cache-Control, so a server-level block would be silently discarded for
  # exactly the two paths a browser always fetches. Repetition here is not
  # redundancy; it is the directive working the way it documents.
  #
  # The scan that prompted this found the dashboard serving none of these.
  #
  # style-src allows 'unsafe-inline' because React writes inline style
  # attributes from its inline style prop. That weakens CSP for STYLES and not for
  # scripts, and script injection is the risk this is here for -- the
  # threat model already assumes an upstream may put hostile text in a tool
  # name or description, and that text is rendered in this UI.
  add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'" always;
  add_header X-Content-Type-Options "nosniff" always;
  add_header Referrer-Policy "no-referrer" always;
  add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
{{- if .Values.ingress.tls.enabled }}
  # Gated on TLS for the same reason as HSTS below, and for one extra one.
  #
  # A browser only honours COOP on a "potentially trustworthy" origin, which
  # means HTTPS or literally localhost. Over plain http it is not merely
  # inert -- Chrome logs a red console error saying it ignored the header. On a
  # local deployment that is a permanent error in the console of a page that is
  # working perfectly, which is noise in a demo and a thing to explain away
  # rather than a thing that protects anyone. Sent where it has effect.
  add_header Cross-Origin-Opener-Policy "same-origin" always;
{{- end }}
  # frame-ancestors above is the modern control; this is for browsers that
  # still only understand the old header.
  add_header X-Frame-Options "DENY" always;
{{- if .Values.ingress.tls.enabled }}
  # Only when TLS is actually on. Browsers ignore HSTS over plain http, and
  # sending it from a local http deployment would be a promise this deployment
  # cannot keep. Conditioned the same way as COOKIE_SECURE.
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
{{- end }}

  # Single-page app: unknown paths serve index.html so client-side routing
  # works on a hard refresh, rather than returning 404.
  location / {
    try_files $uri $uri/ /index.html;
  }

  # Hashed asset filenames are immutable, so they can be cached hard.
  location /assets/ {
    expires 1y;
    add_header Cache-Control "public, immutable";
  # SECURITY HEADERS, REPEATED IN EVERY LOCATION THAT SETS ANY HEADER.
  #
  # nginx inherits add_header from an outer level ONLY IF the current level
  # declares no add_header of its own. Both /assets/ and /index.html set
  # Cache-Control, so a server-level block would be silently discarded for
  # exactly the two paths a browser always fetches. Repetition here is not
  # redundancy; it is the directive working the way it documents.
  #
  # The scan that prompted this found the dashboard serving none of these.
  #
  # style-src allows 'unsafe-inline' because React writes inline style
  # attributes from its inline style prop. That weakens CSP for STYLES and not for
  # scripts, and script injection is the risk this is here for -- the
  # threat model already assumes an upstream may put hostile text in a tool
  # name or description, and that text is rendered in this UI.
  add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'" always;
  add_header X-Content-Type-Options "nosniff" always;
  add_header Referrer-Policy "no-referrer" always;
  add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
{{- if .Values.ingress.tls.enabled }}
  # Gated on TLS for the same reason as HSTS below, and for one extra one.
  #
  # A browser only honours COOP on a "potentially trustworthy" origin, which
  # means HTTPS or literally localhost. Over plain http it is not merely
  # inert -- Chrome logs a red console error saying it ignored the header. On a
  # local deployment that is a permanent error in the console of a page that is
  # working perfectly, which is noise in a demo and a thing to explain away
  # rather than a thing that protects anyone. Sent where it has effect.
  add_header Cross-Origin-Opener-Policy "same-origin" always;
{{- end }}
  # frame-ancestors above is the modern control; this is for browsers that
  # still only understand the old header.
  add_header X-Frame-Options "DENY" always;
{{- if .Values.ingress.tls.enabled }}
  # Only when TLS is actually on. Browsers ignore HSTS over plain http, and
  # sending it from a local http deployment would be a promise this deployment
  # cannot keep. Conditioned the same way as COOKIE_SECURE.
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
{{- end }}
  }

  # index.html must never be cached, or a deploy leaves browsers pointing
  # at asset filenames that no longer exist.
  location = /index.html {
    add_header Cache-Control "no-store";
  # SECURITY HEADERS, REPEATED IN EVERY LOCATION THAT SETS ANY HEADER.
  #
  # nginx inherits add_header from an outer level ONLY IF the current level
  # declares no add_header of its own. Both /assets/ and /index.html set
  # Cache-Control, so a server-level block would be silently discarded for
  # exactly the two paths a browser always fetches. Repetition here is not
  # redundancy; it is the directive working the way it documents.
  #
  # The scan that prompted this found the dashboard serving none of these.
  #
  # style-src allows 'unsafe-inline' because React writes inline style
  # attributes from its inline style prop. That weakens CSP for STYLES and not for
  # scripts, and script injection is the risk this is here for -- the
  # threat model already assumes an upstream may put hostile text in a tool
  # name or description, and that text is rendered in this UI.
  add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'" always;
  add_header X-Content-Type-Options "nosniff" always;
  add_header Referrer-Policy "no-referrer" always;
  add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;
{{- if .Values.ingress.tls.enabled }}
  # Gated on TLS for the same reason as HSTS below, and for one extra one.
  #
  # A browser only honours COOP on a "potentially trustworthy" origin, which
  # means HTTPS or literally localhost. Over plain http it is not merely
  # inert -- Chrome logs a red console error saying it ignored the header. On a
  # local deployment that is a permanent error in the console of a page that is
  # working perfectly, which is noise in a demo and a thing to explain away
  # rather than a thing that protects anyone. Sent where it has effect.
  add_header Cross-Origin-Opener-Policy "same-origin" always;
{{- end }}
  # frame-ancestors above is the modern control; this is for browsers that
  # still only understand the old header.
  add_header X-Frame-Options "DENY" always;
{{- if .Values.ingress.tls.enabled }}
  # Only when TLS is actually on. Browsers ignore HSTS over plain http, and
  # sending it from a local http deployment would be a promise this deployment
  # cannot keep. Conditioned the same way as COOKIE_SECURE.
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
{{- end }}
  }

  location = /healthz {
    access_log off;
    return 200 "ok\n";
  }
}
{{- end -}}

{{- define "platform.dashboardChecksumInput" -}}
{{ .Values.image.dashboard.tag }}
{{ include "platform.dashboardNginxConf" . }}
{{- end -}}
