#!/bin/sh
# Downloads an image so that it is whole, also after a break of the connection or a power cut.
#   pull-image.sh [--if-missing] <image> <name for its note>
#   pull-image.sh --forget <image>     deletes it with its containers, so that the next download brings all of it
# Docker unpacks an image without waiting for the disk. If the power fails in that moment, files stay behind empty or
# are missing, and Docker takes them for complete from then on, however often it downloads the image again. So a note
# says that a download has begun: in which start of the computer, and which images were there before. If another start
# finds it, nothing of that download is used.
set -eu
cd "$(dirname "$0")/.."

# Not an image that was there before. Its containers can then only be from an installation that did not end, and what
# they have stored is in volumes, which stay.
forget_image() {
  id=$(docker image inspect --format '{{.Id}}' "$image" 2> /dev/null) || return 0
  ! grep -qxF "$id" "$note" 2> /dev/null || return 0
  docker ps --all --quiet --filter "ancestor=$id" | xargs -r docker rm --force > /dev/null
  docker rmi --force "$id" > /dev/null
}
# Docker keeps what has arrived of an image for eight hours, and goes on from there. Tidying up lets go of it. It also
# deletes versions of the server without a name, which nothing uses, but which share the broken layers.
forget_parts() {
  docker image prune --force --filter 'label=org.opencontainers.image.source=https://github.com/ItsLimitlezz/ctd-edit-studio' > /dev/null
}

if_missing=
case "$1" in
  --forget) image=$2 note=/dev/null; forget_image; forget_parts; exit ;;
  --if-missing) if_missing=yes; shift ;;
esac
image=$1
note=docker/.download-$2
[ -z "$if_missing" ] || [ -e "$note" ] || ! docker image inspect "$image" > /dev/null 2>&1 || exit 0

boot=$(cat /proc/sys/kernel/random/boot_id)
is_doubtful=
if [ ! -s "$note" ]; then
  { echo "$boot"; docker images --no-trunc --quiet; } > "$note.new"
  sync
  mv "$note.new" "$note"
  sync
elif [ "$(head -n 1 "$note")" != "$boot" ]; then
  is_doubtful=yes
fi
errors=$(mktemp)
# Whatever has arrived is on the disk then, also if this ends early.
trap 'rm -f "$errors"; sync; [ -n "$is_doubtful" ] || { rm -f "$note"; sync docker; }' EXIT
trap 'exit 130' HUP INT TERM

# What has arrived stays, so the next try goes on from there. For two minutes, in which a router can start again.
pull() {
  tries=12
  until docker pull "$image" >&2 2> "$errors"; do
    cat "$errors" >&2
    case "$(cat "$errors")" in
      *'not found'* | *'manifest unknown'*)
        echo 'This image does not exist. GitHub may still be building it. Wait five minutes, then run the same command again.' >&2; exit 1 ;;
      *'no space left'*)
        echo 'The disk is full. "df -h" shows which one. Make room, then run the same command again.' >&2; exit 1 ;;
      # From a power cut that no note tells about.
      *'extraction snapshot'*) forget_parts ;;
    esac
    [ $((tries -= 1)) -gt 0 ] || {
      echo 'The image does not arrive. Check the internet connection of this computer, then run the same command again.' >&2; exit 1; }
    echo 'The download broke off. It goes on in ten seconds.' >&2
    sleep "${OCC_RETRY_SECONDS:-10}"
  done
}

if [ -n "$is_doubtful" ]; then
  echo 'The computer went off during a download, which can leave broken files. It starts from the beginning.' >&2
  forget_image
  forget_parts
fi
pull
# The older way in which Docker keeps images lets go of a layer only together with an image that has it.
if [ -n "$is_doubtful" ] && ! docker info --format '{{.DriverStatus}}' | grep -q containerd.snapshotter; then
  forget_image
  pull
fi
is_doubtful=
