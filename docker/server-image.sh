#!/bin/sh
# The image that GitHub built from a commit of this checkout: .github/workflows/server-image.yml.
#   server-image.sh [<commit>]          prints its name, of HEAD without a commit
#   server-image.sh --download <name>   downloads that of HEAD and gives it this name
# It comes from the repository that the checkout came from.
set -eu
cd "$(dirname "$0")/.."

repository=$(git config --get remote.origin.url \
  | sed -nE 's#^(https://|ssh://)?([^/@]*@)?github\.com[:/]([^/]+/[^/]+)$#\3#p' | sed 's#\.git$##' | tr '[:upper:]' '[:lower:]')
[ -n "$repository" ] || {
  echo 'This checkout does not come from GitHub, so there is no image to download. Leave out --download to build it here.' >&2
  exit 1
}
name=
if [ "${1-}" = --download ]; then
  name=$2
  shift 2
fi
image="ghcr.io/$repository-server:$(git rev-parse --verify --quiet "${1:-HEAD}^{commit}")"
[ -n "$name" ] || { echo "$image"; exit; }

model=${ASR_MODEL:-$(sed -n 's/^ASR_MODEL=//p' .env 2> /dev/null | tail -n 1)}
case "$model" in
  '' | small) ;;
  *) echo "The image has the speech model small, but ASR_MODEL is $model. Leave out --download to build yours." >&2; exit 1 ;;
esac
./docker/pull-image.sh "$image" server
# Another server on this computer that updates at the same moment may just have taken the name away.
docker tag "$image" "$name" || { ./docker/pull-image.sh "$image" server; docker tag "$image" "$name"; }
# Otherwise this name would keep every version on the disk.
docker rmi "$image" > /dev/null || :
