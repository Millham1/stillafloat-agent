// e2e/checks/backup.mjs — the nightly backup is current, complete and in two places.
//
// Incident this check exists for:
//   2026-12-29  An unpaid Supabase invoice paused both databases for 9.5 hours, and no copy of the data
//               existed outside Supabase. Mark: "start the backup". The server copies the database and
//               every stored file each night; the AI box at home collects its own copy.
import { keysOf } from "../lib/harness.mjs";

const MAX_AGE_HOURS = 26;

export default [
  {
    id: "backup.nightly-copy-current",
    basis: "ruling: stillafloat-nightly-backup.md — Mark 2026-12-29 'Yes, build it': a copy of the database and files every night, a second on the AI box, and he is told when either is old (silence never means failure)",
    title: "Last night's copy of the database and every stored file is there, the home AI box has it too, and nothing is wrong with either",
    covers: ["GET /api/healthz/backup", "job scheduleNightlyBackup"],
    modes: ["dev", "prod"],
    incident: "2026-12-29: both databases paused over an unpaid invoice with no copy anywhere outside Supabase",
    run: async (t) => {
      const anon = await t.get("/api/healthz/backup");
      t.equal(anon.status, 401, `the backup report must refuse a request with no token (${anon.describe()})`);
      const res = await t.get("/api/healthz/backup", { auth: true });
      // 503 is the report's own verdict (something is wrong) and still carries the detail
      t.ok(res.status === 200 || res.status === 503, `the backup report answered ${res.describe()}`);
      const r = res.json && typeof res.json === "object" ? res.json : t.json(res);
      t.ok(r.configured === true, "this box has no database connection set up for the backup");
      t.ok(Array.isArray(r.problems), "the report has no list of problems");
      t.ok(r.problems.length === 0, `the backup needs attention: ${(r.problems || []).map((p) => p.text).join(" ")}`);
      t.ok(r.last && typeof r.last === "object", `no backup has finished on this box${r.lastError ? ` (last error: ${r.lastError})` : ""}`);
      t.fresh(r.last.takenAt, MAX_AGE_HOURS, "the newest backup");
      t.atLeast(r.last.dumpBytes, 1_000_000, "size of the database copy in bytes");
      t.atLeast(r.last.tables, 40, "tables counted in the database copy");
      t.atLeast(r.last.rows, 1000, "rows counted in the database copy");
      t.atLeast(r.last.files?.count, 100, "stored files in the copy");
      t.atLeast(r.freeGb, r.minFreeGb, "free disk on the server, GB");
      // the settings and keys a rebuilt server needs, sealed to a key only Mark holds (Mark 2026-12-30)
      t.ok(r.settingsExpected === true, "this box has no key set up to seal the server's settings into the backup (BACKUP_SEAL_PUBLIC_KEY)");
      t.ok(r.last.settings && typeof r.last.settings === "object", `the newest backup does not hold the server's sealed settings${r.last.settingsError ? ` (${r.last.settingsError})` : ""}`);
      t.atLeast(r.last.settings?.files, 5, "settings files sealed into the copy");
      t.ok(/^[0-9a-f]{16}$/.test(String(r.last.settings?.keyId)), "the sealed settings do not say which key sealed them");
      // the live box must keep its second copy switched on; a day is allowed for the very first one
      if (t.mode === "prod") t.ok(r.secondCopy?.expected === true, "the live box is not expecting the second copy on the AI box (BACKUP_SECOND_COPY)");
      if (r.secondCopy?.expected && r.firstOkAt && t.now() - Date.parse(r.firstOkAt) > MAX_AGE_HOURS * 3_600_000) {
        t.ok(typeof r.secondCopy.ageHours === "number" && r.secondCopy.ageHours <= MAX_AGE_HOURS, `the AI box's copy is missing or old (${r.secondCopy.ageHours} hours)`);
      }
      t.observe("backup report keys", keysOf(r));
      t.observe("tables in the database copy", r.last.tables, "min");
      t.observe("stored files in the copy", r.last.files.count, "info");
      t.observe("settings files sealed into the copy", r.last.settings.files, "min");
      t.observe("database copy megabytes", Math.round(r.last.dumpBytes / 1e6), "info");
    },
  },
];
