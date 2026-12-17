import { test } from "node:test";
import assert from "node:assert/strict";
import { bookingDocsEmail, bookingTotal, closeRefusal, closedAs, isClosed, nextPayment, planSend, readChoices, signChoices, stageOf, tripEnd } from "./bookings";
import { normalizePacketKeys, packetFor } from "./group-documents";

const group = { id: "g1", name: "Smith — Norwegian Aqua", ship_name: "NORWEGIAN AQUA", sail_date: "2027-02-14", fees: [] };
const cabin = { id: "c1", status: "booked" };
const lead = { id: "t1", cabin_id: "c1", is_lead: true, first_name: "Ann", last_name: "Smith", dob: "1970-01-01", email: "ann@example.com", form_data: {} };
const mate = { id: "t2", cabin_id: "c1", is_lead: false, first_name: "Bob", last_name: "Smith", dob: "1972-01-01", form_data: {} };
const kid = { id: "t3", cabin_id: "c1", is_lead: false, first_name: "Cy", last_name: "Smith", dob: "2015-01-01", form_data: {} };
const travelers = [lead, mate, kid];

test("sale or prospect is the cabin's status", () => {
  assert.equal(stageOf([{ status: "booked" }]), "sale");
  assert.equal(stageOf([{ status: "offered" }]), "prospect");
  assert.equal(stageOf([]), "prospect");
});

test("with nothing chosen, the lead's packet is the standard one", () => {
  assert.deepEqual(packetFor({ group, cabin, traveler: lead, travelers }),
    ["15-emergency-contact-form", "01-terms-and-conditions", "07-travel-insurance-declination", "12-cruise-booking-agreement", "05-liability-waiver", "22-card-authorization"]);
});

test("Mark's choice is the packet: in packet order, the information form always in, the insurance document the choice calls for", () => {
  const chosen = { ...lead, packet_keys: ["05-liability-waiver", "04-cancellation-policy", "insurance"] };
  assert.deepEqual(packetFor({ group, cabin, traveler: chosen, travelers }),
    ["15-emergency-contact-form", "04-cancellation-policy", "07-travel-insurance-declination", "05-liability-waiver"]);
  const plan = { ...chosen, form_data: { insurance: { choice: "quote" } } };
  assert.ok(packetFor({ group, cabin, traveler: plan, travelers }).includes("23-insurance-plan"));
});

test("a chosen booking agreement or card authorization is only ever the cabin lead's; a minor's lead signs for them", () => {
  const mateChose = { ...mate, packet_keys: ["01-terms-and-conditions", "12-cruise-booking-agreement", "22-card-authorization"] };
  assert.deepEqual(packetFor({ group, cabin, traveler: mateChose, travelers }), ["15-emergency-contact-form", "01-terms-and-conditions"]);
  assert.deepEqual(packetFor({ group, cabin, traveler: { ...kid, packet_keys: ["01-terms-and-conditions"] }, travelers }), []);
  const otherCard = { ...lead, packet_keys: ["22-card-authorization"], form_data: { card: { holder: "other" } } };
  assert.deepEqual(packetFor({ group, cabin, traveler: otherCard, travelers }), ["15-emergency-contact-form"]);
});

test("a stored choice keeps only documents that can be chosen", () => {
  assert.equal(normalizePacketKeys(null), null);
  assert.equal(normalizePacketKeys([]), null);
  assert.deepEqual(normalizePacketKeys(["09-group-travel-contract", "01-terms-and-conditions"]), ["15-emergency-contact-form", "01-terms-and-conditions"]);
});

test("the choices on the page: ticked as the standard packet, the information form locked, what does not apply says why", () => {
  const { choices, chosen } = signChoices({ group, cabin, traveler: mate, travelers, signatures: [{ traveler_id: "t2", doc_key: "01-terms-and-conditions" }] });
  assert.deepEqual(chosen, ["01-terms-and-conditions", "insurance", "05-liability-waiver"]);
  assert.equal(choices.find((c) => c.key === "15-emergency-contact-form")!.locked, true);
  assert.equal(choices.find((c) => c.key === "01-terms-and-conditions")!.signed, true);
  assert.match(choices.find((c) => c.key === "12-cruise-booking-agreement")!.not_for ?? "", /cabin's lead/);
  const kidView = signChoices({ group, cabin, traveler: kid, travelers, signatures: [] });
  assert.deepEqual(kidView.chosen, []);
  assert.ok(kidView.choices.every((c) => c.not_for && !c.locked));
  const saved = signChoices({ group, cabin, traveler: { ...lead, packet_keys: ["15-emergency-contact-form", "04-cancellation-policy"] }, travelers, signatures: [] });
  assert.deepEqual(saved.chosen, ["15-emergency-contact-form", "04-cancellation-policy"]);
});

test("documents to keep: each filed PDF, the checklist, and signed copies only when there are some", () => {
  const docs = [{ id: "d1", kind: "confirmation", title: "conf.pdf", storage_path: "x/conf.pdf" }, { id: "d2", kind: "other", title: "note", storage_path: null }];
  assert.deepEqual(readChoices({ documents: docs, signatures: [], travelerId: "t1" }).map((r) => r.id), ["doc:d1", "checklist"]);
  assert.deepEqual(readChoices({ documents: [], signatures: [{ traveler_id: "t1", pdf_path: "p" }], travelerId: "t1" }).map((r) => r.id), ["checklist", "copies"]);
});

test("a send is checked against what this traveler can be sent, and a refusal names the fix", () => {
  const sign = signChoices({ group, cabin, traveler: mate, travelers, signatures: [] }).choices;
  const read = readChoices({ documents: [], signatures: [], travelerId: "t2" });
  assert.match((planSend({}, { sign, read }) as { error: string }).error, /Nothing is ticked/);
  assert.match((planSend({ sign: ["12-cruise-booking-agreement"] }, { sign, read }) as { error: string }).error, /Untick it/);
  assert.match((planSend({ read: ["doc:gone"] }, { sign, read }) as { error: string }).error, /Reload/);
  const ok = planSend({ sign: ["05-liability-waiver"], read: ["checklist"], note: "  See you soon  " }, { sign, read });
  assert.ok(ok.ok);
  if (ok.ok) { assert.deepEqual(ok.plan.sign, ["15-emergency-contact-form", "05-liability-waiver"]); assert.equal(ok.plan.note, "See you soon"); }
});

test("money: the printed total wins, and the next payment is the soonest unpaid", () => {
  assert.equal(bookingTotal({ terms: { total_price: 4321.5 } }, [{ price_total: 4400 }]), 4400, "a price Mark changed on the quote screen is the total");
  assert.equal(bookingTotal({ terms: { total_price: 4321.5 } }, [{ price_total: null }]), 4321.5);
  assert.equal(bookingTotal({}, [{ price_total: 1000 }, { price_total: 250.25 }]), 1250.25);
  assert.equal(bookingTotal({}, []), null);
  assert.deepEqual(nextPayment([{ kind: "deposit", amount: 500, due_date: "2026-12-01", paid_at: "x" }, { kind: "final", amount: 900, due_date: "2026-11-01" }]),
    { kind: "final", amount: 900, due_date: "2026-11-01" });
});

test("the email: Mark's note, the documents to sign named over one link, a link per document to keep, no line opening with You", () => {
  const m = bookingDocsEmail({ lang: "en", firstName: "Ann", trip: "Norwegian Aqua, sailing Sunday, February 14, 2027", note: "Great to talk today.",
    sign: { url: "https://x/forms.html?t=abc", titles: ["Liability Waiver and Release"] }, read: [{ title: "Passport and travel document checklist", url: "https://x/c.pdf" }] });
  assert.match(m.subject, /^Travel documents to sign: Norwegian Aqua/);
  for (const part of ["Great to talk today.", "Liability Waiver and Release", "https://x/forms.html?t=abc", "https://x/c.pdf"]) {
    assert.ok(m.text.includes(part), part);
    assert.ok(m.html.includes(part), part);
  }
  assert.ok(!/^(You|Your|You're)\b/m.test(m.text));
  assert.ok(!/actually/i.test(m.text));
  const es = bookingDocsEmail({ lang: "es", firstName: "", trip: "Norwegian Aqua", note: null, sign: null, read: [{ title: "x", url: "https://x/1" }] });
  assert.match(es.subject, /^Sus documentos de viaje: /);
  assert.ok(es.text.startsWith("Hola,"));
});

test("a sale closes once its trip is over, a prospect as not booking at any time; each refusal names the fix", () => {
  const trip = { ...group, return_date: "2027-02-21" };
  assert.equal(tripEnd(trip), "2027-02-21");
  assert.equal(tripEnd({ sail_date: "2027-02-14", nights: 7 }), "2027-02-21");
  assert.equal(tripEnd({ sail_date: "2027-02-14" }), null);
  assert.equal(closeRefusal(trip, [{ status: "offered" }], "2027-01-01"), null, "a prospect closes as not booking, even before the sailing");
  assert.equal(closedAs([{ status: "offered" }]), "not-booking");
  assert.equal(closedAs([cabin]), "travel-completed");
  assert.match(closeRefusal({ ...group, return_date: null }, [cabin], "2027-03-01") ?? "", /no return date/);
  assert.match(closeRefusal(trip, [cabin], "2027-02-20") ?? "", /returns .*Close it once they are home/);
  assert.equal(closeRefusal(trip, [cabin], "2027-02-21"), null, "the day they come home counts as over");
  assert.equal(closeRefusal(trip, [cabin], "2027-03-01"), null);
  assert.equal(closeRefusal({ ...trip, status: "closed" }, [cabin], "2027-02-01"), null, "already closed: nothing to refuse");
  assert.equal(isClosed({ status: "closed" }), true);
  assert.equal(isClosed({ status: "draft" }), false);
});
