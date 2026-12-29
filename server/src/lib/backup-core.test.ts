// The rules of the nightly backup (lib/backup-core.ts). The incident: 2026-12-29, both databases paused
// for an unpaid invoice with no copy anywhere outside Supabase.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessHealth, asideToRemove, backupId, backupTime, copiesToRemove, md5FromEtag, pgEnv, planFiles,
  runDue, safeObjectPath, slotKey, type HealthInput, type ManifestEntry, type StoredObject,
} from "./backup-core";

const TZ = "America/New_York";
const at = (iso: string) => new Date(iso);

test("a backup id sorts in time order and reads back", () => {
  const id = backupId(at("2026-12-30T07:30:05.412Z"));
  assert.equal(id, "20261230T073005Z");
  assert.equal(backupTime(id), Date.parse("2026-12-30T07:30:05Z"));
  assert.ok(Number.isNaN(backupTime("notes.txt")));
});

test("a new copy is wanted from 2:30 AM Eastern, winter and summer", () => {
  assert.equal(slotKey(at("2026-12-30T07:29:00Z"), TZ), "2026-12-29");   // 2:29 AM EST
  assert.equal(slotKey(at("2026-12-30T07:30:00Z"), TZ), "2026-12-30");
  assert.equal(slotKey(at("2027-07-01T06:30:00Z"), TZ), "2027-07-01");   // 2:30 AM EDT
});

test("a run is due once a night, is caught up after downtime, and a failure is retried three times", () => {
  const now = at("2026-12-30T07:31:00Z");
  assert.equal(runDue({}, now, TZ), true);
  assert.equal(runDue({ lastOkSlot: "2026-12-30" }, now, TZ), false);
  assert.equal(runDue({ lastOkSlot: "2026-12-27" }, at("2026-12-30T18:00:00Z"), TZ), true);
  const failed = { attemptSlot: "2026-12-30", attempts: 1, lastAttemptAt: "2026-12-30T07:31:00Z" };
  assert.equal(runDue(failed, at("2026-12-30T07:40:00Z"), TZ), false);
  assert.equal(runDue(failed, at("2026-12-30T08:31:00Z"), TZ), true);
  assert.equal(runDue({ ...failed, attempts: 3 }, at("2026-12-30T12:00:00Z"), TZ), false);
  assert.equal(runDue({ ...failed, attempts: 3 }, at("2026-12-31T07:31:00Z"), TZ), true);
});

test("object names that would escape the backup folder are refused", () => {
  assert.ok(safeObjectPath("deck-plans", "carnival/Celebration/deck 5.png"));
  for (const [b, n] of [["deck-plans", "../x"], ["deck-plans", "a/../../etc"], ["deck-plans", "/etc/passwd"], ["..", "x"], ["a/b", "x"], ["deck-plans", "a//b"], ["deck-plans", ""]]) {
    assert.equal(safeObjectPath(b!, n!), false, `${b} ${n}`);
  }
});

const obj = (name: string, extra: Partial<StoredObject> = {}): StoredObject => ({ bucket: "b", name, size: 3, etag: "e1", updated: "2026-12-01", ...extra });
const held = (name: string): ManifestEntry => ({ ...obj(name), sha256: "s" });

test("only new, changed or missing files are fetched; deleted ones are set aside", () => {
  const plan = planFiles([obj("same"), obj("changed", { etag: "e2" }), obj("new"), obj("lost-on-disk")], [held("same"), held("changed"), held("deleted"), held("lost-on-disk")], (e) => e.name !== "lost-on-disk");
  assert.deepEqual(plan.fetch.map((o) => o.name), ["changed", "new", "lost-on-disk"]);
  assert.deepEqual(plan.keep.map((o) => o.name), ["same"]);
  assert.deepEqual(plan.gone.map((o) => o.name), ["deleted"]);
  assert.equal(plan.suspicious, false);
});

test("more than half the files vanishing at once is suspicious, a small bucket emptying is not", () => {
  const many = Array.from({ length: 40 }, (_, i) => held(`f${i}`));
  assert.equal(planFiles([obj("f0")], many, () => true).suspicious, true);
  assert.equal(planFiles([], many.slice(0, 5), () => true).suspicious, false);
});

test("a Supabase eTag is compared only when it is a plain MD5", () => {
  assert.equal(md5FromEtag('"0123456789ABCDEF0123456789abcdef"'), "0123456789abcdef0123456789abcdef");
  assert.equal(md5FromEtag('"0123456789abcdef0123456789abcdef-4"'), null);
  assert.equal(md5FromEtag(null), null);
});

test("thinning keeps the newest copy of each of the last days, and never counts restarts as days", () => {
  const ids = ["20261201T073000Z", "20261202T073000Z", "20261202T150000Z", "20261203T073000Z"];
  assert.deepEqual(copiesToRemove(ids, 2), ["20261201T073000Z", "20261202T073000Z"]);
  assert.deepEqual(copiesToRemove(ids, 14), ["20261202T073000Z"]);
  assert.deepEqual(copiesToRemove(["20260101T073000Z"], 14), []);   // the only copy is kept however old
  assert.deepEqual(asideToRemove(["2026-12-01", "2026-12-25", "notes"], at("2026-12-30T00:00:00Z"), 14), ["2026-12-01"]);
});

const NOW = Date.parse("2027-01-10T12:00:00Z");
const healthy: HealthInput = {
  firstOkAt: "2027-01-01T07:31:00Z", lastOkId: "20270110T073000Z", lastError: null, freeGb: 40, secondCopyExpected: true,
  secondCopy: { id: "20270110T073000Z", at: "2027-01-10T08:00:00Z", freeGb: 800, drive: "ok" }, suspiciousFiles: false, firstTriedAt: "2027-01-01T07:30:00Z",
};
const codes = (i: Partial<HealthInput>) => assessHealth({ ...healthy, ...i }, NOW).map((p) => p.code);

test("a healthy backup says nothing", () => {
  assert.deepEqual(codes({}), []);
});

test("an old copy on either machine, low disk, a failing drive or vanished files are each reported", () => {
  assert.deepEqual(codes({ lastOkId: "20270108T073000Z", secondCopy: { ...healthy.secondCopy!, id: "20270108T073000Z" } }), ["server-stale", "home-stale"]);
  assert.deepEqual(codes({ secondCopy: null }), ["home-none"]);
  assert.deepEqual(codes({ secondCopy: null, secondCopyExpected: false }), []);
  assert.deepEqual(codes({ freeGb: 9 }), ["server-space"]);
  assert.deepEqual(codes({ secondCopy: { ...healthy.secondCopy!, freeGb: 9, drive: "failing" } }), ["home-space", "home-drive"]);
  assert.deepEqual(codes({ suspiciousFiles: true }), ["files-vanished"]);
});

test("a box that never managed one is a fault after an hour, and the home box gets a day to collect the first", () => {
  assert.deepEqual(codes({ lastOkId: null, firstOkAt: null, secondCopy: null }), ["server-none"]);
  assert.deepEqual(codes({ lastOkId: null, firstOkAt: null, secondCopy: null, firstTriedAt: "2027-01-10T11:30:00Z" }), []);
  assert.deepEqual(codes({ firstOkAt: "2027-01-10T07:31:00Z", secondCopy: null }), []);
});

test("the connection string becomes environment variables, never a command-line argument", () => {
  const env = pgEnv("postgresql://saf_backup.abc:p%40ss@pooler.example.com:5432/postgres");
  assert.deepEqual(env, { PGHOST: "pooler.example.com", PGPORT: "5432", PGUSER: "saf_backup.abc", PGPASSWORD: "p@ss", PGDATABASE: "postgres", PGSSLMODE: "require" });
  assert.throws(() => pgEnv("postgresql://postgres@pooler.example.com/postgres"));
});
