#!/bin/sh
# From a release checkout. No interactive prompts or host port bindings.
set -eu
cd "$(dirname "$0")/.."
compose() {
  docker compose -f docker-compose.headless.yml "$@"
}
compose version >/dev/null
case "$#:${1-}" in
  0:) set -- --build ;;
  1:--reuse-image) set -- --no-build --pull never ;;
  *) echo "Usage: $0 [--reuse-image]" >&2; exit 2 ;;
esac
compose up "$@" --detach --wait --wait-timeout 120 server
compose exec -T server occ doctor
printf '%s\n' 'Headless service ready. List projects with' \
  'docker compose -f docker-compose.headless.yml exec -T server occ project list'
