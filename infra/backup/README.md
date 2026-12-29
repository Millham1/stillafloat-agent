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

`DISABLE_BACKUP=1` switches the job off.

## Proving a copy restores
On the AI box: `sudo /usr/local/lib/saf-backup/restore-proof.py --from /srv/saf-backup/prod`

## Restoring for real
- **Database:** `pg_restore` the chosen `db/<id>.dump` into a new, empty Postgres 17 or Supabase project.
  For Supabase, restore `--schema=public --schema=supabase_migrations --no-owner` (Supabase creates its own
  `auth` and `storage` tables); plain Postgres first needs the roles and extensions listed at the top of
  `aibox/restore-proof.py`. Never restore over the live database.
- **Files:** `files/<bucket>/<path>` mirrors Supabase storage; upload each folder to a bucket of the same name.
