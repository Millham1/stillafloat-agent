// piece-extract.test.ts — a supplier's PDF read into pieces (Mark 2026-12-16). The texts below are the layouts of real hotel and excursion PDFs, with
// invented names and numbers.
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { CRUISE_REFUSAL, clientLines, isPiecesRead, looksLikeCruise, sortDocument, soundsLike, normalizePieces, storedRead } from "./piece-extract";

const HOTEL = `Courtyard by Marriott Miami Airport
Jan 23 - 24 ( 1 night )  2 Rooms , 4 Guests
2 Double Beds (2 Rooms)
FREE cancellation until 05:59 PM hotel time on Thu, 21 Jan, 2027.
Summary of Charges
Room 1 x 1 Night 246.05 USD
Room 2 x 1 Night 246.05 USD
Est. Taxes and Fees 63.96 USD
Total for Stay 556.06 USD`;
const TRIP = { sail: "2027-01-24", back: "2027-01-31", party: 4 };
const one = (over: object = {}) => ({ kind: "hotel", name: null, company: "Courtyard by Marriott Miami Airport", from_place: "Miami", to_place: null, start_date: "2027-01-23", end_date: "2027-01-24",
  client_details: "2 rooms, 2 double beds each\nFree cancellation until January 21, 2027", total_price: 556.06, price_per_person: null, currency: "USD", confirmation: null, people: 4, ...over });
const read = (over: object = {}, text = HOTEL, trip = TRIP) => normalizePieces({ is_cruise: false, pieces: [one(over)] }, text, trip).pieces[0]!;

test("a hotel quote becomes one hotel piece with the total for the stay, for everyone", () => {
  const p = read();
  assert.deepEqual([p.kind, p.provider, p.from_place, p.starts_at, p.ends_at, p.price, p.per, p.direction], ["hotel", "Courtyard by Marriott Miami Airport", "Miami", "2027-01-23", "2027-01-24", 556.06, "booking", "pre"]);
  assert.match(p.about!, /Free cancellation/);
  assert.deepEqual(p.notes, []);
});
test("an amount the PDF does not print is dropped and said so, never kept as a guess", () => {
  const p = read({ total_price: 492.1 });   // two rooms added up by the model
  assert.equal(p.price, null);
  assert.match(p.notes.join(" "), /not printed in the PDF/);
});
test("a price in another currency is not taken for dollars", () => {
  const p = read({ currency: "EUR" });
  assert.equal(p.price, null);
  assert.match(p.notes.join(" "), /printed in EUR \(556\.06\)/);
});
test("a price per person stays per person, and a confirmation number must be in the document", () => {
  const text = "Delta DL123 RDU-MIA $1,310.50 per passenger. Record locator HX4K2P";
  const p = read({ kind: "flight", company: "Delta", total_price: null, price_per_person: 1310.5, confirmation: "HX4K2P", people: null }, text);
  assert.deepEqual([p.price, p.per, p.confirmation], [1310.5, "person", "HX4K2P"]);
  assert.equal(read({ confirmation: "ABC12345" }).confirmation, null);
  // the page's own code, printed at the foot of a hotel's web page, is not a confirmation number
  const page = `${HOTEL}\nprod31,CF4C6A52-2571-5335-87F4-E0DED3F5B315,NA`;
  for (const code of ["prod31,CF4C6A52-2571-5335-87F4-E0DED3F5B315,NA", "CF4C6A52-2571-5335"]) assert.equal(read({ confirmation: code }, page).confirmation, null);
  assert.equal(read({ confirmation: "0AB1CDE2FG" }, `Con  rmation Room 1 : 0AB1CDE2FG\n${HOTEL}`).confirmation, "0AB1CDE2FG", "a PDF that drops the letters fi still counts");
});
test("Mark is told when the PDF is for another number of people or another time of year", () => {
  assert.match(read({ people: 2 }).notes.join(" "), /for 2 people; this booking has 4/);
  assert.match(read({ start_date: "2026-06-01", end_date: "2026-06-02" }).notes.join(" "), /more than a month away/);
});
test("a hotel after the cruise is filed after it", () => assert.equal(read({ start_date: "2027-01-31", end_date: "2027-02-01" }).direction, "post"));
test("commission, net rates, cards and emails never reach the client's text", () => {
  assert.equal(clientLines("King bed\nCommission: 10%\nNet rate $180.00\nBreakfast included\nCharged to Visa **** 1814\nbook@agency.com"), "King bed\nBreakfast included");
});
test("the last day to cancel free is on the piece", () => assert.match(read({ client_details: "2 rooms", free_cancel_until: "05:59 PM hotel time on Thu, 21 Jan, 2027" }).about!, /^2 rooms\nFree cancellation until 05:59 PM hotel time on Thu, 21 Jan, 2027$/));
test("a last day written as a computer date is put in words", () => assert.match(read({ free_cancel_until: "2027-01-21T17:59:00" }).about!, /Free cancellation until January 21, 2027, 5:59 PM$/));
test("the day a quote expires is a note for Mark, never free cancellation", () => {
  const p = read({ client_details: "Nonstop", free_cancel_until: "2026-12-20", quote_expires: "2026-12-20" }, "Total 556.06\nQuote valid until Dec 20, 2026");
  assert.equal(p.about, "Nonstop");
  assert.deepEqual(p.notes, ["This quote is good until December 20, 2026."]);
  assert.equal(read({ client_details: "Nonstop", free_cancel_until: "2026-12-20" }, "Total 556.06\nQuote valid until Dec 20, 2026. Cancellation fees apply.").about, "Nonstop");
  assert.match(read({ free_cancel_until: "24 hours before pick up" }, "Total 556.06 Free cancellation up to 24 hours before pick up").about!, /until 24 hours before pick up$/);
});
test("a hotel's check in day is not the day its quote expires", () => assert.deepEqual(read({ quote_expires: "2027-01-23" }, `Room(s) held for 10:03\n${HOTEL}\nCard Number Expiration Date`).notes, []));
test("a round trip listed as two flights at the full fare is one flight at that fare", () => {
  const leg = { ...one(), kind: "flight", company: "SkyHarbor", total_price: 620.4, people: 4 };
  const r = normalizePieces({ is_cruise: false, pieces: [{ ...leg, from_place: "Raleigh/Durham", to_place: "Miami", start_date: "2027-01-23", end_date: null, client_details: "SH 1482, 8:15 AM" },
    { ...leg, from_place: "Miami", to_place: "Raleigh/Durham", start_date: "2027-01-31", end_date: null, client_details: "SH 2210, 1:40 PM" }] }, "SH 1482 8:15 AM, SH 2210 1:40 PM, Total for 4 passengers $620.40", TRIP);
  assert.deepEqual([r.pieces.length, r.pieces[0]!.price, r.pieces[0]!.starts_at, r.pieces[0]!.ends_at, r.pieces[0]!.direction, r.pieces[0]!.about], [1, 620.4, "2027-01-23", "2027-01-31", "pre", "SH 1482, 8:15 AM\nBack: SH 2210, 1:40 PM"]);
});
test("one printed total never prices two items", () => {
  const r = normalizePieces({ is_cruise: false, pieces: [one(), one({ kind: "transfer", company: "Shuttle", to_place: "Port" })] }, HOTEL, TRIP);
  assert.deepEqual(r.pieces.map((p) => p.price), [556.06, null]);
  assert.match(r.pieces[1]!.notes.join(" "), /one price, \$556\.06, for more than one item/);
});
test("one excursion printed once for each guest is one piece, priced per person", () => {
  const each = { ...one(), kind: "ticket", name: "Waterpark", company: "NCL", from_place: "Great Stirrup Cay", end_date: null, total_price: 89.99, people: 1 };
  const r = normalizePieces({ is_cruise: false, pieces: [{ ...each, client_details: "Guest 1" }, { ...each, client_details: "Guest 2" }] }, "89.99 89.99 179.98", { ...TRIP, party: 2 });
  assert.deepEqual([r.pieces.length, r.pieces[0]!.price, r.pieces[0]!.per, r.pieces[0]!.about, r.pieces[0]!.notes], [1, 89.99, "person", null, []]);
});
test("a cruise line's booking page is known by its words; an excursion that mentions a stateroom is not one", () => {
  assert.equal(looksLikeCruise("STATEROOM 1 Balcony #9130\nPricing Stateroom Type: B4\nGuest Fare including NCF $2,398.00"), true);
  assert.equal(looksLikeCruise("SHORE EXCURSION CONFIRMATION\nYour vouchers will be delivered to your stateroom"), false);
  assert.equal(looksLikeCruise(HOTEL), false);
});
test("the cruise line's own document is turned away by name", () => {
  const r = normalizePieces({ is_cruise: true, pieces: [] }, "NORWEGIAN AQUA quote", TRIP);
  assert.deepEqual([r.pieces.length, r.warnings], [0, [CRUISE_REFUSAL]]);
});
test("a package carries its hotel and nights in the package's own fields", () => {
  const p = read({ kind: "package", name: "Hilton Downtown", company: "Delta Vacations" });
  assert.deepEqual([p.pkg?.hotel, p.pkg?.hotel_city, p.pkg?.check_in, p.pkg?.check_out, p.provider], ["Hilton Downtown", "Miami", "2027-01-23", "2027-01-24", "Delta Vacations"]);
});
test("nonsense from the model adds nothing and says so", () => {
  for (const bad of [null, "x", {}, { pieces: "no" }]) assert.match(normalizePieces(bad, HOTEL, TRIP).warnings.join(" "), /Nothing to add/);
  assert.equal(isPiecesRead({ reads: "pieces" }), true);
  assert.equal(isPiecesRead({ cruise_line: "NCL" }), false);
  assert.deepEqual(storedRead(null), { reads: "pieces", pieces: [], warnings: [] });
  const who = { travelers: [{ first_name: "Ana", last_name: "Smith" }], email: null, phone: null, places: [], worked_out: [], stage: null };
  assert.deepEqual(storedRead({ reads: "pieces", pieces: [], warnings: [], who }).who, who, "who the PDF names is kept, so the trip can tell another client's");
});

const FLIGHT = "JetBlue roundtrip from Raleigh, NC\n(RDU) to Fort Lauderdale, FL (FLL)\nEconomy / Coach tickets: 2\nFlight subtotal $550.70\nTotal $653.60\nFlight to Fort Lauderdale\nItinerary number\n73000000000000\nRaleigh to Fort Lauderdale\nSat, Jan 23, 2027 1:30 PM - 3:38 PM 2h 8m Nonstop\nConfirmation number: ABCD1E\nIncluded\nSeat Choice\nCarry On Bag\nFee applies\nChecked Bags\nSnacks\nPriority Check In\nPremium Seat\nRaleigh to Fort Lauderdale\nAdult, Economy";
test("a document is sorted by its words, whichever box it was dropped on", () => {
  assert.equal(sortDocument(FLIGHT), "pieces");
  assert.equal(sortDocument(HOTEL), "pieces");
  assert.equal(sortDocument("Hampton Inn, 5 minutes from the cruise port\nCheck in Jan 23\nFree cabin baggage storage"), "pieces");
  assert.equal(sortDocument("SHORE EXCURSION CONFIRMATION\nCruise ship: Norwegian Aqua\nSail date Jan 24\nVouchers are delivered to your stateroom"), "pieces");
  assert.equal(sortDocument("STATEROOM 9130\nStateroom Type: B4\nGuest Fare $2,398.00"), "cruise");
  assert.equal(sortDocument("MSC Cruises quote\nShip: MSC Seaside\nSailing Jan 24, 2027 from Miami\nBalcony cabin"), "unsure", "cruise words without a fare: read it and see");
});
test("a page cut off from the cruise line's own agent site is still the cruise; flight times that were missed are said", () => {
  assert.equal(sortDocument("Payments\n$3,337.00\nSchedule\n12/09/2026\nhttps://norwegiancentral.ncl.com/iframe"), "cruise");
  const fly = (client_details: string) => normalizePieces({ is_cruise: false, pieces: [{ ...one(), kind: "flight", total_price: 653.6, client_details }] }, FLIGHT, TRIP).pieces[0]!.notes.join(" ");
  assert.match(fly("Nonstop"), /flight times were not picked up/);
  assert.doesNotMatch(fly("Nonstop, 1:30 PM to 3:38 PM"), /flight times/);
});
test("each flight is written from its own boxes, and only when the PDF prints its times", () => {
  const fly = (o: object = {}, number = "\nJetBlue 2925") => normalizePieces({ is_cruise: false, pieces: [{ ...one(), kind: "flight", company: "JetBlue", total_price: 653.6, client_details: "Nonstop", flights: [{ flight_number: "B6 2925", from_city: "Raleigh, NC (RDU)", departs: "1:30 PM", to_city: "Fort Lauderdale", arrives: "15:38", ...o }] }] }, `${FLIGHT}${number}`, TRIP).pieces[0]!;
  const fees = "\nNonstop\nFor an extra fee: checked bags, snacks, priority check in, premium seat";
  assert.equal(fly().about, `JetBlue 2925: Raleigh 1:30 PM to Fort Lauderdale 3:38 PM${fees}`);
  assert.deepEqual([fly({ flight_number: "1234" }, "").about, fly({ flight_number: "1234" }, "").notes.filter((n) => /flight numbers/.test(n)).length], [`JetBlue: Raleigh 1:30 PM to Fort Lauderdale 3:38 PM${fees}`, 1], "a made-up flight number never reaches the client");
  assert.doesNotMatch(fly({ departs: "2:30 PM" }).about!, /2:30/);
  const leg = (from_city: string, departs: string, to_city: string, arrives: string) => ({ flight_number: null, from_city, departs, to_city, arrives });
  const both = normalizePieces({ is_cruise: false, pieces: [{ ...one(), kind: "flight", company: "JetBlue", total_price: 653.6, client_details: null, flights: [leg("Raleigh", "1:30 PM", "Fort Lauderdale", "3:38 PM"), leg("Fort Lauderdale", "3:42 PM", "Raleigh", "5:49 PM")] }] },
    "JetBlue roundtrip\nJetBlue • 2925\n1:30 PM 3:38 PM\nJetBlue • 426\n3:42 PM 5:49 PM\nFrequent flyer: JetBlue TrueBlue\n653.60", TRIP).pieces[0]!;
  assert.equal(both.about, "JetBlue 2925: Raleigh 1:30 PM to Fort Lauderdale 3:38 PM\nJetBlue 426: Fort Lauderdale 3:42 PM to Raleigh 5:49 PM", "numbers printed beside the airline are picked up when the model leaves them out");
});
test("a number in the details that the PDF does not print is taken out; one it prints stays", () => {
  const p = read({ kind: "flight", company: "JetBlue", client_details: "JetBlue 1234, Economy, 2 bags\nRoom 246" });
  assert.equal(p.about, "JetBlue, Economy, 2 bags\nRoom 246");
});
test("a car rental's days and vehicle are read from a receipt that names no rental company", () => {
  const text = "Car rental in Morrisville\nN/A\nPick-up: Raleigh (RDU)\nDate: Sun, Dec 20, 2026\nDrop-off: Raleigh (RDU)\nDate: Wed, Dec 23, 2026\nVehicle : CHEVROLET TAHOE\nTotal paid $286.82";
  const p = read({ kind: "car", company: "CHEVROLET TAHOE", from_place: "Raleigh (RDU)", to_place: "Raleigh (RDU)", start_date: null, end_date: null, client_details: null, total_price: 286.82, people: null }, text, { sail: null, back: null, party: null } as never);
  assert.deepEqual([p.provider, p.about, p.starts_at, p.ends_at, p.price, p.notes], [null, "Chevrolet Tahoe", "2026-12-20", "2026-12-23", 286.82, ["The PDF does not name the rental company."]]);
});
test("a receipt that prints no year is read as the coming one, and Mark is told; a printed year is left alone", () => {
  const fly = (start_date: string, text: string) => normalizePieces({ is_cruise: false, pieces: [{ ...one(), kind: "flight", client_details: "Nonstop", start_date, end_date: start_date.replace("-23", "-31") }] }, `${text}\n556.06`, { sail: null, back: null, party: null }, "2028-05-01").pieces[0]!;
  const p = fly("2026-01-23", "Booked on : Dec 17, 2026\nDeparture Jan 23\nDeparture Jan 31");
  assert.deepEqual([p.starts_at, p.ends_at, p.notes], ["2027-01-23", "2027-01-31", ["The PDF does not print the year. It was read as January 23, 2027."]]);
  for (const printed of ["Sat, Jan 23, 2027", "23-Jan-2027", "Thu, 23 Jan, 2027", "01/23/2027", "Jan 23 - 24\nFREE cancellation until Thu, 21 Jan, 2027"]) assert.equal(fly("2027-01-23", printed).starts_at, "2027-01-23", printed);
});
test("a list with dots between its items loses what costs extra too", () => {
  const p = normalizePieces({ is_cruise: false, pieces: [{ ...one(), kind: "flight", company: "JetBlue", total_price: 653.6, client_details: "Seat Choice • Carry On Bag • Checked Bags • Snacks" }] }, FLIGHT, TRIP).pieces[0]!;
  assert.match(p.about!, /^Seat Choice, Carry On Bag\nFor an extra fee/);
});
test("the screen can say what it looks like", () => {
  assert.equal(soundsLike(FLIGHT), "flight");
  assert.equal(soundsLike("Check in date Jan 23\nCheck out Jan 24\n2 rooms, king bed\nHotel"), "hotel");
  assert.equal(soundsLike("Car rental quote\nPick up Miami\nUnlimited miles\nSUV"), "car rental");
  assert.equal(soundsLike("Thank you for your order"), null);
});
test("what the PDF lists under Fee applies is never shown to the client as included", () => {
  const p = normalizePieces({ is_cruise: false, pieces: [{ ...one(), kind: "flight", company: "JetBlue", total_price: 653.6, client_details: "Seat Choice, Carry On Bag, Checked Bags (fee applies), Snacks, Priority Check In, Premium Seat, Nonstop\nRaleigh to Fort Lauderdale: 1:30 PM" }] }, FLIGHT, TRIP).pieces[0]!;
  assert.equal(p.about, "Seat Choice, Carry On Bag, Nonstop\nRaleigh to Fort Lauderdale: 1:30 PM\nFor an extra fee: checked bags, snacks, priority check in, premium seat");
});
