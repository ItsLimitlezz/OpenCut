#!/bin/sh
# Prints the fingerprint of the certificate that this server made for itself, in the form in which the desktop app
# shows it. Compare both before you trust the server in the app. See docker/WEB.md.
set -eu
cd "$(dirname "$0")/.."

certificate=$(docker compose -f docker-compose.headless.yml -f docker-compose.web.yml \
  exec -T web cat /data/caddy/pki/authorities/local/root.crt < /dev/null) || {
  printf '%s\n' 'This server has no certificate of its own yet. It needs OCC_WEB_TLS=internal in .env, and has to run.' >&2
  exit 1
}
printf '%s\n' "$certificate" | sed '/-----/d' | base64 -d | sha256sum \
  | cut -c 1-64 | tr a-f A-F | sed 's/../&:/g; s/:$//' | fold -w 24
