#!/usr/bin/env bash
# One-time (and repeatable) setup of the home AI box. The box is not a GitHub deploy target, so this is run
# by hand from a checkout of this repository:
#   sudo ./install.sh prod=root@5.161.52.102 [dev=root@178.156.154.144]
# It installs free Ubuntu / PostgreSQL packages, makes two keys for the box, and starts an hourly collection.
# The copy is kept inside an encrypted compartment (unlock.sh); the FIRST server named holds its key.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
[ $# -ge 1 ] || { echo "usage: $0 name=user@host [...]"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
# this box runs the local AI model: list services that could restart, never restart them during an install
export NEEDRESTART_MODE=l

bash "$here/../install-pg.sh" postgresql-17
# this box only restores into throwaway databases: no standing Postgres service
systemctl disable --now postgresql >/dev/null 2>&1 || true
DEBIAN_FRONTEND=noninteractive apt-get install -y -q rsync smartmontools cryptsetup-bin e2fsprogs >/dev/null

# /srv/saf-backup is where the encrypted compartment opens; unlock.sh makes it, so it is not touched here
install -d -m 700 /root/.ssh
install -d -m 755 /usr/local/lib/saf-backup
install -m 755 "$here/pull.py" "$here/restore-proof.py" "$here/unlock.sh" /usr/local/lib/saf-backup/
[ -f /root/.ssh/id_saf_backup ] || ssh-keygen -q -t ed25519 -N "" -C saf-backup-aibox -f /root/.ssh/id_saf_backup
# a second key whose only use is to ask the first server for the compartment's key
[ -f /root/.ssh/id_saf_backup_unlock ] || ssh-keygen -q -t ed25519 -N "" -C saf-backup-aibox-unlock -f /root/.ssh/id_saf_backup_unlock
keyholder=${1#*=}
printf 'KEYHOLDER=%s\n' "$keyholder" > /etc/saf-backup.conf
chmod 600 /etc/saf-backup.conf

sources=""
for s in "$@"; do
  sources="$sources --source $s"
  host=${s#*=}; host=${host#*@}
  ssh-keygen -F "$host" >/dev/null 2>&1 || ssh-keyscan -T 10 -t ed25519 "$host" >> /root/.ssh/known_hosts 2>/dev/null
done

cat > /etc/systemd/system/saf-backup-pull.service <<EOF
[Unit]
Description=Still Afloat: collect the server's backup onto this box
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Nice=10
IOSchedulingClass=idle
# nothing is collected unless the encrypted compartment is open; a box that cannot open it leaves no
# receipt, so the server sees the home copy age and tells Mark
ExecStartPre=/usr/local/lib/saf-backup/unlock.sh open
ExecStart=/usr/bin/python3 /usr/local/lib/saf-backup/pull.py$sources
EOF
cat > /etc/systemd/system/saf-backup-pull.timer <<'EOF'
[Unit]
Description=Still Afloat: hourly backup collection

[Timer]
OnBootSec=10min
OnCalendar=hourly
RandomizedDelaySec=5min
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now saf-backup-pull.timer
echo "This box's public key, to be allowed on each server:"
cat /root/.ssh/id_saf_backup.pub
echo "This box's unlock key, to be allowed on $keyholder only (see README, 'The encrypted compartment'):"
cat /root/.ssh/id_saf_backup_unlock.pub
/usr/local/lib/saf-backup/unlock.sh status || echo "The compartment is not open yet: once the server allows the unlock key, run unlock.sh create (first time) or unlock.sh open."
