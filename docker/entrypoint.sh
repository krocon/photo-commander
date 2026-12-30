#!/bin/sh
# Start of the Photo Commander container (docs/architecture.md A39).
#
# The container starts as root for one reason: the mapped /config belongs to whoever created it
# on the host (Docker: root). It is handed to the user the server runs as – PUID:PGID, on Unraid
# 99:100 (nobody:users) – and then root is given up for good (no new privileges).
# Started with `--user`, the server simply runs as that user.
set -eu

PUID="${PUID:-99}"
PGID="${PGID:-100}"
UMASK="${UMASK:-022}"
CONFIG="${PC_CONFIG_DIR:-/config}"
CACHE="${PC_CACHE_DIR:-$CONFIG/cache}"
ROOTS="${PC_PHOTOS_ROOTS:-/photos}"
SERVER=/usr/local/bin/photo-commander-server

refuse() {
  echo "Photo Commander cannot start: $*" >&2
  exit 2
}

# one of the two folders lies in the other, or they are the same (links resolved)
overlap() {
  a="$(readlink -m -- "$1")"
  b="$(readlink -m -- "$2")"
  case "${a%/}/" in "${b%/}/"*) return 0 ;; esac
  case "${b%/}/" in "${a%/}/"*) return 0 ;; esac
  return 1
}

for id in "$PUID" "$PGID"; do
  case "$id" in
    '' | *[!0-9]*) refuse "PUID and PGID must be numbers (PUID=$PUID, PGID=$PGID)" ;;
  esac
  [ "${#id}" -le 9 ] || refuse "PUID and PGID are too big (PUID=$PUID, PGID=$PGID)"
done
case "$UMASK" in
  '' | *[!0-7]*) refuse "UMASK must be octal, e.g. 022 (UMASK=$UMASK)" ;;
esac
umask "$UMASK"

# what needs no server: --version, --help, --healthcheck
if [ "$#" -gt 0 ]; then
  exec "$SERVER" "$@"
fi

if [ "$(id -u)" = "0" ]; then
  case "$PUID" in
    *[!0]*) ;;
    *)
      # allowed (some shares can only be read by root), but nothing is given up then
      echo "Photo Commander: PUID=0 – the server runs as root. Use the owner of the photos instead (Unraid: 99)." >&2
      ;;
  esac
  # The server refuses such a mapping as well, but the `chown` below comes first: the owner of a
  # photo must never change.
  set -f
  IFS=:
  for root in $ROOTS; do
    [ -n "$root" ] || continue
    for dir in "$CONFIG" "$CACHE"; do
      if overlap "$dir" "$root"; then
        refuse "$dir and the photo folder $root overlap – settings and cache need a folder of their own"
      fi
    done
  done
  unset IFS
  set +f
  for dir in "$CONFIG" "$CACHE"; do
    mkdir -p "$dir"
    # only when the owner differs: a big cache is not walked on every start
    if [ "$(stat -c '%u:%g' "$dir")" != "$PUID:$PGID" ]; then
      chown -R "$PUID:$PGID" "$dir"
    fi
  done
  # no entry in /etc/passwd is needed; HOME must not be root's
  export HOME="$CONFIG"
  exec setpriv --reuid "$PUID" --regid "$PGID" --clear-groups --no-new-privs "$SERVER"
fi

exec "$SERVER"
