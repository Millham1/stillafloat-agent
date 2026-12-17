import { test } from "node:test";
import * as assert from "node:assert/strict";
import { bookingsWith, samePerson } from "./same-person";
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
