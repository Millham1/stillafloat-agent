// A trip with no cruise (lib/no-cruise.ts): which booking is one, where it goes, and when.
import { test } from "node:test";
import assert from "node:assert/strict";
import { noCruise, placesOf, readPlace, readPlaces, tripDates, tripWords, whereText } from "./no-cruise";
import { advisoriesForPorts, itineraryPorts } from "./travel-advisories";

test("a booking with no cruise line and no ship has no cruise; a group never counts", () => {
  assert.equal(noCruise({ booking_kind: "individual", cruise_line: null, ship_name: null }), true);
  assert.equal(noCruise({ booking_kind: "individual", cruise_line: "Norwegian Cruise Line" }), false);
  assert.equal(noCruise({ booking_kind: "individual", ship_name: "Norwegian Aqua" }), false);
  assert.equal(noCruise({ booking_kind: "group" }), false);
  assert.equal(noCruise(null), false);
});

test("places: a state or a country is needed, and the paperwork reads the right country", () => {
  assert.deepEqual(readPlace("Orlando, FL"), { port: "Orlando, Florida" });
  assert.deepEqual(readPlace("Las Vegas, nevada"), { port: "Las Vegas, Nevada" });
  assert.equal(readPlace("Orlando"), null);
  assert.equal(readPlace(""), null);
  const country = (typed: string) => advisoriesForPorts(itineraryPorts({ itinerary: [readPlace(typed)!] }), [])[0]!.country;
  for (const [typed, want] of [["Orlando, FL", "United States"], ["Washington, DC", "United States"], ["Cancun, Mexico", "Mexico"], ["London, England", "United Kingdom"], ["Edinburgh, Scotland", "United Kingdom"], ["Rome, Italy", "Italy"],
    ["Nassau, Bahamas", "The Bahamas"], ["Paris, TX", "United States"], ["San Juan, PR", "United States"], ["Atlanta, GA", "United States"], ["New York, USA", "United States"], ["Italy", "Italy"]] as const) assert.equal(country(typed), want, typed);
});

test("several places, each with its own state or country", () => {
  const r = readPlaces("Orlando, FL; Cancun, Mexico; Orlando, Florida");
  assert.ok(r.ok && r.stops.length === 2);
  const g = { itinerary: r.ok ? r.stops : [] };
  assert.deepEqual(placesOf(g), ["Orlando, Florida", "Cancun, Mexico"]);
  assert.equal(whereText(g), "Orlando, Florida and Cancun, Mexico");
  assert.equal(whereText(g, "es"), "Orlando, Florida y Cancun, Mexico");
  const bad = readPlaces("Orlando, FL; Springfield");
  assert.ok(!bad.ok && bad.error.includes("Springfield"));
  assert.equal(readPlaces("  ").ok, false);
});

test("the trip's dates are the first and last day of its pieces", () => {
  assert.deepEqual(tripDates([{ starts_at: "2027-03-03T09:00", ends_at: null }, { pkg: { check_in: "2027-03-02", check_out: "2027-03-09" } }, { starts_at: "soon" }]), { sail_date: "2027-03-02", return_date: "2027-03-09" });
  assert.deepEqual(tripDates([]), { sail_date: null, return_date: null });
  assert.deepEqual(tripDates([{ starts_at: "2027-03-03" }]), { sail_date: "2027-03-03", return_date: "2027-03-03" });
});

test("what the trip is called in a sentence", () => {
  const g = { itinerary: [{ port: "Orlando, Florida" }], sail_date: "2027-03-03" };
  assert.equal(tripWords(g, "en"), "the trip to Orlando, Florida, starting March 3, 2027");
  assert.equal(tripWords({}, "en"), "the trip");
  assert.ok(tripWords(g, "es").startsWith("el viaje a Orlando, Florida, que empieza el "));
});
