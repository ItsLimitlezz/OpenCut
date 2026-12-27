#!/bin/bash
# Installs the server on a computer that has nothing, the way a person does it: docker/get-server.sh from a pipe, in a
# terminal, as a user whose name has a capital letter and who has to type a password for sudo. Then it logs in,
# starts everything again, and updates once with the button. .github/workflows/install-server.yml runs these in turn:
#   new-computer-smoke.sh prepare     removes Docker and git, makes the user, and puts a copy of this repository in
#                                     the place of that on GitHub, so that this commit is the newest version
#   new-computer-smoke.sh install     installs this commit, and logs in with the link
#   new-computer-smoke.sh restart     as after a restart of the computer
#   new-computer-smoke.sh update      installs the version before this one, and updates it
#   new-computer-smoke.sh explain     what can help after an error
# ONLY for a computer that is thrown away afterwards: it deletes everything in Docker.
set -euo pipefail
cd "$(dirname "$0")/.."

PERSON=Berta
PASSWORD='correct horse 1'
HOME_OF=/home/$PERSON
SERVER=$HOME_OF/ctd-edit-studio
ORIGIN=/srv/ctd-edit-studio.git
WORK=/srv/new-computer
BRANCH=feat/ctd-brand
SOURCE=https://github.com/ItsLimitlezz/ctd-edit-studio.git

fail() { echo "FAILED: $*" >&2; exit 1; }
compose() { sudo docker compose --project-directory "$SERVER" -f "$SERVER/docker-compose.headless.yml" -f "$SERVER/docker-compose.web.yml" "$@"; }
occ() { compose exec -T server occ "$@" < /dev/null; }
until_true() {
  local what=$1 end=$((SECONDS + $2))
  shift 2
  until "$@" > /dev/null 2>&1; do
    [ "$SECONDS" -lt "$end" ] || fail "$what"
    sleep 2
  done
  echo "ok: $what"
}

# A login of its own, with a terminal. What it prints also goes into a file, which has the link.
as_person() {
  sudo rm -f "$WORK/output"
  PASSWORD=$PASSWORD expect -f - -- ssh -tt -i "$WORK/key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    "$PERSON@localhost" "$1" << 'EXPECT' | tee "$WORK/output"
set timeout 1800
spawn -noecho {*}$argv
expect {
  -nocase -re {password[^\n]*: ?$} { sleep 0.5; send -- "$env(PASSWORD)\r"; exp_continue }
  timeout { puts "\nNothing happened for half an hour."; exit 1 }
  eof
}
exit [lindex [wait] 3]
EXPECT
}
get_server() { as_person "cat $WORK/get-server.sh | sh"; }

# The newest version of the pretended GitHub.
offer() { sudo -u "$PERSON" git -C "$ORIGIN" update-ref "refs/heads/$BRANCH" "$1"; }

# Everything that a browser does, from the link to an export. The program comes from the image, so nothing is installed.
log_in() {
  compose cp web:/data/caddy/pki/authorities/local/root.crt "$WORK/server.crt"
  sudo chmod 644 "$WORK/server.crt"
  sudo docker run --rm --interactive --network host -e NODE_EXTRA_CA_CERTS=/server.crt -v "$WORK/server.crt:/server.crt:ro" \
    -v "$PWD/docker/web-smoke.mjs:/web-smoke.mjs:ro" --entrypoint node "$(compose config --images server)" /web-smoke.mjs
}
# The installer takes another port when a program of this computer has 80 or 443, as sometimes on those of GitHub.
login_page_opens() {
  local host port
  host=$(sudo sed -n 's/^OCC_WEB_HOST=//p' "$SERVER/.env")
  port=$(sudo sed -n 's/^OCC_WEB_PORT=//p' "$SERVER/.env")
  curl --silent --show-error --fail --cacert "$WORK/server.crt" --output "$WORK/login.html" "https://$host:${port:-443}/login" \
    && grep -q '<input id="password"' "$WORK/login.html"
}
# The helper shows every two seconds that it is there.
# shellcheck disable=SC2016 # For the shell in the container.
helper_works() { compose exec -T server sh -c '[ -f /tmp/occ-update/state ] && [ -n "$(find /tmp/occ-update/alive -newermt "-10 seconds")" ]' < /dev/null; }
installed() { sudo -u "$PERSON" git -C "$SERVER" rev-parse HEAD; }
image_that_runs() { sudo docker inspect --format '{{.Image}}' "$(compose ps --quiet server)"; }
is_updated() {
  [ "$(installed)" = "$1" ] && [ "$(image_that_runs)" != "$2" ] && helper_works \
    && compose exec -T server grep -qx 'phase idle' /tmp/occ-update/state < /dev/null
}

prepare() {
  sudo apt-get update -q
  sudo apt-get install -yq expect openssh-server
  sudo systemctl start ssh
  sudo install -d -o "$(id -un)" "$WORK"
  sudo rm -rf "$ORIGIN"
  sudo git clone --quiet --bare . "$ORIGIN"
  git rev-parse HEAD > "$WORK/this"
  sudo git -C "$ORIGIN" update-ref "refs/heads/$BRANCH" "$(cat "$WORK/this")"
  local commit image
  for commit in $(git rev-list --first-parent --max-count=30 HEAD^); do
    image=$(./docker/server-image.sh "$commit")
    if sudo docker manifest inspect "$image" > /dev/null 2>&1; then echo "$commit" > "$WORK/before"; break; fi
  done
  [ -f "$WORK/before" ] || fail 'None of the 30 versions before this one has an image.'
  cp docker/get-server.sh "$WORK/"
  sudo git config --system "url.file://$ORIGIN.insteadOf" "$SOURCE"

  dpkg-query -W -f '${Package}\n' | grep -E '^(docker|moby|containerd|runc|podman|buildah|git$|git-)' | xargs -r sudo env DEBIAN_FRONTEND=noninteractive apt-get purge -yq
  sudo rm -rf /var/lib/docker /var/lib/containerd /etc/docker /usr/libexec/docker /usr/local/lib/docker /usr/local/bin/docker-compose /etc/apt/sources.list.d/docker*
  ! getent group docker > /dev/null || sudo groupdel docker
  hash -r
  for program in docker git; do ! command -v "$program" || fail "$program is still there"; done

  # GitHub sets these for everybody, with the folders of the user that runs this.
  sudo sed -i '/^XDG_/d' /etc/environment
  sudo useradd --create-home --shell /bin/bash --groups sudo "$PERSON"
  echo "$PERSON:$PASSWORD" | sudo chpasswd
  ssh-keygen -q -t ed25519 -N '' -f "$WORK/key"
  sudo install -d -o "$PERSON" -g "$PERSON" -m 700 "$HOME_OF/.ssh"
  sudo install -o "$PERSON" -g "$PERSON" -m 600 "$WORK/key.pub" "$HOME_OF/.ssh/authorized_keys"
  sudo chown -R "$PERSON" "$ORIGIN"
  df -h /
}

install_this() {
  get_server
  until_true 'the update helper reaches Docker, without a restart' 60 helper_works
  [ "$(installed)" = "$(cat "$WORK/this")" ] || fail 'Another version was installed.'
  grep -o 'https://[^ ]*/invite#[^[:space:]]*' "$WORK/output" | log_in
  until_true 'the login page opens' 30 login_page_opens
}

restart() {
  sudo systemctl restart docker "user@$(id -u "$PERSON")"
  until_true 'the login page opens after a restart' 180 login_page_opens
  until_true 'the update helper is there after a restart' 60 helper_works
}

update() {
  local before this image
  before=$(cat "$WORK/before")
  this=$(cat "$WORK/this")
  compose down --volumes
  sudo rm -rf "$SERVER"
  offer "$before"
  get_server
  [ "$(installed)" = "$before" ] || fail 'Another version was installed.'
  image=$(image_that_runs)
  grep -o 'https://[^ ]*/invite#[^[:space:]]*' "$WORK/output" | log_in
  until_true 'the update helper is there' 60 helper_works
  offer "$this"
  # What the button in the editor does.
  compose exec -T server sh -c 'echo update > /tmp/occ-update/request' < /dev/null
  until_true 'the button installs this version' 900 is_updated "$this" "$image"
  until_true 'the login page opens after the update' 60 login_page_opens
  occ user list | grep -i "$PERSON" | grep -w active || fail 'The account is gone.'
  occ user add after | log_in
}

explain() {
  set +e
  df -h /
  sudo ss -ltnp 'sport = :80 or sport = :443'
  sudo docker ps --all
  compose logs --tail 60
  sudo tail -n 40 "$SERVER/docker/.update-log"
  sudo journalctl --no-pager -n 40 "_SYSTEMD_USER_UNIT=openchatcut-update.service"
  sudo journalctl --no-pager -n 40 -u docker
}

case "${1-}" in
  prepare | restart | update | explain) "$1" ;;
  install) install_this ;;
  *) echo "Usage: $0 prepare | install | restart | update | explain" >&2; exit 2 ;;
esac
