#!/bin/sh
# From a release checkout. No interactive prompts or host port bindings.
set -eu
cd "$(dirname "$0")/.."
image=--build
agent=
for option; do
  case "$option" in
    --reuse-image) image='--no-build --pull never' ;;
    # Every run decides anew: without this option the container has no network.
    --agent) agent='-f docker-compose.headless.agent.yml' ;;
    *) echo "Usage: $0 [--reuse-image] [--agent]" >&2; exit 2 ;;
  esac
done
# shellcheck disable=SC2086 # $agent and $image are several words, or none.
compose() {
  docker compose -f docker-compose.headless.yml $agent "$@"
}
compose version >/dev/null
compose config --quiet # Otherwise each command below repeats what is missing in .env.
# shellcheck disable=SC2086
set -- $image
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
