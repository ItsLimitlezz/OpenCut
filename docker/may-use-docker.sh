#!/bin/sh
# Says what to do if this user cannot reach Docker, instead of a line about a socket for each command.
error=$(docker info 2>&1 > /dev/null) && exit 0
case "$error" in
  *'permission denied'*)
    if id -nG "$(id -un)" | tr ' ' '\n' | grep -qx docker; then
      echo 'You may use Docker, but only from your next login on. Restart this computer (sudo reboot), then run this again.'
    else
      # shellcheck disable=SC2016 # For the person to copy.
      echo 'Your user may not use Docker yet. Run: sudo usermod -aG docker "$USER", restart this computer, then run this again.'
    fi ;;
  *) printf '%s\n' "$error" 'Docker does not answer. Is it running? Try: sudo systemctl start docker' ;;
esac >&2
exit 1
