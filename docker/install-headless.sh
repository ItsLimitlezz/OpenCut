#!/bin/sh
# From a release checkout. No interactive prompts or host port bindings.
set -eu
cd "$(dirname "$0")/.."
image=--build
download=
agent=
web=
for option; do
  case "$option" in
    --reuse-image) image='--no-build --pull never' ;;
    # The image that GitHub built from this commit, instead of building it here.
    --download) download=yes ;;
    # Every run decides anew: without this option the container has no network.
    --agent) agent='-f docker-compose.headless.agent.yml' ;;
    --web) web='-f docker-compose.web.yml' ;;
    *) echo "Usage: $0 [--reuse-image | --download] [--agent] [--web]" >&2; exit 2 ;;
  esac
done
# The approved folders of this machine: docker/folders.sh.
folders=
[ ! -f docker-compose.folders.yml ] || folders='-f docker-compose.folders.yml'
# shellcheck disable=SC2086 # $agent, $web, $folders and $image are several words, or none.
compose() {
  docker compose -f docker-compose.headless.yml $agent $web $folders "$@"
}
docker compose version > /dev/null 2>&1 || {
  echo 'Docker Compose is missing. On Ubuntu: sudo apt-get install docker-compose-v2. On Debian 13: sudo apt-get install docker-compose. Elsewhere: https://docs.docker.com/compose/install/linux/' >&2
  exit 1
}
./docker/may-use-docker.sh
compose config --quiet # Otherwise each command below repeats what is missing in .env.
if [ -z "$web" ] && compose ps --all --format '{{.Service}}' | grep -qx web; then
  printf '%s\n' 'This server has the web editor. Add --web to keep it, or remove it first:' \
    'docker compose -f docker-compose.headless.yml -f docker-compose.web.yml rm --stop --force web' >&2
  exit 1
fi
if [ -n "$download" ]; then
  ./docker/server-image.sh --download "$(compose config --images server)"
  image='--no-build --pull never'
fi
if [ -n "$web" ]; then
  # So that nobody has to approve a folder in a terminal first. This does something only once.
  ./docker/folders.sh usual || echo 'The usual folders are not approved. The server works without them.' >&2
  [ ! -f docker-compose.folders.yml ] || folders='-f docker-compose.folders.yml'
fi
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
# With OCC_BRIEF, for get-server.sh: only what is wrong, because the person there has nothing to do with the rest.
if [ -z "${OCC_BRIEF-}" ]; then
  compose exec -T server occ doctor
else
  report=$(compose exec -T server occ doctor) || { printf '%s\n' "$report" >&2; exit 1; }
fi
if [ -n "$web" ]; then
  # Nobody builds the image of the proxy, so a new computer has to download it, whatever the options say about the
  # server.
  ./docker/pull-image.sh --if-missing "$(compose config --images web)" proxy
  # Docker does not notice a change of the Caddyfile, so that needs a new container. Without one the proxy goes
  # on, and an update cuts nobody off a second time.
  set -- --force-recreate
  if compose exec -T web cat /etc/caddy/Caddyfile < /dev/null 2> /dev/null | cmp -s - docker/Caddyfile; then set --; fi
  if ! compose up --pull missing --detach --wait --wait-timeout 60 --no-deps "$@" web; then
    compose logs --tail 20 web >&2
    exit 1
  fi
  # shellcheck disable=SC2016 # The container knows it.
  compose exec -T server sh -c 'echo "The web editor is at $OPENCHATCUT_WEB_ORIGIN"'
  [ -z "${OCC_BRIEF-}" ] || exit 0
  case "$(compose exec -T server occ user list)" in
    Nobody*) printf '%s\n' 'Make the first account, with a name of your own instead of anna:' \
      'docker compose -f docker-compose.headless.yml exec -T server occ user add anna --admin' ;;
  esac
  exit
fi
printf '%s\n' 'Headless service ready. List projects with' \
  'docker compose -f docker-compose.headless.yml exec -T server occ project list'
