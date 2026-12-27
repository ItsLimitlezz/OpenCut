#!/bin/sh
# Installs the web editor on this Linux computer, in one go:
#   curl -fsSL https://raw.githubusercontent.com/ItsLimitlezz/ctd-edit-studio/feat/ctd-brand/docker/get-server.sh | sh
# It does steps 2 to 4 of docker/WEB.md for a server at home, and turns on the update button. It can be run
# again after an error: it goes on where it stopped, and keeps the settings and everything in the library.
# Optional: OCC_DIR=<folder for the program>, OCC_WEB_HOST=<name or number at which people reach the server>.
# It also lets administrators choose folders of this computer in the editor. OCC_USUAL_FOLDERS=none turns that off.
set -eu

REPOSITORY=https://github.com/ItsLimitlezz/ctd-edit-studio.git
BRANCH=${OCC_BRANCH:-feat/ctd-brand}
NEEDED_GB=12

say() { printf '\n%s\n' "$*"; }
stop() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }

is_taken() { ss -Hltn "sport = :$1" 2> /dev/null | grep -q .; }

# The number of this computer in the network through which it reaches others, not that of a Docker network.
own_address() { ip -4 route get 1.1.1.1 2> /dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1; }

write_settings() {
  host=${OCC_WEB_HOST:-$(own_address)}
  [ -n "$host" ] || stop 'This computer has no address in a network. Run this again with OCC_WEB_HOST=<its number> in front of sh.'
  printf 'OCC_WEB_HOST=%s\nOCC_WEB_TLS=internal\n' "$host" > .env
  if is_taken 80 || is_taken 443; then
    say 'Another program uses port 80 or 443, so the editor gets the ports 8443 and 8080.'
    printf 'OCC_WEB_PORT=8443\nOCC_WEB_HTTP_PORT=8080\n' >> .env
  fi
}

occ() { docker compose -f docker-compose.headless.yml exec -T server occ "$@"; }

install() {
  dir=${OCC_DIR:-$HOME/ctd-edit-studio}
  # Docker knows a server by its name, not by its folder, so another copy would take the place of the first.
  other=$(docker ps --all --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME:-openchatcut-headless}" \
    --format '{{.Label "com.docker.compose.project.working_dir"}}' | grep -vxF "$dir" | head -n 1 || :)
  [ -z "$other" ] || stop "This computer already has a server, in $other. Update that one: see \"Update\" in docker/WEB.md."
  if [ -d "$dir/.git" ]; then
    cd "$dir"
    say "Going on in $dir"
    git pull --quiet --ff-only || stop "The program in $dir cannot be brought up to date. Look at: git -C $dir status"
  else
    [ ! -e "$dir" ] || stop "$dir exists already. Choose another folder with OCC_DIR=<folder> in front of sh."
    say "Downloading the program to $dir"
    git clone --quiet --branch "$BRANCH" "$REPOSITORY" "$dir"
    cd "$dir"
  fi
  [ -f .env ] || write_settings

  if [ -z "$(docker compose -f docker-compose.headless.yml ps --quiet server)" ]; then
    free=$(df -Pk "$(docker info --format '{{.DockerRootDir}}')" 2> /dev/null | awk 'NR == 2 { print int($4 / 1048576) }')
    [ "${free:-$NEEDED_GB}" -ge "$NEEDED_GB" ] || stop "There are only $free GB free where Docker keeps its files. The server needs about $NEEDED_GB GB."
  fi
  say 'Downloading and starting the server. This is about 1.2 GB, so it can take some minutes.'
  ./docker/install-headless.sh --web --download \
    || stop 'The reason is above. If the image was not found, GitHub is still building this version: run this again in five minutes.'

  # Without it the server still works, and is updated with a command.
  ./docker/update-helper.sh install || say 'The update button does not work yet. See "Update" in docker/WEB.md.'
  [ -z "${IS_NEW_IN_GROUP-}" ] || say 'Restart this computer once, so that the update button works, too.'

  case "$(occ user list)" in
    Nobody*)
      login=$(id -un | tr '[:upper:]' '[:lower:]')
      say 'Your account. Open this link in a browser and choose a password:'
      occ user add "$login" --admin
      say 'The browser warns the first time, because the server made its own certificate: choose Advanced, then Proceed.'
      ;;
    *) say 'Done. Log in with the account that you have.' ;;
  esac
}

# Ubuntu has Docker in one package and Compose in another.
has_all() { command -v git > /dev/null && command -v curl > /dev/null && docker compose version > /dev/null 2>&1; }

install_programs() {
  grep -qE '^ID="?ubuntu' "${OCC_OS_RELEASE:-/etc/os-release}" || return 0
  say 'Installing what the server needs. sudo may ask for your password.'
  sudo apt-get update -q
  # Docker from another source than Ubuntu brings its own Compose, and does not go together with this one.
  if command -v docker > /dev/null && ! dpkg -s docker.io > /dev/null 2>&1; then
    sudo apt-get install -yq git curl docker-compose-plugin
  else
    sudo apt-get install -yq git curl docker.io docker-compose-v2
  fi
}

main() {
  [ "$(uname -s)" = Linux ] || stop 'This needs a Linux computer.'
  [ "$(id -u)" != 0 ] || stop 'Run this as your normal user, without sudo. It asks for your password if it needs to.'
  has_all || install_programs
  has_all || stop 'Docker with Compose, git and curl are needed. Install Docker first: https://docs.docker.com/engine/install/'
  if ! docker info > /dev/null 2>&1; then
    # A membership in the group counts from the next login on, but for one command "sg" has it at once.
    [ -z "${IS_NEW_IN_GROUP-}" ] || stop 'Docker does not answer. Is it running? Try: sudo systemctl start docker'
    say 'Your user may not use Docker yet. sudo gives it the right to, and may ask for your password.'
    sudo usermod -aG docker "$(id -un)"
    self=$(mktemp)
    trap 'rm -f "$self"' EXIT
    curl -fsSL "https://raw.githubusercontent.com/ItsLimitlezz/ctd-edit-studio/$BRANCH/docker/get-server.sh" > "$self"
    IS_NEW_IN_GROUP=yes sg docker -c "sh '$self'"
    exit
  fi
  install
}

# In a function, so that a download that breaks off runs nothing.
main "$@" < /dev/null
