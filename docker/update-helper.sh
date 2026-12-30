#!/bin/sh
# Lets an administrator update this server with a button in the web editor. The web editor cannot do that
# itself, and must not: whoever controls Docker controls the machine. So this runs outside, asks the service
# every two seconds whether somebody pressed the button, and knows two words only: "check" and "update".
# What it installs is always the newest commit of the branch that this checkout follows.
#   update-helper.sh install [--agent]   starts it now and with the machine, for this user, without root
#   update-helper.sh remove              stops it for good
# server/web/updates.ts is the other side. Both use a folder inside the container, which goes with it.
set -eu
self=$(cd "$(dirname "$0")" && pwd)/update-helper.sh
cd "$(dirname "$self")/.."
export GIT_TERMINAL_PROMPT=0

UNIT=openchatcut-update.service
CHECK_SECONDS=${OCC_UPDATE_CHECK_SECONDS:-21600}
# While GitHub still builds the newest version, which takes a few minutes, or does not answer.
BUILDING_SECONDS=${OCC_UPDATE_BUILDING_SECONDS:-30}
# The commit from before an update. While this file exists, the update has not ended.
FROM=docker/.update-from
LOG=docker/.update-log

# The right to use Docker counts from the next login on, and all services of a user belong to the first one, which
# with "linger" is the start of the machine. "sg" has the right at once, so nobody has to restart the machine.
join_docker() {
  case "$(docker info 2>&1 > /dev/null)" in *'permission denied'*) ;; *) return 0 ;; esac
  [ -z "${OCC_JOINED-}" ] && command -v sg > /dev/null && id -nG "$(id -un)" | tr ' ' '\n' | grep -qx docker || return 0
  # shellcheck disable=SC2016 # For the shell that sg starts. The options are words without spaces.
  OCC_JOINED=yes OCC_SELF=$self OCC_OPTIONS=$* exec sg docker -c 'exec sh -c '"'"'exec "$OCC_SELF" run $OCC_OPTIONS'"'"
}

# What the web editor shows. See ServerUpdate in shared/hosted-editor.ts.
phase=idle
latest=
building=
error=

compose() {
  # Looks each time, because somebody can approve the first folder while this runs: docker/folders.sh.
  [ ! -f docker-compose.folders.yml ] || set -- -f docker-compose.folders.yml "$@"
  docker compose -f docker-compose.headless.yml -f docker-compose.web.yml "$@"
}

# One "name value" a line. Whoever reads it checks every line, so a strange title does no harm.
report() {
  echo "phase $phase"
  # During an update HEAD is what comes, not what runs.
  git log -1 --format='installed %H %cI' "$(cat "$FROM" 2> /dev/null || echo HEAD)"
  [ -z "$latest" ] || {
    git log -1 --format='latest %H %cI' "$latest"
    echo "count $(git rev-list --count --no-merges "HEAD..$latest")"
    git log --no-merges --max-count=20 --format='title %s' "HEAD..$latest"
  }
  [ -z "$building" ] || echo "building $building"
  [ -z "$error" ] || echo "error $error"
  [ "$error" != failed ] || tail -n 8 "$LOG" | sed 's/^/detail /'
}
publish() {
  # shellcheck disable=SC2016 # For the shell in the container.
  report | compose exec -T server sh -c '
    umask 077; mkdir -p /tmp/occ-update && cd /tmp/occ-update && cat > state.new && mv state.new state' 2> /dev/null
}

# Prints what somebody asked for, or nothing after so many seconds. Fails if the service does not run.
wait_for_request() {
  # Only the newest of these loops goes on, because one can outlive the helper that started it.
  # shellcheck disable=SC2016
  compose exec -T server sh -c '
    cd /tmp/occ-update || exit 1
    echo "$1" > owner
    left=$2
    while [ "$left" -gt 0 ]; do
      [ "$(cat owner)" = "$1" ] || exit 0
      : > alive
      if [ -f request ]; then cat request; rm -f request; exit 0; fi
      sleep 2
      left=$((left - 2))
    done' sh "$$-$(date +%s)" "$1" < /dev/null 2> /dev/null
}

look() {
  latest=
  building=
  error=
  branch=$(git symbolic-ref --quiet --short HEAD) || { error=no-branch; return; }
  git fetch --quiet --prune origin 2> /dev/null || { error=offline; return; }
  # The first servers were installed from the branch on which this was made. All of it is in main now, and so is what comes.
  [ "$(git config --get "branch.$branch.merge")" != refs/heads/feat/ctd-brand ] \
    || git branch --quiet --set-upstream-to=origin/main 2> /dev/null || :
  newest=$(git rev-parse --verify --quiet "$branch@{upstream}") || { error=no-branch; return; }
  if git merge-base --is-ancestor "$newest" HEAD; then return; fi
  git merge-base --is-ancestor HEAD "$newest" || { error=own-changes; return; }
  if docker manifest inspect "$(./docker/server-image.sh "$newest")" > /dev/null 2>&1; then latest=$newest; else building=$newest; fi
}

update() {
  look
  [ -n "$latest" ] || return 0
  phase=updating
  publish || :
  git rev-parse HEAD > "$FROM"
  if ! git merge --quiet --ff-only "$latest" 2> /dev/null; then
    rm "${FROM:?}"
    phase=idle
    error=own-changes
    return 0
  fi
  # The new version of this file does the rest, also if the machine stops in the middle. For that it has to be on the disk.
  sync
  exec "$self" run "$@"
}

finish_update() {
  phase=updating
  publish || :
  if ./docker/upgrade-headless.sh --web --download "$@" > "$LOG" 2>&1; then
    rm "${FROM:?}"
    look
  else
    # The version from before runs again, so the checkout goes back to it, too. This keeps changes of your own.
    git reset --quiet --keep "$(cat "$FROM")" 2>> "$LOG" || :
    rm "${FROM:?}"
    look
    error=failed
  fi
  phase=idle
}

run() {
  join_docker "$@"
  if [ -f "$FROM" ]; then finish_update "$@"; else look; fi
  while :; do
    # The service is away for a moment after a restart. A new container knows nothing yet.
    until publish; do sleep 5; done
    seconds=$CHECK_SECONDS
    # Also without a network, which is often not there yet when the machine starts.
    [ -z "$building" ] && [ "$error" != offline ] || seconds=$BUILDING_SECONDS
    request=$(wait_for_request "$seconds") || { sleep 5; continue; }
    case "$request" in
      update) update "$@" ;;
      *)
        phase=checking
        publish || :
        look
        phase=idle
        ;;
    esac
  done
}

units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
install_unit() {
  # Not set after "su", for example.
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  ./docker/may-use-docker.sh
  ./docker/server-image.sh > /dev/null
  compose config --quiet
  mkdir -p "$units"
  cat > "$units/$UNIT" << EOF
[Unit]
Description=Updates the CTD Edit Studio server when somebody presses the button in the web editor

[Service]
ExecStart="$(printf %s "$self" | sed 's/%/%%/g')" run$([ $# = 0 ] || printf ' %s' "$@")
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --quiet "$UNIT"
  systemctl --user restart "$UNIT"
  if [ "$(loginctl show-user "$(id -un)" --property Linger --value)" != yes ] && ! loginctl enable-linger; then
    echo 'It stops when you log out of this machine. To let it go on, run: sudo loginctl enable-linger '"$(id -un)" >&2
  fi
  echo 'An administrator can now update this server in the web editor: open the account menu at the top right.'
}

command=${1-}
[ $# = 0 ] || shift
for option; do [ "$option" = --agent ] || command=; done
case "$command" in
  run) run "$@" ;;
  install) install_unit "$@" ;;
  remove)
    systemctl --user disable --now --quiet "$UNIT" || :
    rm -f "${units:?}/${UNIT:?}"
    systemctl --user daemon-reload
    ;;
  *) echo "Usage: $0 install [--agent] | remove" >&2; exit 2 ;;
esac
