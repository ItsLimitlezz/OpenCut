#!/bin/sh
# Put the version in this checkout in place of the installed one, after a backup. If it does not
# become ready, the previous image comes back, with the library as it was if the new one changed it.
# After an interruption at any point, run this again: it first settles what was left.
set -eu
cd "$(dirname "$0")/.."

# "<phase> <previous image> <backup id> <library format>" of the last upgrade. The phases:
# switching: the new version is not known to work. settled: it works.
# restoring: the backup is being put back. returning: that is done or not needed.
state=docker/.upgrade-state
unfinished='This was not finished. Look at the error above, then run this again.'

say() {
  printf '%s\n' "$*" >&2
}
compose() {
  docker compose -f docker-compose.headless.yml "$@"
}
# In a container of its own, from the image that has the name now. Works without the service.
occ() {
  compose run --rm --no-deps -T server "$@" < /dev/null
}
health() {
  compose ps --format '{{.Health}}' server
}
library_format() {
  occ where --json | sed -n 's/.*"libraryFormat": *\([0-9][0-9]*\).*/\1/p'
}
back_up() {
  report=$(occ backup create --to /backup --json) || return
  backup=$(printf '%s\n' "$report" | sed -n 's/.*"id": *"\([^"]*\)".*/\1/p' | head -n 1)
  [ -n "$backup" ]
}
remember() {
  printf '%s\n' "$1 $previous $backup $format" > "$state.new"
  sync "$state.new"
  mv "$state.new" "$state"
}

go_back() {
  read -r phase previous backup format < "$state"
  docker image inspect "$previous" > /dev/null
  trap 'say "$unfinished"' EXIT
  if [ "$phase" != returning ]; then
    compose stop server
    if [ "$phase" != restoring ] && [ "$(library_format)" = "$format" ]; then
      say 'The previous version can read the library as it is, so nothing in it changes.'
    else
      remember restoring
      say "The new version changed the format of the library. Putting back the backup $backup from before the upgrade." \
        'Later changes are not in it. They stay in a folder "replaced-..." in the library.'
      occ backup restore "$backup" --from /backup --replace --keep-keys >&2
    fi
    remember returning
  fi
  docker tag "$previous" "$image"
  ./docker/install-headless.sh --reuse-image
  rm "$state"
  trap - EXIT
  say 'The previous version is running again.'
}

# Before the switch, the installed version only has to get its name back and to run.
keep_installed() {
  docker tag "$previous" "$image"
  docker start "$container" > /dev/null
  say "$1 The installed version stays as it was."
  exit 1
}

compose version > /dev/null
exec 9< docker-compose.headless.yml
flock -n 9 || { say 'Another upgrade is running.'; exit 1; }
image=$(compose config --images server)

case "$#:${1-}" in
  0:) ;;
  1:--rollback)
    [ -f "$state" ] || { say 'There is no upgrade to go back from.'; exit 1; }
    go_back
    exit ;;
  *) say "Usage: $0 [--rollback]"; exit 2 ;;
esac

if [ -f "$state" ]; then
  read -r phase previous backup format < "$state"
  tries=24
  while [ "$(health)" = starting ] && [ $((tries -= 1)) -gt 0 ]; do sleep 5; done
  if [ "$phase" = switching ] && [ "$(health)" = healthy ]; then
    remember settled
  elif [ "$phase" != settled ]; then
    say 'An earlier upgrade was interrupted, and its version is not ready. Going back first.'
    go_back
  fi
fi

# Not those of `compose run`, which an interruption can leave behind.
container=$(compose ps --all --format '{{.Name}}' server | grep -v -e '-server-run-' | head -n 1)
[ -n "$container" ] || { say 'No version is installed. Run ./docker/install-headless.sh instead.'; exit 1; }
previous=$(docker inspect --format '{{.Image}}' "$container")

compose build server || keep_installed 'The build failed.'
if [ "$(docker image inspect --format '{{.Id}}' "$image")" = "$previous" ]; then
  say 'This version is installed already.'
  exec ./docker/install-headless.sh --reuse-image
fi
say 'Making a backup. The service goes on meanwhile.'
back_up || keep_installed 'The backup failed.'
compose stop server || keep_installed 'The service did not stop.'
# Again, now that nothing changes any more. Only what is new since the first one takes time.
back_up || keep_installed 'The backup failed.'
format=$(library_format)
[ -n "$format" ] || keep_installed 'The library cannot be read.'

trap 'say "$unfinished"' EXIT
remember switching
# Only so that `docker image prune` spares it.
docker tag "$previous" "${image%:*}:previous"
if ./docker/install-headless.sh --reuse-image; then
  remember settled
  trap - EXIT
  say 'The new version is running. To go back to the previous one: ./docker/upgrade-headless.sh --rollback'
  exit
fi
say 'The new version did not become ready. Its log is above. Going back to the previous one.'
go_back
exit 1
