#!/usr/bin/env bash
# The ONLY thing the AI box's key can do on a server. authorized_keys names this file as the key's forced
# command, with "restrict", so the key gets no shell, no forwarding and no other path:
#   command="/root/saf-full/infra/backup/serve-aibox.sh",restrict ssh-ed25519 AAAA… saf-backup-aibox
# It can (1) read the backup folder with rsync and (2) leave a receipt saying what it now holds.
set -euo pipefail
dir="${BACKUP_DIR:-/var/backups/saf}"
cmd="${SSH_ORIGINAL_COMMAND:-}"
case "$cmd" in
  "rsync --server --sender "*)
    exec /usr/bin/rrsync -ro "$dir"
    ;;
  "stamp "*)
    if [[ "$cmd" =~ ^stamp\ ([0-9]{8}T[0-9]{6}Z)\ ([0-9]{1,7})\ (ok|failing|unknown)$ ]]; then
      umask 077
      printf '{"id":"%s","at":"%s","freeGb":%s,"drive":"%s"}\n' "${BASH_REMATCH[1]}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" > "$dir/second-copy.json.partial"
      mv "$dir/second-copy.json.partial" "$dir/second-copy.json"
      exit 0
    fi
    ;;
esac
echo "this key may only read the backup and leave a receipt" >&2
exit 1
