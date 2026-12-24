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
# A container that is still failing would make this run fail too, even when its cause is fixed.
[ "$(compose ps --format '{{.Health}}' server)" = healthy ] || set -- "$@" --force-recreate
if ! compose up "$@" --detach --wait --wait-timeout 120 server; then
  compose logs --tail 20 server >&2
  # Says why a service that runs is not ready.
  compose exec -T server occ status >&2 || true
  exit 1
fi
compose exec -T server occ doctor
printf '%s\n' 'Headless service ready. List projects with' \
  'docker compose -f docker-compose.headless.yml exec -T server occ project list'
