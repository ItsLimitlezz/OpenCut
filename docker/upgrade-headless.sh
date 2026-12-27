#!/bin/sh
# Put the version in this checkout in place of the installed one, after a backup. If it does not
# become ready, the previous image comes back, with the library as it was if the new one changed it.
# After an interruption at any point, run this again: it first settles what was left.
# Takes the options with which the service was installed, such as --agent or --web, and --download to take
# the image that GitHub built from this commit instead of building it here.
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
# shellcheck disable=SC2086 # $files and $options are several words, or none.
compose() {
  docker compose -f docker-compose.headless.yml $files "$@"
}
# shellcheck disable=SC2086
install() {
  ./docker/install-headless.sh --reuse-image $options
}
# In a container of its own, from the image that has the name now. Works without the service.
occ() {
  compose run --rm --no-deps -T server "$@" < /dev/null
}
health() {
  compose ps --format '{{.Health}}' server
}
# Empty if the library cannot be read. Fails if nobody could look.
library_format() {
  report=$(occ where --json) || return
  printf '%s\n' "$report" | sed -n 's/.*"libraryFormat": *\([0-9][0-9]*\).*/\1/p'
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
  sync "${state%/*}" # The new name of the file, too.
}
# Not those of `compose run`, which an interruption can leave behind.
installed_container() {
  compose ps --all --format '{{.Name}}' server | grep -v -e '-server-run-' | head -n 1
}
image_of() {
  docker inspect --format '{{.Image}}' "$1"
}

# A new Docker deletes an image at once when its last name goes to another one, also while its container
# runs. So the installed image has a name of its own from before the build until it is called "previous".
hold() {
  docker tag "$previous" "$held"
}
let_go() {
  docker rmi "$held" > /dev/null 2>&1 || :
}

# Upgrades used to call the image to go back to just "previous", and nobody would remove that name any more. It
# stays if another server on this computer may have to go back to it, or if nobody could look.
forget_old_names() {
  [ "$(docker ps --all --filter label=com.docker.compose.service=server \
    --format '{{.Label "com.docker.compose.project"}}' | sort -u)" != "$server" ] \
    || docker rmi "${image%:*}:previous" "${image%:*}:installed" > /dev/null 2>&1 || :
}

go_back() {
  read -r phase previous backup format < "$state"
  docker image inspect "$previous" > /dev/null
  if [ "$phase" = switching ] || [ "$phase" = settled ]; then
    # If nobody can look, the next lines say so, once the service has stopped.
    report=$(occ where --json 2> /dev/null) || report=
    case "$report" in
      *'"isMoving": true'*)
        say 'The server is moving its files to another folder. Wait for the end of that, then run this again.'
        exit 1
        ;;
      *'"isMoved": true'*)
        docker image inspect --format '{{json .Config.Env}}' "$previous" | grep -q OPENCHATCUT_DEFAULT_DATA_DIR= || {
          say 'The previous version only knows the own disk of the server, but the files are in another folder.' \
            'In the web editor, choose "Use the server'"'"'s own disk" in Settings, Storage, and move them. Then run this again.'
          exit 1
        }
        ;;
    esac
  fi
  trap 'say "$unfinished"' EXIT
  if [ "$phase" != returning ]; then
    compose stop server
    now=
    [ "$phase" = restoring ] || now=$(library_format)
    if [ "$now" = "$format" ]; then
      say 'The previous version can read the library as it is, so nothing in it changes.'
    else
      remember restoring
      say "The previous version cannot read the library as it is now. Putting back the backup $backup from before the upgrade." \
        'Later changes are not in it. They stay in a folder "replaced-..." in the library.'
      occ backup restore "$backup" --from /backup --replace --keep-keys >&2
    fi
    remember returning
  fi
  docker tag "$previous" "$image"
  ready=yes
  install || ready=no
  # Once it is installed, going back is done. If it had to be ready, it could stand in the way of every later upgrade.
  [ "$(image_of "$(installed_container)")" = "$previous" ] || exit 1
  rm "$state"
  let_go
  trap - EXIT
  if [ "$ready" = no ]; then
    say 'The previous version is installed again, but it is not ready either. Its log is above.' \
      "Solve that and run ./docker/install-headless.sh --reuse-image$options, or upgrade to a version that works."
    exit 1
  fi
  say 'The previous version is running again.'
}

# Before the switch, the installed version only has to get its name back and to run.
keep_installed() {
  docker tag "$previous" "$image"
  docker start "$container" > /dev/null
  let_go
  trap - EXIT
  say "$1 The installed version stays as it was."
  exit 1
}

has_agent=
has_web=
rollback=
download=
for option; do
  case "$option" in
    --rollback) rollback=yes ;;
    --download) download=yes ;;
    --agent) has_agent=yes ;;
    --web) has_web=yes ;;
    *) say "Usage: $0 [--rollback | --download] [--agent] [--web]"; exit 2 ;;
  esac
done
# In this order, as the installer does: the network of the second file replaces that of the first.
files="${has_agent:+ -f docker-compose.headless.agent.yml}${has_web:+ -f docker-compose.web.yml}"
# The approved folders of this machine: docker/folders.sh.
[ ! -f docker-compose.folders.yml ] || files="$files -f docker-compose.folders.yml"
options="${has_agent:+ --agent}${has_web:+ --web}"
compose version > /dev/null
exec 9< docker-compose.headless.yml
trap 'exit 1' HUP INT TERM # Otherwise the traps for EXIT would say nothing after Ctrl-C.
flock -n 9 || { say 'Another upgrade is running.'; exit 1; }
image=$(compose config --images server)
# With the name of this server in them, because another one on this computer may use the same image name.
server=$(compose config | sed -n 's/^name: //p')
held=${image%:*}:installed-$server
kept=${image%:*}:previous-$server

container=$(installed_container)
if [ -n "$container" ] && [ -z "$has_agent" ] \
  && docker inspect --format '{{json .Config.Env}}' "$container" | grep -q '"OPENCHATCUT_PROVIDER_KEYS_FILE='; then
  say 'This server has the built-in agent. Add --agent, or it would be off afterwards.' \
    "To switch it off, run ./docker/install-headless.sh --reuse-image$options first."
  exit 1
fi
if [ -z "$has_web" ] && compose ps --all --format '{{.Service}}' | grep -qx web; then
  say "This server has the web editor. Add --web, or it would be gone afterwards."
  exit 1
fi

if [ -n "$rollback" ]; then
  [ -f "$state" ] || { say 'There is no upgrade to go back from.'; exit 1; }
  go_back
  exit
fi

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

container=$(installed_container)
[ -n "$container" ] || { say 'No version is installed. Run ./docker/install-headless.sh instead.'; exit 1; }
previous=$(image_of "$container")

hold
if [ -n "$download" ]; then
  ./docker/server-image.sh --download "$image" || keep_installed 'The new version could not be downloaded.'
else
  compose build server || keep_installed 'The build failed.'
fi
[ -z "$has_web" ] || ./docker/pull-image.sh --if-missing "$(compose config --images web)" proxy || keep_installed 'The proxy could not be downloaded.'
if [ "$(docker image inspect --format '{{.Id}}' "$image")" = "$previous" ]; then
  let_go
  say 'This version is installed already.'
  install
  exit
fi
say 'Making a backup. The service goes on meanwhile.'
back_up || keep_installed 'The backup failed.'
# Before the stop, because only a new version changes the format, and nobody can work from then on.
format=$(library_format) || format=
[ -n "$format" ] || keep_installed 'The library cannot be read.'
trap 'say "$unfinished"' EXIT
compose stop server || keep_installed 'The service did not stop.'
# Again, now that nothing changes any more. Only what is new since the first one takes time.
back_up || keep_installed 'The backup failed.'

remember switching
docker tag "$previous" "$kept"
let_go
if install; then
  remember settled
  trap - EXIT
  forget_old_names
  say 'The new version is running. To go back to the previous one: ./docker/upgrade-headless.sh --rollback'"$options"
  exit
fi
say 'The new version did not become ready. Its log is above. Going back to the previous one.'
go_back
exit 1
