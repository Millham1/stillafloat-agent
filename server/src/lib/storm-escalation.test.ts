// storm-escalation.test.ts — the invest→named-storm upgrade must always alert.
// Regression tests for the 2026-07 Bertha/Fausto misses (task 3c349235).

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { asLastSeen, shouldHold, stormMarks, strongerClass, planScanAction, severityRank, scanHashKey, publicTextRefresh, type ExistingAlertState } from "./storm-escalation";

function sentRow(overrides: Partial<ExistingAlertState> = {}): ExistingAlertState {
  return {
    status: "sent",
    classification: "Tropical Depression",
    name: "Two",
    content_hash: "old-hash",
    ...overrides,
  };
}

test("severityRank orders the ladder", () => {
  assert.equal(severityRank("Disturbance"), 0);
  assert.equal(severityRank("Potential Tropical Cyclone"), 1);
  assert.equal(severityRank("Tropical Depression"), 2);
  assert.equal(severityRank("Subtropical Depression"), 2);
  assert.equal(severityRank("Tropical Storm"), 3);
  assert.equal(severityRank("Subtropical Storm"), 3);
  assert.equal(severityRank("Hurricane"), 4);
  assert.equal(severityRank("Major Hurricane"), 5);
  assert.equal(severityRank(null), 0);
});

test("THE BERTHA CASE: TD 'Two' (already sent) upgrades to TS 'Bertha' → escalate", () => {
  const action = planScanAction(sentRow(), { classification: "Tropical Storm", name: "Bertha" }, "new-hash");
  assert.deepEqual(action, { kind: "escalate", from: "Tropical Depression", to: "Tropical Storm" });
});

test("THE FAUSTO CASE: TS (sent) upgrades to Hurricane → escalate", () => {
  const action = planScanAction(
    sentRow({ classification: "Tropical Storm", name: "Fausto" }),
    { classification: "Hurricane", name: "Fausto" },
    "new-hash",
  );
  assert.equal(action.kind, "escalate");
});

test("a DISMISSED precursor still escalates on upgrade — alert regardless of prior outcome", () => {
  const action = planScanAction(
    sentRow({ status: "dismissed" }),
    { classification: "Hurricane", name: "Bertha" },
    "new-hash",
  );
  assert.equal(action.kind, "escalate");
});

test("new named storm with no prior row → insert (precursor invest alerted or not is irrelevant)", () => {
  const action = planScanAction(null, { classification: "Tropical Storm", name: "Bertha" }, "h");
  assert.deepEqual(action, { kind: "insert" });
});

test("rename at storm strength escalates even without a rank change", () => {
  const action = planScanAction(
    sentRow({ classification: "Tropical Storm", name: "Two" }),
    { classification: "Tropical Storm", name: "Bertha" },
    "new-hash",
  );
  assert.equal(action.kind, "escalate");
});

test("unchanged content hash → touch (no notification)", () => {
  const action = planScanAction(sentRow({ content_hash: "same" }), { classification: "Tropical Depression", name: "Two" }, "same");
  assert.deepEqual(action, { kind: "touch" });
});

test("intensity wiggle on a sent row (same classification) stays silent → refresh", () => {
  const action = planScanAction(
    sentRow({ classification: "Tropical Storm", name: "Bertha" }),
    { classification: "Tropical Storm", name: "Bertha" },
    "new-hash",
  );
  assert.deepEqual(action, { kind: "refresh" });
});

test("material change on a live draft → redraft", () => {
  const action = planScanAction(
    sentRow({ status: "draft", classification: "Tropical Storm", name: "Bertha" }),
    { classification: "Tropical Storm", name: "Bertha" },
    "new-hash",
  );
  assert.deepEqual(action, { kind: "redraft" });
});

test("a regenerated storm revives its ended alert via escalation, even on an identical hash", () => {
  const action = planScanAction(
    sentRow({ status: "ended", classification: "Tropical Storm", name: "Bertha", content_hash: "same" }),
    { classification: "Tropical Storm", name: "Bertha" },
    "same",
  );
  assert.equal(action.kind, "escalate");
});

test("downgrade (Hurricane → TS) on a sent row does NOT escalate → refresh", () => {
  const action = planScanAction(
    sentRow({ classification: "Hurricane", name: "Bertha" }),
    { classification: "Tropical Storm", name: "Bertha" },
    "new-hash",
  );
  assert.deepEqual(action, { kind: "refresh" });
});

// ── Public text refresh (Mark 2026-10-07, option one) ───────────────────────
// Isaias, prod 2026-10-07: approved/sent at 35 kt "300 miles west of Progreso";
// by 00Z NHC had her at 55 kt, 22.8N 92.4W. Same class, so "refresh" — and the
// public text never moved.
const ISAIAS_AM = { nhcId: "al092026", classification: "Tropical Storm", intensity: "35 kt", formationChance: null, lat: 22.6, lon: -94.1 };
const ISAIAS_PM = { ...ISAIAS_AM, intensity: "55 kt", lat: 22.8, lon: -92.4 };
const GOOD = { headline: "Tropical Storm Isaias strengthens in the Gulf", body_md: "Isaias has 55 kt winds..." };

test("hash key: stronger winds or a ~1 degree move is a material change; a wobble is not", () => {
  const g = ["gulf", "w_caribbean"];
  assert.notEqual(scanHashKey(ISAIAS_AM, g), scanHashKey(ISAIAS_PM, g));
  assert.notEqual(scanHashKey(ISAIAS_AM, g), scanHashKey({ ...ISAIAS_AM, lon: -93.0 }, g), "moved ~1 degree east");
  assert.equal(scanHashKey(ISAIAS_AM, g), scanHashKey({ ...ISAIAS_AM, lat: 22.7, lon: -94.2 }, g), "a 0.1 degree wobble");
  assert.equal(scanHashKey(ISAIAS_AM, g), scanHashKey(ISAIAS_AM, ["w_caribbean", "gulf"]), "grounds order does not matter");
});

test("Isaias: a refresh on a SENT alert re-writes the public text (status untouched)", () => {
  const action = planScanAction(sentRow({ classification: "Tropical Storm", name: "Isaias" }), { classification: "Tropical Storm", name: "Isaias" }, "new-hash");
  assert.deepEqual(action, { kind: "refresh" });
  assert.deepEqual(publicTextRefresh(action, "sent", { ...GOOD, problems: [] }), GOOD);
  assert.deepEqual(publicTextRefresh(action, "approved", GOOD), GOOD);
});

test("public text is never refreshed on a dismissed row, or from a non-refresh action", () => {
  assert.equal(publicTextRefresh({ kind: "refresh" }, "dismissed", GOOD), null);
  assert.equal(publicTextRefresh({ kind: "redraft" }, "sent", GOOD), null);
  assert.equal(publicTextRefresh({ kind: "escalate", from: "Tropical Storm", to: "Hurricane" }, "sent", GOOD), null);
});

test("a draft that still fails its fact check, the no-AI placeholder, or an empty draft never replaces approved text", () => {
  assert.equal(publicTextRefresh({ kind: "refresh" }, "sent", { ...GOOD, problems: ["says 'approaching' Cozumel"] }), null);
  assert.equal(publicTextRefresh({ kind: "refresh" }, "sent", { ...GOOD, fallback: true }), null);
  assert.equal(publicTextRefresh({ kind: "refresh" }, "sent", { headline: "x", body_md: "  " }), null);
  assert.equal(publicTextRefresh({ kind: "refresh" }, "sent", null), null);
});

// ── 2026-12-15: a dismissed nor'easter stays dismissed, and no ships means no alert ──────────

const noreaster = (o: Partial<ExistingAlertState> = {}): ExistingAlertState => ({ status: "dismissed", classification: "Gale Warning", name: "Nor'easter", content_hash: "old", ...o });
const marine = (classification: string, name = "Nor'easter") => ({ classification, name, marine: true });

test("a dismissed nor'easter that drops to Gale and climbs back to Storm stays dismissed", () => {
  assert.equal(planScanAction(noreaster({ peak: "Storm Warning" }), marine("Storm Warning"), "new").kind, "refresh");
  assert.equal(planScanAction(noreaster({ peak: "Storm Warning" }), marine("Hurricane Force Wind Warning"), "new").kind, "escalate", "stronger than Mark has seen it");
});

test("a marine low's new label is not an upgrade; a tropical storm's new name still is", () => {
  const row = noreaster({ classification: "Storm Warning", peak: "Storm Warning" });
  assert.equal(planScanAction(row, marine("Storm Warning", "Atlantic storm"), "new").kind, "refresh");
  assert.equal(planScanAction(sentRow({ classification: "Tropical Storm" }), { classification: "Tropical Storm", name: "Bertha" }, "new").kind, "escalate");
});

test("a tropical storm that regains strength still alerts", () => {
  const row = sentRow({ classification: "Tropical Depression", name: "Fay", peak: "Tropical Storm" });
  assert.equal(planScanAction(row, { classification: "Tropical Storm", name: "Fay" }, "new").kind, "escalate");
});

test("held only when the ships were read and there are none", () => {
  const none = { known: true, count: 0 }, some = { known: true, count: 3 }, unread = { known: false, count: 0 };
  for (const action of [{ kind: "insert" }, { kind: "redraft" }, { kind: "escalate", from: "a", to: "b" }] as const) {
    assert.equal(shouldHold(action, "draft", none), true, action.kind);
    assert.equal(shouldHold(action, "draft", some), false, action.kind);
    assert.equal(shouldHold(action, "draft", unread), false, `${action.kind}: a failed read never silences a storm`);
  }
  assert.equal(shouldHold({ kind: "touch" }, "draft", none), true, "the ships left its path");
  assert.equal(shouldHold({ kind: "touch" }, "dismissed", none), false);
  assert.equal(shouldHold({ kind: "refresh" }, "sent", none), false);
});

test("a held storm alerts as soon as a ship is in its path", () => {
  const raw = { held: { classification: "Gale Warning", name: "Nor'easter" }, peak: "Gale Warning" };
  // A draft: redrafted even though the storm itself has not changed.
  const draft = asLastSeen(noreaster({ status: "draft", classification: "Gale Warning", content_hash: "same" }), stormMarks(raw));
  assert.equal(planScanAction(draft, marine("Gale Warning"), "same").kind, "redraft");
  // A sent alert that got stronger while held: the row says Storm, Mark last saw Gale.
  const sent = asLastSeen(noreaster({ status: "sent", classification: "Storm Warning", content_hash: "same" }), stormMarks(raw));
  assert.deepEqual(planScanAction(sent, marine("Storm Warning"), "same"), { kind: "escalate", from: "Gale Warning", to: "Storm Warning" });
});

test("a row from before this change reads as it did", () => {
  const row = sentRow();
  assert.deepEqual(stormMarks({ kind: "low" }), { held: null, peak: null });
  assert.deepEqual(asLastSeen(row, stormMarks(null)), { ...row, peak: row.classification });
  assert.equal(strongerClass(null, "Gale Warning"), "Gale Warning");
  assert.equal(strongerClass("Storm Warning", "Gale Warning"), "Storm Warning");
});
