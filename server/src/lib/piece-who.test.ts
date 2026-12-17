// piece-who.test.ts — whose trip a supplier's PDF is for (Mark 2026-12-17). The layouts are real receipts', the people invented.
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { bookedOrQuoted, nameCase, readWho } from "./piece-who";

const CAR = `Expedia, Inc.\n1111 Expedia Group Way West\nAnnie\nTAAP itinerary number: 73000000000000\nBooked on : Dec 17, 2026\nCar rental in Morrisville\nPick-up: Raleigh (RDU)\nDate: Sun, Dec 20, 2026\nTraveler information\nAna Smith Lopez\nVehicle : CHEVROLET TAHOE\nThis is a receipt/proof of payment.\nTotal paid $286.82`;
const said = (o: object = {}) => ({ travelers: [{ first_name: "Ana", last_name: "Smith Lopez" }], traveler_email: null, traveler_phone: null, going_to: ["Raleigh, North Carolina"], ...o });

test("a car rental receipt says who the client is, where they are going and that it is paid", () => {
  assert.deepEqual(readWho(said(), CAR), { travelers: [{ first_name: "Ana", last_name: "Smith Lopez" }], email: null, phone: null, places: ["Raleigh, North Carolina"], worked_out: ["Raleigh, North Carolina"], stage: "sale" });
});
test("a name the PDF does not print is left out", () => {
  assert.deepEqual(readWho(said({ travelers: [{ first_name: "Bob", last_name: "Jones" }, { first_name: "Traveler", last_name: "One" }, { first_name: "Annie", last_name: null }] }), CAR).travelers, []);
  assert.deepEqual(readWho(null, CAR).travelers, []);
});
test("an airline's LOPEZ/ANA MRS is the same person in ordinary letters, once", () => {
  assert.deepEqual(readWho(said({ travelers: [{ first_name: "ANA", last_name: "LOPEZ" }, { first_name: "Ana", last_name: "Lopez" }] }), "Passenger LOPEZ/ANA MRS").travelers, [{ first_name: "Ana", last_name: "Lopez" }]);
  assert.equal(nameCase("O'BRIEN-SMITH"), "O'Brien-Smith"); assert.equal(nameCase("McDonald"), "McDonald");
});
test("the hotel's and the agency's contact details are never the client's", () => {
  const text = "Guest: Ana Lopez\nEmail ana@example.test\nMobile phone: (919) 555-0100\nFront desk: 305-555-0199\nreservations@hotel.test\nmark@stillafloatcruising.com\nCall 1-800-555-0133";
  const who = (traveler_email: string, traveler_phone: string) => { const w = readWho(said({ traveler_email, traveler_phone }), text); return [w.email, w.phone]; };
  assert.deepEqual(who("ana@example.test", "(919) 555-0100"), ["ana@example.test", "(919) 555-0100"]);
  assert.deepEqual(who("reservations@hotel.test", "305-555-0199"), [null, null]);
  assert.deepEqual(who("mark@stillafloatcruising.com", "1-800-555-0133"), [null, null]);
  assert.deepEqual(who("made@up.test", "919-555-7777"), [null, null]);
});
test("a place counts when its city is printed; a state the PDF prints is not called worked out", () => {
  assert.deepEqual(readWho(said({ going_to: ["Paris, France", "Nowhere"] }), CAR).places, []);
  const w = readWho(said({ going_to: ["Fort Lauderdale, FL"] }), "Raleigh, NC (RDU) to Fort Lauderdale, FL (FLL)");
  assert.deepEqual([w.places, w.worked_out], [["Fort Lauderdale, Florida"], []]);
});
test("paid, quoted, or the PDF does not say", () => {
  assert.equal(bookedOrQuoted(CAR), "sale");
  assert.equal(bookedOrQuoted("Complete Your Booking\nRoom(s) held for 10:03\nCard number"), "prospect");
  assert.equal(bookedOrQuoted("Con  rmation Room 1 : 0AB1CDE2FG"), "sale");
  assert.equal(bookedOrQuoted("Car rental quote\nPick up Miami"), "prospect");
  assert.equal(bookedOrQuoted("Hamilton, 2 seats, row F"), null);
});
