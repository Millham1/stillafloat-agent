// The paperwork of a trip with no cruise: the right documents, and no ship, cabin or sailing on the lines we fill in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUSINESS } from "./group-secure";
import { blocksFor, blocksToText, buildCtx, packetFor } from "./group-documents";
import { copiesEmail, checklistEmail, linkEmail, cardLinkEmail } from "./group-forms";

const group = { id: "g", name: "Ann Sample: Orlando, Florida", booking_kind: "individual", cruise_line: null, ship_name: null, itinerary: [{ port: "Orlando, Florida" }], sail_date: "2027-03-03", return_date: "2027-03-08", fees: {} };
const chosen = [{ id: "a", kind: "flight", label: "Flight: Raleigh to Orlando", price: 400, confirmation: "AB12CD" }, { id: "b", kind: "hotel", label: "Hotel: Sample Hotel", price: 600.5, confirmation: null }];
const cabin = { id: "c", status: "booked" };
const ann = { id: "t1", is_lead: true, cabin_id: "c", first_name: "Ann", last_name: "Sample", dob: "1970-01-01", form_data: { trip: { chosen }, insurance: { choice: "quote", plan: "OneTrip: $80", from_quote: true, amount: 80 } } };
const bob = { id: "t2", is_lead: false, cabin_id: "c", first_name: "Bob", last_name: "Sample", dob: "1971-01-01", form_data: {} };
const travelers = [ann, bob];
const textOf = (key: string, traveler: typeof ann | typeof bob = ann) => blocksToText(blocksFor(key, buildCtx({ business: BUSINESS, group, cabins: [cabin], traveler, travelers } as never)).blocks);

test("no cruise booking agreement in the packet; the rest is the same", () => {
  assert.deepEqual(packetFor({ group, cabin, traveler: ann, travelers }), ["15-emergency-contact-form", "01-terms-and-conditions", "23-insurance-plan", "05-liability-waiver", "22-card-authorization"]);
  const chose = packetFor({ group, cabin, traveler: { ...ann, packet_keys: ["15-emergency-contact-form", "12-cruise-booking-agreement", "22-card-authorization"] }, travelers });
  assert.ok(!chose.includes("12-cruise-booking-agreement"));
  assert.ok(packetFor({ group: { ...group, cruise_line: "Norwegian Cruise Line" }, cabin, traveler: ann, travelers }).includes("12-cruise-booking-agreement"));
});

test("the card authorization carries the pieces and the whole total", () => {
  const t = textOf("22-card-authorization");
  assert.match(t, /Trip: Orlando, Florida/); assert.match(t, /Starts: March 3, 2027/); assert.match(t, /Ends: March 8, 2027/);
  assert.match(t, /On this trip: Flight: Raleigh to Orlando \(confirmation AB12CD\); Hotel: Sample Hotel/);
  assert.match(t, /Total authorized: \$ ?1,080\.50/);
  assert.doesNotMatch(t, /Ship|Sailing|Cabin|the line confirms/);
});

test("the insurance documents are about the trip, for the lead and for a companion", () => {
  for (const who of [ann, bob]) {
    const t = textOf("23-insurance-plan", who);
    assert.match(t, /Also traveling: (Bob|Ann) Sample/); assert.match(t, /Trip total, as quoted: \$ ?1,000\.50/);
    assert.doesNotMatch(t, /Ship|Sailing|cabin|Cruise fare/);
  }
  assert.match(textOf("07-travel-insurance-declination"), /Total Trip Cost \(approximate\): ?\$? ?1,000\.50/);
});

test("the passport checklist has no cruise section, and its sections still count up", () => {
  const t = textOf("16-passport-document-checklist");
  assert.doesNotMatch(t, /CRUISE|cruise line/);
  assert.deepEqual([...t.matchAll(/SECTION (\d+):/g)].map((m) => Number(m[1])), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("the emails name the place, and nobody is seen on board", () => {
  const words = (m: { subject: string; text: string }) => `${m.subject}\n${m.text}`.replace(/Still Afloat Cruising|stillafloatcruising/g, "");
  const base = { groupName: "Orlando, Florida", noCruise: true as const };
  for (const lang of ["en", "es"] as const) {
    for (const m of [copiesEmail({ ...base, lang, firstName: "Ann", trip: "the trip", docs: [{ title: "x", url: "u" }], sealed: true }), checklistEmail({ ...base, lang, firstName: "Ann", trip: "the trip", url: "u" })]) assert.doesNotMatch(words(m), /cruis|crucer|sail|on board|a bordo/i);
  }
  const link = linkEmail({ ...base, firstName: "Ann", ship: null, sailDate: "2027-03-03", url: "u" });
  assert.match(link.text, /Orlando, Florida — starting March 3, 2027/);
  assert.doesNotMatch(words(cardLinkEmail({ ...base, name: "Bob", leadName: "Ann Sample", ship: null, sailDate: "2027-03-03", url: "u" })), /cruise|sailing/i);
  assert.match(linkEmail({ firstName: "Ann", groupName: "G", ship: "S", sailDate: "2027-03-03", url: "u" }).text, /sailing March 3, 2027/);
});
