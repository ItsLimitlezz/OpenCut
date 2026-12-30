#!/bin/sh
# Installs the web editor on this Linux computer, in one go:
#   curl -fsSL https://raw.githubusercontent.com/ItsLimitlezz/ctd-edit-studio/main/docker/get-server.sh | sh
# It does steps 2 to 4 of docker/WEB.md for a server at home, and turns on the update button. It can be run
# again after an error or an interruption: it goes on where it stopped, and keeps the settings and everything
# in the library. If it stops, it says what to do next, to somebody who has never used a terminal.
# Optional: OCC_DIR=<folder for the program>, OCC_WEB_HOST=<name or number at which people reach the server>.
# It also lets administrators choose folders of this computer in the editor. OCC_USUAL_FOLDERS=none turns that off.
# .github/workflows/install-server.yml runs it on a new computer.
set -eu

REPOSITORY=https://github.com/ItsLimitlezz/ctd-edit-studio.git
BRANCH=${OCC_BRANCH:-main}
NEEDED_GB=12
AGAIN='Then run the same command again. It goes on where it stopped.'

say() { printf '\n%s\n' "$*"; }
# What happened, and then line by line what to do.
stop() {
  trap - EXIT
  printf '\nStopped: %s\n' "$1" >&2
  shift
  [ $# = 0 ] || printf '%s\n' "$@" >&2
  exit 1
}
# For what nobody thought of.
trap '[ $? = 0 ] || printf "\nStopped before the end. If there is an error above, solve that first.\n%s\n" "$AGAIN" >&2' EXIT
trap 'exit 130' HUP INT TERM

is_taken() { ss -Hltn "sport = :$1" 2> /dev/null | grep -q .; }

# The number of this computer in the network through which it reaches others, not that of a Docker network.
own_address() { ip -4 route get 1.1.1.1 2> /dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1; }

# The last value of a line in .env.
setting() { sed -n "s/^$1=//p" .env | tail -n 1; }

write_settings() {
  host=${OCC_WEB_HOST:-$(own_address)}
  [ -n "$host" ] || stop 'This computer has no number in a network, such as 192.168.1.20.' \
    'Connect it to your router with a cable or over Wi-Fi.' "$AGAIN"
  {
    printf 'OCC_WEB_HOST=%s\nOCC_WEB_TLS=internal\n' "$host"
    if is_taken 80 || is_taken 443; then
      https=8443
      while is_taken "$https"; do https=$((https + 1)); done
      http=8080
      while is_taken "$http"; do http=$((http + 1)); done
      say "Another program uses port 80 or 443, so the editor gets the ports $https and $http." >&2
      printf 'OCC_WEB_PORT=%s\nOCC_WEB_HTTP_PORT=%s\n' "$https" "$http"
    fi
  } > .env.new
  sync
  mv .env.new .env
}

# What was free on the first run may not be free now.
check_ports() {
  [ -z "$(compose ps --quiet --status running web)" ] || return 0
  for port in "$(setting OCC_WEB_PORT)" "$(setting OCC_WEB_HTTP_PORT)"; do
    [ -n "$port" ] || port=${default:-443}
    default=80
    is_taken "$port" || continue
    stop "Another program uses port $port, which the settings of the editor name." \
      'This shows which one it is:' "  sudo ss -ltnp 'sport = :$port'" \
      'Stop that program. Or give the editor other ports with this line:' \
      "  printf 'OCC_WEB_PORT=8443\\nOCC_WEB_HTTP_PORT=8080\\n' >> '$dir/.env'" "$AGAIN"
  done
}

compose() {
  # The approved folders of this computer: docker/folders.sh.
  [ ! -f docker-compose.folders.yml ] || set -- -f docker-compose.folders.yml "$@"
  docker compose -f docker-compose.headless.yml -f docker-compose.web.yml "$@"
}
occ() { compose exec -T server occ "$@"; }

# ── What the server needs ──

# Before the first question of sudo, and before anything runs.
check_computer() {
  [ "$(uname -s)" = Linux ] || stop 'This needs a Linux computer.' \
    'On Windows or a Mac, use the desktop app: https://github.com/ItsLimitlezz/ctd-edit-studio/releases'
  case "$(uname -m)" in
    x86_64 | amd64) ;;
    *) stop "This computer has a processor of the kind $(uname -m). The server needs one from Intel or AMD, so it does not run on a Raspberry Pi." 'Use another computer for it.' ;;
  esac
  [ "$(id -u)" != 0 ] || stop 'You are logged in as "root", or used sudo. Run this as a normal user, and without sudo. It asks for your password if it needs to.' \
    'If this computer has no normal user yet, make one with these two lines, for example with the name anna:' \
    '  adduser anna' '  usermod -aG sudo anna' 'Then log out, log in as anna, and run the same command again.'
}

may_use_sudo() {
  admins=sudo
  getent group sudo > /dev/null || admins=wheel
  # With "-", because root otherwise does not find its own programs.
  allow="usermod -aG $admins $user"
  if ! command -v sudo > /dev/null; then
    ! command -v apt-get > /dev/null || allow="apt-get update && apt-get install -y sudo && $allow"
    stop 'This computer has no "sudo", with which a normal user may install programs. This line changes that:' "  su - -c '$allow'" \
      'It asks for the password of "root", which was chosen when Linux was installed. Then restart the computer.' "$AGAIN"
  fi
  sudo true || stop 'sudo did not accept you, for the reason above.' \
    'If the password was wrong, run the same command again. It is the one with which you log in to this computer.' \
    'If you may not use sudo at all, this line changes that. It asks for the password of "root":' \
    "  su - -c '$allow'" 'Then restart the computer.' "$AGAIN"
}

# Where Docker keeps the image. The folder itself is not there before Docker is.
check_space() {
  root=$(docker info --format '{{.DockerRootDir}}' 2> /dev/null) || root=
  for folder in "$root" /var/lib/docker /var/lib; do [ ! -d "$folder" ] || break; done
  free=$(df -Pk "$folder" 2> /dev/null | awk 'NR == 2 { print int($4 / 1048576) }')
  [ "${free:-$NEEDED_GB}" -lt "$NEEDED_GB" ] || return 0
  set -- "There are only $free GB free on the disk where Docker keeps its files ($folder). The server needs about $NEEDED_GB GB."
  # The installer of Ubuntu Server gives Linux half of the disk or less.
  [ ! -e /dev/ubuntu-vg/ubuntu-lv ] || set -- "$@" 'Ubuntu often leaves a part of the disk unused. This line lets it use everything:' \
    '  sudo lvextend --resizefs --extents +100%FREE /dev/ubuntu-vg/ubuntu-lv'
  stop "$@" 'Make room, or use a computer with a larger disk. This shows what is full:' '  df -h' "$AGAIN"
}

has_all() { command -v git > /dev/null && command -v curl > /dev/null && docker compose version > /dev/null 2>&1; }

# A new computer updates itself right after its first start, and only one program at a time can do that. apt-get waits
# for its turn when it installs, but not when it gets the lists of what there is.
apt() { sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get -o DPkg::Lock::Timeout=900 "$@"; }

get_lists() {
  tries=180
  while :; do
    output=$(sudo env LC_ALL=C apt-get update -q 2>&1) || :
    case "$output" in *'Could not get lock'* | *'Unable to lock'*) ;; *) break ;; esac
    [ "$tries" != 180 ] || say 'This computer updates itself at the moment. Waiting until it is done.'
    [ $((tries -= 1)) -gt 0 ] || break
    sleep "${OCC_RETRY_SECONDS:-5}"
  done
  [ -n "$(apt-cache show docker.io 2> /dev/null)" ] && return
  printf '%s\n' "$output" >&2
  case "$output" in *Err:*) stop 'The list of programs that this computer can install does not arrive.' 'Check the internet connection.' "$AGAIN" ;; esac
  command -v add-apt-repository > /dev/null || by_hand
  stop 'Docker is not in the list of programs that this computer can install. This line switches on the part of Ubuntu in which it is:' \
    '  sudo add-apt-repository -y universe' "$AGAIN"
}

# Compose has another name in each distribution, and version 1 does not know this server.
compose_package() {
  for name in docker-compose-v2 docker-compose; do
    case "$(apt-cache show --no-all-versions "$name" 2> /dev/null | sed -n 's/^Version: //p')" in
      '' | 0* | 1.*) ;;
      *) echo "$name"; return ;;
    esac
  done
  return 1
}

install_programs() {
  command -v apt-get > /dev/null || by_hand
  say 'Installing what the server needs. sudo may ask for your password. While you type it, the terminal may show nothing.'
  may_use_sudo
  get_lists
  set -- git curl
  if ! docker compose version > /dev/null 2>&1; then
    # Docker from its makers brings its own Compose, and does not go together with that of the distribution.
    if dpkg -s docker-ce > /dev/null 2>&1; then
      set -- "$@" docker-compose-plugin
    else
      package=$(compose_package) || by_hand
      set -- "$@" docker.io "$package"
      # Debian has the command in a package of its own.
      [ -z "$(apt-cache show docker-cli 2> /dev/null)" ] || set -- "$@" docker-cli
    fi
  fi
  # Again after an installation that was interrupted: apt refuses to go on by itself.
  apt install -yq "$@" || { sudo env DEBIAN_FRONTEND=noninteractive dpkg --configure -a && apt install -yq "$@"; } || stop 'The programs above could not be installed.' \
    'Usually the internet was not there for a moment. Check the connection.' "$AGAIN"
}

by_hand() {
  # shellcheck disable=SC1090,SC1091 # Of this computer.
  kind=$(. "${OCC_OS_RELEASE:-/etc/os-release}" 2> /dev/null && echo " ${ID-} ${ID_LIKE-} ") || kind=
  set --
  case "$kind" in
    ' fedora '*) set -- 'sudo dnf install -y git curl' 'curl -fsSL https://get.docker.com | sudo sh' ;;
    *' rhel '* | *' centos '*) set -- 'sudo dnf install -y git curl dnf-plugins-core' \
      'sudo dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo' \
      'sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin' ;;
    *' arch '*) set -- 'sudo pacman -Syu --needed git curl docker docker-compose' ;;
    *suse*) set -- 'sudo zypper install -y git curl docker docker-compose' ;;
    *' debian '* | *' ubuntu '*) set -- 'sudo apt-get install -y git curl' 'curl -fsSL https://get.docker.com | sudo sh' ;;
  esac
  [ $# != 0 ] || stop 'The server needs Docker with Compose, git and curl, and this script cannot install them on this Linux.' \
    'Install them as this page says for your Linux: https://docs.docker.com/engine/install/' "$AGAIN"
  lines=$(printf '  %s\n' "$@" 'sudo systemctl enable --now docker')
  stop 'The server needs Docker, and on this Linux you have to install it yourself.' \
    'Copy these lines into the terminal, one after the other:' "$lines" "$AGAIN"
}

# ── The program ──

has_image() { docker manifest inspect "$(./docker/server-image.sh "$1")" > /dev/null 2>&1; }

no_github() {
  # A route in the new kind only.
  [ -n "$(own_address)" ] || [ -z "$(ip -6 route get 2606:4700:4700::1111 2> /dev/null)" ] \
    || stop 'This computer has only the new kind of internet address, IPv6, and GitHub can only be reached with the old kind, IPv4.' \
      'Look for "IPv4" in the settings of your router, or of the company that rents you this computer, and switch it on.' "$AGAIN"
  stop 'GitHub, from which the program comes, does not answer.' \
    'Open https://github.com in a browser. If that works, wait a minute. If not, check the internet connection of this computer.' "$AGAIN"
}

get_program() {
  if [ -d "$dir/.git" ]; then
    [ -f "$dir/docker/install-headless.sh" ] || stop "The program in $dir is not complete. Delete it with this line:" "  rm -rf '$dir'" 'Then run the same command again.'
    cd "$dir"
    say "Going on in $dir"
    git fetch --quiet || no_github
    # As docker/update-helper.sh does.
    [ "$(git config --get "branch.$(git symbolic-ref --quiet --short HEAD).merge")" != refs/heads/feat/ctd-brand ] \
      || git branch --quiet --set-upstream-to=origin/main 2> /dev/null || :
    # Not one that GitHub is still building.
    for commit in $(git rev-list --first-parent --max-count=10 'HEAD..@{upstream}'); do
      has_image "$commit" || continue
      git merge --quiet --ff-only "$commit" || stop "Files of the program in $dir were changed by hand, so it cannot be brought up to date." \
        'This line puts your changes aside, and keeps them:' "  git -C '$dir' stash" "$AGAIN"
      break
    done
    return
  fi
  rmdir "$dir" 2> /dev/null || :
  [ ! -e "$dir" ] || stop "There is something else in $dir already. Choose another folder, for example so:" \
    "  export OCC_DIR='$dir-2'" 'Then run the same command again.'
  say "Downloading the program to $dir"
  # Under another name until it is complete.
  part=$dir.download
  rm -rf "${part:?}"
  git clone --quiet --branch "$BRANCH" "$REPOSITORY" "$part" || no_github
  cd "$part"
  for commit in $(git rev-list --first-parent --max-count=10 HEAD); do
    has_image "$commit" || continue
    git reset --quiet --hard "$commit"
    break
  done
  # Otherwise a power cut in the next seconds could leave empty files under the final name.
  sync
  mv "$part" "$dir"
  cd "$dir"
}

# ── Docker ──

# Goes on in a new process, if this user has just got the right to use Docker.
reach_docker() {
  error=$(docker info 2>&1 > /dev/null) && return
  case "$error" in
    *'permission denied'*) ;;
    *)
      say 'Docker does not run yet. Starting it. sudo may ask for your password.'
      may_use_sudo
      # If Docker was removed and installed again without a restart, its old socket no longer works, and it gave up.
      sudo systemctl reset-failed docker.socket docker 2> /dev/null || :
      sudo systemctl restart docker.socket 2> /dev/null || :
      sudo systemctl enable --now docker || :
      sudo docker info > /dev/null || stop 'Docker does not start, for the reason above. Restart this computer.' "$AGAIN" \
        'If it ends here once more, this shows what is wrong:' '  sudo journalctl -u docker -n 30 --no-pager'
      ! docker info > /dev/null 2>&1 || return 0
      ;;
  esac
  [ -z "${IS_NEW_IN_GROUP-}" ] || stop 'You may use Docker, but only from your next login on. Restart this computer.' "$AGAIN"
  if ! id -nG "$user" | tr ' ' '\n' | grep -qx docker; then
    say 'Your user may not use Docker yet. sudo gives it the right to, and may ask for your password.'
    may_use_sudo
    if ! getent group docker > /dev/null; then
      sudo groupadd --system docker
      # The Docker that the installer of Ubuntu Server offers comes without the group. It looks for it when it starts,
      # but after a mere restart it still sees the old list of groups.
      if sudo snap disable docker > /dev/null 2>&1; then sudo snap enable docker > /dev/null; else sudo systemctl restart docker; fi || :
      tries=60
      until sudo docker info > /dev/null 2>&1 || [ $((tries -= 1)) = 0 ]; do sleep 1; done
    fi
    sudo usermod -aG docker "$user"
  fi
  # The membership counts from the next login on, but for one command "sg" has it at once.
  command -v sg > /dev/null || stop 'You may use Docker from your next login on. Restart this computer.' "$AGAIN"
  trap - EXIT
  # shellcheck disable=SC2016 # For the shell that sg starts.
  OCC_DIR=$dir OCC_SELF=$dir/docker/get-server.sh IS_NEW_IN_GROUP=yes exec sg docker -c 'exec sh "$OCC_SELF"'
}

# A service of a user stops when the user logs out, and does not start with the computer. Early, because sudo may ask.
let_helper_stay() {
  [ "$(loginctl show-user "$user" --property Linger --value 2> /dev/null)" != yes ] || return 0
  loginctl --no-ask-password enable-linger 2> /dev/null || sudo loginctl enable-linger "$user" || :
}

# ── The server ──

# The settings keep the number of the computer, but a router may give it another one.
show_address() {
  host=$(setting OCC_WEB_HOST)
  now=$(own_address)
  if [ -n "$now" ] && printf '%s\n' "$host" | grep -qxE '[0-9.]+' && ! ip -4 -o addr show | grep -qF " $host/"; then
    say "The settings say that people reach this computer at $host, but its number is $now now. If the editor does not open, run these two lines:"
    printf '  %s\n' "sed -i 's/^OCC_WEB_HOST=.*/OCC_WEB_HOST=$now/' '$dir/.env'" "cd '$dir' && ./docker/install-headless.sh --web --reuse-image"
  fi
  say 'In the settings of your router, let this computer keep its number. Otherwise the address of the editor changes one day.'
}

# The first account that has no password yet gets a new link: whoever closed the window has lost the old one.
show_account() {
  people=$(occ user list --json)
  if printf '%s\n' "$people" | grep -qE '"state": "(active|disabled)"'; then
    say 'Done. Log in with the account that you have.'
    return
  fi
  login=$(printf '%s\n' "$people" | sed -n 's/^ *"login": "\(.*\)",*$/\1/p' | head -n 1)
  say 'Your account. Open this link in a browser and choose a password:'
  if [ -n "$login" ]; then
    occ user reset "$login"
  else
    # A login has less characters to choose from than the name of a user.
    login=$(printf %s "$user" | LC_ALL=C tr '[:upper:]' '[:lower:]' | LC_ALL=C sed 's/[^a-z0-9._-]//g; s/^[^a-z0-9]*//' | cut -c 1-64)
    occ user add "${login:-admin}" --admin
  fi
  say 'The browser warns the first time, because the server made its own certificate: choose Advanced, then Proceed.'
}

# Whether somebody may have worked with this server. Without an answer that is safer to believe, unless its container
# has never run and no earlier installation got as far as the update helper.
has_people() {
  case "$(occ user list 2> /dev/null)" in
    Nobody*) return 1 ;;
    ?*) return 0 ;;
  esac
  [ ! -f docker/.upgrade-state ] && [ ! -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/openchatcut-update.service" ] || return 0
  ! has_never_run
}
has_never_run() {
  container=$(compose ps --all --quiet server | head -n 1)
  [ -n "$container" ] && docker inspect --format '{{.State.StartedAt}}' "$container" | grep -q '^0001-'
}

start_server() { OCC_BRIEF=yes "./docker/$script" --web --download; }

install() {
  # Docker knows a server by its name, not by its folder, so another copy would take the place of the first.
  other=$(docker ps --all --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME:-openchatcut-headless}" \
    --format '{{.Label "com.docker.compose.project.working_dir"}}' | grep -vxF "$dir" | head -n 1 || :)
  [ -z "$other" ] || stop "This computer already has a server, in $other. Update that one with these lines:" \
    "  cd '$other'" '  git pull' '  ./docker/upgrade-headless.sh --web --download'
  # Once only: a download that was interrupted has taken a part of the space already.
  if [ ! -f .env ]; then
    check_space
    write_settings
  fi
  check_ports
  let_helper_stay

  # Whoever has worked with it gets a new version with a backup before, and a way back. A server that nobody could
  # start has nothing to go back to.
  script=install-headless.sh
  if [ -n "$(compose ps --all --quiet server)" ] && has_people; then script=upgrade-headless.sh; fi
  say 'Downloading and starting the server. This is about 1.2 GB, so it can take some minutes.'
  # A container that has never run may have a broken image, for example from a power cut.
  start_server || {
    [ "$script" = install-headless.sh ] && has_never_run \
      && say 'The server cannot even start, so its download may be broken. It comes once more, from the beginning.' \
      && ./docker/pull-image.sh --forget "$(compose config --images server)" && start_server
  } || stop 'The server does not run yet. The reason is above.' "$AGAIN" 'If it ends here once more, send the lines above to somebody who can help you.'

  # Without it the server still works, and is updated with a command.
  ./docker/update-helper.sh install || say 'The server works, but its update button does not yet. See "Update" in docker/WEB.md.'
  show_account
  show_address
  printf '%s\n' 'How to stop the warning, invite others and make backups: https://github.com/ItsLimitlezz/ctd-edit-studio/blob/main/docker/WEB.md#5-trust-the-server'
}

main() {
  user=$(id -un)
  dir=${OCC_DIR:-$HOME/ctd-edit-studio}
  check_computer
  if ! has_all; then
    check_space
    install_programs
  fi
  has_all || by_hand
  [ -n "${IS_NEW_IN_GROUP-}" ] || get_program
  cd "$dir"
  reach_docker
  install
}

# In a function, so that a download that breaks off runs nothing.
main "$@" < /dev/null
