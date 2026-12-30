#!/usr/bin/env bash
# The home AI box keeps its copy of the backup inside an encrypted compartment (Mark 2026-12-30: a stolen
# laptop must not expose customer details). The compartment is one file, /srv/saf-backup.luks, opened at
# /srv/saf-backup. The key that opens it is NOT on this box: the server that holds it hands it over, to a
# key of this box that can do nothing else, each time the compartment has to be opened (after a restart).
# Cutting that one key off on the server leaves a stolen box with a file nobody can open.
# A second, recovery key opens it too; that one lives with Mark and on his Mac, never on this box.
#
#   unlock.sh open      open the compartment if it is not open (the hourly collection runs this first)
#   unlock.sh close     close it
#   unlock.sh status    say whether it is open
#   unlock.sh create    make a new compartment; reads the recovery key on standard input
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
conf=/etc/saf-backup.conf
# shellcheck disable=SC1090
[ -f "$conf" ] && . "$conf"
: "${KEYHOLDER:?set KEYHOLDER=user@host in $conf (install.sh writes it)}"
CONTAINER=${CONTAINER:-/srv/saf-backup.luks}
MOUNT=${MOUNT:-/srv/saf-backup}
NAME=${NAME:-saf-backup}
SIZE=${SIZE:-100G}
KEY=${KEY:-/root/.ssh/id_saf_backup_unlock}

# the server's answer is the key itself: it goes straight into cryptsetup and is never written down here
fetch_key() { ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20 "$KEYHOLDER" unlock; }

mount_it() { mount -o nodev,nosuid,noexec "/dev/mapper/$NAME" "$MOUNT"; }

case "${1:-}" in
  open)
    mountpoint -q "$MOUNT" && exit 0
    [ -f "$CONTAINER" ] || { echo "there is no encrypted compartment at $CONTAINER; make one with: unlock.sh create" >&2; exit 1; }
    if [ ! -e "/dev/mapper/$NAME" ]; then
      fetch_key | cryptsetup open --type luks2 --allow-discards --key-file=- "$CONTAINER" "$NAME" \
        || { echo "the compartment did not open: the server did not hand over the key, or the key is wrong" >&2; exit 1; }
    fi
    mount_it
    ;;
  close)
    mountpoint -q "$MOUNT" && umount "$MOUNT"
    [ -e "/dev/mapper/$NAME" ] && cryptsetup close "$NAME"
    exit 0
    ;;
  status)
    if mountpoint -q "$MOUNT"; then
      echo "open: $(df -h --output=used,avail "$MOUNT" | tail -1 | awk '{print $1" used, "$2" free"}')"
    else
      echo "closed"
      exit 3
    fi
    ;;
  create)
    [ -e "$CONTAINER" ] && { echo "$CONTAINER is already there; this never overwrites a compartment" >&2; exit 1; }
    mountpoint -q "$MOUNT" && { echo "$MOUNT is already a mounted volume" >&2; exit 1; }
    if [ -d "$MOUNT" ] && [ -n "$(ls -A "$MOUNT")" ]; then
      echo "$MOUNT holds files; move them aside first, then copy them in once the compartment is open" >&2; exit 1
    fi
    # both keys are held only in memory (/dev/shm) for the length of this command
    work=$(mktemp -d /dev/shm/saf-unlock.XXXXXX)
    trap 'rm -rf "$work"' EXIT
    umask 077
    cat > "$work/recovery"
    [ "$(wc -c < "$work/recovery")" -ge 40 ] || { echo "give the recovery key on standard input (40 characters or more)" >&2; exit 1; }
    fetch_key > "$work/server"
    [ "$(wc -c < "$work/server")" -ge 40 ] || { echo "the server did not hand over a key" >&2; exit 1; }
    cmp -s "$work/server" "$work/recovery" && { echo "the two keys must differ" >&2; exit 1; }
    truncate -s "$SIZE" "$CONTAINER"
    chmod 600 "$CONTAINER"
    cryptsetup luksFormat --batch-mode --type luks2 --key-file "$work/server" "$CONTAINER"
    cryptsetup luksAddKey --batch-mode --key-file "$work/server" "$CONTAINER" "$work/recovery"
    cryptsetup open --type luks2 --allow-discards --key-file "$work/server" "$CONTAINER" "$NAME"
    mkfs.ext4 -q -m 0 -L saf-backup "/dev/mapper/$NAME"
    install -d -m 700 "$MOUNT"
    # nothing may be written to the plain folder underneath while the compartment is closed
    chattr +i "$MOUNT"
    mount_it
    # 711: the restore proof's throwaway database (user postgres) has to reach its own folder in here
    chmod 711 "$MOUNT"
    echo "made $CONTAINER ($SIZE at most; it only takes the room it uses) and opened it at $MOUNT"
    ;;
  *)
    echo "usage: $0 open|close|status|create" >&2
    exit 1
    ;;
esac
