#!/bin/sh
# Approves folders of this machine, such as those of a NAS, for the web editor. Administrators can then choose
# files and folders in them. Without an approval the server sees nothing of this machine.
#   folders.sh add <path> [--writable] [--on-demand]
#   folders.sh list
#   folders.sh remove <path>
#   folders.sh usual            approves the usual places once. The installer does this: see the end of this file.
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
  say "Usage: $0 add <path> [--writable] [--on-demand] | list | remove <path> | usual"
  exit 2
}
compose() {
  docker compose -f docker-compose.headless.yml "$@"
}

# One line for each folder: "ro" or "rw", its name, "rslave" or "-", where it leads while its disk is missing or
# "-", and its path. No path with a tab gets this far, so a tab separates them.
saved() {
  [ ! -f "$file" ] || sed -n "s/^#$tab//p" "$file"
}
records=$(saved)
# The usual places that were approved once, and those that somebody took away. They are not approved by themselves again.
offered=docker/.folders-offered
is_offered() {
  grep -qxF -e "$1" "$offered" 2> /dev/null
}
offer_no_more() {
  is_offered "$1" || printf '%s\n' "$1" >> "$offered"
}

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
# Where disks belong on this machine, also those that are away now, so that the server does not take the empty folder
# of one for the disk itself. Those that come later it notices by itself: server/approved-disks.ts.
all_disks() {
  {
    findmnt --noheadings --list --types nooverlay,nsfs --output TARGET
    findmnt --noheadings --list --fstab --output TARGET
  } 2> /dev/null | sort -u
}
# Those of $disks_here below a folder, seen from there.
disks_below() {
  printf '%s\n' "$disks_here" | while IFS= read -r disk; do
    case "$disk" in "$1"/?*) printf '%s\n' "${disk#"$1"/}" ;; esac
  done
}
as_json() {
  [ "$unmounted" != - ] || unmounted=
  disks=$(disks_below "$path" | while IFS= read -r disk; do printf ',"%s"' "$(json "$disk")"; done)
  printf '%s{"name":"%s","writable":%s,"unmounted":"%s","disks":[%s]}' "$separator" \
    "$name" "$([ "$mode" = rw ] && echo true || echo false)" "$(json "$unmounted")" "${disks#,}"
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
  disks_here=$(all_disks)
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
  # A power cut could leave it empty otherwise, and then nothing here would start.
  sync "$file.new" 2> /dev/null || :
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

# Docker does not start the server at all if it cannot give it one of its folders. So a container that ends at once
# tries this one first, unless there is no image yet.
try_out() {
  image=$(compose -f docker-compose.web.yml config --images server 2> /dev/null | head -n 1)
  docker image inspect "${image:-none}" > /dev/null 2>&1 || image=$(compose config --images server 2> /dev/null | head -n 1)
  docker image inspect "${image:-none}" > /dev/null 2>&1 || return 0
  propagation=${spread#-}
  timeout 60 docker run --rm --network none --entrypoint true \
    --mount "type=bind,\"source=$(printf %s "$path" | sed 's/"/""/g')\",target=/tried${propagation:+,bind-propagation=$propagation}" "$image" >&2 \
    || refuse "Docker cannot give $path to the server, so nothing has changed."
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
  try_out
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
  offer_no_more "${path%/}"
  echo 'No longer approved. Nothing in the folder has changed.'
  what_next
}

list_one() {
  printf '%s  %s  %s\n' "$([ "$mode" = rw ] && echo 'read and write' || echo 'read only     ')" "$name" "$path"
}

# ── The usual places ──
# Approved once, for reading and writing, so that an administrator can choose a folder in the web editor without coming
# here first: a folder of its own in the home folder of whoever installs, /mnt and /media. Never a whole home folder,
# because of the keys and sign-ins in it. OCC_USUAL_FOLDERS, also as a line in .env, has other places than the last
# two, separated by colons, or "none" for none at all.

# Two ways to the same folder give the same answer: the disk, and where the folder is on it.
on_disk() {
  command -v findmnt > /dev/null || { printf ':%s/\n' "$1"; return; }
  top=$(mount_of TARGET "$1")
  inner=$(mount_of FSROOT "$1")
  printf '%s:%s/\n' "$(mount_of MAJ:MIN "$1")" "${inner%/}${1#"${top%/}"}"
}
# Whether the home folder of a person is in this one, also because its disk is mounted there a second time.
has_home() {
  case "$(uname -r)" in *[Mm]icrosoft*) return 0 ;; esac # /mnt/c is all of Windows.
  disks_here=$(all_disks)
  parts=$({ echo; disks_below "$1"; } | while IFS= read -r disk; do on_disk "$1${disk:+/$disk}"; done)
  getent passwd | awk -F : '$3 == 0 || ($3 >= 1000 && $3 < 65534) { print $6 }' | sort -u | while IFS= read -r person; do
    [ -d "$person" ] || continue
    where=$(on_disk "$(readlink -f -- "$person")")
    printf '%s\n' "$parts" | while IFS= read -r part; do
      case "$where" in "$part"*) echo yes ;; esac
    done
  done | grep -q yes
}

make_own() {
  mkdir "$1" || return
  # With sudo it is for whoever used that.
  [ "$(id -u)" != 0 ] || [ -z "${SUDO_UID-}" ] || chown "$SUDO_UID:${SUDO_GID-}" "$1"
  owner=$(stat -c %u "$1")
  [ "$owner" != 1000 ] || return 0
  # The server works as the user with the number 1000. Each of the two may change what the other one makes there.
  setfacl -m "u:1000:rwx,d:u:1000:rwx,d:u:$owner:rwx" "$1" 2> /dev/null && return
  # Without that program: into a home folder that is closed to others, only the server gets, because it goes another way.
  case "$(stat -c %A "${1%/*}")" in *-) chmod o+rwx "$1" && return ;; esac
  say "The server cannot write into $1 yet, because it works as the user with the number 1000. To change that: sudo chown 1000 '$1'"
}

usual() {
  home=${HOME:?}
  [ "$(id -u)" != 0 ] || [ -z "${SUDO_USER-}" ] || home=$(getent passwd "$SUDO_USER" | cut -d : -f 6)
  own="$(readlink -f -- "$home")/CTD Projects"
  setting=${OCC_USUAL_FOLDERS-$(sed -n 's/^OCC_USUAL_FOLDERS=//p' .env 2> /dev/null | tail -n 1)}
  case "$setting" in '' | none) elsewhere=/mnt:/media ;; *) elsewhere=$setting ;; esac
  places=$(printf '%s\n' "$own:$elsewhere" | tr : '\n' | while IFS= read -r place; do readlink -f -- "$place" || :; done)
  added=
  while IFS= read -r place; do
    if [ "$setting" = none ]; then offer_no_more "$place"; continue; fi
    ! is_offered "$place" || continue
    [ "$place" != "$own" ] || [ -d "$own" ] || make_own "$own" || continue
    [ -d "$place" ] || continue
    is_known=$(printf '%s\n' "$records" | while IFS=$tab read -r _ _ _ _ path; do [ "$path" != "$place" ] || echo yes; done)
    # Whoever approved a folder for reading only does not want the server to write into it by another way.
    read_only=$(printf '%s\n' "$records" | while IFS=$tab read -r mode _ _ _ path; do
      case "$mode $path" in "ro $place"/*) printf '%s ' "$path" ;; esac
    done)
    if [ -n "$is_known" ]; then
      : # As it is.
    elif [ -n "$read_only" ]; then
      say "Not approved by itself: $place, because a folder in it is approved for reading only: $read_only"
    elif [ "$place" != "$own" ] && has_home "$place"; then
      say "Not approved by itself: $place, because somebody has their home folder in it. Approve a part of it with $0 add."
      continue
    else
      ./docker/folders.sh add "$place" --writable < /dev/null > /dev/null || continue
      records=$(saved)
      added=yes
    fi
    offer_no_more "$place"
  done << END
$places
END
  [ -n "$added" ] || return 0
  # First in the file, because the editor shows them in that order.
  records=$(
    printf '%s\n' "$places" | while IFS= read -r place; do
      printf '%s\n' "$records" | while IFS= read -r line; do [ "${line##*"$tab"}" != "$place" ] || printf '%s\n' "$line"; done
    done
    printf '%s\n' "$places" | {
      while IFS= read -r place; do records=$(others "$place"); done
      printf '%s\n' "$records" | sed '/^$/d'
    }
  )
  save
  say 'In the web editor, administrators can now choose folders in these places:'
  each_record list_one >&2
  say "To take one away: $0 remove <path>"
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
  usual) usual ;;
  *) usage ;;
esac
