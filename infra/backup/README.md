# Nightly backup

Why: on 2026-12-29 an unpaid Supabase invoice paused both databases for 9.5 hours and no copy of the
data existed outside Supabase.

## What runs where
| Where | What | When |
|---|---|---|
| Website server (`server/src/lib/backup.ts`) | copies the database (`pg_dump`) and every stored file into `/var/backups/saf` | 2:30 AM Eastern; caught up after a restart; retried hourly, three times |
| AI box at home (`aibox/pull.py`) | collects its own copy into `/srv/saf-backup/<box>` | hourly |

Kept: the server holds 14 nights of database copies, the current files and 14 days of replaced or deleted
files. The AI box holds 14 nights, the first of each month for 12 months, and 90 days of replaced or
deleted files. Nothing but the backup's own old copies is ever removed.

Mark is told ("Heads-up") when a run fails, a copy on either machine is over 26 hours old, either disk
has under 15 GB free, the AI box's drive reports failing, or more than half the files vanish at once.
`GET /api/healthz/backup` (token) says the same, and the whole-site gate fails on it (`e2e/checks/backup.mjs`).

## Setting up a box
1. The deploy installs the Postgres 17 copy tools (`install-pg.sh`).
2. `make-readonly-login.sh prepare <pooler-host> <project-ref>` writes `BACKUP_DATABASE_URL` into `shared.env`
   and prints the SQL that creates the read-only login (run it once in Supabase). `... check` proves it.
3. On the AI box: `sudo aibox/install.sh prod=root@<server>`, then add the printed key to the server's
   `/root/.ssh/authorized_keys` with `command="/root/saf-full/infra/backup/serve-aibox.sh",restrict`.
4. On the live box only, set `BACKUP_SECOND_COPY=1` in `shared.env`.
5. The encrypted compartment on the AI box: see the next section.

## The encrypted compartment on the AI box
The AI box is a laptop in a house. Its copy sits inside one encrypted file, `/srv/saf-backup.luks`, opened at
`/srv/saf-backup` (`aibox/unlock.sh`). Stolen, the laptop holds a file nobody can open.

- **The everyday key is on the live server, not on the laptop:** `/opt/stillafloat/aibox-unlock.key` (root
  only, never in the backup folder). The laptop asks for it with a key that can do nothing else. The line
  in the server's `/root/.ssh/authorized_keys` is
  `command="/bin/cat /opt/stillafloat/aibox-unlock.key",restrict ssh-ed25519 AAAA… saf-backup-aibox-unlock`.
  It is asked for only when the compartment has to be opened: after the laptop restarts. The key is piped
  straight into `cryptsetup` and never written on the laptop.
- **The recovery key** opens it too. It is with Mark (password manager) and in the Mac's secrets folder
  (`~/.config/saf-secrets/aibox-backup-recovery.key`), never on the laptop or a server. It is what opens
  the copy if the live server is gone: `cryptsetup open --key-file <that file> /srv/saf-backup.luks saf-backup`.
- **If the laptop is lost or stolen:** remove BOTH `saf-backup-aibox` lines from the live server's
  `authorized_keys` (`saf-ops-tools/aibox-cutoff.sh` on the Mac does it). From then on the compartment can
  never be opened without the recovery key, and the laptop's collection key reads nothing. Until that is
  done, someone who takes the disk apart could still ask the server for the key.
- **First time:** allow the unlock key on the server, put a new random key in `aibox-unlock.key`, then on the
  laptop `sudo /usr/local/lib/saf-backup/unlock.sh create < recovery-key` and let the next collection fill it.
- The hourly collection opens the compartment itself if it is closed, and collects nothing if it cannot.
  The restore proof builds its throwaway database inside the compartment (`/srv/saf-backup/.scratch`).

`DISABLE_BACKUP=1` switches the job off.

## Proving a copy restores
On the AI box: `sudo /usr/local/lib/saf-backup/restore-proof.py --from /srv/saf-backup/prod`

## Restoring for real
- **Database:** `pg_restore` the chosen `db/<id>.dump` into a new, empty Postgres 17 or Supabase project.
  For Supabase, restore `--schema=public --schema=supabase_migrations --no-owner` (Supabase creates its own
  `auth` and `storage` tables); plain Postgres first needs the roles and extensions listed at the top of
  `aibox/restore-proof.py`. Never restore over the live database.
- **Files:** `files/<bucket>/<path>` mirrors Supabase storage; upload each folder to a bucket of the same name.
- **The server's settings and keys:** see the next section; a rebuilt server gets them back from `settings/<id>.sealed`.

## The server's settings and keys, sealed
The database and the files are not enough to rebuild a server: it also needs its keys (`shared.env`, each
service's `.env`), its web server, network, firewall and scheduler settings, its own ssh keys and its
certificates. Each night's copy holds them as one file, `settings/<id>.sealed` (`server/src/lib/backup-seal.ts`).

- They are **sealed to a public key**, `BACKUP_SEAL_PUBLIC_KEY` in `shared.env`. The server can seal and cannot
  open; the AI box collects the sealed file and cannot open it either. A box with no such key seals nothing,
  and the whole-site gate fails on that.
- The **private key** is one line of 64 characters. It is with Mark (his password manager) and on his Mac at
  `~/.config/saf-secrets/backup-settings-private.key`. It is never put on a server or on the AI box.
- What is sealed: the list at the top of `server/src/lib/backup.ts` (`BACKUP_SETTINGS_FILES` replaces it).
- Mark is told when a copy has no sealed settings, with the reason. A settings problem never costs the
  database copy.
- **Proving it opens** (on the Mac, which has the key): `saf-ops-tools/backup-settings-proof.sh prod`
  lists what is inside the newest sealed file, by name and size only.
- **Opening for a rebuild:** `node infra/backup/open-settings.mjs --key <private key file> --in <id>.sealed --out <new folder>`
  writes every file under that folder at its original path. Those files open everything: put them in place
  on the new server and delete the folder.
- **A new key pair** (the private key was lost or seen): make a pair, put the new public line in `shared.env`
  on both servers and restart; copies from then on are sealed to the new key. Old sealed files still need the old key.
