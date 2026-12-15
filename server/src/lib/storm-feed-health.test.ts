// storm-feed-health.test.ts — the scan's record of which feeds answered, and the gate rule that reads it
// (e2e/lib/storm-feeds.mjs): an outage at NOAA is not the site's fault, a stuck scan is.
import { test } from "node:test";
import * as assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ANSWERED_KEPT, EMPTY_SCAN_HEALTH, nextScanHealth, type StormScanHealth } from "./storm-feed-health";
import { MISSING_SCANS_TO_END } from "./storm-lifecycle";

let root = process.cwd();
while (!fs.existsSync(path.join(root, "e2e", "run.mjs"))) root = path.dirname(root);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const gate: Promise<any> = import(pathToFileURL(path.join(root, "e2e/lib/storm-feeds.mjs")).href);

const T0 = Date.parse("2026-12-15T14:01:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const H = 3_600_000;
const MIN = 60_000;
/** Hourly scans from T0; `nws[i]` = did the marine feed answer scan i. */
const scans = (nws: boolean[], from = T0): StormScanHealth =>
  nws.reduce((s, ok, i) => nextScanHealth(s, { currentStormsOk: true, nwsMarineOk: ok, outlookOkByBasin: { atlantic: true } },
    iso(from + i * H), iso(from + i * H + MIN)), EMPTY_SCAN_HEALTH);
const row = (missing: number, at = T0 + 20_000) => ({ nhc_id: "NWS-AT-20261213-canada_new_england", last_updated: iso(at), missing_scans: missing });

test("the record keeps a few answered scans, and since when a feed has been failing", () => {
  const s = scans([true, false, false]);
  assert.deepEqual(s.feeds.nws, { ok: false, failingSince: iso(T0 + H), answered: [iso(T0)] });
  assert.equal(s.feeds.named.ok, true);
  assert.equal(s.feeds["TWO-atlantic"].answered.length, 3);
  assert.equal(s.finishedAt, iso(T0 + 2 * H + MIN));
  assert.equal(scans([false, true]).feeds.nws.failingSince, null);
  assert.equal(scans(Array(20).fill(true)).feeds.nws.answered.length, ANSWERED_KEPT);
});

test("the gate and the scan agree on how many scans end a storm", async () => {
  assert.equal((await gate).SCANS_TO_END, MISSING_SCANS_TO_END);
});

test("2026-12-15: eight hours of NOAA timeouts, then two answered scans — the site is waiting, not broken", async () => {
  const { judgeRefresh } = await gate;
  const s = scans([true, false, false, false, false, false, false, false, true, true]);
  const v = judgeRefresh(row(2), s, T0 + 9.45 * H);
  assert.equal(v.ok, true, v.why);
  assert.equal(v.waiting, true);
  // the outage still running: nothing counted yet
  assert.equal(judgeRefresh(row(0), scans([true, false, false, false, false]), T0 + 4.5 * H).ok, true);
});

test("a storm the feed stopped listing must be ended by the third answered scan", async () => {
  const { judgeRefresh } = await gate;
  const v = judgeRefresh(row(2), scans([true, true, true, true, true, true]), T0 + 5.5 * H);
  assert.equal(v.ok, false);
  assert.match(v.why, /should have been refreshed or ended/);
});

test("an answered scan that neither refreshed nor counted the alert fails", async () => {
  const { judgeRefresh } = await gate;
  assert.equal(judgeRefresh(row(0), scans([true, false, false, true]), T0 + 3.5 * H).ok, false);
});

test("a scan that stopped running fails, whatever the feeds last did", async () => {
  const { judgeRefresh } = await gate;
  const v = judgeRefresh(row(0), scans([true, false]), T0 + 9 * H);
  assert.equal(v.ok, false);
  assert.match(v.why, /storm scan itself/);
});

test("one feed's outage does not excuse an alert another feed carries", async () => {
  const { judgeRefresh } = await gate;
  const s = scans([true, false, false, false, false]);
  for (const id of ["al092026", "TWO-atlantic"]) assert.equal(judgeRefresh({ ...row(0), nhc_id: id }, s, T0 + 4.5 * H).ok, false, id);
});

test("a feed silent for two days is a moved address, not an outage", async () => {
  const { judgeRefresh } = await gate;
  const v = judgeRefresh(row(0), scans([true, ...Array(50).fill(false)]), T0 + 50.1 * H);
  assert.equal(v.ok, false);
  assert.match(v.why, /address/);
});

test("no record (a box that has not run the new scan yet) keeps the old strict rule", async () => {
  const { judgeRefresh } = await gate;
  assert.equal(judgeRefresh(row(0), null, T0 + 2 * H).ok, true);
  assert.equal(judgeRefresh(row(2), undefined, T0 + 4 * H).ok, true);
  assert.equal(judgeRefresh(row(2), null, T0 + 9 * H).ok, false);
  assert.equal(judgeRefresh({ ...row(0), last_updated: null }, null, T0).ok, false);
});
