#!/usr/bin/env python3
"""The home AI box collects its own copy of the server's backup (Mark 2026-12-29).

The box reaches IN to the server with a key that can only read the backup folder and leave a receipt
(infra/backup/serve-aibox.sh). The server has no way into this box, so whatever happens to the server
cannot wipe these copies. This box keeps the long history: 14 nights, plus the first of each month for
12 months, plus 90 days of files that were replaced or deleted.

Runs hourly from saf-backup-pull.timer; a run with nothing new costs a few seconds. Standard library only.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ID = re.compile(r"^\d{8}T\d{6}Z$")
NIGHTS, MONTHS, ASIDE_DAYS = 14, 12, 90


def copies_to_remove(ids, nights=NIGHTS, months=MONTHS):
    """Keep the newest copy of each of the last `nights` days and the first copy of each of the last `months` months."""
    ids = sorted(i for i in ids if ID.match(i))
    newest_of_day, first_of_month = {}, {}
    for i in ids:
        newest_of_day[i[:8]] = i
        first_of_month.setdefault(i[:6], i)
    keep = {newest_of_day[d] for d in sorted(newest_of_day)[-nights:]}
    keep |= {first_of_month[m] for m in sorted(first_of_month)[-months:]}
    return [i for i in ids if i not in keep]


def aside_to_remove(folders, today, days=ASIDE_DAYS):
    out = []
    for f in folders:
        try:
            when = date.fromisoformat(f)
        except ValueError:
            continue
        if when < today - timedelta(days=days):
            out.append(f)
    return sorted(out)


def stale_sealed(root):
    """Sealed settings whose database copy this box no longer keeps (never the newest two, whatever they belong to)."""
    kept = {p.stem for p in (root / "db").glob("*.dump")}
    sealed = sorted((root / "settings").glob("*.sealed"))
    return [p for p in sealed[:-2] if p.stem not in kept]


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def newest_complete(db_dir):
    """The newest copy whose file is all here and matches its own checksum, or None."""
    for note in sorted(db_dir.glob("*.json"), reverse=True):
        dump = note.with_suffix(".dump")
        if not dump.is_file():
            continue
        info = json.loads(note.read_text())
        if dump.stat().st_size == info.get("dumpBytes") and sha256_of(dump) == info.get("sha256"):
            return note.stem
        print(f"WARNING: {dump.name} does not match its checksum; setting it aside", file=sys.stderr)
        dump.rename(dump.with_suffix(".damaged"))
    return None


def drive_health():
    if not shutil.which("smartctl"):
        return "unknown"
    states = []
    for dev in sorted(Path("/dev").glob("nvme*n1")):
        out = subprocess.run(["smartctl", "-H", str(dev)], capture_output=True, text=True).stdout
        states.append("ok" if "PASSED" in out else "failing" if "FAILED" in out else "unknown")
    if "failing" in states:
        return "failing"
    return "ok" if states and all(s == "ok" for s in states) else "unknown"


def pull(name, host, dest, key):
    root = Path(dest) / name
    for d in (root, root / "db", root / "files", root / "removed"):
        d.mkdir(parents=True, exist_ok=True, mode=0o700)
    ssh = f"ssh -i {key} -o BatchMode=yes -o ConnectTimeout=20"
    # -rt only: no owners, permissions, links or devices are taken from the server
    base = ["rsync", "-rt", "--no-links", "--chmod=D700,F600", "--exclude=*.partial", "-e", ssh]
    # a database copy, once here, is never overwritten or removed by anything the server says
    subprocess.run(base + ["--ignore-existing", f"{host}:db/", f"{root}/db/"], check=True)
    # files follow the server, but what changes or disappears is moved aside, not lost
    today = date.today().isoformat()
    subprocess.run(base + ["--delete", "--backup", f"--backup-dir={root}/removed/{today}", f"{host}:files/", f"{root}/files/"], check=True)
    subprocess.run(base + [f"{host}:files.json", f"{host}:status.json", f"{root}/"], check=True)
    # the server's settings and keys, sealed to a key this box does not have (server/src/lib/backup-seal.ts).
    # Taken by filter from the top, so a server that seals nothing yet is not an error.
    subprocess.run(base + ["--ignore-existing", "--include=/settings/", "--include=/settings/*.sealed", "--exclude=*", f"{host}:./", f"{root}/"], check=True)

    held = newest_complete(root / "db")
    if not held:
        raise SystemExit(f"{name}: there is no complete database copy to report")
    free_gb = shutil.disk_usage(root).free / 1e9
    subprocess.run(ssh.split() + [host, f"stamp {held} {free_gb:.0f} {drive_health()}"], check=True)

    ids = [p.stem for p in (root / "db").glob("*.dump")]
    for i in copies_to_remove(ids):
        (root / "db" / f"{i}.dump").unlink(missing_ok=True)
        (root / "db" / f"{i}.json").unlink(missing_ok=True)
    for stale in stale_sealed(root):
        stale.unlink(missing_ok=True)
    for f in aside_to_remove([p.name for p in (root / "removed").iterdir()], date.today()):
        shutil.rmtree(root / "removed" / f)
    print(f"{datetime.now(timezone.utc):%Y-%m-%d %H:%MZ} {name}: holds {held}, {free_gb:.0f} GB free")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--source", action="append", required=True, metavar="NAME=user@host")
    ap.add_argument("--dest", default="/srv/saf-backup")
    ap.add_argument("--key", default="/root/.ssh/id_saf_backup")
    a = ap.parse_args()
    os.umask(0o077)
    failed = 0
    for s in a.source:
        name, host = s.split("=", 1)
        try:
            pull(name, host, a.dest, a.key)
        except (subprocess.CalledProcessError, OSError, SystemExit) as e:
            # no receipt is left, so the server sees the home copy age and tells Mark
            print(f"{name}: collection failed: {e}", file=sys.stderr)
            failed = 1
    return failed


if __name__ == "__main__":
    sys.exit(main())
