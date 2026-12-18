// ship-tracker-departure.test.ts — "Departed <port>" is the time she sailed, never the clock when a fix was processed.
//
// Star of the Seas, prod 2026-12-18: the page said "Departed CocoCay · Fri Dec 18 12:33 PM". The fix that
// showed her gone was reported at 02:26 that morning (a satellite fix, bought at 12:33 PM). detectPortCall
// stamped the clock at the moment it ran. These tests feed it fixes carrying their OWN times, the way both
// the free feed and the satellite path do (pos.lastPosAt is the fix's time before detectPortCall runs).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectPortCall, type ShipPosition } from "./ship-tracker";
import { portBySlug } from "./ports";

const CocoCay = portBySlug("cococay")!;

function ship(): ShipPosition {
  return {
    mmsi: "311000000", name: "Star of the Seas", cruiseLine: "Royal Caribbean",
    lat: null, lon: null, cogDeg: null, sogKn: null, headingDeg: null,
    destinationRaw: null, destinationSlug: null, etaUtc: null,
    lastPortSlug: null, lastPortDepartedAt: null, lastPosAt: null,
    currentSailingStart: null, currentDepartPort: null, regionsSeen: [],
    inPortSlug: null, portCalls: [], track: [],
  };
}

/** One fix with its own time, run through the same detector both feeds use. */
function fixAt(pos: ShipPosition, lat: number, lon: number, sogKn: number, at: string) {
  pos.lat = lat; pos.lon = lon; pos.sogKn = sogKn; pos.lastPosAt = at;
  detectPortCall(pos);
}
const alongside = (pos: ShipPosition, at: string) => fixAt(pos, CocoCay.lat, CocoCay.lon, 0, at);
const atSea = (pos: ShipPosition, at: string) => fixAt(pos, CocoCay.lat + 1, CocoCay.lon, 15, at);

describe("departedObservedAt: the time she sailed, or nothing", () => {
  it("heard alongside minutes before the fix that shows her gone: that fix's own time", () => {
    const p = ship();
    alongside(p, "2026-12-17T20:57:00.000Z");
    alongside(p, "2026-12-17T21:00:00.000Z");
    atSea(p, "2026-12-17T21:05:00.000Z");
    assert.equal(p.lastPortSlug, "cococay");
    assert.equal(p.departedObservedAt, "2026-12-17T21:05:00.000Z");
  });

  it("a satellite fix reported 02:26 and processed 12:33 the next day is not stamped 12:33 — she was last seen alongside hours earlier, so the time is unknown", () => {
    const p = ship();
    alongside(p, "2026-12-17T14:00:00.000Z");        // last time anything heard her at the pier
    atSea(p, "2026-12-18T02:26:30.000Z");            // the satellite fix that shows her gone
    assert.equal(p.lastPortSlug, "cococay");
    assert.equal(p.departedObservedAt, null);
    // and it is certainly not the clock of this test run, which is what detectPortCall used to stamp
    assert.notEqual(p.departedObservedAt, p.lastPortDepartedAt);
  });

  it("never shows a time later than the fix that showed her gone", () => {
    const p = ship();
    alongside(p, "2026-12-17T20:59:00.000Z");
    atSea(p, "2026-12-17T21:10:00.000Z");
    assert.ok(Date.parse(p.departedObservedAt!) <= Date.parse(p.lastPosAt!));
  });

  it("a later departure we cannot bracket replaces an earlier one with nothing — no old time beside a new port", () => {
    const p = ship();
    alongside(p, "2026-12-17T20:57:00.000Z");
    atSea(p, "2026-12-17T21:05:00.000Z");
    assert.equal(p.departedObservedAt, "2026-12-17T21:05:00.000Z");
    alongside(p, "2026-12-20T10:00:00.000Z");        // back at the pier days later
    atSea(p, "2026-12-20T18:00:00.000Z");            // next fix is eight hours on
    assert.equal(p.departedObservedAt, null);
  });

  it("a ship that was already in port when the tracker restarted (no fix on record alongside) is not given a time", () => {
    const p = ship();
    p.inPortSlug = "cococay";                        // restored from a snapshot written before this field existed
    atSea(p, "2026-12-17T21:05:00.000Z");
    assert.equal(p.departedObservedAt, null);
  });

  it("manoeuvring inside the port keeps the bracket fresh", () => {
    const p = ship();
    alongside(p, "2026-12-17T20:00:00.000Z");
    fixAt(p, CocoCay.lat, CocoCay.lon, 1.4, "2026-12-17T20:50:00.000Z");   // under way slowly inside the port
    atSea(p, "2026-12-17T21:05:00.000Z");
    assert.equal(p.departedObservedAt, "2026-12-17T21:05:00.000Z");
  });

  it("the internal 'noticed at' stamp the storm code reads is left as it was", () => {
    const p = ship();
    alongside(p, "2026-12-17T20:57:00.000Z");
    atSea(p, "2026-12-17T21:05:00.000Z");
    assert.ok(p.lastPortDepartedAt);                 // still stamped (with the clock), exactly as before
  });
});
