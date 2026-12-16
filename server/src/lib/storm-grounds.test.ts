// storm-grounds.test.ts — where a storm IS decides which cruisers hear about it.
// Hurricane Nolo, 2026-09-25: ep152026 in bin CP2, 15.5N 155.6W, 240 mi south of
// South Point with Hawaii County under a watch — and the alert said Mexican Riviera.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { groundsForPoint, groundsForBasin, groundActive, activeGrounds } from "./storm-grounds";
import { basinFor } from "./storm-source";

test("a storm south of the Big Island is Hawaii's, not the Mexican Riviera's", () => {
  assert.deepEqual(groundsForPoint(15.5, -155.6), ["hawaii"]);   // Nolo, advisory 19
  assert.deepEqual(groundsForPoint(15.8, -155.6), ["hawaii"]);   // Nolo, advisory 19a
  assert.deepEqual(groundsForPoint(16.4, -160.5), ["hawaii"]);   // Nolo's day-3 forecast point
});

test("the Mexican Riviera box is untouched", () => {
  assert.deepEqual(groundsForPoint(22.9, -109.9), ["mexican_riviera"]); // Cabo San Lucas
  assert.deepEqual(groundsForPoint(20.6, -105.2), ["mexican_riviera"]); // Puerto Vallarta
});

test("open ocean between the two is nobody's grounds (the basin fallback decides)", () => {
  assert.deepEqual(groundsForPoint(15, -130), []);
  assert.deepEqual(groundsForBasin("central_pacific"), ["hawaii"]);
  assert.deepEqual(groundsForBasin("eastern_pacific"), ["mexican_riviera"]);
});

test("the bin a storm is filed under beats the basin its id was born in", () => {
  assert.equal(basinFor("ep152026", "CP2"), "central_pacific"); // Nolo after crossing 140W
  assert.equal(basinFor("ep152026", "EP1"), "eastern_pacific");
  assert.equal(basinFor("al062026", "AT1"), "atlantic");
  assert.equal(basinFor("ep152026", null), "eastern_pacific");  // no bin → id prefix
  assert.equal(basinFor("cp012026", undefined), "central_pacific");
  assert.equal(basinFor("", null), "atlantic");
});

// ── A positioned storm is judged by where it is, never by its basin (2026-09-26) ──
import { NAMED_STORM_MARGIN_DEG } from "./storm-grounds";
import { groundsFor } from "./storm-agent";

test("a named storm outside every box, even with the approach margin, threatens nowhere", () => {
  assert.deepEqual(groundsFor({ lat: 16.4, lon: -22.5, basin: "atlantic" }), []);   // Gonzalo, 35 mi off Cabo Verde
  assert.deepEqual(groundsFor({ lat: 29.8, lon: -43.0, basin: "atlantic" }), []);   // Fay, mid-Atlantic, 20° from Bermuda
});

test("a storm within the approach margin of a box is that region's business", () => {
  assert.equal(NAMED_STORM_MARGIN_DEG, 10);
  assert.deepEqual(groundsFor({ lat: 18.3, lon: -123.6, basin: "eastern_pacific" }), ["mexican_riviera"]); // Odalys, 8.6° west of the box
  assert.deepEqual(groundsFor({ lat: 17.2, lon: -109.2, basin: "eastern_pacific" }), ["mexican_riviera"]); // Polo, inside
  assert.deepEqual(groundsFor({ lat: 16.8, lon: -155.4, basin: "central_pacific" }), ["hawaii"]);         // Nolo
  assert.deepEqual(groundsForPoint(15, -48.1, NAMED_STORM_MARGIN_DEG), ["e_caribbean"]);                  // 9.9° east of the box
  assert.deepEqual(groundsForPoint(15, -47.9, NAMED_STORM_MARGIN_DEG), []);                               // 10.1° east: not yet
});

test("only an outlook disturbance, which has no coordinates, falls back to its basin", () => {
  assert.deepEqual(groundsFor({ lat: null, lon: null, basin: "atlantic" }, new Date("2026-09-15T12:00:00Z")),
    ["e_caribbean", "w_caribbean", "bahamas", "gulf", "bermuda", "us_east_coast", "canada_new_england"]);
  assert.deepEqual(groundsFor({ lat: null, lon: null, basin: "central_pacific" }), ["hawaii"]);
});

// 2026-09-26 — two grounds added with the NWS marine source. The nor'easter of
// 22–25 Sep crossed waters the old list stopped at (41N): Boston, Halifax, the
// Gulf of Maine. Alaska/PNW is the Gulf of Alaska storm season's grounds.
test("Canada / New England is its own ground and the Atlantic outlook fallback includes it", () => {
  assert.deepEqual(groundsForPoint(44.65, -63.57), ["canada_new_england"]); // Halifax
  assert.deepEqual(groundsForPoint(42.36, -71.06), ["canada_new_england"]); // Boston
  assert.deepEqual(groundsForPoint(46.8, -71.2), ["canada_new_england"]);   // Quebec City
  assert.deepEqual(groundsForPoint(40.7, -74.0), ["us_east_coast"]);        // New York stays East Coast
  assert.ok(groundsForBasin("atlantic").includes("canada_new_england"));
});

test("Alaska & Pacific Northwest covers Seattle to Whittier", () => {
  assert.deepEqual(groundsForPoint(47.6, -122.3), ["alaska"]);  // Seattle
  assert.deepEqual(groundsForPoint(49.3, -123.1), ["alaska"]);  // Vancouver
  assert.deepEqual(groundsForPoint(58.3, -134.4), ["alaska"]);  // Juneau
  assert.deepEqual(groundsForPoint(60.8, -148.7), ["alaska"]);  // Whittier
  assert.deepEqual(groundsForPoint(57, -168), []);              // Bering Sea: nobody's
  assert.ok(!groundsForBasin("eastern_pacific").includes("alaska"), "a coordinate-less EP outlook never reaches Alaska");
});

// 2026-09-26, with the prod GO — Mark: "Alaska Sailing season is a set period of time, not all year."
test("Alaska is a ground from late April to early October and empty water the rest of the year", () => {
  assert.equal(groundActive("alaska", new Date("2026-06-15T12:00:00Z")), true);
  assert.equal(groundActive("alaska", new Date("2026-04-25T00:00:00Z")), true, "first day");
  assert.equal(groundActive("alaska", new Date("2026-10-10T23:00:00Z")), true, "last day");
  assert.equal(groundActive("alaska", new Date("2026-10-11T00:00:00Z")), false);
  assert.equal(groundActive("alaska", new Date("2026-11-20T12:00:00Z")), false);
  assert.equal(groundActive("alaska", new Date("2026-04-24T12:00:00Z")), false);
  assert.equal(groundActive("us_east_coast", new Date("2026-01-15T12:00:00Z")), true, "New York sails year-round");
  assert.deepEqual(activeGrounds(["alaska", "hawaii"], new Date("2026-12-01T00:00:00Z")), ["hawaii"]);
  assert.deepEqual(groundsFor({ lat: 58, lon: -150, basin: "eastern_pacific" }, new Date("2026-12-01T00:00:00Z")), [], "a December Gulf of Alaska low threatens nowhere");
});

// 2026-12-15: winter lows over Labrador kept alerting Mark for a ground no ship sails in winter.
test("Canada & New England is a ground from mid-April to mid-November", () => {
  const at = (d: string) => groundActive("canada_new_england", new Date(`${d}T12:00:00Z`));
  assert.equal(at("2026-12-15"), false);
  assert.equal(at("2027-02-01"), false);
  assert.equal(at("2027-04-10"), false);
  assert.equal(at("2027-04-18"), true, "Norwegian Breakaway's first Boston call");
  assert.equal(at("2026-10-05"), true);
  assert.equal(at("2026-11-08"), true, "the last Boston call of 2026");
  assert.equal(at("2026-11-16"), false);
  assert.deepEqual(groundsFor({ lat: 53, lon: -58, basin: "atlantic" }, new Date("2026-12-15T22:00:00Z")).includes("canada_new_england"), false);
  assert.ok(groundsFor({ lat: 39, lon: -72, basin: "atlantic" }, new Date("2026-12-15T22:00:00Z")).includes("us_east_coast"), "a December nor'easter off New Jersey still counts");
});

test("a positioned system reaches every ground its forecast track passes", () => {
  // A system far east of Hawaii's box (and its 10° margin), forecast to run straight at the islands.
  assert.deepEqual(groundsFor({ lat: 8, lon: -132, basin: "central_pacific", forecastPoints: [{ lat: 11, lon: -142 }, { lat: 14, lon: -152 }, { lat: 17, lon: -157 }] }), ["hawaii"]);
  assert.deepEqual(groundsFor({ lat: 8, lon: -132, basin: "central_pacific" }), [], "without the track it is still open ocean");
});
