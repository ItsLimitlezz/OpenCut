#!/bin/sh
# Downloads an image so that it is whole, also after a break of the connection or a power cut.
#   pull-image.sh [--if-missing] <image> <name for its note>
# Docker unpacks an image without waiting for the disk. If the power fails in that moment, empty files stay behind,
# and Docker takes them for complete from then on, however often it downloads the image again. So a note says that a
# download has begun: in which start of the computer, and which images were there before. If another start finds it,
# the image is deleted when it is complete, and comes once more.
set -eu
cd "$(dirname "$0")/.."
if_missing=
[ "$1" != --if-missing ] || { if_missing=yes; shift; }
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
trap 'rm -f "$errors"; sync; [ -n "$is_doubtful" ] || rm -f "$note"' EXIT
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
    esac
    [ $((tries -= 1)) -gt 0 ] || {
      echo 'The image does not arrive. Check the internet connection of this computer, then run the same command again.' >&2; exit 1; }
    echo 'The download broke off. It goes on in ten seconds.' >&2
    sleep "${OCC_RETRY_SECONDS:-10}"
  done
}

pull
if [ -n "$is_doubtful" ]; then
  id=$(docker image inspect --format '{{.Id}}' "$image")
  if ! grep -qxF "$id" "$note"; then
    echo 'The computer went off during a download, which can leave broken files. The image comes once more.' >&2
    # Containers of an image that was not there before can only be from an installation that did not end. What they
    # have stored is in volumes, which stay.
    docker ps --all --quiet --filter "ancestor=$id" | xargs -r docker rm --force > /dev/null
    docker rmi --force "$id" > /dev/null
    pull
  fi
  is_doubtful=
fi
