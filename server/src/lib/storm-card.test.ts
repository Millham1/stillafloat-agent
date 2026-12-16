// storm-card.test.ts — the lines that say whether a storm alert is current.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { easternTime, stormCardFacts, stormCardLine } from "./storm-card";

test("an NWS nor'easter: issue time, position, nearest port, motion", () => {
  const f = stormCardFacts({
    affected_grounds: ["us_east_coast"],
    raw: { lat: 39, lon: -70, movement: "NE at 35 kt", issuedAt: "2026-12-15T22:30:00.000Z" },
  });
  assert.equal(f.issued_at, "2026-12-15T22:30:00.000Z");
  assert.equal(f.position, "39°N 70°W");
  assert.match(f.place ?? "", /^\d+ miles (east-)?southeast of New York/);
  assert.equal(f.movement, "Moving northeast at 40 mph");
  assert.equal(f.held, false);
  assert.match(stormCardLine(f, 1), /^Forecast issued Tue, Dec 15, 5:30 PM ET · \d+ miles .+ · Moving northeast at 40 mph · 1 ship in its path$/);
});

test("an NHC storm keeps its facts under other names, and its speed is already mph", () => {
  const f = stormCardFacts({
    affected_grounds: ["e_caribbean"],
    raw: { latitudeNumeric: 15.5, longitudeNumeric: -60, movementDir: 300, movementSpeed: 5, forecast: { issuedAt: "2026-09-25T15:00:00Z" } },
  });
  assert.equal(f.issued_at, "2026-09-25T15:00:00.000Z");
  assert.equal(f.movement, "Moving west-northwest at 5 mph");
  assert.ok(f.place);
});

test("nothing is made up for a storm with no position or time", () => {
  assert.deepEqual(stormCardFacts({ raw: { source: "manual" }, affected_grounds: ["bahamas"] }), { issued_at: null, position: null, place: null, movement: null, held: false });
  assert.deepEqual(stormCardFacts({ raw: null }), { issued_at: null, position: null, place: null, movement: null, held: false });
  assert.equal(easternTime(null), null);
  assert.equal(stormCardLine(stormCardFacts({ raw: null }), null), "");
});

test("a held storm says so", () => {
  assert.equal(stormCardFacts({ raw: { held: { classification: "Gale Warning", name: "Nor'easter" } } }).held, true);
});
