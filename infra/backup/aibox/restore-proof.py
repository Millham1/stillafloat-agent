#!/usr/bin/env python3
"""Prove that a copy can be restored (Mark 2026-12-29: "a restore is proven, not assumed").

Restores a database copy into a throwaway Postgres 17 that listens on no network port, compares the row
count of every public table with the figures taken from Supabase in the same snapshot, and opens a
sample of the copied files to compare their checksums with Supabase's own. Nothing touches Supabase.
The throwaway database is destroyed afterwards. Run as root on the AI box. Standard library only.

    sudo ./restore-proof.py --from /srv/saf-backup/prod [--id 20261230T073005Z] [--sample 40]
"""
import argparse
import hashlib
import json
import random
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

BIN = Path("/usr/lib/postgresql/17/bin")
# Supabase's own roles and the extensions its tables use; a plain Postgres has neither
PREPARE = """
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','authenticator','supabase_admin',
    'supabase_auth_admin','supabase_storage_admin','dashboard_user','saf_backup'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF;
  END LOOP;
END $$;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
DROP SCHEMA public CASCADE;
"""
COUNTS = ("SELECT coalesce(json_object_agg(tablename, (xpath('/row/c/text()', query_to_xml("
          "format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint), '{}') "
          "FROM pg_tables WHERE schemaname = 'public'")


def pg(args, **kw):
    return subprocess.run(["runuser", "-u", "postgres", "--", *args], capture_output=True, text=True, cwd="/", **kw)


def restore(dump, work):
    data, sock = work / "data", work / "sock"
    sock.mkdir()
    shutil.copy(dump, work / "copy.dump")
    subprocess.run(["chown", "-R", "postgres:postgres", str(work)], check=True)
    r = pg([str(BIN / "initdb"), "-D", str(data), "--auth=trust", "-U", "postgres"])
    if r.returncode:
        raise SystemExit(f"initdb failed: {r.stderr.strip()}")
    opts = f"-c listen_addresses='' -c unix_socket_directories='{sock}' -c shared_buffers=128MB -c max_connections=10"
    subprocess.run(["runuser", "-u", "postgres", "--", str(BIN / "pg_ctl"), "-D", str(data), "-l", str(work / "server.log"), "-o", opts, "-w", "start"], check=True, stdout=subprocess.DEVNULL, cwd="/")
    try:
        conn = ["-h", str(sock), "-U", "postgres", "-d", "proof"]
        for cmd in ([str(BIN / "createdb"), "-h", str(sock), "-U", "postgres", "proof"],
                    [str(BIN / "psql"), "-X", "-q", "-v", "ON_ERROR_STOP=1", *conn, "-c", PREPARE]):
            r = pg(cmd)
            if r.returncode:
                raise SystemExit(f"preparing the scratch database failed: {r.stderr.strip()}")
        r = pg([str(BIN / "pg_restore"), "--no-owner", "--no-privileges", *conn, str(work / "copy.dump")])
        errors = [ln for ln in r.stderr.splitlines() if ln.startswith("pg_restore: error:")]
        c = pg([str(BIN / "psql"), "-X", "-q", "-A", "-t", *conn, "-c", COUNTS])
        if c.returncode:
            raise SystemExit(f"counting failed: {c.stderr.strip()}")
        return json.loads(c.stdout), errors, r.stderr
    finally:
        pg([str(BIN / "pg_ctl"), "-D", str(data), "-m", "immediate", "stop"])


def md5_from_etag(etag):
    e = (etag or "").strip('"').lower()
    return e if len(e) == 32 and all(c in "0123456789abcdef" for c in e) else None


def check_files(root, sample):
    manifest = json.loads((root / "files.json").read_text())
    biggest = {}
    for f in manifest:
        if f["size"] > biggest.get(f["bucket"], {"size": -1})["size"]:
            biggest[f["bucket"]] = f
    rest = [f for f in manifest if f not in biggest.values()]
    chosen = list(biggest.values()) + random.sample(rest, min(sample, len(rest)))
    bad, against_supabase = [], 0
    for f in chosen:
        p = root / "files" / f["bucket"] / f["name"]
        if not p.is_file():
            bad.append(f"{f['bucket']}: missing")
            continue
        body = p.read_bytes()
        md5 = md5_from_etag(f.get("etag"))
        against_supabase += bool(md5)
        if len(body) != f["size"] or hashlib.sha256(body).hexdigest() != f["sha256"] or (md5 and hashlib.md5(body).hexdigest() != md5):
            bad.append(f"{f['bucket']}: checksum differs")
    return len(manifest), len(chosen), against_supabase, bad


def check_settings(root, copy_id, expected):
    """The server's sealed settings beside this copy: (ok, words). This box has no key that opens them, by design,
    so the proof here is that the file arrived whole; opening it is proven on Mark's Mac (open-settings.mjs)."""
    sealed = root / "settings" / f"{copy_id}.sealed"
    if not sealed.is_file():
        any_sealed = any((root / "settings").glob("*.sealed"))
        return (not expected and not any_sealed), f"Settings: no sealed settings beside {copy_id}" + (" (this server seals none yet)" if not any_sealed else "")
    try:
        s = json.loads(sealed.read_text())
        whole = s.get("v") == 1 and all(isinstance(s.get(k), str) and s[k] for k in ("alg", "keyId", "epk", "iv", "tag", "data"))
    except (ValueError, OSError):
        whole, s = False, {}
    if not whole:
        return False, f"Settings: the sealed file beside {copy_id} is damaged"
    return True, f"Settings: sealed file beside {copy_id}, {sealed.stat().st_size} bytes, sealed to key {s['keyId']}; no key on this box opens it"


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--from", dest="root", required=True)
    ap.add_argument("--id")
    ap.add_argument("--sample", type=int, default=40)
    ap.add_argument("--expect-settings", action="store_true", help="fail when the copy has no sealed settings beside it")
    a = ap.parse_args()
    root = Path(a.root)
    copy_id = a.id or sorted(p.stem for p in (root / "db").glob("*.dump"))[-1]
    expected = json.loads((root / "db" / f"{copy_id}.json").read_text())["counts"]
    # the throwaway database holds real rows while it lives, so it is built beside the copy, inside the
    # encrypted compartment, never on the box's plain disk
    scratch = root.parent / ".scratch"
    scratch.mkdir(mode=0o711, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="saf-restore-", dir=scratch))
    try:
        got, errors, log = restore(root / "db" / f"{copy_id}.dump", work)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    wrong = {t: (n, got.get(t)) for t, n in expected.items() if got.get(t) != n}
    total, checked, against_supabase, bad = check_files(root, a.sample)

    print(f"Database copy {copy_id}")
    print(f"  public tables: {len(expected)} in Supabase, {len(got)} restored; rows: {sum(expected.values())} in Supabase, {sum(got.values())} restored")
    for t, n in sorted(expected.items(), key=lambda kv: -kv[1])[:6]:
        print(f"    {t}: {n} rows in Supabase, {got.get(t)} restored")
    print(f"  tables that do not match: {len(wrong)}" + (f" {wrong}" if wrong else ""))
    print(f"  restore messages of type error: {len(errors)}")
    for e in errors[:15]:
        print(f"    {e[:200]}")
    print(f"Files: {total} in the copy; {checked} opened ({against_supabase} also against Supabase's checksum); {len(bad)} differ {bad[:5]}")
    settings_ok, settings_words = check_settings(root, copy_id, a.expect_settings)
    print(settings_words)
    ok = not wrong and not bad and len(expected) > 0 and settings_ok
    print("RESULT: PASS" if ok else "RESULT: FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
