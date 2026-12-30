"""The home box's retention rules. Run: python3 -m unittest discover -s infra/backup/aibox"""
import hashlib
import json
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

from pull import aside_to_remove, copies_to_remove, newest_complete, stale_sealed


def nightly(start, n):
    return [f"{start + timedelta(days=i):%Y%m%d}T073000Z" for i in range(n)]


class Retention(unittest.TestCase):
    def test_keeps_14_nights_and_12_months(self):
        ids = nightly(date(2027, 1, 1), 500)
        kept = sorted(set(ids) - set(copies_to_remove(ids)))
        self.assertEqual(kept[-14:], ids[-14:])
        monthly = [i for i in kept if i not in ids[-14:]]
        self.assertEqual(len({i[:6] for i in kept}), 12)
        self.assertTrue(all(i[6:8] == "01" for i in monthly), monthly)

    def test_a_single_old_copy_is_never_removed(self):
        self.assertEqual(copies_to_remove(["20200101T000000Z"]), [])

    def test_moved_aside_files_last_90_days(self):
        self.assertEqual(aside_to_remove(["2026-09-01", "2026-12-01", "junk"], date(2026, 12, 30)), ["2026-09-01"])

    def test_a_damaged_copy_is_not_reported_as_held(self):
        with tempfile.TemporaryDirectory() as d:
            db = Path(d)
            for name, body, claimed in (("20261229T073000Z", b"good", b"good"), ("20261230T073000Z", b"bad!", b"good")):
                (db / f"{name}.dump").write_bytes(body)
                (db / f"{name}.json").write_text(json.dumps({"dumpBytes": len(claimed), "sha256": hashlib.sha256(claimed).hexdigest()}))
            self.assertEqual(newest_complete(db), "20261229T073000Z")
            self.assertTrue((db / "20261230T073000Z.damaged").exists())


    def test_sealed_settings_go_with_their_copy_and_the_newest_two_always_stay(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "db").mkdir()
            (root / "settings").mkdir()
            for i in ("20261101T073000Z", "20261201T073000Z", "20261229T073000Z", "20261230T073000Z"):
                (root / "settings" / f"{i}.sealed").write_text("{}")
            (root / "db" / "20261201T073000Z.dump").write_text("x")
            # the November copy is gone from this box, so its settings go; December 1 is kept with its copy;
            # the newest two stay even though their database copies are not here yet
            self.assertEqual([p.name for p in stale_sealed(root)], ["20261101T073000Z.sealed"])
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(stale_sealed(Path(d)), [], "a server that seals nothing leaves nothing to tidy")

if __name__ == "__main__":
    unittest.main()
