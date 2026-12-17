import { test } from "node:test";
import * as assert from "node:assert/strict";
import { bookingsWith, nearTrip, samePerson, someoneElse } from "./same-person";
test("a middle name or a second surname does not hide the same person; a shared surname alone is not a match", () => {
  assert.equal(samePerson("Mark Allen Millham", "MARK MILLHAM"), true);
  assert.equal(samePerson("Ana Smith Lopez", "Ana Smith"), true);
  assert.equal(samePerson("José Peña", "Jose Pena"), true);
  assert.equal(samePerson("Ana Smith", "Bob Smith"), false);
  assert.equal(samePerson("Ana", "Ana Smith"), false);
  assert.equal(samePerson("Ana de la Cruz", "Ana de la Vega"), false);
});
test("only open bookings are offered, with who was found on them", () => {
  const b = (id: string, closed: boolean, people: string[]) => ({ id, closed, people });
  assert.deepEqual(bookingsWith([b("a", false, ["Cal Jones", "Ana Smith"]), b("b", true, ["Ana Smith"]), b("c", false, ["Dee Fox"])], ["Ana Smith Lopez"]).map((x) => [x.booking.id, x.who]), [["a", ["Ana Smith Lopez"]]]);
});
test("a PDF is asked about only when its days are within a week of the trip", () => {
  const cruise = { sail_date: "2027-01-24", return_date: "2027-01-31" };
  assert.equal(nearTrip(cruise, ["2026-12-20", "2026-12-23"]), false, "a December car and a January cruise");
  assert.equal(nearTrip(cruise, ["2027-01-23", "2027-01-24"]), true, "the hotel the night before");
  assert.equal(nearTrip(cruise, ["2027-01-25", "2027-01-26"]), true, "during it");
  assert.deepEqual([nearTrip(cruise, ["2027-01-17"]), nearTrip(cruise, ["2027-01-16"]), nearTrip(cruise, ["2027-02-07", null]), nearTrip(cruise, ["2027-02-08"])], [true, false, true, false]);
  assert.equal(nearTrip(cruise, [null]), true); assert.equal(nearTrip({ sail_date: null }, ["2026-12-20"]), true);
});
test("a document is somebody else's only when every name on it is", () => {
  assert.equal(someoneElse(["Ana Smith"], ["Bob Jones", "Dee Jones"]), true);
  assert.equal(someoneElse(["Ana Smith", "Cal Smith"], ["CAL SMITH", "Dee Jones"]), false, "one of them is on the trip");
  assert.equal(someoneElse(["Ana Smith"], ["Bob Smith"]), true, "a surname alone is not the same person");
  assert.deepEqual([someoneElse(["Ana Smith"], []), someoneElse(["Ana Smith"], ["Guest"]), someoneElse([], ["Bob Jones"])], [false, false, false], "nothing to compare");
});
