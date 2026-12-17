// bookings.test.ts (routes) — an individual booking on its path (Mark 2026-12-16: "Yes, that matches"): a confirmation makes the booking with its own quote, a
// second confirmation updates that booking instead of making another, payments are marked paid, and a late payment is one item on Mark's list. The real
// routers run against an in-memory stand-in for the database (an http server answering the PostgREST calls), so nothing here reaches Supabase or an inbox.
import { test, before, after, beforeEach } from "node:test";
import * as assert from "node:assert/strict";
import express, { type Router } from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
// loaded statically, not with import() in before(): the document readers (booking-terms, ncl-confirmation) import each other and carry a top-level await,
// which never settles when the bundle loads them on demand
import { STAND_IN } from "../lib/__fixtures__/stand-in-env";
import { CRUISE_REFUSAL } from "../lib/piece-extract";
import intakeRouter, { setBookingReaderForTests, setPiecesReaderForTests } from "./group-intake";
import PDFDocument from "pdfkit";
import bookingsRouter from "./bookings";
import detailsRouter from "./group-details";
import formsRouter from "./group-forms";
import * as store from "../lib/booking-store";

type Row = Record<string, any>;
const TOKEN = "test-agent-token";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const realFetch = globalThis.fetch;
let tables: Record<string, Row[]> = {}, mails: Row[] = [], seq = 100;
let stub: Server, api: Server, at = "", files: Record<string, Buffer> = {};

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [k, v] of params) {
    if (["select", "order", "limit", "offset", "on_conflict", "columns"].includes(k)) continue;
    const cell = row[k];
    if (v === "is.null") { if (cell !== null && cell !== undefined) return false; }
    else if (v.startsWith("eq.")) { if (String(cell ?? "") !== v.slice(3)) return false; }
    else if (v.startsWith("ilike.")) { if (String(cell ?? "").toLowerCase() !== v.slice(6).toLowerCase()) return false; }
    else if (v.startsWith("in.(")) { if (!v.slice(4, -1).split(",").map((x) => x.replace(/^"|"$/g, "")).includes(String(cell ?? ""))) return false; }
    else throw new Error(`the stand-in does not understand ${k}=${v}`);
  }
  return true;
}

before(async () => {
  stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => { parts.push(c); });
    req.on("end", () => {
      if (url.pathname.startsWith("/storage/v1/object/")) {   // the private PDF bucket: what is uploaded can be read back
        if (req.method === "POST") { files[url.pathname] = Buffer.concat(parts); res.setHeader("content-type", "application/json"); return void res.end(JSON.stringify({ Key: "x", Id: "y" })); }
        res.statusCode = files[url.pathname] ? 200 : 404; res.setHeader("content-type", "application/pdf"); return void res.end(files[url.pathname]);
      }
      const raw = Buffer.concat(parts).toString("utf8");
      const send = (status: number, body?: unknown) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(body === undefined ? "" : JSON.stringify(body)); };
      const json = raw ? JSON.parse(raw) : undefined;
      if (url.pathname === "/send-email") { mails.push(json); return send(200, { ok: true }); }
      if (!url.pathname.startsWith("/rest/v1/")) return send(404, {});
      const table = url.pathname.slice(9), rows = (tables[table] ??= []);
      const one = /pgrst\.object\+json/.test(String(req.headers["accept"] ?? "")), wants = /return=representation/.test(String(req.headers["prefer"] ?? ""));
      const out = (list: Row[], status = 200) => (one ? send(status, list[0] ?? null) : send(status, list));
      if (req.method === "GET") return out(rows.filter((r) => matches(r, url.searchParams)));
      if (req.method === "POST") {
        const made = (Array.isArray(json) ? json : [json]).map((r: Row) => ({ id: uuid(++seq), created_at: new Date().toISOString(), ...(table === "actions" ? { status: "pending" } : {}), ...r }));
        rows.push(...made);
        return wants ? out(made, 201) : send(201);
      }
      if (req.method === "PATCH") { const hit = rows.filter((r) => matches(r, url.searchParams)); for (const r of hit) Object.assign(r, json); return wants ? out(hit) : send(204); }
      return send(405, {});
    });
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const port = (stub.address() as AddressInfo).port;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(STAND_IN)) return realFetch(`http://127.0.0.1:${port}${url.slice(STAND_IN.length)}`, init);
    if (!url.startsWith("http://127.0.0.1:")) throw new Error(`bookings routes test: unexpected network call to ${url}`);
    return realFetch(input, init);
  }) as typeof fetch;
  const routers: Router[] = [intakeRouter, bookingsRouter, detailsRouter, formsRouter];
  const app = express();
  app.use(express.json({ limit: "25mb" }));
  app.use((req, _res, next) => { (req as any).log = { error: (e: unknown) => console.error(e), warn() {}, info() {} }; next(); });
  for (const r of routers) app.use("/api", r);
  api = createServer(app);
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  at = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api`;
});
after(async () => {
  globalThis.fetch = realFetch;
  for (const s of [api, stub]) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
});
beforeEach(() => { tables = {}; mails = []; files = {}; });

const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: Row }> => {
  const r = await fetch(`${at}${path}`, { method, headers: { "content-type": "application/json", "x-affiliate-token": TOKEN }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as Row };
};

const SAIL = "2028-02-14";
const reading = (over: Row = {}): Row => ({
  cruise_line: "Norwegian Cruise Line", ship_name: "Norwegian Aqua", sail_date: SAIL, return_date: "2028-02-21", nights: 7, booking_number: "ABC123", itinerary: [],
  cabin_categories: [{ category: "Balcony", code: "BA", count: 1, price_per_person: 1000, deposit_per_person: 250 }], deposit_due: "2027-01-10", final_payment_due: "2027-11-01",
  travelers: [{ first_name: "ANN", last_name: "SMITH" }, { first_name: "BOB", last_name: "SMITH" }], total_price: 2300, ...over,
});
const doc = (extracted: Row): string => { const id = uuid(++seq); (tables["group_intakes"] ??= []).push({ id, booking_kind: "individual", lang: "en", status: "ready", filename: `${id}.pdf`, storage_path: `p/${id}.pdf`, extracted }); return id; };
const groupOf = (x: Row): Row => ({ name: "Smith Aqua", cruise_line: x["cruise_line"], ship_name: x["ship_name"], sail_date: x["sail_date"], return_date: x["return_date"], nights: x["nights"], deposit_due: x["deposit_due"], final_payment_due: x["final_payment_due"] });
const accept = (x: Row, over: Row = {}) => call("POST", `/groups/intake/${doc(x)}/accept`, { group: groupOf(x), stage: "sale", client: { first_name: "Ann", last_name: "Smith", email: "ann@example.test", phone: "919-555-0100" }, ...over });
const t = (name: string) => tables[name] ?? [];

test("a confirmation makes one booking with its client, its lead, its payments and its own quote", async () => {
  const r = await accept(reading());
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.deepEqual([t("groups").length, t("group_cabins").length, t("group_travelers").length, t("group_interests").length, t("prospects").length], [1, 1, 2, 1, 1]);
  assert.equal(t("group_cabins")[0]!["price_total"], 2300, "the printed total, not a price per person times two");
  assert.equal(t("group_interests")[0]!["traveler_id"], t("group_travelers").find((x) => x["is_lead"])!["id"]);
  assert.equal(t("group_payments").reduce((n, p) => n + p["amount"], 0), 2300, "the payments add up to the booking");
  const d = await call("GET", `/bookings/${r.json["group"].id}`);
  assert.equal(d.status, 200, JSON.stringify(d.json));
  assert.deepEqual([d.json["booking"].path.step, d.json["booking"].path.action, d.json["quote_id"]], [3, "documents", t("group_interests")[0]!["id"]]);
  assert.equal(t("group_interests").length, 1, "reading the booking makes no second reply");
});

test("the second confirmation updates the booking and makes no other one", async () => {
  const id = (await accept(reading(), { stage: "prospect" })).json["group"].id;
  Object.assign(t("group_interests")[0]!["quote"], { price: { sent: "sent", sent_at: "2026-12-10T00:00:00Z" } });
  const newer = reading({ total_price: 2500, sail_date: null, ship_name: null, travelers: [{ first_name: "Ann", last_name: "Smith" }, { first_name: "Cal", last_name: "Smith" }] });
  const refused = await accept(newer);
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json["same_booking"], { id, name: "Smith Aqua", by: "number" });
  assert.equal((await accept(newer, { new_booking: true })).status, 409, "the same reservation number is never saved twice");
  assert.equal(t("groups").length, 1);

  const r = await accept(newer, { booking_id: id, group: { ...groupOf(newer), name: "" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([t("groups").length, t("group_cabins").length, t("group_interests").length, t("prospects").length, t("group_documents").length], [1, 1, 1, 1, 2]);
  assert.deepEqual([t("groups")[0]!["name"], t("groups")[0]!["ship_name"], t("groups")[0]!["sail_date"]], ["Smith Aqua", "Norwegian Aqua", SAIL], "a blank keeps what was there");
  assert.deepEqual([t("group_cabins")[0]!["price_total"], t("group_cabins")[0]!["status"], t("prospects")[0]!["status"]], [2500, "booked", "booked"]);
  assert.deepEqual(t("group_travelers").map((x) => x["first_name"]), ["Ann", "BOB", "Cal"]);
  assert.equal(t("group_payments").reduce((n, p) => n + p["amount"], 0), 2500);
  const notes = (r.json["notes"] as string[]).join(" ");
  for (const piece of ["$2,300.00 to $2,500.00", "Cal Smith", "Not on the new document, still on the booking: BOB SMITH"]) assert.ok(notes.includes(piece), `${piece} in ${notes}`);
  assert.ok(t("group_interests")[0]!["quote"].price.approved_at, "a sale is a yes");
  assert.equal(mails.length, 0, "an update emails nobody");
});

test("the same client on the same sailing may be a second cabin, once Mark says so", async () => {
  await accept(reading());
  const other = reading({ booking_number: "XYZ999" });
  const ask = await accept(other);
  assert.deepEqual([ask.status, ask.json["same_booking"].by], [409, "client"]);
  assert.equal((await accept(other, { new_booking: true, group: { ...groupOf(other), name: "Smith second cabin" } })).status, 201);
  assert.equal(t("groups").length, 2);
});

test("a closed booking takes no document and no payment", async () => {
  const id = (await accept(reading())).json["group"].id;
  t("groups")[0]!["status"] = "closed";
  assert.equal((await accept(reading(), { booking_id: id })).status, 409);
  assert.equal((await call("POST", `/bookings/${id}/payments/${t("group_payments")[0]!["id"]}/paid`, { paid: true })).status, 409);
  assert.equal((await accept(reading(), { booking_id: uuid(1) })).status, 404);
});

test("Sale and Prospect move the booking, its lead and its quote together", async () => {
  const id = (await accept(reading(), { stage: "prospect" })).json["group"].id;
  assert.equal((await call("POST", `/bookings/${id}/stage`, { stage: "sale" })).status, 200);
  assert.deepEqual([t("group_cabins")[0]!["status"], t("prospects")[0]!["status"], t("group_interests")[0]!["quote"].price.approved_how], ["booked", "booked", "mark"]);
  await call("POST", `/bookings/${id}/stage`, { stage: "prospect" });
  assert.equal(t("group_interests")[0]!["quote"].price.approved_at, null);
});

test("a late payment is one item on Mark's list, and marking it paid takes it off", async () => {
  const id = (await accept(reading())).json["group"].id;
  const pay = t("group_payments").find((p) => p["kind"] === "final")!;
  const day = String(pay["due_date"]), next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  for (const p of t("group_payments")) if (p !== pay) p["paid_at"] = "2026-12-01T00:00:00Z";
  assert.equal((await store.bookingPaymentTick(next)).added, 1);
  assert.equal((await store.bookingPaymentTick(next)).added, 0, "said once");
  assert.match(t("actions")[0]!["title"], /Payment is late: Ann Smith/);
  assert.equal((await call("POST", `/bookings/${id}/payments/${pay["id"]}/paid`, { paid: true })).status, 200);
  assert.ok(pay["paid_at"]);
  assert.equal(t("actions")[0]!["status"], "done");
  assert.equal((await store.bookingPaymentTick(next)).added, 0);
});

test("a prospect's payments are nobody's reminder", async () => {
  await accept(reading(), { stage: "prospect" });
  assert.deepEqual(await store.bookingPaymentTick("2027-12-01"), { bookings: 0, added: 0, cleared: 0 });
});

test("the client's home and birth date are saved, and a wrong one says what to fix", async () => {
  const id = (await accept(reading())).json["group"].id, lead = t("group_travelers").find((x) => x["is_lead"])!;
  lead["form_data"] = { advisor: "kept" };
  const bad = await call("POST", `/bookings/${id}/home`, { traveler_id: lead["id"], city_state_zip: "Raleigh" });
  assert.deepEqual([bad.status, bad.json["field"]], [400, "home"]);
  assert.equal((await call("POST", `/bookings/${id}/home`, { traveler_id: lead["id"], city_state_zip: "Raleigh, NC 27601", dob: "1965-04-12" })).status, 200);
  assert.deepEqual([lead["form_data"], lead["dob"]], [{ advisor: "kept", city_state_zip: "Raleigh, NC 27601" }, "1965-04-12"]);
  assert.equal((await call("POST", `/bookings/${id}/home`, { traveler_id: uuid(1), dob: "1965-04-12" })).status, 404);
});

test("the quote screen opens on an individual booking, and cannot delete it", async () => {
  const id = (await accept(reading())).json["group"].id, reply = t("group_interests")[0]!["id"];
  const page = await call("GET", `/groups/${id}/interests/${reply}/booking`);
  assert.equal(page.status, 200, JSON.stringify(page.json));
  const del = await call("POST", `/groups/${id}/interests/${reply}/delete`, {});
  assert.equal(del.status, 409, JSON.stringify(del.json));
  assert.equal(t("group_interests").length, 1);
});

test("a prospect's quote goes out, the client says Book It, and the booking waits on Mark", async () => {
  const id = (await accept(reading({ booking_number: null }), { stage: "prospect" })).json["group"].id, reply = t("group_interests")[0]!["id"];
  const path = async () => (await call("GET", `/bookings/${id}`)).json["booking"].path;
  const sent = await call("POST", `/groups/${id}/interests/${reply}/price-email`, {});
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  assert.equal(mails.length, 1);
  assert.ok(!/\bgroup\b|your choices/i.test(mails[0]!["text"]), mails[0]!["text"]);
  assert.deepEqual([(await path()).step, (await path()).on], [2, "client"]);
  const link = new URL(String(mails[0]!["text"]).match(/http\S*price\.html\S*/)![0]), door = `/price-confirm/${link.searchParams.get("r")}/${link.searchParams.get("k")}`;
  const page = await call("GET", door);
  assert.deepEqual([page.status, page.json["individual"], page.json["label"]], [200, true, "Norwegian Aqua, February 14, 2028"]);
  const yes = await call("POST", door, { action: "book" });
  assert.equal(yes.status, 200, JSON.stringify(yes.json));
  assert.deepEqual([(await path()).step, (await path()).status, (await path()).action], [3, "Said Book It", "confirmation"]);
  for (let i = 0; i < 200 && !t("actions").length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(t("actions")[0]!["buttons"], [{ label: "Open the booking", href: `/bookings?open=${id}` }], "Mark's item opens My Bookings");
  // the cruise line's confirmation then turns the same booking into a sale
  assert.equal((await accept(reading(), { booking_id: id })).status, 200);
  assert.deepEqual([(await path()).step, (await path()).action, t("groups").length], [3, "documents", 1]);
});

test("a proposal of several pieces: the client asks about one, Mark changes that one, and the client answers the new one", async () => {
  const id = (await accept(reading({ booking_number: null }), { stage: "prospect" })).json["group"].id, reply = t("group_interests")[0]!["id"], base = `/groups/${id}/interests/${reply}`;
  const path = async () => (await call("GET", `/bookings/${id}`)).json["booking"].path;
  const save = (trip: Row[]) => call("PUT", `${base}/booking`, { trip });
  const line = (over: Row): Row => ({ provider: null, from_place: null, to_place: null, starts_at: null, ends_at: null, label: "", confirmation: null, price: "100", per: "booking", ...over });
  // what stops a piece says what to fix
  assert.match((await save([line({ kind: "other" })])).json["error"], /name/);
  assert.match((await save([line({ kind: "ticket" })])).json["error"], /event/);
  assert.match((await save([line({ kind: "car", provider: "Hertz", starts_at: "2028-02-14", ends_at: "2028-02-10" })])).json["error"], /ends before/);
  assert.equal((await save([line({ kind: "boat" })])).status, 400);

  let page = await save([
    line({ kind: "hotel", provider: "Hilton", from_place: "Miami", starts_at: "2028-02-13", ends_at: "2028-02-14", price: "200", about: "Two queen beds" }),
    line({ kind: "car", provider: "Hertz", from_place: "Miami Airport", to_place: "Port of Miami", starts_at: "2028-02-13", ends_at: "2028-02-14", price: "90" }),
    line({ kind: "ticket", name: "Hamilton", from_place: "Arsht Center", provider: "Ticket shop", starts_at: "2028-02-13", price: "150", per: "person" }),
    line({ kind: "other", name: "Wheelchair rental", price: "75.50" }),
  ]);
  assert.equal(page.status, 200, JSON.stringify(page.json));
  const trip = page.json["trip"] as Row[];
  assert.deepEqual(trip.map((r) => [r["label"], r["price"]]), [["Hotel: Hilton", 200], ["Car rental: Hertz", 90], ["Tickets: Hamilton", 300], ["Wheelchair rental", 75.5]]);
  assert.equal(new Set(trip.map((r) => r["id"])).size, 4);
  assert.equal(page.json["totals"].trip, 2300 + 665.5);
  assert.deepEqual(page.json["doc"].travel[1].details, ["Pick up: Miami Airport · Return: Port of Miami", "February 13, 2028 to February 14, 2028"]);
  assert.ok(!JSON.stringify(page.json["doc"].travel[2]).includes("Ticket shop"), "where Mark buys is not the client's business");
  assert.equal((await call("GET", `/bookings/${id}`)).json["booking"].extras_total, 665.5);

  assert.equal((await call("POST", `${base}/price-email`, {})).status, 200);
  assert.match(mails[0]!["subject"], /^Your trip proposal from Mark/);
  const link = new URL(String(mails[0]!["text"]).match(/http\S*price\.html\S*/)![0]), door = `/price-confirm/${link.searchParams.get("r")}/${link.searchParams.get("k")}`;
  let seen = (await call("GET", door)).json;
  assert.deepEqual([seen["state"], seen["doc"].proposal, seen["pieces"].map((p: Row) => p["title"])], ["open", true, ["Your cruise", "Hotel: Hilton", "Car rental: Hertz", "Tickets: Hamilton", "Wheelchair rental"]]);

  // one ticked with nothing said is refused by name; then the hotel only
  assert.match((await call("POST", door, { action: "changes", items: [{ id: trip[0]!["id"], text: "" }] })).json["error"], /Hotel: Hilton/);
  assert.equal((await call("POST", door, { action: "changes", text: "Thank you!", items: [{ id: trip[0]!["id"], text: "Closer to the port, please" }, { id: "nobody", text: "ignored" }] })).json["state"], "changes");
  assert.deepEqual([(await path()).status, (await path()).action], ["Asked for changes: Hotel: Hilton", "quote"]);
  page = await call("GET", `${base}/booking`);
  assert.deepEqual(page.json["proposal"], { asked: [{ id: trip[0]!["id"], title: "Hotel: Hilton", text: "Closer to the port, please", done: false }], said: "Thank you!", unsent: [], stale: null });

  // only that piece changes; the others keep their ids
  page = await save(trip.map((r, i) => (i === 0 ? { ...r, provider: "Marriott", price: "260" } : { ...r, price: r["unit_price"] ?? r["price"] })));
  assert.deepEqual([page.json["proposal"].asked[0].done, page.json["proposal"].unsent], [true, ["Hotel: Marriott"]]);
  assert.deepEqual((page.json["trip"] as Row[]).map((r) => r["id"]), trip.map((r) => r["id"]));

  assert.equal((await call("POST", `${base}/price-email`, {})).status, 200);
  assert.match(mails[1]!["text"], /What changed: Hotel: Marriott\./);
  seen = (await call("GET", door)).json;
  assert.deepEqual([seen["state"], seen["news"]], ["open", { updated: [{ id: trip[0]!["id"], title: "Hotel: Marriott", was: "$200.00" }], removed: [] }]);

  // changed again and not emailed: no Book It on a version they were not shown
  await save((page.json["trip"] as Row[]).filter((_, i) => i !== 1).map((r) => ({ ...r, price: r["unit_price"] ?? r["price"] })));
  assert.equal((await call("GET", door)).json["state"], "updating");
  assert.equal((await call("POST", door, { action: "book" })).json["state"], "updating");
  assert.match((await path()).status, /Changed since the client saw it: Car rental: Hertz/);
  assert.equal((await call("POST", `${base}/price-email`, {})).status, 200);
  assert.match(mails[2]!["text"], /Taken out: Car rental: Hertz\./);
  assert.equal((await call("POST", door, { action: "book" })).json["state"], "approved");
  // a confirmation number is not a change the client has to answer
  page = await call("GET", `${base}/booking`);
  page = await save((page.json["trip"] as Row[]).map((r) => ({ ...r, price: r["unit_price"] ?? r["price"], confirmation: "C-1" })));
  assert.deepEqual([page.json["proposal"].unsent, (await call("GET", door)).json["state"]], [[], "approved"]);
  for (let i = 0; i < 200 && t("actions").length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(t("actions").some((a) => /Hotel: Hilton: Closer to the port/.test(a["body"])), "Mark's list names the piece");
});

test("a proposal does not go out with travel protection priced for another trip total", async () => {
  const id = (await accept(reading({ booking_number: null }), { stage: "prospect" })).json["group"].id, reply = t("group_interests")[0]!["id"], base = `/groups/${id}/interests/${reply}`;
  const lead = t("group_travelers").find((x) => x["is_lead"])!;
  assert.equal((await call("PUT", `${base}/booking`, { protection: [{ name: "Premier (Allianz)", total: "180", line: false }] })).status, 200);
  const priced = (cost: number, total: number) => { lead["form_data"] = { ...lead["form_data"], trip: { ...lead["form_data"].trip, allianz: { status: "ready", requested_at: "x", quoted_at: "x", plans: [{ name: "Premier", total }], reason: null, input: { total_trip_cost: cost, ages: [60, 60], state: "NC" } } } }; };
  priced(2300, 180);
  await call("PUT", `${base}/booking`, { trip: [{ kind: "hotel", provider: "Hilton", price: "200", per: "booking" }] });
  const no = await call("POST", `${base}/price-email`, {});
  assert.deepEqual([no.status, mails.length], [409, 0]); assert.match(no.json["error"], /out of date/);
  priced(2500, 195);
  assert.match((await call("POST", `${base}/price-email`, {})).json["error"], /new price for Premier/);
  await call("PUT", `${base}/booking`, { protection: [{ name: "Premier (Allianz)", total: "195", line: false }] });
  assert.equal((await call("POST", `${base}/price-email`, {})).status, 200);
});

const pdf = (lines: string[]): Promise<string> => new Promise((ok) => {
  const d = new PDFDocument(), out: Buffer[] = [];
  d.on("data", (c: Buffer) => out.push(c)); d.on("end", () => ok(Buffer.concat(out).toString("base64")));
  for (const l of lines) d.text(l);
  d.end();
});
test("a supplier's PDF is read into a piece, waits for Mark, and is on the proposal only once he saves it", async () => {
  const made = await accept(reading({ booking_number: null }), { stage: "prospect" }), id = made.json["group"].id as string;
  const qid = (await call("GET", `/bookings/${id}`)).json["quote_id"] as string, B = `/groups/${id}/interests/${qid}`;
  let asked: Row | null = null;
  const piece = { kind: "hotel", direction: "pre" as const, name: null, provider: "Marriott Biscayne", from_place: "Miami", to_place: null, starts_at: "2028-02-13", ends_at: "2028-02-14", about: "2 double beds", price: 255.5, per: "booking" as const, confirmation: null, notes: [] };
  setPiecesReaderForTests(async (text, trip, told) => { asked = { text, trip }; told?.({ provider: "local", model: "box" }); return { reads: "pieces", pieces: [piece, { ...piece, kind: "car", provider: "Hertz", price: 90 }], warnings: [], who: { travelers: [{ first_name: "Dee", last_name: "Fox" }], email: null, phone: null, places: [], worked_out: [], stage: null } }; });
  try {
    const data = await pdf(["Marriott Biscayne Bay, Miami", "February 13 to 14, 2028, one night", "Total for stay 255.50 USD"]);
    const up = await call("POST", `/bookings/${id}/quotes`, { filename: "Smith hotel.pdf", data });
    assert.equal(up.status, 202, JSON.stringify(up.json));
    let q: Row = {};
    for (let i = 0; i < 100 && q["status"] !== "ready"; i++) { await new Promise((r) => setTimeout(r, 50)); q = (await call("GET", `/bookings/${id}/quotes`)).json["quotes"][0]; assert.notEqual(q["status"], "failed", q["error"]); }
    assert.deepEqual([q["status"], q["pieces"].length, q["reader"]], ["ready", 2, "AI box"]);
    assert.match(asked!["text"], /Total for stay 255\.50 USD/);
    assert.deepEqual(asked!["trip"], { sail: SAIL, back: "2028-02-21", party: 2 }, "the quote is checked against this booking's trip");
    assert.deepEqual((await call("GET", `${B}/booking`)).json["trip"], [], "reading a PDF puts nothing on the booking");

    assert.equal((await call("POST", `/bookings/${id}/quotes`, { filename: "Smith hotel.pdf", data })).json["already"], true, "the same PDF is not read twice");
    assert.equal((await call("POST", `/groups/intake/${q["id"]}/accept`, { group: {} })).status, 409, "a supplier's PDF never opens a booking");

    const saved = await call("PUT", `${B}/booking`, { trip: [{ ...piece, id: "p1", source: `${q["id"]}:0` }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual([saved.json["trip"][0].label, saved.json["trip"][0].price, saved.json["trip"][0].source], ["Hotel: Marriott Biscayne", 255.5, `${q["id"]}:0`]);
    const after = (await call("GET", `/bookings/${id}/quotes`)).json["quotes"][0];
    assert.deepEqual(after["pieces"].map((p: Row) => p["used_as"] ?? null), ["p1", null], "the hotel stops waiting; the car still does");
    assert.equal(after["who"]?.travelers[0].last_name, "Fox", "who the PDF names is still known after one piece is used");
    assert.ok(!JSON.stringify(saved.json["doc"]).includes(q["id"]), "where a piece came from is never in what the client sees");

    assert.equal((await call("POST", `/bookings/${id}/quotes/${q["id"]}/skip`, { skip: true })).status, 200);
    assert.equal((await call("GET", `/bookings/${id}/quotes`)).json["quotes"][0].skipped, true);
    const second = await accept(reading({ booking_number: "ZZZ999", sail_date: "2028-06-01", return_date: "2028-06-08" }), { client: { first_name: "Cal", last_name: "Jones", email: "cal@example.test", phone: "" } });
    const list = (await call("GET", `/bookings/${second.json["group"].id}/quotes`)).json;
    assert.deepEqual(list["people"], ["Cal Jones", "BOB SMITH"], "who is on the trip, to compare with the names on its PDFs");
    assert.deepEqual([list["quotes"], list["elsewhere"].map((x: Row) => [x["filename"], x["booking"]])], [[], [["Smith hotel.pdf", "Smith Aqua"]]], "another client's list says who it was read for");
  } finally { setPiecesReaderForTests(null); }
});
test("what is not a PDF, a PDF with no text and an unknown booking each say so", async () => {
  const id = (await accept(reading())).json["group"].id as string;
  const no = await call("POST", `/bookings/${id}/quotes`, { filename: "photo.jpg", data: Buffer.alloc(200, 1).toString("base64") });
  assert.deepEqual([no.status, /photo\.jpg is not a PDF/.test(no.json["error"])], [400, true]);
  assert.equal((await call("POST", `/bookings/${uuid(9)}/quotes`, { filename: "x.pdf", data: "" })).status, 404);
  await call("POST", `/bookings/${id}/quotes`, { filename: "scan.pdf", data: await pdf([]) });
  let q: Row = {};
  for (let i = 0; i < 100 && q["status"] !== "failed"; i++) { await new Promise((r) => setTimeout(r, 50)); q = (await call("GET", `/bookings/${id}/quotes`)).json["quotes"][0]; }
  assert.match(q["error"], /no readable text/);
});

const settled = async (path: string, pick: (j: Row) => Row): Promise<Row> => {
  let q: Row = {};
  for (let i = 0; i < 100 && !["ready", "failed"].includes(q["status"]); i++) { await new Promise((r) => setTimeout(r, 50)); q = pick((await call("GET", path)).json) ?? {}; }
  return q;
};
const FLIGHT = ["JetBlue roundtrip from Raleigh to Fort Lauderdale", "Economy tickets: 2", "Flight total 653.60", "Nonstop flight, Jan 23"];
const flight = { kind: "flight", direction: "pre" as const, name: null, provider: "JetBlue", from_place: "Raleigh", to_place: "Fort Lauderdale", starts_at: "2028-02-13", ends_at: "2028-02-21", about: null, price: 653.6, per: "booking" as const, confirmation: null, notes: [] };
test("a flight dropped where the cruise goes is sent to the booking's extras, never read as a cruise", async () => {
  const id = (await accept(reading({ booking_number: null }), { stage: "prospect" })).json["group"].id as string;
  setPiecesReaderForTests(async () => ({ reads: "pieces", pieces: [flight], warnings: [] }));
  setBookingReaderForTests(async () => { throw new Error("the cruise reader must not be asked"); });
  try {
    const data = await pdf(FLIGHT), up = await call("POST", "/groups/intake", { booking_kind: "individual", lang: "en", filename: "trip.pdf", data, booking_id: id });
    assert.equal(up.status, 202, JSON.stringify(up.json));
    const q = await settled(`/bookings/${id}/quotes`, (j) => j["quotes"][0]);
    assert.deepEqual([q["status"], q["pieces"][0]?.provider], ["ready", "JetBlue"], q["error"]);
    assert.equal((await call("POST", "/groups/intake", { booking_kind: "individual", filename: "trip.pdf", data, booking_id: id })).json["already"], true);
    assert.equal((await call("POST", "/groups/intake", { booking_kind: "individual", filename: "trip.pdf", data, booking_id: uuid(9) })).status, 404);
    // the quote's own Cruise tab sorts the same way
    const iid = (await call("GET", `/bookings/${id}`)).json["quote_id"] as string;
    const tab = await call("POST", `/groups/${id}/interests/${iid}/carrier-quote`, { filename: "trip 2.pdf", data });
    assert.deepEqual([tab.status, tab.json["extra"]], [202, true], JSON.stringify(tab.json));
    await settled(`/bookings/${id}/quotes`, (j) => j["quotes"].find((x: Row) => x["filename"] === "trip 2.pdf"));
  } finally { setPiecesReaderForTests(null); setBookingReaderForTests(null); }
});
const who = (o: Row = {}): never => ({ travelers: [{ first_name: "Ann", last_name: "Smith Lopez" }, { first_name: "Bob", last_name: "Smith" }], email: null, phone: null, places: ["Fort Lauderdale, Florida"], worked_out: [], stage: "sale", ...o }) as never;
test("a supplier's PDF with no booking yet is read for who it is for, and starts their trip", async () => {
  let trips: Row[] = [];
  setPiecesReaderForTests(async (_t, trip) => { trips.push(trip); return { reads: "pieces", pieces: [flight], warnings: [], who: who() }; });
  setBookingReaderForTests(async () => { throw new Error("the cruise reader must not be asked"); });
  try {
    const up = await call("POST", "/groups/intake", { booking_kind: "individual", lang: "en", filename: "trip.pdf", data: await pdf(FLIGHT) }), doc = up.json["intake"].id as string;
    const got = await settled(`/groups/intake/${doc}`, (j) => j["intake"]);
    assert.deepEqual([got["status"], got["group_id"] ?? null, got["extracted"].looks, got["extracted"].who.travelers[0].last_name, got["extracted"].pieces.length, trips], ["ready", null, "flight", "Smith Lopez", 1, [{ sail: null, back: null, party: null }]]);
    assert.equal(t("groups").length, 0, "reading a PDF makes no booking");
    const body = { client: { first_name: "Ann", last_name: "Smith Lopez" }, others: [{ first_name: "Bob", last_name: "Smith" }], places: "Fort Lauderdale, Florida", stage: "sale", lang: "en", intake_id: doc };
    assert.equal((await call("POST", "/bookings", { ...body, intake_id: uuid(9) })).status, 404);
    assert.equal(t("groups").length, 0, "a PDF that is gone starts nothing");
    const made = await call("POST", "/bookings", body);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const id = made.json["id"] as string, waiting = (await call("GET", `/bookings/${id}/quotes`)).json["quotes"];
    assert.deepEqual([waiting.length, waiting[0].pieces[0].price, trips.length], [1, 653.6, 1], "filed on the new trip without a second read");
    const saved = await call("PUT", `/groups/${id}/interests/${made.json["quote_id"]}/booking`, { trip: [{ ...flight, id: "p1", source: `${doc}:0` }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const list = (await call("GET", "/bookings")).json["bookings"][0];
    assert.deepEqual([list.people, list.stage, list.no_cruise, (await call("GET", `/bookings/${id}/quotes`)).json["quotes"][0].pieces[0].used_as], [["Ann Smith Lopez", "Bob Smith"], "sale", true, "p1"]);
    const again = await call("POST", "/bookings", { ...body, new_booking: true });
    assert.deepEqual([again.status, again.json["on_booking"], t("groups").length], [409, id, 1], "one PDF starts one trip");
  } finally { setPiecesReaderForTests(null); setBookingReaderForTests(null); }
});
test("a PDF its words file as an extra, and the reader finds is a cruise, is read as the cruise", async () => {
  setPiecesReaderForTests(async () => ({ reads: "pieces", pieces: [], warnings: [CRUISE_REFUSAL] }));
  setBookingReaderForTests(async () => reading({ ship_name: "Norwegian Aqua", warnings: [] }) as never);
  try {
    const doc = (await call("POST", "/groups/intake", { booking_kind: "individual", filename: "x.pdf", data: await pdf(FLIGHT) })).json["intake"].id as string;
    const got = await settled(`/groups/intake/${doc}`, (j) => j["intake"]);
    assert.deepEqual([got["status"], got["extracted"].ship_name], ["ready", "Norwegian Aqua"]);
  } finally { setPiecesReaderForTests(null); setBookingReaderForTests(null); }
});
test("a PDF for a client Mark already has is read against their trip once he says whose it is", async () => {
  const id = (await accept(reading({ booking_number: null }), { stage: "prospect" })).json["group"].id as string;
  let last: Row = {};
  setPiecesReaderForTests(async (_t, trip) => { last = trip; return { reads: "pieces", pieces: [flight], warnings: [], who: who() }; });
  try {
    const up = await call("POST", "/groups/intake", { booking_kind: "individual", lang: "en", filename: "trip.pdf", data: await pdf(FLIGHT) }), doc = up.json["intake"].id as string;
    await settled(`/groups/intake/${doc}`, (j) => j["intake"]);
    assert.equal((await call("POST", `/groups/intake/${doc}/read-as`, { as: "banana" })).status, 400);
    assert.equal((await call("POST", `/groups/intake/${doc}/read-as`, { as: "pieces", booking_id: uuid(9) })).status, 404);
    const go = await call("POST", `/groups/intake/${doc}/read-as`, { as: "pieces", booking_id: id });
    assert.deepEqual([go.status, go.json["booking_id"]], [202, id]);
    assert.equal((await settled(`/bookings/${id}/quotes`, (j) => j["quotes"][0]))["pieces"][0].price, 653.6);
    assert.equal(last["sail"], SAIL);
    // and Mark can say it is the cruise after all
    setBookingReaderForTests(async () => reading({ ship_name: "Norwegian Aqua", warnings: [] }) as never);
    assert.equal((await call("POST", `/groups/intake/${doc}/read-as`, { as: "cruise" })).status, 202);
    const cruise = await settled(`/groups/intake/${doc}`, (j) => j["intake"]);
    assert.deepEqual([cruise["status"], cruise["extracted"].ship_name, cruise["group_id"]], ["ready", "Norwegian Aqua", null], cruise["error"]);
    assert.deepEqual((await call("GET", `/bookings/${id}/quotes`)).json["quotes"], []);
  } finally { setPiecesReaderForTests(null); setBookingReaderForTests(null); }
});
test("cruise words are read as a cruise first; a read that finds no ship and no sailing is an extra", async () => {
  const id = (await accept(reading({ booking_number: null }), { stage: "prospect" })).json["group"].id as string;
  const words = await pdf(["MSC Cruises welcome letter", "Ship: MSC Seaside", "Sailing from Miami", "Your cabin is ready"]);
  setPiecesReaderForTests(async () => ({ reads: "pieces", pieces: [flight], warnings: [] }));
  try {
    setBookingReaderForTests(async () => reading({ ship_name: "MSC Seaside", warnings: [] }) as never);
    const a = (await call("POST", "/groups/intake", { booking_kind: "individual", filename: "a.pdf", data: words, booking_id: id })).json["intake"].id as string;
    assert.equal((await settled(`/groups/intake/${a}`, (j) => j["intake"]))["extracted"].ship_name, "MSC Seaside");
    setBookingReaderForTests(async () => reading({ ship_name: null, sail_date: null, warnings: [] }) as never);
    const b = (await call("POST", "/groups/intake", { booking_kind: "individual", filename: "b.pdf", data: words, booking_id: id })).json["intake"].id as string;
    const got = await settled(`/groups/intake/${b}`, (j) => j["intake"]);
    assert.deepEqual([got["extracted"].reads, got["group_id"]], ["pieces", id]);
  } finally { setPiecesReaderForTests(null); setBookingReaderForTests(null); }
});

const trip = (over: Row = {}) => call("POST", "/bookings", { client: { first_name: "Ann", last_name: "Smith", email: "ann@example.test", phone: "919-555-0100" }, stage: "prospect", places: "Orlando, FL; Cancun, Mexico", others: [{ first_name: "Bob", last_name: "Smith" }], ...over });
test("a trip with no cruise: what is missing is named, and the same trip is not started twice by accident", async () => {
  for (const [over, field] of [[{ client: { first_name: "Ann" } }, "last_name"], [{ client: { first_name: "Ann", last_name: "Smith", email: "ann@" } }, "email"], [{ places: "" }, "places"], [{ places: "Nowhere" }, "places"], [{ stage: "maybe" }, "stage"], [{ others: [{ first_name: "Bob" }] }, "others"]] as Array<[Row, string]>) {
    const r = await trip(over); assert.deepEqual([r.status, r.json["field"]], [400, field], JSON.stringify(r.json));
  }
  assert.equal(t("groups").length, 0);
  const made = await trip(); assert.equal(made.status, 201, JSON.stringify(made.json));
  const again = await trip(); assert.deepEqual([again.status, again.json["same_booking"].id, t("groups").length], [409, made.json["id"], 1]);
  assert.equal((await trip({ new_booking: true })).status, 201);
  assert.equal(new Set(t("groups").map((g) => g["name"])).size, 2);
});
test("a trip with no cruise goes from the first quote to closed, and no one is told about a cruise", async () => {
  const id = (await trip()).json["id"] as string, b = async () => (await call("GET", `/bookings/${id}`)).json;
  assert.deepEqual([t("group_cabins").length, t("group_travelers").length, t("prospects").length, t("group_interests").length], [1, 2, 1, 1]);
  let now = await b();
  assert.deepEqual([now["booking"].no_cruise, now["booking"].places, now["booking"].path.status], [true, "Orlando, Florida and Cancun, Mexico", "Nothing is on the proposal yet"]);
  const base = `/groups/${id}/interests/${now["quote_id"]}`;
  assert.equal((await call("POST", `${base}/price-email`, {})).status, 409, "an empty proposal does not go out");
  const flight = { kind: "flight", provider: "Delta", from_place: "Raleigh", to_place: "Orlando", starts_at: "2028-03-03", ends_at: "2028-03-08", price: "400", per: "booking" }, hotel = { kind: "hotel", provider: "Hilton", from_place: "Orlando", starts_at: "2028-03-03", ends_at: "2028-03-10", price: "600.50", per: "booking" };
  let page = await call("PUT", `${base}/booking`, { trip: [flight, hotel] });
  assert.equal(page.status, 200, JSON.stringify(page.json));
  assert.deepEqual([page.json["totals"].trip, page.json["noCruise"], t("groups")[0]!["sail_date"], t("groups")[0]!["return_date"]], [1000.5, true, "2028-03-03", "2028-03-10"], "the trip runs from its first piece to its last");
  assert.match((await call("PUT", `${base}/booking`, { places: "Nowhere" })).json["error"], /state|country/i);

  assert.equal((await call("POST", `${base}/price-email`, {})).status, 200);
  assert.doesNotMatch(mails[0]!["text"].replace(/stillafloatcruising|Still Afloat Cruising/gi, ""), /cruis|sail|ship|stateroom|cabin/i);
  const link = new URL(String(mails[0]!["text"]).match(/http\S*price\.html\S*/)![0]), door = `/price-confirm/${link.searchParams.get("r")}/${link.searchParams.get("k")}`;
  const seen = (await call("GET", door)).json;
  assert.deepEqual([seen["doc"].noCruise, seen["sheet"].trip.where, seen["pieces"].map((p: Row) => p["title"])], [true, "Orlando, Florida and Cancun, Mexico", ["Flight: Raleigh to Orlando", "Hotel: Hilton"]]);
  assert.equal((await call("POST", door, { action: "book" })).json["state"], "approved");
  assert.equal((await b())["booking"].path.action, "sale");

  assert.equal((await call("POST", `/bookings/${id}/stage`, { stage: "sale" })).status, 200);
  assert.match((await b())["booking"].path.status, /still to be booked: Flight: Raleigh to Orlando; Hotel: Hilton/);
  page = await call("GET", `${base}/booking`);
  await call("PUT", `${base}/booking`, { trip: (page.json["trip"] as Row[]).map((r, i) => ({ ...r, price: r["unit_price"] ?? r["price"], confirmation: `C-${i}` })) });
  now = await b(); assert.equal(now["booking"].path.action, "documents");

  const lead = t("group_travelers").find((x) => x["is_lead"])!, offered = (now["travelers"] as Row[]).find((x) => x["id"] === lead["id"])!;
  const keys = (offered["sign"] as Row[]).filter((c) => !c["not_for"]).map((c) => c["key"]);
  assert.ok(!keys.includes("12-cruise-booking-agreement"), keys.join());
  const sent = await call("POST", `/bookings/${id}/send`, { traveler_id: lead["id"], sign: ["22-card-authorization", "01-terms-and-conditions"], read: [], advisor_name: "Mark Millham" });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  assert.doesNotMatch(mails.at(-1)!["text"].replace(/stillafloatcruising|Still Afloat Cruising/gi, ""), /cruis|sail|on board/i);
  const token = String(mails.at(-1)!["text"]).match(/forms\.html\?t=([\w-]+)/)![1];
  const packet = (await call("GET", `/forms/${token}`)).json, card = (packet["docs"] as Row[]).find((d) => d["key"] === "22-card-authorization")!;
  assert.deepEqual([packet["group"].no_cruise, packet["group"].name], [true, "Orlando, Florida and Cancun, Mexico"]);
  assert.match(card["html"], /confirmation C-0/); assert.match(card["html"], /1,000\.50/); assert.doesNotMatch(card["html"], /Ship:|Sailing:|Cabin category/);
  assert.equal((await b())["booking"].path.step, 4);
  assert.equal((await call("POST", `/bookings/${id}/close`, { closed: true })).status, 409, "a sale stays open until the trip is over");
  Object.assign(t("groups")[0]!, { sail_date: "2026-01-03", return_date: "2026-01-10" });
  assert.equal((await b())["booking"].path.action, "close");
  assert.equal((await call("POST", `/bookings/${id}/close`, { closed: true })).status, 200);
  assert.equal(t("groups")[0]!["status"], "closed");
});
test("a cruise typed in by hand is a cruise booking, and what is missing is named", async () => {
  const typed = { cruise_line: "Norwegian Cruise Line", ship_name: "NORWEGIAN AQUA", sail_date: "2028-02-13", return_date: "2028-02-20", embark_port: "Miami" };
  for (const k of ["cruise_line", "ship_name", "sail_date", "return_date"]) assert.deepEqual([(await trip({ places: "", cruise: { ...typed, [k]: "" } })).json["field"], t("groups").length], [k, 0]);
  assert.equal((await trip({ places: "", cruise: { ...typed, return_date: "2028-02-10" } })).json["field"], "return_date");
  const made = await trip({ places: "", cruise: typed }); assert.equal(made.status, 201, JSON.stringify(made.json));
  const b = (await call("GET", `/bookings/${made.json["id"]}`)).json["booking"];
  assert.deepEqual([b.no_cruise, b.ship, b.sail_date, b.nights, b.name], [false, "Norwegian Aqua", "2028-02-13", 7, "Smith — Norwegian Aqua — 2028-02"]);
  assert.equal((await call("GET", `/groups/${made.json["id"]}/interests/${made.json["quote_id"]}/booking`)).json["noCruise"], false);
  assert.equal((await trip({ places: "", client: { first_name: "Anne", last_name: "Jones", email: "ann@example.test" }, cruise: typed })).status, 409, "the same email on the same sailing is asked about");
});
test("a cruise added later turns the trip into a cruise booking and keeps its pieces", async () => {
  const id = (await trip()).json["id"] as string, qid = t("group_interests")[0]!["id"];
  await call("PUT", `/groups/${id}/interests/${qid}/booking`, { trip: [{ kind: "hotel", provider: "Hilton", from_place: "Orlando", starts_at: "2028-02-10", ends_at: "2028-02-14", price: "300", per: "booking" }] });
  const r = await accept(reading({ booking_number: null }), { stage: "prospect", booking_id: id });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([t("groups").length, t("groups")[0]!["ship_name"], t("groups")[0]!["sail_date"]], [1, "Norwegian Aqua", SAIL]);
  const page = await call("GET", `/groups/${id}/interests/${qid}/booking`);
  assert.deepEqual([page.json["noCruise"], page.json["totals"].trip], [false, 2600]);
});
