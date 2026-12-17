import { test } from "node:test";
import * as assert from "node:assert/strict";
import { PATH_STEPS, bookingPath, bookingReply, cabinPatch, filledOnly, findSameBooking, matchTravelers, mergePayments, paymentAlerts, quoteAfterUpdate, quoteForStage, samePerson } from "./booking-path";

const TODAY = "2026-12-16", NOW = "2026-12-16T12:00:00.000Z";
type Row = Record<string, any>;
const lead: Row = { id: "t1", is_lead: true, first_name: "Ann", last_name: "Smith", email: "ann@example.test" };
const base = (over: Row = {}) => ({
  group: { status: "draft", booking_kind: "individual", cruise_line: "Norwegian Cruise Line", ship_name: "Norwegian Aqua", sail_date: "2027-02-14", return_date: "2027-02-21" } as Row,
  cabins: [{ status: "offered" }] as Row[], travelers: [lead], payments: [] as Row[], reply: { quote: {} } as Row | null, signed: 0, required: 0, ...over,
});
const on = (over: Row) => bookingPath(base(over) as Parameters<typeof bookingPath>[0], TODAY);
const sold = [{ status: "booked", booking_number: "123" }];
const priced = (price: Row): Row => ({ quote: { price } });

test("the path is the one Mark confirmed, in his order", () => {
  assert.deepEqual([...PATH_STEPS], ["Lead", "Quote", "Client answers", "Book and send paperwork", "Signed", "Reminders", "Closed"]);
});

test("a prospect walks from the quote to Book It", () => {
  assert.deepEqual([on({}).step, on({}).on, on({}).action], [1, "mark", "quote"]);
  const out = on({ reply: priced({ sent: "sent", sent_at: NOW }) });
  assert.deepEqual([out.step, out.on, out.action], [2, "client", null]);
  const held = on({ reply: priced({ sent: "held", sent_at: NOW }) });
  assert.deepEqual([held.step, held.on], [1, "mark"], "a quote email that did not go out is Mark's move, never a wait on the client");
  const changes = on({ reply: priced({ sent: "sent", sent_at: NOW, changes_open: true, changes: [{ text: "a balcony please" }] }) });
  assert.equal(changes.action, "confirmation");
  assert.match(changes.status, /a balcony please/);
  const yes = on({ reply: priced({ sent: "sent", sent_at: NOW, approved_at: NOW, approved_how: "client" }) });
  assert.deepEqual([yes.step, yes.status, yes.action], [3, "Said Book It", "confirmation"]);
  assert.equal(on({ group: { status: "draft", sail_date: "2026-12-01" } }).action, "close", "a prospect whose ship has left is closed");
});

test("a sale walks from the booking number to the trip home", () => {
  assert.equal(on({ cabins: [{ status: "booked" }] }).action, "confirmation", "no booking number yet");
  assert.equal(on({ cabins: sold }).action, "documents");
  const out = on({ cabins: sold, travelers: [{ ...lead, form_sent_at: NOW }], signed: 1, required: 6 });
  assert.deepEqual([out.step, out.on], [4, "client"]);
  const done = on({ cabins: sold, travelers: [{ ...lead, form_sent_at: NOW }], signed: 6, required: 6, payments: [{ id: "p", kind: "final", amount: 900, due_date: "2027-01-20" }] });
  assert.deepEqual([done.step, done.on, done.also.length], [5, "done", 0]);
  assert.match(done.next, /final payment of \$900\.00, due January 20, 2027/);
  const home = on({ cabins: sold, group: { status: "draft", sail_date: "2026-12-01", return_date: "2026-12-08" } });
  assert.deepEqual([home.step, home.action], [5, "close"]);
});

test("a trip with no cruise walks the same path, on its pieces", () => {
  const group = { status: "draft", booking_kind: "individual", itinerary: [{ port: "Orlando, Florida" }], sail_date: "2027-02-14", return_date: "2027-02-21" };
  const withPieces = (...chosen: Row[]): Row[] => [{ ...lead, form_data: { trip: { chosen } } }];
  const hotel = { kind: "hotel", label: "Hotel: Hilton" }, car = { kind: "car", label: "Car rental: Hertz", confirmation: "C-1" };
  const it = (over: Row) => on({ group, travelers: withPieces(hotel, car), ...over });
  assert.deepEqual([it({ travelers: withPieces() }).status, it({ travelers: withPieces() }).action], ["Nothing is on the proposal yet", "quote"]);
  assert.match(it({}).status, /proposal has not been emailed/);
  assert.equal(it({ reply: priced({ sent: "sent", sent_at: NOW }) }).on, "client");
  const yes = it({ reply: priced({ sent: "sent", sent_at: NOW, approved_at: NOW, approved_how: "client" }) });
  assert.deepEqual([yes.step, yes.next, yes.action], [3, "Press Sale, then book each piece", "sale"]);
  const sale = { cabins: [{ status: "booked" }] };
  assert.deepEqual([it(sale).status, it(sale).action], ["Sold, still to be booked: Hotel: Hilton", "quote"], "only what has no confirmation number is named");
  const booked = it({ ...sale, travelers: withPieces({ ...hotel, confirmation: "H-9" }, car) });
  assert.deepEqual([booked.status, booked.action], ["Every piece is booked", "documents"]);
  assert.equal(it({ ...sale, group: { ...group, sail_date: "2026-12-01", return_date: "2026-12-08" } }).action, "close");
  for (const p of [yes, it({}), it(sale), booked]) assert.doesNotMatch(`${p.status} ${p.next}`, /cruise|sail/i);
});

test("a payment close to its date, or late, is said on any step of a sale", () => {
  const pay = (due_date: string, paid_at: string | null = null) => on({ cabins: sold, payments: [{ id: "p", kind: "final", amount: 900, due_date, paid_at }] }).also;
  assert.match(pay("2026-12-20")[0]!, /is due December 20, 2026/);
  assert.match(pay("2026-12-10")[0]!, /was due December 10, 2026 and is not marked paid/);
  assert.deepEqual(pay("2026-12-10", NOW), []);
  assert.deepEqual(pay("2027-03-01"), []);
  assert.match(on({ travelers: [{ ...lead, email: null }] }).also[0]!, /no email address/);
});

test("a sale starts as a yes, a prospect does not, and the Sale / Prospect buttons keep a client's own yes", () => {
  const make = (stage: "sale" | "prospect") => bookingReply({ groupId: "g", lead, category: "Balcony", party: 2, stage, lang: "en", intakeId: "i1", paperworkSent: false, now: NOW });
  assert.equal(make("sale")["quote"].price.approved_how, "mark");
  assert.equal(make("prospect")["quote"].price, undefined);
  assert.equal(make("prospect")["quote"].carrier_intake_id, "i1");
  const marks = quoteForStage({}, "sale", NOW)!;
  assert.equal(marks["price"].approved_how, "mark");
  assert.equal(quoteForStage(marks, "prospect", NOW)!["price"].approved_at, null);
  assert.equal(quoteForStage({ price: { approved_at: NOW, approved_how: "client" } }, "prospect", NOW), null, "the client's own Book It is never taken back by a button");
});

test("a new quote with another price takes back the yes and asks for the email again; the same price does not", () => {
  const quote = { price: { sent: "sent", sent_at: NOW, approved_at: NOW, approved_how: "client" } };
  const changed = quoteAfterUpdate(quote, { stage: "prospect", intakeId: "i2", category: null, party: 2, priceChanged: true, now: NOW });
  assert.deepEqual([changed["price"].approved_at, changed["price"].requoted_at, changed["carrier_intake_id"]], [null, NOW, "i2"]);
  assert.equal(on({ reply: { quote: changed } }).action, "quote");
  assert.equal(quoteAfterUpdate(quote, { stage: "prospect", intakeId: "i2", category: null, party: 2, priceChanged: false, now: NOW })["price"].approved_at, NOW);
});

test("people on a new document are matched to the booking; nobody is dropped", () => {
  assert.ok(samePerson({ first_name: "MARY ANN", last_name: "SMITH" }, { first_name: "Mary", last_name: "Smith" }));
  assert.ok(samePerson({ first_name: "José", last_name: "Peña" }, { first_name: "JOSE", last_name: "PENA" }));
  assert.ok(!samePerson({ first_name: "", last_name: "Smith" }, { first_name: "", last_name: "Smith" }), "two blanks are not one person");
  const m = matchTravelers([lead, { id: "t2", first_name: "Bob", last_name: "Smith" }], [{ first_name: "ANN", last_name: "SMITH" }, { first_name: "Cal", last_name: "Smith" }]);
  assert.deepEqual([m.same.map((s) => s.id), m.added.map((a) => a["first_name"]), m.left.map((l) => l["id"])], [["t1"], ["Cal"], ["t2"]]);
  assert.deepEqual(matchTravelers([lead], []).left, [], "a document that names nobody says nothing about who left");
});

test("a new booking's final payment is what is left after the deposit the cruise line already took", () => {
  const r = mergePayments([], [{ kind: "deposit", amount: 500, paid_at: NOW }, { kind: "final", amount: 2000, due_date: "2027-01-01" }], 2000);
  assert.deepEqual(r.insert.map((x) => [x["kind"], x["amount"]]), [["deposit", 500], ["final", 1500]]);
  assert.deepEqual(mergePayments([], [{ kind: "deposit", amount: 2000, paid_at: NOW }, { kind: "final", amount: 2000 }], 2000).insert.map((x) => x["kind"]), ["deposit"], "paid in full: nothing is left to ask for");
});

test("a second confirmation updates the payment lines on file and repeats none", () => {
  const file = [{ id: "d", kind: "deposit", amount: 500, due_date: "2026-12-01", paid_at: null }, { id: "f", kind: "final", amount: 1500, due_date: "2027-01-01", paid_at: null }];
  const fresh = [{ kind: "deposit", amount: 500, paid_at: NOW, method_note: "card" }, { kind: "final", amount: 2100, due_date: "2027-01-05" }];
  const r = mergePayments(file, fresh, 2100);
  assert.deepEqual(r.insert, []);
  assert.equal(r.update.find((u) => u.id === "d")!.patch["paid_at"], NOW);
  assert.deepEqual(r.update.find((u) => u.id === "f")!.patch, { amount: 1600, due_date: "2027-01-05" });
  const after = file.map((x) => ({ ...x, ...r.update.find((u) => u.id === x.id)?.patch }));
  assert.deepEqual(mergePayments(after, fresh, 2100), { update: [], insert: [] }, "the same document twice changes nothing");
});

test("blanks on a document never wipe the booking, and the name stays Mark's", () => {
  assert.deepEqual(filledOnly({ name: "X", ship_name: "Norwegian Aqua", sail_date: null, notes: "", itinerary: [] }), { ship_name: "Norwegian Aqua" });
  assert.deepEqual(cabinPatch({ cabin_num: "100", deck: "9" }, { cabin_num: "200", category: null }, "sale"), { cabin_num: "200", status: "booked", deck: null });
  assert.deepEqual(cabinPatch({ cabin_num: "100", deck: "9" }, { cabin_num: "100" }, "sale"), { cabin_num: "100", status: "booked" });
});

test("a document finds its booking by number, or by client and sailing; a closed booking never counts", () => {
  const b = { id: "b", name: "Smith", closed: false, booking_number: "AB-123", email: "Ann@Example.test", ship: "Norwegian Aqua", sail_date: "2027-02-14" };
  const doc = { booking_number: null as string | null, email: "ann@example.test", ship: "NORWEGIAN AQUA", sail_date: "2027-02-14" };
  assert.equal(findSameBooking([b], { ...doc, booking_number: "ab123" })!.by, "number");
  assert.equal(findSameBooking([b], doc)!.by, "client");
  assert.equal(findSameBooking([b], { ...doc, sail_date: "2027-03-14" }), null);
  assert.equal(findSameBooking([{ ...b, closed: true }], { ...doc, booking_number: "AB-123" }), null);
  assert.equal(findSameBooking([{ ...b, booking_number: null, email: null }], { booking_number: null, email: null, ship: null, sail_date: null }), null, "blanks match nothing");
});

test("Mark hears of a payment three days ahead and once when it is late", () => {
  const ask = (due_date: string, over: Row = {}) => paymentAlerts({ client: "Ann Smith", trip: "Norwegian Aqua", payments: [{ id: "p", kind: "final", amount: 900, due_date, ...over }] }, TODAY);
  assert.deepEqual(ask("2026-12-20"), []);
  assert.equal(ask("2026-12-19")[0]!.ref, "p:2026-12-19:soon");
  assert.equal(ask("2026-12-16")[0]!.ref, "p:2026-12-16:soon", "the day itself is not late");
  assert.equal(ask("2026-12-15")[0]!.ref, "p:2026-12-15:late");
  assert.deepEqual(ask("2026-12-15", { paid_at: NOW }), []);
});
