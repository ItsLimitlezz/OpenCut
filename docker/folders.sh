#!/bin/sh
# Approves folders of this machine, such as those of a NAS, for the web editor. Administrators can then choose
# files and folders in them. Without an approval the server sees nothing of this machine.
#   folders.sh add <path> [--writable] [--on-demand]
#   folders.sh list
#   folders.sh remove <path>
# The approvals are in docker-compose.folders.yml, which the other scripts here use when it is there. They count
# once the server has a new container, for which this prints the command. See docker/WEB.md.
# shellcheck disable=SC2030,SC2031 # Each loop over the records has their fields for itself.
set -eu
from=$PWD
cd "$(dirname "$0")/.."
root=$(pwd -P)

file=docker-compose.folders.yml
tab=$(printf '\t')

say() {
  printf '%s\n' "$*" >&2
}
refuse() {
  say "$@"
  exit 1
}
usage() {
  say "Usage: $0 add <path> [--writable] [--on-demand] | list | remove <path>"
  exit 2
}
compose() {
  docker compose -f docker-compose.headless.yml "$@"
}

# One line for each folder: "ro" or "rw", its name, "rslave" or "-", where it leads while its disk is missing or
# "-", and its path. No path with a tab gets this far, so a tab separates them.
records=$([ ! -f "$file" ] || sed -n "s/^#$tab//p" "$file")

# Within single quotes YAML only knows the quote itself, and Compose the dollar sign.
yaml() {
  printf %s "$1" | sed "s/'/''/g; s/\\$/\$\$/g"
}
json() {
  printf %s "$1" | sed 's/[\\"]/\\&/g'
}
each_record() {
  printf '%s\n' "$records" | while IFS=$tab read -r mode name spread unmounted path; do "$@"; done
}
as_json() {
  [ "$unmounted" != - ] || unmounted=
  printf '%s{"name":"%s","writable":%s,"unmounted":"%s"}' "$separator" \
    "$name" "$([ "$mode" = rw ] && echo true || echo false)" "$(json "$unmounted")"
  separator=,
}
as_volume() {
  cat << END
      - type: bind
        source: '$(yaml "$path")'
        target: '/folders/$(yaml "$name")'
        read_only: $([ "$mode" = ro ] && echo true || echo false)
        bind:
END
  # A disk that is mounted later appears in the container, too.
  [ "$spread" = - ] || echo "          propagation: $spread"
  # Without its folder the whole server would not start.
  echo '          create_host_path: true'
}
save() {
  if [ -z "$records" ]; then
    rm -f "$file"
    return
  fi
  separator=
  {
    echo '# Written by docker/folders.sh, which reads the next lines again. Do not change it by hand.'
    printf '%s\n' "$records" | sed "s/^/#$tab/"
    printf '%s\n' services: '  server:' '    environment:' '      OPENCHATCUT_FOLDERS_DIR: /folders'
    echo "      OPENCHATCUT_FOLDERS: '[$(yaml "$(each_record as_json)")]'"
    echo '    volumes:'
    each_record as_volume
  } > "$file.new"
  compose -f "$file.new" config --quiet || {
    rm -f "$file.new"
    refuse 'Docker does not accept this, so nothing has changed.'
  }
  mv "$file.new" "$file"
}

# What Linux says about the mount in which a path is. The last one is on top.
mount_of() {
  findmnt --noheadings --output "$1" --target "$2" | tail -n 1
}

# Sets $spread and $unmounted for $path, or refuses it because of the way in which it is mounted.
look_at_mount() {
  spread=-
  unmounted=-
  command -v findmnt > /dev/null || {
    say 'This machine has no "findmnt", so a disk that is mounted later will only appear after a restart of the server.'
    return
  }
  case "$(mount_of FSTYPE "$path"),$(mount_of OPTIONS "$path")," in
    fuse.*,allow_other,*) ;;
    fuse.*) refuse "Only the person who mounted $path can open it, so the server cannot. Mount it in /etc/fstab instead." ;;
  esac
  [ -n "$on_demand" ] || findmnt --noheadings --list --types autofs --output TARGET | while IFS= read -r automatic; do
    case "$path/" in
      "$automatic"/*)
        refuse "Linux mounts $automatic when somebody opens it. If the NAS is off when this machine starts, that fails, and Docker" \
          'does not start the server at all. Use the option "nofail" for it in /etc/fstab, instead of "x-systemd.automount".' \
          'If you prefer to start the server by hand in such a case, add --on-demand.'
        ;;
    esac
  done
  case "$(mount_of PROPAGATION "$path")" in
    *shared* | *slave*) spread=rslave ;;
    *) say 'This disk is mounted as "private". If it is mounted again later, it will only appear after a restart of the server.' ;;
  esac

  # While a disk is not mounted, its folder is an ordinary one, empty and on another disk. The server has to know
  # it, or it would write there. It sees which folder of a disk it got, and that would be this one:
  disk=$(mount_of TARGET "$path")
  [ "$disk" != / ] || return 0
  below=$(mount_of TARGET "$(dirname "$disk")")
  unmounted=$(mount_of FSROOT "$(dirname "$disk")")
  unmounted=${unmounted%/}/${path#"${below%/}"/}
  now=$(mount_of FSROOT "$path")
  [ "$unmounted" != "${now%/}${path#"$disk"}" ] || unmounted=-
  [ "$path" = "$disk" ] || say "This folder is on the disk or NAS that is mounted at $disk. If that is mounted only after the server has" \
    "started, the folder appears after a restart of the server. $disk itself would appear at once."
  case "$disk" in
    /media/* | /run/media/*) say 'The desktop mounts this disk when somebody logs in. Give it a place of its own in /etc/fstab, or it may be missing.' ;;
  esac
}

# A name that is safe in a path, and that no other folder has.
choose_name() {
  base=$(printf %s "${path##*/}" | LC_ALL=C tr -c 'A-Za-z0-9._ \200-\377-' - | sed 's/^[-. ]*//; s/ *$//')
  base=${base:-folder}
  name=$base
  number=1
  while printf '%s\n' "$records" | cut -f 2 | grep -qxF -e "$name"; do
    number=$((number + 1))
    name=$base-$number
  done
}

absolute() {
  case "$1" in
    /*) printf %s "$1" ;;
    *) printf %s "$from/$1" ;;
  esac
}
# All lines but the one of this path.
others() {
  printf '%s\n' "$records" | while IFS= read -r line; do
    [ "${line##*"$tab"}" = "$1" ] || printf '%s\n' "$line"
  done
}

what_next() {
  options=
  container=$(compose ps --all --quiet server | head -n 1)
  [ -n "$container" ] || { echo 'It counts from the installation on.'; return; }
  docker inspect --format '{{json .Config.Env}}' "$container" | grep -q '"OPENCHATCUT_PROVIDER_KEYS_FILE=' && options=' --agent'
  compose ps --all --format '{{.Service}}' | grep -qx web && options="$options --web"
  printf '%s\n' 'It counts once the server has started again. This takes a moment, and exports that are running go on afterwards:' \
    "./docker/install-headless.sh --reuse-image$options"
}

# Whether the server keeps its own files in the folder with this name: server/library-move. Without them it would not start.
holds_files_of_server() {
  [ -n "$(compose ps --all --quiet server | head -n 1)" ] || return 1
  # shellcheck disable=SC2016 # HOME is that of the container.
  pointer=$(compose run --rm --no-deps -T --entrypoint sh server -c 'cat "$HOME/.openchatcut/data-dir.json" 2> /dev/null || :' < /dev/null) \
    || refuse 'Docker cannot say whether the server keeps its own files in this folder, so nothing has changed.'
  printf %s "$pointer" | grep -qF -e "\"/folders/$1/"
}
keep_files_of_server() {
  ! holds_files_of_server "$1" || refuse 'The server keeps its own projects or media in this folder.' \
    'First move them to another place, in the web editor under Settings, Storage.'
}

add() {
  path=$(cd -P -- "$(absolute "$1")" 2> /dev/null && pwd -P) || refuse "$1 is not a folder that you can open."
  [ "$path" != / ] || refuse 'All of this machine is too much. Approve only the folder that you need.'
  case "$path/" in "$root"/*) refuse 'This is the folder of the program itself. Approve another one.' ;; esac
  case "$root/" in "$path"/*) refuse 'The program itself is in this folder, with its settings. Approve only the part of it that you need.' ;; esac
  # Line breaks of any kind, also those that only YAML knows, would make another path of it.
  visible=$(printf %s "$path" | LC_ALL=C tr -d '\000-\037\177')
  if [ "$visible" != "$path" ] || printf %s "$path" | LC_ALL=C grep -q "$(printf '\302\205\|\342\200[\250\251]')"; then
    refuse 'The name of this folder has invisible characters. Rename it first.'
  fi
  look_at_mount
  known=$(printf '%s\n' "$records" | while IFS=$tab read -r _ name _ _ other; do [ "$other" != "$path" ] || printf %s "$name"; done)
  records=$(others "$path")
  if [ -n "$known" ]; then name=$known; else choose_name; fi
  [ -z "$known" ] || [ "$mode" = rw ] || keep_files_of_server "$name"
  records=$(printf '%s\n%s' "$records" "$mode$tab$name$tab$spread$tab$unmounted$tab$path" | sed '/^$/d')
  save
  echo "Approved: $path, with the name \"$name\", $([ "$mode" = rw ] && echo 'to read and write' || echo 'to read only')."
  what_next
}

remove() {
  path=$(absolute "$1")
  path=$(cd -P -- "$path" 2> /dev/null && pwd -P || printf %s "$path")
  left=$(others "${path%/}")
  [ "$left" != "$records" ] || refuse "This folder is not approved: $1. See: $0 list"
  keep_files_of_server "$(printf '%s\n' "$records" | while IFS=$tab read -r _ name _ _ other; do [ "$other" != "${path%/}" ] || printf %s "$name"; done)"
  records=$left
  save
  echo 'No longer approved. Nothing in the folder has changed.'
  what_next
}

list_one() {
  printf '%s  %s  %s\n' "$([ "$mode" = rw ] && echo 'read and write' || echo 'read only     ')" "$name" "$path"
}

command=${1-}
[ $# = 0 ] || shift
wanted=
mode=ro
on_demand=
for option; do
  case "$command $option" in
    'add --writable') mode=rw ;;
    'add --on-demand') on_demand=yes ;;
    *' -'*) usage ;;
    *) [ -z "$wanted" ] || usage; wanted=$option ;;
  esac
done
case "$command${wanted:+ path}" in
  'add path') add "$wanted" ;;
  'remove path') remove "$wanted" ;;
  list)
    if [ -n "$records" ]; then each_record list_one; else echo 'No folder is approved.'; fi
    ;;
  *) usage ;;
esac
