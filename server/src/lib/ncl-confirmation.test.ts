import { test } from "node:test";
import assert from "node:assert/strict";
import { cabinRowsFromExtraction, finishRead, normalizeExtraction } from "./booking-extract";
import { verifyExtraction } from "./booking-terms";
import { looksLikeCardNumber } from "./group-file";
import { applyNclConfirmation, confirmationTerms, isNclConfirmation, paymentRowsFromConfirmation, properCase, properPlace, readNclConfirmation, travelerNote } from "./ncl-confirmation";
import { NCL_CONFIRMATION_TEXT as TEXT } from "./ncl-confirmation.fixture";

// Mark's own Norwegian booking, 2026-12-05. The AI read of this confirmation gave the ship, the nights, the port and the cabin number, three of
// eight stops with no dates, and a pile of "deadlines" from the boilerplate; it lost both travelers, the reservation number, the category, every
// price line, the travel protection, the promo codes, the special requests, the INCLUDED list and the payment. The fixture is that confirmation's
// exact layout with the personal details invented.

test("the document is known by its own markers; a quote, a contract or another line's confirmation is not one", () => {
  assert.ok(isNclConfirmation(TEXT));
  assert.equal(isNclConfirmation("CONFIRMATION PAGE\nBooking Status\nOptioned\nMSC Cruises\nTotal Booking Price $ 1,164.78"), false);
  assert.equal(isNclConfirmation("Norwegian Cruise Line GROUP CONTRACT\nGroup Name: LEGION POST 12\nRESERVATION: none"), false);
  assert.equal(readNclConfirmation("Group quote\nShip: MSC Seashore\nSailing date: 05/09/2027"), null);
  assert.equal(isNclConfirmation(TEXT.replace("LATITUDES REWARDS # LATITUDES REWARDS TIER", "LOYALTY")), false);
});

test("the header block: reservation, dates, promo codes, ship, sailing, category and stateroom, ports", () => {
  const n = readNclConfirmation(TEXT)!;
  assert.deepEqual(n.missing, []);
  assert.deepEqual(n.warnings, []);
  assert.equal(n.booking_number, "12345678");
  assert.deepEqual([n.details.invoice_date, n.details.booking_date], ["2026-12-04", "2026-12-04"]);
  assert.deepEqual(n.details.promo_codes, ["DISC50", "EASYFARE", "INTSHO", "MAP10OFF", "META", "MILITARY", "PTRFIRST", "SHX50"]);
  assert.deepEqual([n.cruise_line, n.ship_name, n.sail_date, n.return_date], ["Norwegian Cruise Line", "NORWEGIAN AQUA", "2027-01-24", "2027-01-31"]);
  assert.deepEqual([n.category_code, n.cabin_number], ["IA", "10234"]);
  assert.deepEqual([n.embark_port, n.details.disembark_port], ["Miami", "Miami"]);
  assert.equal(n.details.itinerary_title, "7-DAY CARIBBEAN ROUND-TRIP MIAMI: GREAT STIRRUP CAY & DOMINICAN REPUBLIC");
  assert.deepEqual([n.details.vacation_start, n.details.vacation_end], ["2027-01-24", "2027-01-31"]);
});

test("the guests: the two tables together say where a surname ends, and give the age, tier and loyalty number; no date of birth is made", () => {
  const n = readNclConfirmation(TEXT)!;
  assert.deepEqual(n.details.guests, [
    { number: 1, title: "MR", first_name: "James", middle_name: "Robert", last_name: "Hartwell", age: 58, loyalty_program: "Latitudes Rewards", loyalty_tier: "BRONZE", loyalty_number: "100200300", travel_protection: "NORWEGIANCARE" },
    { number: 2, title: "MRS", first_name: "Ana", middle_name: "Lucia", last_name: "Delgado Rivera", age: 49, loyalty_program: "Latitudes Rewards", loyalty_tier: "BRONZE", loyalty_number: "400500600", travel_protection: "NORWEGIANCARE" },
  ]);
  assert.ok(!JSON.stringify(n).includes("dob"));
  assert.equal(n.protection_name, "NorwegianCare");
});

test("a guest whose two printed names do not agree is kept with a warning, and takes no age or loyalty number from the other table", () => {
  const n = readNclConfirmation(TEXT.replace("MR JAMES ROBERT HARTWELL", "MR JIM HARTWELL"))!;
  assert.deepEqual([n.details.guests[0]!.last_name, n.details.guests[0]!.first_name, n.details.guests[0]!.age, n.details.guests[0]!.loyalty_number], ["Hartwell", "James", null, null]);
  assert.ok(n.warnings.some((w) => /Guest 1: the two guest tables do not print the same name/.test(w)), JSON.stringify(n.warnings));
});

test("the price lines: every row with its Total and each guest's own figure, exactly as printed", () => {
  const n = readNclConfirmation(TEXT)!;
  assert.deepEqual(n.details.price_lines, [
    { label: "Guest Fare", total: 0, per_guest: [0, 0] },
    { label: "Admin Fees", total: 152, per_guest: [26, 126] },
    { label: "Taxes/Fees/Port Exp", total: 420, per_guest: [210, 210] },
    { label: "Travel Protection", total: 150, per_guest: [75, 75] },
    { label: "Administration Fee", total: 0, per_guest: [0, 0] },
    { label: "Gross Total", total: 722, per_guest: [311, 411] },
  ]);
  assert.equal(n.total_price, 722);
});

test("printed figures that do not agree are reported, never corrected", () => {
  const n = readNclConfirmation(TEXT.replace("Gross Total   722.00   311.00   411.00", "Gross Total   732.00   311.00   411.00"))!;
  assert.equal(n.total_price, 732);
  assert.ok(n.warnings.some((w) => /price lines add up to 722, but the Gross Total prints 732/.test(w)), JSON.stringify(n.warnings));
  assert.ok(n.warnings.some((w) => /Gross Total: the guests' figures add up to 722/.test(w)), JSON.stringify(n.warnings));
});

test("the payment schedule and the payment applied; the card's digits are never read", () => {
  const n = readNclConfirmation(TEXT)!;
  assert.deepEqual(n.details.payment_schedule, [{ label: "FINAL PAYMENT", due_date: "2026-12-05", due_time: "11:59 pm Eastern Time", amount: 722 }]);
  assert.deepEqual(n.details.payments_applied, [{ method: "VISA", paid_on: "2026-12-04", amount: 722 }]);
  assert.equal(n.details.total_payments_applied, 722);
  assert.ok(TEXT.includes("*4242"));
  assert.ok(!JSON.stringify(finishRead({}, [], TEXT, "individual")).includes("4242"), "the last four are in the document and nowhere in the read");
  // a full card number printed there would not come through either
  const full = readNclConfirmation(TEXT.replace("VISA# *4242", "VISA# 4111111111111111"))!;
  assert.deepEqual(full.details.payments_applied, [{ method: "VISA", paid_on: "2026-12-04", amount: 722 }]);
  assert.equal(looksLikeCardNumber(JSON.stringify(finishRead({}, [], TEXT.replace("VISA# *4242", "VISA# 4111111111111111"), "individual"))), false);
});

test("special requests and the INCLUDED list, line for line", () => {
  const n = readNclConfirmation(TEXT)!;
  assert.deepEqual(n.details.special_requests, ["Push Beds Together", "Anniversary cake"]);
  assert.deepEqual(n.included, [
    "2 x Wi-Fi Package: 150 mins", "2 x Drinks While Playing in the Casino", "1 x Excursion Credit", "1 x Sales - Internet 150 Minutes",
    "1 x Sales - Bottled Water - 6-pack- 1-liter bottle", "1 x Sales - VIP", "1 x Military Appreciation",
  ]);
});

test("the itinerary table: eight days, the year from the sailing, arrival then departure, sea days, the ship leaving and arriving", () => {
  const n = readNclConfirmation(TEXT)!;
  assert.deepEqual(n.itinerary, [
    { day: 1, date: "2027-01-24", port: "Miami, Florida, US", arrive: null, depart: "16:00" },
    { day: 2, date: "2027-01-25", port: "At sea", arrive: null, depart: null },
    { day: 3, date: "2027-01-26", port: "Puerto Plata, Dominican Republic", arrive: "07:00", depart: "15:00" },
    { day: 4, date: "2027-01-27", port: "St Thomas", arrive: "10:00", depart: "18:00" },
    { day: 5, date: "2027-01-28", port: "Tortola, British Virgin Islands", arrive: "06:45", depart: "14:00" },
    { day: 6, date: "2027-01-29", port: "At sea", arrive: null, depart: null },
    { day: 7, date: "2027-01-30", port: "Great Stirrup Cay, Bahamas", arrive: "10:00", depart: "18:00" },
    { day: 8, date: "2027-01-31", port: "Miami, Florida, US", arrive: "07:00", depart: null },
  ]);
});

test("a sailing over New Year takes each day's year from the sailing dates", () => {
  const t = TEXT.replace(/24-Jan-2027 to 31-Jan-2027/g, "28-Dec-2026 to 4-Jan-2027")
    .replace("Sun   24-Jan   4:00", "Mon   28-Dec   4:00").replace("Mon   25-Jan   AT SEA", "Tue   29-Dec   AT SEA")
    .replace("Sun   31-Jan   7:00", "Mon   4-Jan   7:00");
  const n = readNclConfirmation(t)!;
  assert.deepEqual(n.itinerary.slice(0, 2).map((s) => [s.day, s.date]), [[1, "2026-12-28"], [2, "2026-12-29"]]);
  assert.deepEqual([n.itinerary.at(-1)!.day, n.itinerary.at(-1)!.date], [8, "2027-01-04"]);
  // the rows left on their January days are no longer inside the sailing: no date is invented for them
  assert.equal(n.itinerary[2]!.date, null);
  assert.ok(n.warnings.some((w) => /is not a day of the sailing/.test(w)));
});

test("names and places in capitals are written the way people write them", () => {
  assert.equal(properCase("DELGADO RIVERA"), "Delgado Rivera");
  assert.equal(properCase("O'NEIL-SMITH"), "O'Neil-Smith");
  assert.equal(properCase("van der Berg"), "van der Berg");
  assert.equal(properPlace("MIAMI, FLORIDA, US"), "Miami, Florida, US");
});

// ── The whole path, no AI: the text → the checked booking record (finishRead is what extractBooking returns) ──

test("the whole individual read, with no AI asked: every fact of the confirmation is on the booking record", () => {
  const x = finishRead({}, [], TEXT, "individual");
  assert.deepEqual(x.warnings, []);
  assert.deepEqual([x.cruise_line, x.ship_name, x.sail_date, x.return_date, x.nights, x.embark_port], ["Norwegian Cruise Line", "NORWEGIAN AQUA", "2027-01-24", "2027-01-31", 7, "Miami"]);
  assert.deepEqual([x.booking_number, x.cabin_number, x.cabins_held], ["12345678", "10234", 1]);
  assert.deepEqual(x.cabin_categories.map((c) => [c.code, c.count, c.price_per_person]), [["IA", 1, null]]);
  assert.equal(x.itinerary.length, 8);
  assert.ok(x.itinerary.every((s) => s.date));
  assert.deepEqual(x.travelers, [
    { first_name: "James", last_name: "Hartwell", middle_name: "Robert", title: "MR", age: 58, loyalty_number: "100200300", loyalty_tier: "BRONZE", loyalty_program: "Latitudes Rewards" },
    { first_name: "Ana", last_name: "Delgado Rivera", middle_name: "Lucia", title: "MRS", age: 49, loyalty_number: "400500600", loyalty_tier: "BRONZE", loyalty_program: "Latitudes Rewards" },
  ]);
  assert.equal(x.organizer_name, "James Hartwell");
  assert.equal(x.total_price, 722);
  assert.equal(x.final_payment_due, "2026-12-05");
  assert.equal(x.deposit_per_person, null);
  assert.equal(x.line_protection, "NorwegianCare: $75.00 per person");
  assert.equal(x.guest_inclusions.length, 7);
  assert.deepEqual(x.amenities, []);
  // each guest's printed lines; the fee lines sit in the add-ons line under their printed name, and each guest's lines are that guest's Gross Total
  assert.deepEqual(x.guest_prices, [
    { name: "James Robert Hartwell", cruise: 0, packaging: 0, addons: 26, insurance: 75, taxes: 210, total: 311, items: ["Admin Fees"] },
    { name: "Ana Lucia Delgado Rivera", cruise: 0, packaging: 0, addons: 126, insurance: 75, taxes: 210, total: 411, items: ["Admin Fees"] },
  ]);
  for (const g of x.guest_prices!) assert.equal(g.cruise + g.packaging + g.addons + g.insurance + g.taxes, g.total);
  assert.match(x.notes ?? "", /Promo codes: DISC50, EASYFARE, INTSHO, MAP10OFF, META, MILITARY, PTRFIRST, SHX50\./);
  assert.match(x.notes ?? "", /Special requests: Push Beds Together; Anniversary cake\./);
  assert.match(x.notes ?? "", /Booked 2026-12-04, invoice dated 2026-12-04\./);
  assert.match(x.notes ?? "", /Payments applied: \$722\.00 by VISA on 2026-12-04 \(total applied \$722\.00 of \$722\.00\)/);
  assert.equal(x.confirmation?.source, "ncl-confirmation");
});

test("the boilerplate's '45 days prior to your sailing' and '4 days before your sailing' are not deadlines of this booking", () => {
  // the gate alone still finds them, as it does in any document …
  const gate = verifyExtraction(normalizeExtraction({ sail_date: "2027-01-24" }), TEXT);
  assert.deepEqual(gate.deadlines.map((d) => d.days_before), [45, 4]);
  // … and an individual Norwegian confirmation carries none of them onto the file
  const x = finishRead({}, [], TEXT, "individual");
  assert.deepEqual(x.deadlines, []);
  assert.deepEqual(x.allotment_reviews, []);
  assert.equal(x.final_payment_days_before, null);
});

test("the printed facts go over an AI read: wrong or missing answers are replaced, and warnings about the fields now filled are dropped", () => {
  const raw = {
    cruise_line: "NCL", ship_name: "Norwegian Aqua", sail_date: "2027-01-25", return_date: null, nights: 7, embark_port: "Miami",
    itinerary: [{ day: null, date: null, port: "Puerto Plata", arrive: null, depart: null }],
    booking_number: null, cabin_number: "10234", cabin_categories: [{ category: "Inside", code: "IA", count: 1, price_per_person: 361 }],
    travelers: [], total_price: 999, final_payment_due: "2026-12-06", amenities: ["2 x Wi-Fi Package: 150 mins"], guest_inclusions: [],
    notes: "Reduced Deposit promotions do not apply to Suites.",
    travel_package: { air: { included: false, description: "NCL Air", from_city: null, price_per_person: null }, hotel_before: null, transfers: [] },
  };
  const x = finishRead(raw, [], TEXT, "individual");
  assert.deepEqual([x.cruise_line, x.sail_date, x.return_date, x.total_price, x.final_payment_due, x.booking_number], ["Norwegian Cruise Line", "2027-01-24", "2027-01-31", 722, "2026-12-05", "12345678"]);
  assert.equal(x.itinerary.length, 8);
  assert.equal(x.travelers.length, 2);
  assert.deepEqual(x.amenities, []);
  // the category's NAME is not printed on the confirmation: the read's name is kept beside the printed code, its price is not
  assert.deepEqual(x.cabin_categories.map((c) => [c.category, c.code, c.price_per_person]), [["Inside", "IA", null]]);
  // what the confirmation does not print in a fixed place stays as the read had it
  assert.equal(x.travel_package?.air?.description, "NCL Air");
  assert.match(x.notes ?? "", /Reduced Deposit promotions do not apply to Suites\.$/);
  assert.ok(!x.warnings.some((w) => /^(Sail date|Total price|Final payment)/.test(w)), JSON.stringify(x.warnings));
});

test("a confirmation that prints air or a hotel on a guest row is not called complete: the AI is still asked, and the file says what to check", () => {
  const n = readNclConfirmation(TEXT.replace("1   HARTWELL JAMES ROBERT   NORWEGIANCARE", "1   HARTWELL JAMES ROBERT   NORWEGIANCARE   DFW   DFW"))!;
  assert.deepEqual(n.missing, ["air, hotel or extra nights printed on the guest rows"]);
  const x = applyNclConfirmation(verifyExtraction(normalizeExtraction({}), TEXT), n);
  assert.ok(x.warnings.some((w) => /did not print, where the layout has it: air, hotel or extra nights/.test(w)), JSON.stringify(x.warnings));
});

test("a stateroom not yet assigned leaves the cabin number blank; the category is still read", () => {
  const n = readNclConfirmation(TEXT.replace("IA / 10234", "IX / GTY"))!;
  assert.deepEqual([n.category_code, n.cabin_number], ["IX", null]);
});

test("a group read of the same text is left exactly as the gate left it", () => {
  const asGroup = finishRead({}, [], TEXT, "group");
  assert.deepEqual(asGroup, verifyExtraction(normalizeExtraction({ warnings: [] }), TEXT));
  assert.equal(asGroup.confirmation, undefined);
});

test("any other individual document is left exactly as the gate left it", () => {
  const text = "MSC Cruises\nCONFIRMATION PAGE\nShip: MSC Seashore\nSailing date: 05/09/2027\nCabin Fare $499.00\nPassenger Total $382.50";
  const raw = { ship_name: "MSC Seashore", sail_date: "2027-05-09", travelers: [{ first_name: "Pat", last_name: "Doe" }] };
  assert.deepEqual(finishRead(raw, [], text, "individual"), verifyExtraction(normalizeExtraction({ ...raw, warnings: [] }), text));
});

// ── What the accept step writes ──

test("a stored read comes back whole through normalizeExtraction (the accept step reads group_intakes.extracted)", () => {
  const x = finishRead({}, [], TEXT, "individual");
  const back = normalizeExtraction(JSON.parse(JSON.stringify(x)));
  assert.deepEqual(back.confirmation, x.confirmation);
  assert.deepEqual(back.travelers, x.travelers);
  assert.deepEqual([back.line_protection, back.cabin_number, back.booking_number, back.total_price], [x.line_protection, x.cabin_number, x.booking_number, x.total_price]);
  // a reading with something else in that place is not taken for a confirmation
  assert.equal(normalizeExtraction({ confirmation: { source: "something-else", guests: [] } }).confirmation, undefined);
  // a card number smuggled into a stored method does not come back
  const tampered = JSON.parse(JSON.stringify(x));
  tampered.confirmation.payments_applied[0].method = "VISA 4111111111111111";
  assert.equal(normalizeExtraction(tampered).confirmation!.payments_applied[0]!.method, null);
});

test("the cabin: one booked stateroom with its number, code, reservation number, the Gross Total as its price, insurance accepted, the requests in its notes", () => {
  const x = normalizeExtraction(JSON.parse(JSON.stringify(finishRead({}, [], TEXT, "individual"))));
  assert.deepEqual(cabinRowsFromExtraction(x, "individual"), [{
    cabin_num: "10234", category: null, category_code: "IA", price_total: 722, deposit_amount: null, status: "booked", booking_number: "12345678", insurance: "accepted",
    notes: "Special requests on the confirmation: Push Beds Together; Anniversary cake. Promo codes: DISC50, EASYFARE, INTSHO, MAP10OFF, META, MILITARY, PTRFIRST, SHX50",
  }]);
  // a guest without the line's protection: insurance is not marked accepted
  const t = TEXT.replace("2   DELGADO RIVERA ANA LUCIA   NORWEGIANCARE", "2   DELGADO RIVERA ANA LUCIA");
  const row = cabinRowsFromExtraction(finishRead({}, [], t, "individual"), "individual")[0]!;
  assert.equal("insurance" in row, false);
});

test("the payments: the printed payment pays the scheduled line of that amount, with the card brand only and the reservation as its reference", () => {
  const x = finishRead({}, [], TEXT, "individual");
  const ids = { group_id: "g1", cabin_id: "c1" };
  const schedule = [{ group_id: "g1", cabin_id: "c1", kind: "final", amount: 722, due_date: "2026-12-05" }];
  const rows = paymentRowsFromConfirmation(x, schedule, ids);
  assert.deepEqual(rows, [{
    group_id: "g1", cabin_id: "c1", kind: "final", amount: 722, due_date: "2026-12-05",
    paid_at: "2026-12-04T12:00:00Z", method_note: "Paid to the cruise line by VISA, as printed on the confirmation", confirmation_ref: "Reservation 12345678",
  }]);
  assert.equal(schedule[0]!["paid_at" as keyof typeof schedule[0]], undefined, "the schedule passed in is not changed");
  assert.ok(!JSON.stringify(rows).includes("4242"));
  // a payment that is not a scheduled amount is its own paid line; the scheduled line stays open
  const other = paymentRowsFromConfirmation(x, [{ ...schedule[0]!, amount: 500 }], ids);
  assert.deepEqual(other.map((r) => [r["kind"], r["amount"], r["paid_at"] ?? null]), [["final", 500, null], ["other", 722, "2026-12-04T12:00:00Z"]]);
  // no schedule at all (no final payment date on the file): the payment is still recorded
  assert.equal(paymentRowsFromConfirmation(x, [], ids).length, 1);
  // a read with no confirmation: the schedule exactly as given
  assert.deepEqual(paymentRowsFromConfirmation(normalizeExtraction({}), schedule, ids), schedule);
});

test("the traveler's note carries the tier and the printed age with its date; groups.terms carries no guest", () => {
  const x = finishRead({}, [], TEXT, "individual");
  assert.equal(travelerNote(x.travelers[0]!, x.confirmation), "Latitudes Rewards tier: Bronze. Age 58 on the cruise line's confirmation dated 2026-12-04");
  assert.equal(travelerNote({ first_name: "Pat", last_name: "Doe" }, null), null);
  const terms = confirmationTerms(x.confirmation!);
  assert.equal("guests" in terms, false);
  assert.ok(!/Hartwell|Delgado|100200300|400500600/.test(JSON.stringify(terms)));
  assert.deepEqual(terms["promo_codes"], x.confirmation!.promo_codes);
  assert.deepEqual(terms["special_requests"], ["Push Beds Together", "Anniversary cake"]);
});
