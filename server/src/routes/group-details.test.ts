// group-details.test.ts (routes) — the guest's two roads after "Save my spot!" (Mark 2026-10-24): Road A's choice and its ONE email, Road B's pick, save and
// hold (no email since Mark 2026-11-07: the page goes straight on to the quote page); the answer that hands out the links (and sends NO email); and the dashboard's "add these travelers to a cabin" and the two buttons
// that close Mark's items. The real routers run against a small in-memory stand-in for the database (an http server that answers the PostgREST reads and
// writes the routes make) and for the mail sender, so nothing here can reach Supabase, an inbox or Mark's phone.

import { test, before, after, beforeEach, type TestContext } from "node:test";
import * as assert from "node:assert/strict";
import express, { type Router } from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { deriveCallKey, hashLinkToken } from "../lib/group-secure";
import { ruleSlots } from "../lib/flexpay-call";

const TOKEN = "test-agent-token";
const CODE = "bcdfghjkmn";
const GROUP_ID = "11111111-1111-4111-8111-111111111111";
const CABIN_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_CABIN = "33333333-3333-4333-8333-333333333333";
const REPLY_ID = "44444444-4444-4444-8444-444444444444";
const LINK = "L".repeat(43);              // a well-formed link token
const realFetch = globalThis.fetch;
const DAY = 86_400_000;

type Row = Record<string, any>;
let marketingRouter: Router, detailsRouter: Router;
let stub: Server;
let tables: Record<string, Row[]> = {};
let log: Array<{ method: string; table: string; query: string; body: any }> = [];
let mails: Array<Record<string, any>> = [];
let mailOk = true;
/** The stand-in's `actions` table refuses inserts (a made item would push Mark's phone); set to true to let one through. */
let actionsAccept = false;
/** When true the stand-in refuses to write the details link (migration 0056 not applied). */
let tokenWriteFails = false;
/** When true the stand-in refuses the group_assets read (the page must still be served). */
let assetsFail = false;
let seq = 0;
/** The stand-in for the ops-manager's schedule (agent/schedule.py): the meetings it reports, whether it answers, whether a booking finds the time taken, and what it was asked to book. */
let opsMeetings: Array<{ start: string; end: string }> = [];
let opsUp = true, opsTaken = false;
let opsBooked: Array<Record<string, any>> = [];
/** What the ops-manager was asked to take off the calendar, and what its mailbox holds for an address (agent/mail_trail.py). */
let opsCancelled: string[] = [];
let opsMailbox: Array<Record<string, any>> = [];

function group(over: Row = {}): Row {
  return {
    id: GROUP_ID, share_code: CODE, name: "Millham F/F 2027", status: "marketing", lang: "both", marketing_approved_at: "2026-10-20T12:00:00Z",
    cruise_line: "MSC CRUISES", ship_name: "MSC SEASHORE", ship_slug: "msc-seashore", sail_date: "2027-05-09", return_date: "2027-05-13", nights: 4,
    embark_port: "Port Canaveral, Florida", deposit_per_person: 50, deposit_due: "2026-12-01", final_payment_due: "2027-01-15", amenities: [],
    itinerary: [
      { day: 1, date: "2027-05-09", port: "Port Canaveral, Florida", arrive: null, depart: "16:00" },
      { day: 2, date: "2027-05-10", port: "Nassau, Bahamas", arrive: "09:00", depart: "18:00" },
      { day: 3, date: "2027-05-11", port: "Ocean Cay MSC Marine Reserve, Bahamas", arrive: "08:00", depart: null },
      { day: 4, date: "2027-05-13", port: "Port Canaveral, Florida", arrive: "07:00", depart: null },
    ],
    marketing: { taxes_included: true, host_names: "Mark & Ceci", page_label: "Friends and Family 2027", hero_photo: "https://stillafloatcruising.com/assets/images/hero.jpg", upgrade_perks: "Your own restaurant where you eat when you feel like it\nthe adults-only thermal spa\na solarium the rest of the ship can't find" },
    marketing_copy: {
      en: { welcome: "w", headline: "h", subhead: "s", intro: "i", why_ship: "y", who_for: "f", organizer_note: null, cta_label: "Save my spot!", cta_blurb: "Questions? Call or text Mark at 919-346-6127.", email_subject: "s", email_body: "b", social_post: "p" },
      es: { welcome: "w", headline: "h", subhead: "s", intro: "i", why_ship: "y", who_for: "f", organizer_note: null, cta_label: "¡Aparte mi lugar!", cta_blurb: "¿Preguntas? Llame o escriba a Mark al 919-346-6127.", email_subject: "s", email_body: "b", social_post: "p" },
    },
    ...over,
  };
}
const cabinRows = (): Row[] => [
  { id: CABIN_ID, group_id: GROUP_ID, status: "held", category: "Balcony Bella", category_code: "BEL", price_total: 1073.58, deposit_amount: 100, cabin_num: null },
  { id: "c-2", group_id: GROUP_ID, status: "held", category: "Balcony Aurea", category_code: "AUR", price_total: 1373.58, deposit_amount: 100, cabin_num: null },
  { id: OTHER_CABIN, group_id: "99999999-9999-4999-8999-999999999999", status: "held", category: "Elsewhere", category_code: "X", price_total: 1, deposit_amount: 1, cabin_num: null },
];
function reply(over: Row = {}): Row {
  return {
    id: REPLY_ID, group_id: GROUP_ID, first_name: "Mark", last_name: "Millham", email: "mmillham1@gmail.com", phone: null, lang: "en", guests: 2, note: null, status: "new", created_at: new Date().toISOString(),
    ip_hash: "iphash-secret", prospect_id: "prospect-secret", traveler_id: null, details_token_hash: hashLinkToken(LINK), details_token_issued_at: new Date().toISOString(),
    choice: null, choice_at: null, call_when: null, travelers: null, address: null, concierge: null, pick: null, hold_requested_at: null, ack_email_status: null, ack_email_at: null,
    ...over,
  };
}

function matches(row: Row, params: URLSearchParams): boolean {
  for (const [k, v] of params) {
    if (["select", "order", "limit", "offset", "on_conflict", "columns"].includes(k)) continue;
    const cell = row[k];
    if (v === "is.null") { if (cell !== null && cell !== undefined) return false; continue; }
    if (v.startsWith("eq.")) { if (String(cell ?? "") !== v.slice(3)) return false; continue; }
    if (v.startsWith("neq.")) { if (String(cell ?? "") === v.slice(4)) return false; continue; }
    if (v.startsWith("in.(")) { if (!v.slice(4, -1).split(",").map((x) => x.replace(/^"|"$/g, "")).includes(String(cell ?? ""))) return false; continue; }
    throw new Error(`the stand-in does not understand ${k}=${v}`);
  }
  return true;
}

before(async () => {
  stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (status: number, body?: unknown) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(body === undefined ? "" : JSON.stringify(body)); };
      const json = raw ? JSON.parse(raw) : undefined;
      if (url.pathname === "/send-email") { mails.push(json); return mailOk ? send(200, { ok: true }) : send(500, { error: "mail sender down" }); }
      if (url.pathname === "/schedule/busy") return opsUp && req.headers["x-api-key"] === "test-ideas-key" ? send(200, { ok: true, busy: opsMeetings }) : send(503, { detail: "the calendar could not be read" });
      if (url.pathname === "/schedule/book") {
        if (!opsUp) return send(503, { detail: "the calendar could not be written" });
        if (opsTaken) return send(409, { detail: "busy" });
        opsBooked.push(json);
        return send(200, { ok: true, event_id: "ev-1", meet_link: "https://meet.google.com/abc-defg-hij", html_link: "https://calendar.google.com/x" });
      }
      if (url.pathname === "/schedule/cancel") { opsCancelled.push(String(json?.event_id)); return send(200, { ok: true, gone: false }); }
      if (url.pathname === "/mail/trail") return send(200, { ok: true, messages: opsMailbox.filter((m) => (json?.addresses ?? []).includes(m["address"])) });
      if (url.pathname.startsWith("/storage/v1/")) { storageCalls.push(`${req.method} ${url.pathname}`); return send(200, []); }
      const table = url.pathname.replace(/^\/rest\/v1\//, "");
      log.push({ method: req.method ?? "", table, query: url.search, body: json });
      const rows = (tables[table] ??= []);
      const wantsRows = /return=representation/.test(String(req.headers["prefer"] ?? ""));
      const object = /pgrst\.object\+json/.test(String(req.headers["accept"] ?? ""));
      // select=a,b,c returns only those columns, as PostgREST does (a route that asks for fewer must not be handed more)
      const sel = (url.searchParams.get("select") ?? "*").trim();
      const project = (r: Row): Row => (sel === "*" ? r : Object.fromEntries(sel.split(",").map((c) => c.trim()).filter((c) => c in r).map((c) => [c, r[c]])));
      const out = (list: Row[]) => (object ? send(200, list[0] ? project(list[0]) : null) : send(200, list.map(project)));
      if (req.method === "GET" && table === "group_assets" && assetsFail) return send(500, { message: "stand-in refuses the read" });
      if (req.method === "GET") return out(rows.filter((r) => matches(r, url.searchParams)));
      if (req.method === "POST") {
        if (table === "actions" && !actionsAccept) return send(400, { message: "stand-in: actions refuse inserts" });
        const made = (Array.isArray(json) ? json : [json]).map((r: Row) => ({ id: r["id"] ?? `${table}-${++seq}`, ...r }));
        rows.push(...made);
        return wantsRows ? (object ? send(201, project(made[0])) : send(201, made.map(project))) : send(201);
      }
      if (req.method === "PATCH") {
        if (table === "group_interests" && tokenWriteFails && json && "details_token_hash" in json) return send(400, { message: 'column "details_token_hash" does not exist' });
        const hit = rows.filter((r) => matches(r, url.searchParams));
        for (const r of hit) Object.assign(r, json);
        return wantsRows ? out(hit) : send(204);
      }
      if (req.method === "DELETE") {
        const keep = rows.filter((r) => !matches(r, url.searchParams));
        tables[table] = keep;
        return send(204);
      }
      return send(405, {});
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const { port } = stub.address() as AddressInfo;
  process.env["SUPABASE_URL"] = `http://127.0.0.1:${port}`;
  process.env["SUPABASE_SERVICE_KEY"] = "test-service-key";
  process.env["AGENT_APPROVAL_TOKEN"] = TOKEN;
  process.env["OPS_MANAGER_URL"] = `http://127.0.0.1:${port}`;
  process.env["IDEAS_API_KEY"] = "test-ideas-key";
  process.env["PUBLIC_URL"] = "https://dev.example.test";
  process.env["DISABLE_NOTIFY_EMAIL"] = "1";
  delete process.env["GROUP_FORMS_MAIL_ALLOW"];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("http://127.0.0.1:")) throw new Error(`group-details routes test: unexpected network call to ${url}`);
    return realFetch(input, init);
  }) as typeof fetch;
  marketingRouter = (await import("./group-marketing")).default;
  mod = await import("./group-details");
  detailsRouter = mod.default;
  mod.setLinePullForTests(async () => ({ status: "unavailable", reason: "not in this test" }));
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

let storageCalls: string[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mod: any;
beforeEach(() => {
  storageCalls = [];
  tables = { groups: [group()], group_cabins: cabinRows(), group_interests: [reply()], group_travelers: [], actions: [], group_messages: [], prospects: [], group_assets: [] };
  log = []; mails = []; mailOk = true; actionsAccept = false; tokenWriteFails = false; assetsFail = false;
  opsMeetings = []; opsUp = true; opsTaken = false; opsBooked = [];
  delete process.env["GROUP_FORMS_MAIL_ALLOW"];
});

type Res = { status: number; json: Record<string, any>; text: string; headers: Headers };
let visitor = 0;
async function call(method: string, path: string, o: { body?: unknown; token?: boolean; ip?: string } = {}): Promise<Res> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).log = { error() {}, warn() {}, info() {} }; next(); });
  app.use("/api", marketingRouter);
  app.use("/api", detailsRouter);
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers: { "content-type": "application/json", "x-forwarded-for": o.ip ?? `203.0.113.${(++visitor % 250) + 1}`, ...(o.token ? { "x-affiliate-token": TOKEN } : {}) },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text, headers: res.headers };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// The email and Mark's item are sent after the answer goes back, so a test waits for them: up to 10 seconds (a busy test run
// is slow), and a wait that never comes true fails the test right there instead of leaving that work to land in the next test.
const wait = async (cond: () => boolean) => {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error(`timed out waiting for: ${cond.toString()}`);
};
const replyRow = () => tables["group_interests"]!.find((r) => r["id"] === REPLY_ID)!;
const writes = (table: string) => log.filter((l) => l.table === table && l.method !== "GET");
const ADDRESS = { street: "123 Main St", city: "Raleigh", state: "NC", zip: "27601", tidied: true };
const GOOD = {
  travelers: [{ legal_name: "Mark Millham", dob: "1965-04-12" }, { legal_name: "Ceci Millham", dob: "1980-11-02" }],
  address: ADDRESS,
  concierge: { room: "balcony", priority: "quiet", budget: "middle", motion: "yes" },
};
const WHY = "Steady for whoever feels the motion, quiet away from the pool deck, and a balcony for that coffee.";
const UPGRADE = { category: "Aurea", hook: "Your own restaurant where you eat when you feel like it, the adults-only thermal spa, and a solarium the rest of the ship can't find." };
const PICK = { category: "Balcony Bella", where: "midship, a lower deck", why: WHY, upgrade: UPGRADE };
/** The pending item the reply put on Mark's list when it was saved. */
const pendingItem = () => tables["actions"]!.push({ id: "a-1", type: "lead", source_ref: `group-interest-${REPLY_ID}`, status: "pending", title: "Group reply: Mark Millham", body: "old", buttons: [] });

// ── GET: what the link opens ──────────────────────────────────────────────────

test("a good link answers with what we know and what they entered; private headers, nothing internal, and NO cabin price", async () => {
  const r = await call("GET", `/group-details/${LINK}`);
  assert.equal(r.status, 200);
  assert.equal(r.json["success"], true);
  assert.deepEqual(
    { label: r.json["label"], ship: r.json["ship"], sail: r.json["sailDateText"], back: r.json["returnDateText"], first: r.json["firstName"], last: r.json["lastName"], email: r.json["email"], phone: r.json["phone"], guests: r.json["guests"], lang: r.json["lang"] },
    { label: "Friends and Family 2027", ship: "MSC Seashore", sail: "May 9, 2027", back: "May 13, 2027", first: "Mark", last: "Millham", email: "mmillham1@gmail.com", phone: null, guests: 2, lang: "en" },
  );
  assert.deepEqual([r.json["depositPerPersonText"], r.json["phoneLine"], r.json["businessPhone"], r.json["heroUrl"]], ["$50", "Questions? Call or text Mark at 919-346-6127.", "919-346-6127", "https://stillafloatcruising.com/assets/images/hero.jpg"]);
  assert.deepEqual([r.json["travelers"], r.json["address"], r.json["concierge"], r.json["pick"], r.json["choice"], r.json["callWhen"], r.json["holdRequestedAt"]], [[], null, null, null, null, null, null]);
  assert.match(r.headers.get("cache-control") ?? "", /no-store/);
  assert.match(r.headers.get("x-robots-tag") ?? "", /noindex/);
  assert.match(r.headers.get("referrer-policy") ?? "", /no-referrer/);
  // nothing internal: no hash, no audit hash, no ids, no other replies, no cabin the group still has
  for (const secret of [hashLinkToken(LINK), "iphash-secret", "prospect-secret", GROUP_ID, REPLY_ID, CABIN_ID, "details_token", "cabinsAvailable"]) assert.ok(!r.text.includes(secret), `the answer carries ${secret}`);
  // no cabin price and no category list: nothing after the group page repeats them
  for (const price of ["536.79", "686.79", "1073.58", "Balcony Bella", "held", "taxesIncluded", "perPersonText"]) assert.ok(!r.text.includes(price), `the answer carries ${price}`);
});

test("the top picture's credit line comes with the answer (a CC BY photo is credited where it is shown); a failed read costs the line, never the page", async () => {
  const HERO = "https://stillafloatcruising.com/assets/images/hero.jpg";
  assert.deepEqual((await call("GET", `/group-details/${LINK}`)).json["credits"], [], "no credit row: no credit line");
  tables["group_assets"]!.push({ id: "a1", public_url: HERO, attribution: "Photo: Symbiosis · CC BY 2.0 · Wikimedia Commons" }, { id: "a2", public_url: "https://stillafloatcruising.com/other.jpg", attribution: "Photo: Someone Else · CC0 · Wikimedia Commons" });
  const r = await call("GET", `/group-details/${LINK}`);
  assert.deepEqual(r.json["credits"], ["Photo: Symbiosis · CC BY 2.0 · Wikimedia Commons"], "only the picture this page shows");
  assert.ok(!r.text.includes("Someone Else"));
  assetsFail = true;
  const down = await call("GET", `/group-details/${LINK}`);
  assert.equal(down.status, 200);
  assert.deepEqual(down.json["credits"], []);
  assetsFail = false; tables["groups"]![0]!["marketing"] = { taxes_included: true };
  log = [];
  assert.deepEqual((await call("GET", `/group-details/${LINK}`)).json["credits"], []);
  assert.equal(log.filter((l) => l.table === "group_assets").length, 0);
});

test("a Spanish reply is answered in Spanish (dates and phone line), and stored answers come back so the page can fill itself", async () => {
  Object.assign(replyRow(), { lang: "es", ...GOOD, pick: PICK, choice: "call", call_when: "evening" });
  const r = await call("GET", `/group-details/${LINK}`);
  assert.equal(r.json["lang"], "es");
  assert.equal(r.json["sailDateText"], "9 de mayo de 2027");
  assert.equal(r.json["phoneLine"], "¿Preguntas? Llame o escriba a Mark al 919-346-6127.");
  assert.deepEqual(r.json["travelers"], GOOD.travelers);
  assert.deepEqual(r.json["address"], ADDRESS);
  assert.deepEqual(r.json["concierge"], GOOD.concierge);
  assert.deepEqual(r.json["pick"], PICK);
  assert.deepEqual([r.json["choice"], r.json["callWhen"]], ["call", "evening"]);
  // a pick stored before the upgrade hook existed reads with none
  Object.assign(replyRow(), { pick: { category: "Balcony Bella", where: "midship", why: "x" } });
  assert.deepEqual((await call("GET", `/group-details/${LINK}`)).json["pick"], { category: "Balcony Bella", where: "midship", why: "x", upgrade: null });
});

test("the number a guest is told is the one in the group's own line beside the button, else the business number", async () => {
  tables["groups"]![0]!["marketing_copy"].en.cta_blurb = "Questions? Call Mark at (704) 555-0100.";
  assert.equal((await call("GET", `/group-details/${LINK}`)).json["businessPhone"], "(704) 555-0100");
  tables["groups"]![0]!["marketing_copy"].en.cta_blurb = "Questions? Ask away.";
  assert.equal((await call("GET", `/group-details/${LINK}`)).json["businessPhone"], "919-346-6127");
});

test("every wrong link gets the same plain 404: malformed, unknown, older than 90 days, a spam reply, a group that is no longer taking replies", async () => {
  const bodies = new Set<string>();
  const check = async (token: string, why: string) => { const r = await call("GET", `/group-details/${token}`); assert.equal(r.status, 404, why); assert.deepEqual(r.json, { success: false, error: "Not found" }, why); bodies.add(r.text); };
  await check("not-a-token", "malformed");
  await check("A".repeat(43), "unknown");
  await check("L".repeat(42), "one character short");
  replyRow()["details_token_issued_at"] = new Date(Date.now() - 91 * DAY).toISOString();
  await check(LINK, "expired");
  replyRow()["details_token_issued_at"] = new Date(Date.now() - 89 * DAY).toISOString();
  assert.equal((await call("GET", `/group-details/${LINK}`)).status, 200, "89 days is still good");
  replyRow()["details_token_issued_at"] = null;
  await check(LINK, "no issue time");
  replyRow()["details_token_issued_at"] = new Date().toISOString();
  replyRow()["status"] = "spam";
  await check(LINK, "spam");
  replyRow()["status"] = "new";
  for (const status of ["cancelled", "closed", "sailed", "draft"]) { tables["groups"]![0]!["status"] = status; await check(LINK, `group ${status}`); }
  tables["groups"]![0]!["status"] = "booking";
  assert.equal((await call("GET", `/group-details/${LINK}`)).status, 200, "a group taking bookings is fine");
  assert.equal(bodies.size, 1, "different wrong links must get the identical answer");
});

test("guessing links is limited per address: after 40 wrong ones the answer is 429", async () => {
  const ip = "198.51.100.77";
  let last = 0;
  for (let i = 0; i < 45; i++) last = (await call("GET", `/group-details/${"B".repeat(43)}`, { ip })).status;
  assert.equal(last, 429);
  assert.equal((await call("GET", `/group-details/${LINK}`, { ip })).status, 200, "a right link still opens for the same address");
});

// ── Road A: "Walk me through it, Mark!" ──────────────────────────────────────────

const choose = (when: unknown, extra: Row = {}, token = LINK) => call("POST", `/group-details/${token}/choice`, { body: { choice: "call", when, ...extra } });

test("Road A: the time is saved, the guest's item on Mark's list becomes 'Ring …' in place (one person, one item), and the ONE email goes out", async () => {
  pendingItem();
  const r = await choose("evening");
  assert.deepEqual([r.status, r.json["success"]], [200, true]);
  assert.match(r.headers.get("cache-control") ?? "", /no-store/);
  assert.deepEqual([replyRow()["choice"], replyRow()["call_when"]], ["call", "evening"]);
  assert.ok(replyRow()["choice_at"]);
  const item = tables["actions"]![0]!;
  assert.equal(item["title"], "Ring Mark Millham · party of 2 · evenings");
  assert.match(item["body"], /^Friends and Family 2027 · mmillham1@gmail\.com · saved their spot (today|[A-Z][a-z]{2} \d{1,2}) at \d{1,2}:\d{2} (AM|PM) and said "talk me into it"\.$/);
  assert.deepEqual(item["buttons"], [
    { label: "Open the group file", href: `/groups/${GROUP_ID}` },
    { label: "We talked", method: "POST", path: `/api/groups/${GROUP_ID}/interests/${REPLY_ID}/mark/talked` },
  ]);
  assert.equal(writes("actions").filter((w) => w.method === "POST").length, 0, "no second item was made");
  await wait(() => mails.length > 0);
  assert.equal(mails.length, 1, "the ONE email");
  assert.equal(mails[0]!["to"], "mmillham1@gmail.com");
  assert.equal(mails[0]!["subject"], "Good call… literally! Friends and Family 2027");
  assert.equal(mails[0]!["from_name"], "Mark Millham");
  assert.equal(mails[0]!["reply_to"], "mark@stillafloatcruising.com");
  assert.match(String(mails[0]!["text"]), /Mark will ring you within a day from 919-346-6127… evenings, as planned\./);
  assert.match(String(mails[0]!["text"]), /^Hi Mark,/);
  assert.ok(!/\$|Bella|Aurea|per person/.test(String(mails[0]!["text"]) + String(mails[0]!["html"])), "no cabin names or prices");
  await wait(() => replyRow()["ack_email_status"] === "sent");
  assert.equal(replyRow()["ack_email_status"], "sent");
  assert.ok(replyRow()["ack_email_at"]);
  await wait(() => writes("group_messages").length > 0);
  const logged = writes("group_messages")[0]!.body;
  assert.deepEqual([logged.audience, logged.template, logged.to_email, logged.status, logged.subject], ["client", "call-confirmation", "mmillham1@gmail.com", "sent", "Good call… literally! Friends and Family 2027"]);
});

test("Road A: each answer is worded for Mark's list and for the email; a missing party size leaves the party out", async () => {
  const words: Record<string, [string, string]> = { morning: ["mornings", "mornings"], afternoon: ["afternoons", "afternoons"], evening: ["evenings", "evenings"], anytime: ["whenever", "whenever works"] };
  for (const [when, [listWord, mailWord]] of Object.entries(words)) {
    tables["actions"]!.length = 0; mails.length = 0; replyRow()["choice_at"] = null; replyRow()["choice"] = null; replyRow()["guests"] = when === "anytime" ? null : 2;
    pendingItem();
    assert.equal((await choose(when)).status, 200, when);
    assert.equal(tables["actions"]![0]!["title"], when === "anytime" ? `Ring Mark Millham · ${listWord}` : `Ring Mark Millham · party of 2 · ${listWord}`);
    await wait(() => mails.length > 0);
    assert.match(String(mails[0]!["text"]), new RegExp(`… ${mailWord}, as planned\\.`), when);
  }
});

test("Road A with no pending item (Mark already cleared it) makes a new item for the call, with the same buttons", async () => {
  const r = await choose("morning");
  assert.equal(r.status, 200);
  await wait(() => writes("actions").some((w) => w.method === "POST"));
  const made = writes("actions").find((w) => w.method === "POST")!.body;
  assert.equal(made.title, "Ring Mark Millham · party of 2 · mornings");
  assert.equal(made.source_ref, `group-call-${REPLY_ID}`);
  assert.deepEqual(made.buttons.map((b: Row) => b["label"]), ["Open the group file", "We talked"]);
  assert.equal(made.buttons.length, 2, "no 'Later tonight': the actions list has no snooze to hang it on");
});

test("Road A: the first press wins. A double tap or a second tab makes no second item and no second email; a later press only changes the time", async () => {
  pendingItem();
  await Promise.all([choose("evening"), choose("evening")]);
  await wait(() => mails.length > 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(mails.length, 1, "one email");
  assert.equal(writes("actions").filter((w) => w.method === "POST").length, 0);
  const again = await choose("morning");
  assert.equal(again.status, 200);
  assert.equal(replyRow()["call_when"], "morning");
  assert.equal(tables["actions"]![0]!["title"], "Ring Mark Millham · party of 2 · mornings");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(mails.length, 1, "still one email");
});

test("Road A refuses what it does not understand: any time but the four, any choice but 'call', a wrong link, a cabin already on hold; the bot trap changes nothing", async () => {
  for (const when of ["night", "Morning", "", null, undefined, 3, ["morning"], "morning;drop"]) {
    const r = await choose(when);
    assert.equal(r.status, 400, JSON.stringify(when));
    assert.equal(r.json["error"], "Pick a time that suits you.");
  }
  for (const choice of ["finish", "hold", "", null, undefined, 1, ["call"], "CALL"]) {
    const r = await call("POST", `/group-details/${LINK}/choice`, { body: { choice, when: "evening" } });
    assert.equal(r.status, 400, JSON.stringify(choice));
    assert.equal(r.json["error"], "Unknown choice.");
  }
  assert.equal((await choose("evening", {}, "A".repeat(43))).status, 404);
  assert.equal((await choose("evening", {}, "not-a-token")).status, 404);
  const bot = await choose("evening", { website: "http://spam.example" });
  assert.deepEqual([bot.status, bot.json["success"]], [200, true], "the robot is told yes");
  assert.equal(replyRow()["choice"], null, "and nothing was stored");
  assert.equal(writes("actions").length + writes("group_interests").length + writes("group_messages").length, 0);
  assert.equal(mails.length, 0);
  replyRow()["hold_requested_at"] = "2026-10-24T10:00:00Z";
  const held = await choose("evening");
  assert.equal(held.status, 409);
  assert.match(held.json["error"], /quote is under way/);
  assert.equal(replyRow()["call_when"], null);
  // and in Spanish
  const es = await call("POST", `/group-details/${LINK}/choice`, { body: { choice: "call", when: "x", lang: "es" } });
  assert.equal(es.json["error"], "Elija un horario que le convenga.");
});

test("Road A's email goes only to an address this box may email; a phone-only reply gets none; a failed send is recorded; the Spanish reply gets the Spanish email", async () => {
  process.env["GROUP_FORMS_MAIL_ALLOW"] = "tester@example.org,@staff.example";
  assert.equal((await choose("evening")).status, 200);
  await wait(() => replyRow()["ack_email_status"] === "held");
  assert.equal(replyRow()["ack_email_status"], "held");
  assert.equal(mails.length, 0, "nothing was sent to a real address");
  await wait(() => writes("group_messages").length > 0);
  assert.deepEqual([writes("group_messages")[0]!.body.status, writes("group_messages")[0]!.body.template], ["skipped", "call-confirmation"]);

  // an allowed address
  Object.assign(replyRow(), { choice: null, choice_at: null, email: "tester@example.org", ack_email_status: null });
  assert.equal((await choose("evening")).status, 200);
  await wait(() => mails.length === 1);
  assert.equal(mails[0]!["to"], "tester@example.org");
  delete process.env["GROUP_FORMS_MAIL_ALLOW"];

  // a phone-only reply
  mails.length = 0;
  Object.assign(replyRow(), { choice: null, choice_at: null, email: null, phone: "919-555-0100", ack_email_status: null });
  assert.equal((await choose("evening")).status, 200);
  await wait(() => replyRow()["ack_email_status"] === "no-email");
  assert.equal(replyRow()["ack_email_status"], "no-email");
  assert.equal(mails.length, 0, "no email for a phone number");
  await wait(() => writes("actions").filter((w) => w.method === "POST").length > 1);
  assert.match(writes("actions").filter((w) => w.method === "POST").pop()!.body.body, /919-555-0100/, "Mark still gets the item, with the phone to ring");

  // a mail sender that is down
  mailOk = false;
  Object.assign(replyRow(), { choice: null, choice_at: null, email: "fail@example.com", phone: null, ack_email_status: null, ack_email_at: null });
  assert.equal((await choose("evening")).status, 200, "a mail sender that is down does not cost the guest their answer");
  await wait(() => replyRow()["ack_email_status"] === "failed");
  await wait(() => writes("group_messages").some((w) => w.body.status === "failed"));   // the email log is written just after the status
  assert.equal(replyRow()["ack_email_status"], "failed");
  assert.equal(replyRow()["ack_email_at"], null);

  // Spanish
  mailOk = true; mails.length = 0;
  Object.assign(replyRow(), { choice: null, choice_at: null, email: "ana@example.com", lang: "es", first_name: "Ana", ack_email_status: null });
  assert.equal((await choose("morning")).status, 200);
  await wait(() => mails.length === 1);
  assert.equal(mails[0]!["subject"], "Buena decisión… ¡la llamada va en camino! Friends and Family 2027");
  assert.match(String(mails[0]!["text"]), /Mark le llamará en un día desde el 919-346-6127… por la mañana, como quedamos\./);
  await wait(() => writes("group_messages").some((w) => w.body.status === "sent"));   // nothing of this test is left to land in the next
});

test("Road A rings from the number in the group's own line beside the button", async () => {
  tables["groups"]![0]!["marketing_copy"].en.cta_blurb = "Questions? Call or text Mark at (704) 555-0100.";
  assert.equal((await choose("evening")).status, 200);
  await wait(() => mails.length > 0);
  assert.match(String(mails[0]!["text"]), /from \(704\) 555-0100… evenings/);
});

// ── Road B: the pick ──────────────────────────────────────────────────────────

const pickOf = (concierge: unknown, extra: Row = {}) => call("POST", `/group-details/${LINK}/pick`, { body: { concierge, ...extra } });

test("Road B: the four answers alone make the pick (the design's example, with the upgrade hook from the group's perks and NO price) and it is kept on the reply", async () => {
  const r = await pickOf(GOOD.concierge);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json["pick"], PICK);
  assert.deepEqual([replyRow()["concierge"], replyRow()["pick"]], [GOOD.concierge, PICK]);
  assert.equal(replyRow()["travelers"], null, "the names are not touched");
  assert.ok(!/\$|per person/.test(JSON.stringify(r.json)));
  // a higher budget takes the top category, which has nothing above it
  const top = await pickOf({ ...GOOD.concierge, budget: "sky" });
  assert.equal(top.json["pick"].category, "Balcony Aurea");
  assert.equal(top.json["pick"].upgrade, null);
  // no perks written for the group: no hook
  tables["groups"]![0]!["marketing"] = { page_label: "Friends and Family 2027" };
  assert.equal((await pickOf(GOOD.concierge)).json["pick"].upgrade, null);
  // Spanish
  tables["groups"]![0]!["marketing"] = { upgrade_perks: "Un restaurante propio\nEl spa" };
  const es = await pickOf(GOOD.concierge, { lang: "es" });
  assert.equal(es.json["pick"].where, "en el centro del barco, en una cubierta baja");
  assert.deepEqual(es.json["pick"].upgrade, { category: "Aurea", hook: "Un restaurante propio y el spa." });
});

test("Road B: the pick refuses a missing or wrong answer, a wrong link and the bot trap, and a cabin already on hold", async () => {
  for (const concierge of [undefined, {}, { ...GOOD.concierge, motion: "maybe" }, "balcony"]) {
    const r = await pickOf(concierge);
    assert.equal(r.status, 400, JSON.stringify(concierge));
    assert.equal(r.json["error"], "Please tap one answer for each of the four room questions.");
  }
  assert.equal((await call("POST", `/group-details/${"A".repeat(43)}/pick`, { body: { concierge: GOOD.concierge } })).status, 404);
  const bot = await pickOf(GOOD.concierge, { website: "http://spam.example" });
  assert.deepEqual([bot.status, bot.json["success"], "pick" in bot.json], [200, true, false], "the bot trap does not pretend a cabin was picked");
  assert.equal(replyRow()["pick"], null);
  replyRow()["hold_requested_at"] = "2026-10-24T10:00:00Z";
  assert.equal((await pickOf(GOOD.concierge)).status, 409);
});

test("with the prices hidden the pick names the kind of cabin and has no upgrade", async () => {
  tables["groups"]![0]!["marketing"] = { show_prices: false, upgrade_perks: "A spa" };
  const r = await pickOf({ ...GOOD.concierge, room: "oceanview" });
  assert.equal(r.json["pick"].category, "Oceanview");
  assert.equal(r.json["pick"].upgrade, null);
  assert.ok(!/\$/.test(r.json["pick"].why));
});

// ── Road B: names, birthdays, address, the four answers ───────────────────────

const save = (body: unknown, token = LINK) => call("POST", `/group-details/${token}`, { body });

test("Road B: good details are saved with our pick; the guest's count replaces the party size", async () => {
  const r = await save(GOOD);
  assert.equal(r.status, 200);
  assert.equal(r.json["success"], true);
  assert.deepEqual(r.json["pick"], PICK);
  assert.deepEqual(replyRow()["travelers"], GOOD.travelers);
  assert.deepEqual(replyRow()["address"], ADDRESS);
  assert.deepEqual(replyRow()["concierge"], GOOD.concierge);
  assert.deepEqual(replyRow()["pick"], PICK);
  assert.equal(replyRow()["guests"], 2);
  const four = await save({ ...GOOD, travelers: Array.from({ length: 4 }, (_, i) => ({ legal_name: `Guest Number${"x".repeat(i)}`, dob: "1990-01-01" })) });
  assert.equal(four.status, 200);
  assert.equal(replyRow()["guests"], 4);
  assert.equal(writes("actions").length, 0, "saving tells Mark nothing: only the hold does");
  assert.equal(mails.length, 0, "and sends nothing");
});

test("Road B: details that do not pass are refused in the design's words with the field, and nothing is saved", async () => {
  const cases: Array<[unknown, string, string]> = [
    [{ ...GOOD, travelers: [{ legal_name: "Bob", dob: "1965-04-12" }] }, "First AND last name, please… the way the passport has it.", "travelers.0.legal_name"],
    [{ ...GOOD, travelers: [GOOD.travelers[0], { legal_name: "Ceci Millham", dob: "04/12/1965" }] }, "Month, day and a four-digit year: 03 / 04 / 1965.", "travelers.1.dob"],
    [{ ...GOOD, travelers: [] }, "Please add at least one traveler.", "travelers"],
    [{ ...GOOD, travelers: Array.from({ length: 5 }, () => GOOD.travelers[0]) }, "More than four? Mark will set up a second cabin on the call… tap Walk me through it, Mark! on the group page.", "travelers"],
    [{ ...GOOD, address: undefined }, "A street and number, please… like 123 Main St.", "address.street"],
    [{ ...GOOD, address: { ...ADDRESS, city: "" } }, "Which city, please?", "address.city"],
    [{ ...GOOD, address: { ...ADDRESS, state: "ZZ" } }, "The state's two letters, please… like NC.", "address.state"],
    [{ ...GOOD, address: { ...ADDRESS, zip: "1" } }, "Five digits for the ZIP, please… like 27601.", "address.zip"],
    [{ ...GOOD, concierge: { ...GOOD.concierge, room: "penthouse" } }, "Please tap one answer for each of the four room questions.", "concierge.room"],
    [[], "Something went wrong with that form. Please reload the page.", "body"],
  ];
  for (const [body, error, field] of cases) {
    const r = await save(body);
    assert.equal(r.status, 400, field);
    assert.deepEqual([r.json["error"], r.json["field"]], [error, field]);
  }
  assert.equal(replyRow()["travelers"], null);
  assert.equal(replyRow()["address"], null);
  // the Spanish page gets Spanish words
  const es = await save({ ...GOOD, address: { ...ADDRESS, zip: "1" }, lang: "es" });
  assert.equal(es.json["error"], "Cinco dígitos para el código postal, por favor… como 27601.");
});

test("Road B: a wrong link or the bot trap saves nothing, and once the cabin is on hold a change goes through Mark, not a form", async () => {
  assert.equal((await save(GOOD, "A".repeat(43))).status, 404);
  assert.equal((await save(GOOD, "not-a-token")).status, 404);
  const bot = await save({ ...GOOD, website: "http://spam.example" });
  assert.deepEqual([bot.status, bot.json["success"], "pick" in bot.json], [200, true, false]);
  assert.equal(replyRow()["travelers"], null);
  replyRow()["hold_requested_at"] = "2026-10-24T10:00:00Z";
  const held = await save(GOOD);
  assert.equal(held.status, 409);
  assert.equal(held.json["error"], "Your names are in and your quote is under way. To change anything, call or text Mark at 919-346-6127.");
  assert.equal((await save({ ...GOOD, lang: "es" })).json["error"], "Sus nombres ya están registrados y su cotización está en marcha. Para cambiar algo, llame o escriba a Mark al 919-346-6127.");
  assert.equal(replyRow()["travelers"], null);
});

// ── Road B: "Hold my cabin!" ──────────────────────────────────────────────────

const hold = (token = LINK, body: Row = {}) => call("POST", `/group-details/${token}/hold`, { body });
const readyToHold = () => Object.assign(replyRow(), { ...GOOD, pick: PICK });

test("Road B: 'Hold my cabin!' needs the saved names, address and pick first", async () => {
  const r = await hold();
  assert.equal(r.status, 400);
  assert.equal(r.json["error"], "Please finish the names, the address and the four questions first.");
  Object.assign(replyRow(), { travelers: GOOD.travelers, pick: PICK });          // no address yet
  assert.equal((await hold()).status, 400);
  Object.assign(replyRow(), { travelers: null, address: ADDRESS });
  assert.equal((await hold()).status, 400);
  assert.equal(replyRow()["hold_requested_at"], null);
  assert.equal(writes("actions").length, 0);
  assert.equal(mails.length, 0);
  Object.assign(replyRow(), { lang: "es", address: null });
  assert.equal((await hold()).json["error"], "Primero termine los nombres, la dirección y las preguntas.");
});

test("Road B: 'Build my quote!' records the moment, marks the choice, tells Mark once that a quote is under way, and sends NO email: the page goes straight on to the quote page (Mark 2026-11-07); nothing is booked (Mark 2026-11-01)", async () => {
  readyToHold();
  actionsAccept = true;
  pendingItem();
  const r = await hold();
  assert.deepEqual([r.status, r.json["success"]], [200, true]);
  assert.ok(replyRow()["hold_requested_at"]);
  assert.equal(replyRow()["choice"], "finish");
  await wait(() => writes("actions").some((w) => w.method === "POST"));
  const made = writes("actions").find((w) => w.method === "POST")!.body;
  assert.equal(made.type, "lead");
  assert.equal(made.source_ref, `group-hold-${REPLY_ID}`);
  assert.equal(made.title, "Quote under way · Mark Millham · our pick Balcony Bella · party of 2");
  assert.equal(made.body, "Friends and Family 2027 · mmillham1@gmail.com · midship, a lower deck (feels the motion, wants quiet, balcony). Names, birthdays and the address are on the reply; they are choosing cabin, FlexPay, insurance, drinks and travel now. Nothing to do yet.");
  assert.deepEqual(made.buttons, [{ label: "Open the group file", href: `/groups/${GROUP_ID}#replies` }], "nothing to confirm yet: no cabin is held before the quote is agreed (Mark 2026-11-01)");
  // the earlier "Group reply" item is closed once the new one exists
  await wait(() => tables["actions"]![0]!["status"] === "done");
  assert.equal(tables["actions"]![0]!["status"], "done");
  // no email: the guest is already on the quote page (Mark 2026-11-07: "we shouldn't be sending an email AND directing them to another step")
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(mails.length, 0, "no email on the hold");
  assert.equal(writes("group_messages").length, 0, "nothing in the email log");
  assert.equal(replyRow()["ack_email_status"], null);
  assert.equal(writes("group_cabins").length + writes("group_travelers").length, 0, "nothing is booked or added to a cabin");
});

test("Road B: a second press (a double tap, a reload) changes nothing, makes no second item and sends no email", async () => {
  readyToHold();
  actionsAccept = true;
  await Promise.all([hold(), hold()]);
  const again = await hold();
  assert.deepEqual([again.status, again.json["success"]], [200, true]);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(writes("actions").filter((w) => w.method === "POST").length, 1, "one item for Mark");
  assert.equal(mails.length, 0, "no email");
});

test("Road B: when the hold's item is made, the guest's earlier items (the reply, and a 'Ring …' if they asked for a call first) are closed; when it is not, they stay", async () => {
  readyToHold();
  tables["actions"]!.push({ id: "a-1", type: "lead", source_ref: `group-interest-${REPLY_ID}`, status: "pending", title: "Ring Mark Millham · party of 2 · evenings", body: "old", buttons: [] });
  tables["actions"]!.push({ id: "a-2", type: "lead", source_ref: `group-call-${REPLY_ID}`, status: "pending", title: "Ring again", body: "old", buttons: [] });
  actionsAccept = false;                                       // the stand-in refuses the new item
  assert.equal((await hold()).status, 200);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(tables["actions"]!.map((a) => a["status"]), ["pending", "pending"], "no new item, so the old ones stay for Mark");
  Object.assign(replyRow(), { hold_requested_at: null });
  actionsAccept = true;
  assert.equal((await hold()).status, 200);
  await wait(() => tables["actions"]!.every((a) => a["status"] === "done" || a["source_ref"] === `group-hold-${REPLY_ID}`));
  assert.deepEqual(tables["actions"]!.slice(0, 2).map((a) => a["status"]), ["done", "done"]);
});

test("Road B sends no email on the hold whatever the address or the language: the page itself goes on to the quote page (Mark 2026-11-07)", async () => {
  readyToHold();
  for (const over of [{ email: "tester@example.org" }, { email: null, phone: "919-555-0100" }, { email: "ana@example.com", lang: "es", first_name: "Ana" }]) {
    Object.assign(replyRow(), { hold_requested_at: null, ack_email_status: null, ...over });
    assert.equal((await hold()).status, 200);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mails.length, 0, JSON.stringify(over));
    assert.equal(writes("group_messages").length, 0, "nothing in the email log");
    assert.equal(replyRow()["ack_email_status"], null);
  }
});

test("Road B: a wrong link or the bot trap holds nothing", async () => {
  readyToHold();
  assert.equal((await hold("A".repeat(43))).status, 404);
  assert.equal((await hold("not-a-token")).status, 404);
  const bot = await hold(LINK, { website: "http://spam.example" });
  assert.deepEqual([bot.status, bot.json["success"]], [200, true]);
  assert.equal(replyRow()["hold_requested_at"], null);
  assert.equal(writes("actions").length + writes("group_messages").length, 0);
  assert.equal(mails.length, 0);
});

// ── The "Save my spot!" answer ────────────────────────────────────────────────

const INTEREST = (over: Row = {}) => ({ first_name: "Pat", last_name: "Lee", email: "pat@example.com", phone: "", guests: 2, newsletter_opt_in: false, website: "", lang: "en", ...over });
const interest = (body: Row, ip?: string) => call("POST", `/group-page/${CODE}/interest`, { body, ip });
const newest = () => tables["group_interests"]![tables["group_interests"]!.length - 1]!;

test("saving a spot hands the guest their own links and the first word of their name, stores only the link's hash, and sends NO email (the client gets one message, after a road is chosen)", async () => {
  tables["group_interests"] = [];
  const r = await interest(INTEREST({ first_name: "Mary Ann", last_name: "van der Berg" }));
  assert.equal(r.status, 200);
  assert.equal(r.json["success"], true);
  assert.equal(r.json["first"], "Mary", "the first word of the name typed");
  const { detailsUrl, callUrl } = r.json;
  const m = /^https:\/\/dev\.example\.test\/details\.html\?t=([A-Za-z0-9_-]{43})$/.exec(detailsUrl);
  assert.ok(m, detailsUrl);
  assert.equal(callUrl, `${detailsUrl}&choice=call`);
  const row = newest();
  assert.equal(row["details_token_hash"], hashLinkToken(m![1]!), "the hash of the token in the link is what is stored");
  assert.ok(!JSON.stringify(row).includes(m![1]!), "the token itself is stored nowhere");
  assert.ok(row["details_token_issued_at"]);
  assert.equal(row["ack_email_status"], "awaiting-choice");
  // and the link opens the page for that very reply
  assert.equal((await call("GET", `/group-details/${m![1]}`)).json["firstName"], "Mary Ann");
  // the item on Mark's list is this reply's own
  await wait(() => writes("actions").some((w) => w.method === "POST"));
  assert.equal(writes("actions").find((w) => w.method === "POST")!.body.source_ref, `group-interest-${row["id"]}`);
  // and NO email went out, now or a moment later
  await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(mails.length, 0, "no acknowledgement email");
  assert.equal(writes("group_messages").length, 0, "nothing in the email log");
});

test("saving a spot sends nothing on a box that emails real people either, and a phone-only reply still gets its links", async () => {
  tables["group_interests"] = [];
  const email = await interest(INTEREST({ email: "pat@example.com" }));
  assert.ok(email.json["detailsUrl"]);
  const phone = await interest(INTEREST({ email: "", phone: "919-346-6127", first_name: "Cher", last_name: "Bono" }));
  assert.ok(phone.json["detailsUrl"] && phone.json["callUrl"], "a phone-only reply still gets its links");
  assert.equal(phone.json["first"], "Cher");
  await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(mails.length, 0);
  assert.deepEqual(tables["group_interests"]!.map((x) => x["ack_email_status"]), ["awaiting-choice", "awaiting-choice"]);
});

test("a Spanish reply gets the Spanish page's links", async () => {
  tables["group_interests"] = [];
  const r = await interest(INTEREST({ lang: "es", first_name: "Ana", last_name: "Pérez" }));
  assert.match(r.json["detailsUrl"], /^https:\/\/dev\.example\.test\/es\/details\.html\?t=/);
  assert.match(r.json["callUrl"], /^https:\/\/dev\.example\.test\/es\/details\.html\?t=[A-Za-z0-9_-]{43}&choice=call$/);
  assert.equal(r.json["first"], "Ana");
});

test("a box that has not applied migration 0056 still takes the reply: success and the name, no links, no email", async () => {
  tables["group_interests"] = [];
  tokenWriteFails = true;
  const r = await interest(INTEREST());
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { success: true, first: "Pat" });
  assert.equal(tables["group_interests"]!.length, 1, "the reply is saved");
  await new Promise((r2) => setTimeout(r2, 60));
  assert.equal(mails.length, 0);
});

test("the form's refusals keep the design's words, and none of them hands out a link", async () => {
  tables["group_interests"] = [];
  const cases: Array<[Row, number, string]> = [
    [INTEREST({ first_name: "" }), 400, "First AND last name, please… the way the passport has it."],
    [INTEREST({ last_name: "" }), 400, "First AND last name, please… the way the passport has it."],
    [INTEREST({ first_name: "R2", last_name: "D2" }), 400, "First AND last name, please… the way the passport has it."],
    [INTEREST({ email: "nope", phone: "" }), 400, "Please check your email address or phone number."],
    [INTEREST({ email: "", phone: "" }), 400, "Please check your email address or phone number."],
  ];
  for (const [body, status, error] of cases) {
    const r = await interest(body);
    assert.equal(r.status, status);
    assert.equal(r.json["error"], error);
    assert.ok(!("detailsUrl" in r.json) && !("callUrl" in r.json));
  }
  const bot = await interest(INTEREST({ website: "http://spam.example" }));
  assert.deepEqual(bot.json, { success: true }, "the bot trap answers as before, with no link");
  assert.equal((await call("POST", `/group-page/NOT-A-CODE/interest`, { body: INTEREST() })).status, 404);
  assert.equal(tables["group_interests"]!.length, 0);
});

// ── The dashboard: add the reply's travelers to a cabin, and the two buttons on Mark's list ──

const toFile = (iid: string, body: unknown, token = true) => call("POST", `/groups/${GROUP_ID}/interests/${iid}/to-file`, { body, token });

test("the dashboard route is Mark's alone", async () => {
  Object.assign(replyRow(), GOOD);
  assert.equal((await toFile(REPLY_ID, { cabin_id: CABIN_ID }, false)).status, 401);
  assert.equal(tables["group_travelers"]!.length, 0);
});

test("the typed travelers become travelers on the chosen cabin: last-space split, the first is the lead and carries the contact and the home address; the cabin's status is untouched", async () => {
  Object.assign(replyRow(), { lang: "es", address: ADDRESS, travelers: [{ legal_name: "Mary Ann Smith", dob: "1965-04-12" }, { legal_name: "Cher Bono", dob: "1980-11-02" }] });
  const r = await toFile(REPLY_ID, { cabin_id: CABIN_ID });
  assert.equal(r.status, 200);
  assert.equal(r.json["count"], 2);
  const [a, b] = tables["group_travelers"]!;
  assert.deepEqual([a!["group_id"], a!["cabin_id"], a!["first_name"], a!["last_name"], a!["dob"], a!["is_lead"], a!["email"], a!["phone"], a!["lang"]], [GROUP_ID, CABIN_ID, "Mary Ann", "Smith", "1965-04-12", true, "mmillham1@gmail.com", null, "es"]);
  assert.deepEqual(a!["form_data"], { address: "123 Main St", city_state_zip: "Raleigh, NC 27601" }, "the home address goes where the paperwork pre-fills from, in its two parts (Mark 2026-10-30)");
  assert.deepEqual([b!["first_name"], b!["last_name"], b!["dob"], b!["is_lead"], b!["cabin_id"], "email" in b!, "form_data" in b!], ["Cher", "Bono", "1980-11-02", false, CABIN_ID, false, false]);
  assert.equal(replyRow()["traveler_id"], a!["id"], "the reply remembers it was added");
  assert.equal(writes("group_cabins").length, 0, "the cabin was not touched: Mark books with the cruise line himself");
  // it goes in once
  const again = await toFile(REPLY_ID, { cabin_id: CABIN_ID });
  assert.equal(again.status, 409);
  assert.equal(tables["group_travelers"]!.length, 2);
});

test("a reply with no address on it (a road that did not ask for one) still goes in, with no address line", async () => {
  Object.assign(replyRow(), { travelers: GOOD.travelers, address: null });
  assert.equal((await toFile(REPLY_ID, { cabin_id: CABIN_ID })).status, 200);
  assert.equal("form_data" in tables["group_travelers"]![0]!, false);
});

test("a cabin that already has its lead keeps it: the new first traveler is not a second lead", async () => {
  tables["group_travelers"]!.push({ id: "t-0", group_id: GROUP_ID, cabin_id: CABIN_ID, is_lead: true, first_name: "Existing" });
  Object.assign(replyRow(), GOOD);
  assert.equal((await toFile(REPLY_ID, { cabin_id: CABIN_ID })).status, 200);
  assert.deepEqual(tables["group_travelers"]!.slice(1).map((t) => t["is_lead"]), [false, false]);
});

test("refused: a reply with no travelers, no cabin chosen, a cabin that is not on this group, an unknown reply, a malformed id", async () => {
  const none = await toFile(REPLY_ID, { cabin_id: CABIN_ID });
  assert.equal(none.status, 400);
  assert.match(none.json["error"], /no travelers yet/);
  Object.assign(replyRow(), GOOD);
  assert.equal((await toFile(REPLY_ID, {})).status, 400);
  assert.equal((await toFile(REPLY_ID, { cabin_id: OTHER_CABIN })).status, 404);
  assert.equal((await toFile(REPLY_ID, { cabin_id: "55555555-5555-4555-8555-555555555555" })).status, 404);
  assert.equal((await toFile(REPLY_ID, { cabin_id: "not-a-uuid" })).status, 404);
  assert.equal((await toFile("66666666-6666-4666-8666-666666666666", { cabin_id: CABIN_ID })).status, 404);
  assert.equal((await toFile("not-a-uuid", { cabin_id: CABIN_ID })).status, 404);
  assert.equal(tables["group_travelers"]!.length, 0, "no refused request made a traveler");
});

test("the replies list carries what the table shows: choice, when, hold, the travelers, the address and the pick", async () => {
  Object.assign(replyRow(), { ...GOOD, choice: "call", call_when: "evening", hold_requested_at: "2026-10-23T18:00:00Z", pick: PICK });
  const r = await call("GET", `/groups/${GROUP_ID}/interests`, { token: true });
  assert.equal(r.status, 200);
  const row = r.json["interests"][0];
  assert.deepEqual([row["choice"], row["call_when"], row["hold_requested_at"], row["travelers"].length, row["address"]["city"], row["pick"]["category"]], ["call", "evening", "2026-10-23T18:00:00Z", 2, "Raleigh", "Balcony Bella"]);
  assert.ok(!("details_token_hash" in row) && !("ip_hash" in row), "the list never carries the link's hash");
  assert.equal((await call("GET", `/groups/${GROUP_ID}/interests`)).status, 401);
});

const mark = (how: string, iid = REPLY_ID, token = true) => call("POST", `/groups/${GROUP_ID}/interests/${iid}/mark/${how}`, { token });

test("'We talked' and 'Confirmed with MSC' (the buttons on Mark's list) move the reply along: contacted, then booked; never over a declined or spam reply; Mark's alone", async () => {
  assert.equal((await mark("talked", REPLY_ID, false)).status, 401);
  assert.equal(replyRow()["status"], "new");
  const talked = await mark("talked");
  assert.deepEqual([talked.status, talked.json["success"], talked.json["status"]], [200, true, "contacted"]);
  assert.equal(replyRow()["status"], "contacted");
  const confirmed = await mark("confirmed");
  assert.deepEqual([confirmed.status, confirmed.json["status"]], [200, "booked"]);
  assert.equal(replyRow()["status"], "booked");
  for (const status of ["declined", "spam"]) {
    replyRow()["status"] = status;
    const r = await mark("confirmed");
    assert.deepEqual([r.status, r.json["status"]], [200, status], "left as Mark set it");
    assert.equal(replyRow()["status"], status);
  }
  assert.equal((await mark("later")).status, 404, "only the two buttons exist");
  assert.equal((await mark("talked", "66666666-6666-4666-8666-666666666666")).status, 404);
  assert.equal((await mark("talked", "not-an-id")).status, 404);
});

// ── The quote step (Mark 2026-11-01): which cabin, FlexPay, drinks, insurance, getting there and back; then "Send my choices to Mark!" ──

const quoteStep = (answers: Row, token = LINK, body: Row = {}) => call("POST", `/group-details/${token}/quote`, { body: { answers, ...body } });
const agree = (token = LINK, body: Row = {}) => call("POST", `/group-details/${token}/request`, { body });
const ANSWERS = { cabin: "BEL", flexpay: true, drinks: true, insurance: "decline", travel: [], needs: { flight: true, hotel: false, transfer: false } };
/** The names are in: Part 4 is open. */
const namesIn = () => Object.assign(replyRow(), { ...GOOD, pick: PICK, choice: "finish", hold_requested_at: new Date().toISOString() });

test("the quote step opens only once the names are in: GET offers the file's choices then, and never a figure before", async () => {
  Object.assign(replyRow(), { ...GOOD, pick: PICK });
  let r = await call("GET", `/group-details/${LINK}`);
  assert.equal(r.json["quoteOptions"], null, "no fares before the names are in");
  assert.ok(!r.text.includes("536.79"));
  assert.equal((await quoteStep(ANSWERS)).status, 400);
  assert.equal((await quoteStep(ANSWERS)).json["error"], "Please finish the names, the address and the four questions first.");
  namesIn();
  r = await call("GET", `/group-details/${LINK}`);
  const o = r.json["quoteOptions"];
  assert.deepEqual(o.cabins, [
    { key: "BEL", category: "Balcony Bella", code: "BEL", available: 1, label: "Balcony Bella" },
    { key: "AUR", category: "Balcony Aurea", code: "AUR", available: 1, label: "Balcony Aurea" },
  ], "the categories the group holds, cheapest first, by name alone: no fare reaches the page (Mark 2026-11-09)");
  assert.ok(!/\$|536|686|perPerson|taxes|deposit/i.test(JSON.stringify(o)), "nothing priced in what the page is sent");
  assert.equal(o.drinks, "ask", "no drink package in the group's inclusions: the question is asked");
  assert.deepEqual(o.insurance.map((i: Row) => [i.key, i.label]), [
    ["quote", "Yes, quote me the cruise line's plan and Allianz"], ["own", "I have my own policy"], ["decline", "No insurance for us"],
  ], "no plan with a price on the file: the guest can only ask for the quote");
  assert.deepEqual([o.travel, o.needs], [[], ["flight", "hotel", "transfer"]], "no offer on the file: each kind is a yes/no for Mark to quote");
  assert.deepEqual([o.depositPerPersonText, o.finalPaymentText], [undefined, undefined], "Mark 2026-11-09: the deposit and the due date reach the guest in the booking confirmation, not on the quote page");
  assert.deepEqual([r.json["quote"], r.json["quoteRequestedAt"], r.json["paperwork"]], [null, null, null]);
});

test("the answers are checked against what was offered, in the design's words with the field", async () => {
  namesIn();
  for (const [answers, error, field] of [
    [{ ...ANSWERS, cabin: "YC1" }, "Pick a cabin, please.", "cabin"],
    [{ ...ANSWERS, flexpay: "yes" }, "Yes or no on FlexPay, please.", "flexpay"],
    [{ ...ANSWERS, drinks: null }, "Yes or no on the drink package, please.", "drinks"],
    [{ ...ANSWERS, insurance: "allianz-0" }, "Pick one of the insurance choices, please.", "insurance"],
    [{ ...ANSWERS, travel: ["not-a-row"] }, "One of those travel choices is not on this group.", "travel"],
    [{ ...ANSWERS, needs: { flight: true } }, "Yes or no on the hotel, please.", "need-hotel"],
  ] as Array<[Row, string, string]>) {
    const r = await quoteStep(answers);
    assert.equal(r.status, 400, JSON.stringify(answers));
    assert.deepEqual([r.json["error"], r.json["field"]], [error, field]);
  }
  assert.equal(replyRow()["quote"], undefined, "nothing is stored for a refused answer");
  Object.assign(replyRow(), { lang: "es" });
  assert.equal((await quoteStep({ ...ANSWERS, cabin: "" })).json["error"], "Elija una cabina, por favor.");
});

test("the quote is built from the file alone: the fares per traveler, what Mark still prices, FlexPay as a request, the deposit and the balance; it is kept on the reply", async () => {
  namesIn();
  const r = await quoteStep(ANSWERS);
  assert.deepEqual([r.status, r.json["success"]], [200, true]);
  const q = r.json["quote"];
  assert.deepEqual(q.lines.map((l: Row) => [l.key, l.label, l.detail, l.amountText, l.toQuote]), [
    ["cabin", "Balcony Bella · 2 travelers", "Mark $536.79 · Ceci $536.79 · taxes and port fees included", "$1,073.58", false],
    ["drinks", "Drink package", "Mark prices it for your party", null, true],
    ["insurance", "Travel insurance: none", null, null, false],
    ["need-flight", "Flights", "Mark quotes them for your party", null, true],
    ["flexpay", "FlexPay", "You pick the time of a brief video call with Mark to apply; it sets its own payment schedule and changes nothing on this quote", null, false],
  ]);
  assert.deepEqual([q.total, q.totalText, q.toQuote], [1073.58, "$1,073.58", ["Drink package", "Flights"]]);
  assert.deepEqual([q.deposit, q.depositText, q.depositPerPersonText, q.balance, q.balanceText, q.finalPaymentText], [100, "$100", "$50", 973.58, "$973.58", "January 15, 2027"]);
  assert.deepEqual([q.category, q.cabinKey, q.party, q.flexpay, q.version], ["Balcony Bella", "BEL", 2, true, 1]);
  assert.match(q.note, /Mark confirms each one with you before anything is charged\. Pricing subject to change until finalized\./);
  assert.deepEqual(replyRow()["quote"]["answers"], ANSWERS, "the answers and the figures shown are kept on the reply");
  assert.equal((await call("GET", `/group-details/${LINK}`)).json["quote"]["totalText"], "$1,073.58", "the page can fill itself again");
  // a changed answer replaces the quote; the Aurea fare comes from its own cabin row
  const es = await quoteStep({ ...ANSWERS, cabin: "AUR", flexpay: false, drinks: false, needs: { flight: false, hotel: false, transfer: false } }, LINK, { lang: "es" });
  assert.deepEqual(es.json["quote"].lines.map((l: Row) => [l.label, l.amountText]), [["Balcony Aurea · 2 viajeros", "$1,373.58"], ["Seguro de viaje: ninguno", null]]);
  assert.deepEqual([es.json["quote"].toQuote, es.json["quote"].balanceText], [[], "$1,273.58"]);
  assert.equal(writes("actions").length + mails.length, 0, "answering tells Mark nothing and sends no email: only the agreement does");
});

test("'Send my choices to Mark!' (Mark 2026-11-05): the first press wins; the travelers go on a free cabin of the category with the address on the lead; the paperwork link is HELD until Mark presses Booked; Mark's item becomes 'Re-quote and book'; the reply is marked", async () => {
  namesIn();
  actionsAccept = true;
  pendingItem();
  assert.equal((await agree()).status, 400, "no answers yet: nothing to agree to");
  await quoteStep(ANSWERS);
  const [a, b] = await Promise.all([agree(), agree()]);
  const first = [a, b].find((x) => !x.json["already"])!, second = [a, b].find((x) => x.json["already"])!;
  assert.deepEqual([first.status, first.json["success"], first.json["paperwork"]], [200, true, "booking"]);
  assert.deepEqual([second.status, second.json["success"]], [200, true], "a double tap is told yes and changes nothing");
  assert.ok(replyRow()["quote_requested_at"]);
  // the travelers, on the first free Balcony Bella cabin
  const made = tables["group_travelers"]!;
  assert.equal(made.length, 2, "two travelers, once");
  assert.deepEqual(made.map((t) => [t["first_name"], t["last_name"], t["dob"], t["cabin_id"], t["is_lead"], t["lang"]]), [["Mark", "Millham", "1965-04-12", CABIN_ID, true, "en"], ["Ceci", "Millham", "1980-11-02", CABIN_ID, false, "en"]]);
  assert.deepEqual([made[0]!["email"], made[0]!["phone"], made[0]!["form_data"]], ["mmillham1@gmail.com", null, { address: "123 Main St", city_state_zip: "Raleigh, NC 27601", trip: { chosen: [], needs: { flight: true, hotel: false, transfer: false } }, insurance: { choice: "decline", plan: null } }], "the home address goes on the lead, in the two parts the paperwork pre-fills from; the insurance answer on the quote goes with it, so the paperwork opens with it chosen (Mark 2026-11-06)");
  assert.equal("email" in made[1]!, false);
  assert.deepEqual(made[1]!["form_data"], { insurance: { choice: "decline", plan: null } }, "form_data is NOT NULL in the table: the second traveler names it too (22:35Z 11/02: the insert failed and no one was filed); the insurance answer is on every traveler's file");
  assert.ok(!made[0]!["form_token_hash"] && !made[0]!["form_sent_at"], "no paperwork link exists yet: Mark books the cabin and validates the travel first (Mark 2026-11-03)");
  assert.deepEqual([replyRow()["traveler_id"], replyRow()["status"], replyRow()["quote"]["paperwork"], replyRow()["quote"]["cabin_id"]], [made[0]!["id"], "contacted", "booking", CABIN_ID]);
  assert.equal(writes("group_cabins").length, 0, "the cabin row is not touched: Mark books with the cruise line himself");
  assert.equal(mails.length, 0, "no email goes to the guest when the choices are sent");
  assert.equal(writes("group_messages").length, 0);
  // Mark's item
  await wait(() => writes("actions").some((w) => w.method === "POST"));
  const item = writes("actions").find((w) => w.method === "POST")!.body;
  assert.equal(item.source_ref, `group-quote-${REPLY_ID}`);
  assert.equal(item.title, "Re-quote and book · Mark Millham · Balcony Bella · party of 2");
  assert.equal(item.body, "Friends and Family 2027 · mmillham1@gmail.com · Balcony Bella · FlexPay yes · drinks yes · insurance: none · flight (quote) · total $1,073.58 + 2 to price. Travelers are on the file (a Balcony Bella cabin on the file). The price the guest saw is the starting price: nothing is agreed and the paperwork link is NOT sent yet. Do this: (1) re-quote these choices in the cruise line's system; (2) upload that quote in the group file: it fills the booking confirmation; (3) validate Flights and enter the suppliers' confirmations; (4) check what the paperwork will say and send it. The guest signs it and it comes back to you; then confirm the booking with the cruise line and the vendors.");
  assert.deepEqual(item.buttons, [
    { label: "Upload the cruise line's quote", href: `/groups/${GROUP_ID}/booking/${REPLY_ID}` },
    { label: "Send the paperwork (needs the confirmation)", method: "POST", path: `/api/groups/${GROUP_ID}/interests/${REPLY_ID}/booked` },
  ]);
  await wait(() => tables["actions"]![0]!["status"] === "done");
  // the page afterwards: agreed, where the paperwork went, and nothing changes any more
  const g = await call("GET", `/group-details/${LINK}`);
  assert.deepEqual([!!g.json["quoteRequestedAt"], g.json["paperwork"], g.json["quote"]["category"]], [true, "booking", "Balcony Bella"]);
  assert.ok(!g.text.includes(CABIN_ID) && !("cabin_id" in g.json["quote"]), "the guest never gets the cabin row they were filed on");
  const changed = await quoteStep({ ...ANSWERS, flexpay: false });
  assert.deepEqual([changed.status, changed.json["error"]], [409, "Your choices are with Mark and your paperwork follows by email. To change anything, call or text Mark at 919-346-6127."]);
  assert.equal(replyRow()["quote"]["answers"]["flexpay"], true, "the agreed answers stay");
});

test("Booking confirmation (Mark 2026-11-04): Mark enters the suppliers' confirmations; the send is refused until every travel line is in (Mark 2026-11-07: the booking number and the cabin number are not needed first); then the paperwork goes to the guest once and the item closes", async () => {
  namesIn();
  actionsAccept = true;
  pendingItem();
  await quoteStep(ANSWERS);
  assert.equal((await agree()).json["paperwork"], "booking");
  const path = `/groups/${GROUP_ID}/interests/${REPLY_ID}/booked`, booking = `/groups/${GROUP_ID}/interests/${REPLY_ID}/booking`;
  assert.equal((await call("POST", path)).status, 401, "Mark's token only");
  assert.equal((await call("GET", booking)).status, 401, "Mark's token only");
  // Mark 2026-11-11 ("i cannot see currently what the status is and what the next step is"): every person of the group with a level, a status and a next step
  const pipeline = `/groups/${GROUP_ID}/pipeline`;
  assert.equal((await call("GET", pipeline)).status, 401, "Mark's token only");
  assert.equal((await call("GET", `/groups/not-a-group/pipeline`, { token: true })).status, 404);
  const waiting = ((await call("GET", pipeline, { token: true })).json["people"] as Row[]).find((x) => x["id"] === REPLY_ID)!;
  assert.deepEqual([waiting["level"], waiting["key"], waiting["on"], waiting["has_booking"]], ["quote", "choices-in", "mark", true], "choices in: a quote, and the re-quote is Mark's move");
  assert.ok(waiting["name"] && !("email" in waiting) && !("phone" in waiting) && !("quote" in waiting), "a name, a status and a next step: no address, no phone, no stored quote");
  const view = await call("GET", booking, { token: true });
  assert.deepEqual([view.status, view.json["ready"], view.json["guest"]["name"]], [200, false, "Mark Millham"]);
  assert.deepEqual(view.json["missing"], ["The flight the guest asked you to quote: add it below"]);
  const early = await call("POST", path, { token: true });
  assert.equal(early.status, 409, "nothing entered yet");
  assert.match(String(early.json["error"]), /flight/);
  assert.equal(mails.length, 0);
  // the cabin's numbers alone are not enough: the flight the guest asked for has to be on the file with its confirmation
  const cabinOnly = await call("PUT", booking, { token: true, body: { cabin: { booking_number: "MSC-778899", cabin_num: "12345", deck: "12" } } });
  assert.deepEqual([cabinOnly.status, cabinOnly.json["ready"]], [200, false]);
  assert.equal(tables["group_cabins"]!.find((c) => c["id"] === CABIN_ID)!["status"], "booked", "booking number and cabin number make the cabin booked");
  assert.equal((await call("POST", path, { token: true })).status, 409);
  assert.equal((await call("PUT", booking, { token: true, body: { trip: [{ kind: "boat" }] } })).status, 400, "only flights, hotels and transfers");
  assert.equal((await call("PUT", booking, { token: true, body: { cabin: { price_total: "lots" } } })).status, 400);
  const full = await call("PUT", booking, { token: true, body: { trip: [{ kind: "flight", direction: "pre", provider: "Delta", from_place: "RDU", to_place: "MIA", confirmation: "ABC123" }] } });
  assert.deepEqual([full.status, full.json["ready"], full.json["missing"]], [200, true, []]);
  assert.ok(full.json["fills"].some((f: Record<string, string>) => f.label === "Cabin number" && f.value === "12345"), "the review shows what the paperwork will say");
  assert.equal(tables["group_travelers"]![0]!["form_data"]["address"], "123 Main St", "the trip is merged into the lead's file; the address stays");
  // Mark 2026-11-09: every price has a place: the cruise line's extras (a drink package) with the cabin make the total cruise price, each
  // travel line carries what it was booked for, and the two make the trip total
  const flight = { kind: "flight", direction: "pre", provider: "Delta", from_place: "RDU", to_place: "MIA", confirmation: "ABC123" };
  assert.equal((await call("PUT", booking, { token: true, body: { trip: [{ ...flight, price: "lots" }] } })).status, 400, "a travel price must be an amount");
  assert.equal((await call("PUT", booking, { token: true, body: { extras: [{ name: "", total: 80 }] } })).status, 400, "an extra needs a name");
  assert.equal((await call("PUT", booking, { token: true, body: { extras: [{ name: "Premium Extra drinks", total: "lots" }] } })).status, 400, "an extra's price must be an amount");
  assert.equal((await call("PUT", booking, { token: true, body: { extras: "drinks" } })).status, 400);
  const priced = await call("PUT", booking, { token: true, body: { cabin: { price_total: "1153.58" }, extras: [{ name: "Premium Extra drinks", total: "80" }], trip: [{ ...flight, price: "272.40" }] } });
  assert.deepEqual([priced.status, priced.json["ready"]], [200, true]);
  assert.deepEqual(priced.json["extras"], [{ name: "Premium Extra drinks", total: 80 }]);
  assert.deepEqual(priced.json["totals"], { cabin: 1073.58, extras: 80, cruise: 1153.58, travel: 272.4, trip: 1425.98 }, "cabin + extras = the total cruise price; + travel = the trip");
  // Mark 2026-11-09: a PACKAGE (air and hotel sold as one) has its own fields: the air (carrier, flight numbers, class), the hotel (beds, breakfast)
  // and ONE quoted price; the line is written from them, so the booking confirmation and the agreement print what he entered
  const pack = await call("PUT", booking, { token: true, body: { trip: [{ kind: "package", direction: "pre", provider: "Delta", from_place: "RDU", to_place: "MCO", starts_at: "2027-05-08", ends_at: "2027-05-16", confirmation: "PKG77", price: "910.00",
    pkg: { flights: "DL 1234", return_flights: "DL 5678", return_from: "MCO", return_to: "RDU", depart_time: "08:15", arrive_time: "10:05", return_depart_time: "17:30", return_arrive_time: "25:99", air_class: "Main Cabin", hotel: "Hyatt Regency", hotel_city: "Orlando", check_in: "2027-05-08", check_out: "2027-05-09", beds: "2", breakfast: true, junk: "x" } }] } });
  assert.equal(pack.status, 200);
  const packLine = (pack.json["trip"] as Array<Record<string, any>>)[0]!;
  assert.equal(packLine["label"], "Before the cruise: package, air (Delta, Main Cabin, out: flight DL 1234 RDU to MCO 2027-05-08 departs 08:15 arrives 10:05, back: flight DL 5678 MCO to RDU 2027-05-16 departs 17:30) and hotel (Hyatt Regency, Orlando, 2027-05-08 to 2027-05-09, 2 beds, breakfast included)");
  assert.deepEqual(packLine["pkg"], { flights: "DL 1234", return_flights: "DL 5678", return_from: "MCO", return_to: "RDU", depart_time: "08:15", arrive_time: "10:05", return_depart_time: "17:30", return_arrive_time: null, air_class: "Main Cabin", hotel: "Hyatt Regency", hotel_city: "Orlando", check_in: "2027-05-08", check_out: "2027-05-09", beds: "2", breakfast: true });
  assert.equal(packLine["price"], 910);
  assert.equal((pack.json["totals"] as Record<string, number>)["travel"], 910);
  // put the flight back for the lines below
  assert.equal((await call("PUT", booking, { token: true, body: { trip: [{ ...flight, price: "272.40" }] } })).status, 200);
  assert.equal(priced.json["trip"][0]["price"], 272.4);
  const said = (label: string) => (priced.json["fills"] as Array<Record<string, string>>).find((f) => f["label"] === label)?.["value"];
  assert.deepEqual([said("Cruise extra: Premium Extra drinks"), said("Total cruise price (cabin and cruise extras)"), said("Trip total (cruise and travel)")], ["$80.00", "$1,153.58", "$1,425.98"]);
  assert.ok(String(said("Before the cruise: flight") ?? said("Flight") ?? JSON.stringify(priced.json["fills"])).includes("$272.40"), "the travel line shows its booked price");
  assert.deepEqual(tables["group_travelers"]![0]!["form_data"]["trip"]["extras"], [{ name: "Premium Extra drinks", total: 80 }], "the extras sit on the lead's file beside the travel");
  assert.equal(tables["group_travelers"]![0]!["form_data"]["trip"]["chosen"][0]["confirmation"], "ABC123", "saving the extras keeps the travel just saved");
  // Mark 2026-11-09: the guest approves the price BEFORE the paperwork goes out. Mark emails the price ("Book It" / "I need changes"); a change request
  // comes back to his list in the guest's own words; sending the price again clears it; "Book It" opens the way for the paperwork.
  const unapproved = await call("POST", path, { token: true });
  assert.equal(unapproved.status, 409);
  assert.match(String(unapproved.json["error"]), /has not approved the price/);
  assert.equal(mails.length, 0);
  const priceMail = `/groups/${GROUP_ID}/interests/${REPLY_ID}/price-email`;
  assert.equal((await call("POST", priceMail)).status, 401, "Mark's token only");
  assert.match(String((await call("POST", priceMail, { token: true })).json["error"]), /link key is not set/, "no link key on the box, no link to send");
  process.env["GROUP_PII_KEY"] = "ab".repeat(32);
  try {
  const firstPrice = await call("POST", priceMail, { token: true });
  assert.equal(firstPrice.status, 200, JSON.stringify(firstPrice.json));
  assert.deepEqual([firstPrice.status, firstPrice.json["price"]["sent"], firstPrice.json["price"]["approved_at"]], [200, "sent", null]);
  assert.equal(mails.length, 1);
  assert.equal(mails[0]!["subject"], "Your quote from Mark… Friends and Family 2027");
  const priceHtml = String(mails[0]!["html"]);
  // Mark 2026-11-12: the email says the quote is ready and links to the guest's private page; the figures and the answers are on the page
  for (const piece of ["your quote is ready on your private page", ">See my quote</a>"]) assert.ok(priceHtml.includes(piece), `the quote email says ${piece}`);
  assert.ok(!priceHtml.includes("$1,153.58") && !priceHtml.includes(">Book It</a>"), "no figure and no Book It button in the email");
  assert.ok(/cornerstone-white\.png/.test(priceHtml) && priceHtml.includes("Seller of Travel: CA #2158353-50"), "Mark 2026-11-10: the quote carries the Cornerstone logo and the Seller of Travel numbers");
  const link = /\/price\.html\?r=([0-9a-f-]{36})&amp;k=([A-Za-z0-9_-]{43})"/.exec(priceHtml);
  assert.ok(link, "the button opens the guest's own private quote page");
  const pricePage = `/price-confirm/${link![1]}/${link![2]}`;
  assert.equal((await call("GET", `/price-confirm/${link![1]}/${"A".repeat(43)}`)).status, 404, "a wrong key is not found");
  const shown = await call("GET", pricePage);
  assert.deepEqual([shown.status, shown.json["state"], shown.json["firstName"]], [200, "open", "Mark"]);
  assert.deepEqual([shown.json["doc"]["cruiseTotal"], shown.json["doc"]["tripTotal"], shown.json["doc"]["matrix"]], [{ label: "Cruise total", value: "$1,153.58" }, { label: "Trip total (cruise and travel)", value: "$1,425.98" }, null]);
  assert.deepEqual(shown.json["doc"]["cruise"].map((l: Row) => l["value"]), ["$1,073.58", "$80.00"], "with no per-guest quote on file: the cabin and each cruise extra");
  assert.equal((await call("POST", pricePage, { body: { action: "changes", text: " " } })).status, 400, "a change request says what to change");
  const asked = await call("POST", pricePage, { body: { action: "changes", text: "Can we look at an ocean view instead of the balcony?" } });
  assert.deepEqual([asked.status, asked.json["state"]], [200, "changes"]);
  const afterAsk = await call("GET", booking, { token: true });
  assert.deepEqual([afterAsk.json["price"]["changes_open"], afterAsk.json["price"]["changes"][0]["text"], afterAsk.json["price"]["approved_at"]], [true, "Can we look at an ocean view instead of the balcony?", null]);
  assert.equal((await call("POST", path, { token: true })).status, 409, "a change request is not an approval");
  // Mark re-prices and sends it again: the request is closed, the price is open again, and the guest books it
  const secondPrice = await call("POST", priceMail, { token: true });
  assert.deepEqual([secondPrice.json["price"]["changes_open"], secondPrice.json["price"]["approved_at"], mails.length], [false, null, 2]);
  // Mark 2026-11-11: "the quote email didn't pick up the transfers to/from hotel/cruise" + "the quote should not show zero lines". A travel line with
  // no price yet stops the quote and is NAMED (never dropped silently); a line priced at 0 is left off the quote; a priced line is on it.
  const transfer = { kind: "transfer", direction: "pre", provider: "Limopedia", from_place: "Hotel", to_place: "the cruise port", starts_at: "2027-05-09", confirmation: "6654321", label: "Hotel to the cruise port" };
  assert.equal((await call("PUT", booking, { token: true, body: { trip: [{ ...flight, price: "272.40" }, { ...transfer, price: null }] } })).status, 200);
  for (const stopped of [await call("GET", `/groups/${GROUP_ID}/interests/${REPLY_ID}/price-preview`, { token: true }), await call("POST", priceMail, { token: true })]) {
    assert.equal(stopped.status, 409);
    assert.match(String(stopped.json["error"]), /These travel lines have no quoted price.*Hotel to the cruise port/, "the line with no price is named");
  }
  assert.equal(mails.length, 2, "nothing went out");
  assert.equal((await call("PUT", booking, { token: true, body: { trip: [{ ...flight, price: "272.40" }, { ...transfer, price: "0" }] } })).status, 200);
  const zeroDoc = (await call("GET", pricePage)).json["doc"];
  assert.deepEqual(zeroDoc["travel"].map((t: Row) => t["value"]), ["$272.40"], "a line priced at 0 is not on the quote");
  assert.equal((await call("PUT", booking, { token: true, body: { trip: [{ ...flight, price: "272.40" }, { ...transfer, price: "45" }] } })).status, 200);
  const paidDoc = (await call("GET", pricePage)).json["doc"];
  assert.deepEqual(paidDoc["travel"].map((t: Row) => [t["title"], t["value"]]), [[paidDoc["travel"][0]["title"], "$272.40"], ["Hotel to the cruise port", "$45.00"]], "a priced transfer is on the quote");
  assert.equal(paidDoc["tripTotal"]["value"], "$1,470.98");
  // Mark 2026-11-12 ("the quoted price in this pane is for one person, not the booking"): a line priced per person is kept as quoted and counted
  // once for everyone on the booking, in the totals, on the quote and in what the paperwork prints.
  const perPerson = await call("PUT", booking, { token: true, body: { trip: [{ ...flight, price: "272.40" }, { ...transfer, price: "45", per: "person" }] } });
  assert.equal(perPerson.status, 200);
  const line = (perPerson.json["trip"] as Row[])[1]!;
  assert.deepEqual([line["per"], line["unit_price"], line["price"]], ["person", 45, 90], "$45 a person, two travelers: $90 for the booking");
  assert.equal(perPerson.json["totals"]["travel"], 362.4);
  assert.equal(tables["group_travelers"]![0]!["form_data"]["trip"]["chosen"][1]["price"], 90, "the stored line price is the booking's, so the paperwork prints the booking's figure");
  const perDoc = (await call("GET", pricePage)).json["doc"];
  assert.deepEqual([perDoc["travel"][1]["value"], perDoc["travel"][1]["details"].at(-1)], ["$90.00", "$45.00 per person × 2 travelers"], "the quote shows the booking's amount and how it adds up");
  assert.equal(perDoc["tripTotal"]["value"], "$1,515.98");
  // Mark 2026-11-12 ("I need information at my fingertips"): the booking carries the review of the customer in one block
  const review = perPerson.json["review"] as Row;
  assert.deepEqual((review["travelers"] as Row[]).map((t) => [t["name"], t["lead"]]).slice(0, 1), [[(review["travelers"] as Row[])[0]!["name"], true]], "the lead is first");
  assert.equal((review["travelers"] as Row[]).length, 2, "everyone on the booking");
  assert.ok(Array.isArray(review["chose"]) && (review["chose"] as Row[]).length > 0 && Array.isArray(review["happened"]) && (review["happened"] as Row[]).some((h) => h["label"] === "Sent their choices"));
  // Mark 2026-11-14: each thing the guest chose says whether it has a price or waits for Mark's; the cabin answers and our pick ride along
  assert.ok((review["chose"] as Row[]).every((c) => typeof c["toPrice"] === "boolean" && "amount" in c), "each choice says priced or to price");
  assert.ok(Array.isArray(review["asked"]) && "pick" in review, "the four cabin answers and our pick are on the review");
  assert.ok(!JSON.stringify(review).includes("passport"), "no passport data in the review");
  // Mark 2026-11-12 ("we need to build it into a PDF for download"): the same quote as a PDF, for Mark and behind the guest's own link
  const pdfMark = await call("GET", `/groups/${GROUP_ID}/interests/${REPLY_ID}/quote-pdf`, { token: true });
  assert.equal(pdfMark.status, 200);
  assert.match(String(pdfMark.headers.get("content-type")), /application\/pdf/);
  assert.ok(pdfMark.text.startsWith("%PDF-") && pdfMark.text.length > 1500, "a real PDF");
  assert.match(String(pdfMark.headers.get("content-disposition")), /attachment; filename="quote-[a-z-]+\.pdf"/);
  assert.equal((await call("GET", `/groups/${GROUP_ID}/interests/${REPLY_ID}/quote-pdf`)).status, 401, "Mark's token only");
  const pdfLink = String((await call("GET", pricePage)).json["pdf"]);
  assert.match(pdfLink, /^\/api\/price-confirm\/.+\/quote\.pdf$/);
  const pdfGuest = await call("GET", pdfLink.replace(/^\/api/, ""));
  assert.ok(pdfGuest.status === 200 && pdfGuest.text.startsWith("%PDF-"), "the guest's own link downloads it");
  assert.equal((await call("GET", `/price-confirm/${REPLY_ID}/${"A".repeat(43)}/quote.pdf`)).status, 404, "a wrong link gets nothing");
  assert.equal((await call("PUT", booking, { token: true, body: { trip: [{ ...flight, price: "272.40" }] } })).status, 200);
  // Mark 2026-11-10 ("create an insurance section on the quote… add Allianz too"): the plans Mark priced for THIS booking, each per person, sit on the
  // quote; the guest picks one (or their own policy, or none) with "Book It"; the pick goes to Mark's list and onto the cabin's paperwork files.
  assert.equal((await call("GET", pricePage)).json["doc"]["protection"], null, "no plan priced: no travel protection on the quote, and Book It asks nothing more");
  for (const bad of ["x", [{ name: "", per_person: "10" }], [{ name: "OneTrip Prime", per_person: "abc" }], [{ name: "OneTrip Prime", per_person: "0" }]]) assert.equal((await call("PUT", booking, { token: true, body: { protection: bad } })).status, 400, JSON.stringify(bad));
  const planned = await call("PUT", booking, { token: true, body: { protection: [{ name: "MSC Cruise Protection", per_person: "99", line: true }, { name: "OneTrip Prime (Allianz)", per_person: "129.50", line: false }] } });
  assert.deepEqual(planned.json["protection"], [{ name: "MSC Cruise Protection", per_person: 99, total: null, line: true }, { name: "OneTrip Prime (Allianz)", per_person: 129.5, total: null, line: false }]);
  assert.equal(tables["group_travelers"]![0]!["form_data"]["trip"]["chosen"][0]["confirmation"], "ABC123", "saving the plans keeps the travel");
  // Mark 2026-11-10: the booking card shows the sailing's quotes from the group file, for him to pick which ones go on this guest's quote
  assert.ok(Array.isArray(planned.json["protectionOnFile"]), "the quotes on the group file come with the booking");
  for (const q of planned.json["protectionOnFile"] as Row[]) assert.ok(typeof q["name"] === "string" && typeof q["per_person"] === "number" && q["per_person"] > 0 && typeof q["line"] === "boolean");
  // Mark 2026-11-10: "once I complete adding the travel costs (cruise, air, hotel, transfers) the agent goes out to Allianz and enters the information
  // to get the quotes." The card asks; the agent is sent with the WHOLE trip cost, the home state, each traveler's age and the trip's dates; the plans
  // come back with ONE price for the party, and one of them can go on the quote as that total (never divided per person).
  const allianzPath = `/groups/${GROUP_ID}/interests/${REPLY_ID}/protection-quote`;
  assert.equal((await call("POST", allianzPath)).status, 401, "Mark's token only");
  const { setAllianzFetchForTests } = await import("./group-details");
  const sentToAllianz: Row[] = [];
  // Mark 2026-11-14: Allianz is asked from his Mac. The request waits; the Mac reads it, and its answer lands on the booking.
  const macList = "/allianz/requests", leadId = String(tables["group_travelers"]![0]!["id"]);
  assert.equal((await call("GET", macList)).status, 401, "Mark's token only");
  delete process.env["ALLIANZ_RUNS_ON"];
  const queued = await call("POST", allianzPath, { token: true });
  assert.deepEqual([queued.status, queued.json["status"], queued.json["on"]], [202, "pending", "mac"], "the box does not ask Allianz itself");
  const waiting = (await call("GET", macList, { token: true })).json["requests"] as Row[];
  assert.deepEqual([waiting.length, waiting[0]!["id"], waiting[0]!["input"]["total_trip_cost"]], [1, leadId, 1425.98], "the Mac is handed the trip to quote");
  const answer = `/allianz/requests/${leadId}/result`;
  assert.equal((await call("POST", answer, { token: true, body: { requested_at: "another time", status: "ready", plans: [{ name: "Classic Plan", total: 265 }] } })).status, 409, "an answer to an older request is refused");
  assert.equal((await call("POST", answer, { token: true, body: { requested_at: waiting[0]!["requested_at"], status: "ready", plans: [] } })).status, 400, "no plans, no answer");
  const landed = await call("POST", answer, { token: true, body: { requested_at: waiting[0]!["requested_at"], status: "ready", plans: [{ name: "Classic Plan", total: 265 }, { name: "Basic Plan", total: 189 }] } });
  assert.deepEqual([landed.status, landed.json["plans"]], [200, 2]);
  const fromMac = (await call("GET", booking, { token: true })).json["allianz"];
  assert.deepEqual([fromMac["on"], fromMac["status"], fromMac["plans"].length], ["mac", "ready", 2], "the Mac's answer shows on the booking");
  assert.equal(((await call("GET", macList, { token: true })).json["requests"] as Row[]).length, 0, "an answered request is not handed out again");
  const lead0 = tables["group_travelers"]![0]!; delete lead0["form_data"]["trip"]["allianz"];
  process.env["ALLIANZ_RUNS_ON"] = "box";   // the rest of this test covers the old way: this process asks
  setAllianzFetchForTests(async (input) => { sentToAllianz.push(input as unknown as Row); return { status: "ready", plans: [{ name: "Classic Plan", total: 265 }, { name: "Basic Plan", total: 189 }] }; });
  try {
    const askedA = await call("POST", allianzPath, { token: true });
    assert.deepEqual([askedA.status, askedA.json["status"]], [202, "pending"], JSON.stringify(askedA.json));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentToAllianz.length, 1);
    assert.equal(sentToAllianz[0]!["total_trip_cost"], 1425.98, "the whole trip: the cruise and the travel together");
    assert.match(String(sentToAllianz[0]!["state"]), /^[A-Z]{2}$/);
    assert.ok(Array.isArray(sentToAllianz[0]!["ages"]) && (sentToAllianz[0]!["ages"] as number[]).length === 2 && (sentToAllianz[0]!["ages"] as number[]).every((n) => n > 0 && n < 120), "an age for each traveler on the cabin");
    const got = (await call("GET", booking, { token: true })).json["allianz"];
    assert.deepEqual([got["status"], got["plans"], got["travelers"], got["trip_cost"]], ["ready", [{ name: "Classic Plan", total: 265 }, { name: "Basic Plan", total: 189 }], 2, 1425.98]);
    assert.equal((await call("POST", allianzPath, { token: true })).json["already"], true, "the same trip is not quoted twice");
    assert.equal(sentToAllianz.length, 1);
    setAllianzFetchForTests(async () => ({ status: "unavailable", reason: "the Allianz sign-in is not on this box yet" }));
    assert.equal((await call("POST", allianzPath, { token: true, body: { again: true } })).status, 202);
    await new Promise((r) => setTimeout(r, 20));
    const down = (await call("GET", booking, { token: true })).json["allianz"];
    assert.deepEqual([down["status"], down["reason"], down["plans"]], ["unavailable", "the Allianz sign-in is not on this box yet", []], "when Allianz cannot be quoted the card is told why, and no price is made up");
  } finally { setAllianzFetchForTests(null); delete process.env["ALLIANZ_RUNS_ON"]; }
  const asTotal = await call("PUT", booking, { token: true, body: { protection: [{ name: "Classic Plan (Allianz)", total: "265", line: false }] } });
  assert.deepEqual(asTotal.json["protection"], [{ name: "Classic Plan (Allianz)", per_person: null, total: 265, line: false }]);
  assert.deepEqual((await call("GET", pricePage)).json["doc"]["protection"]["plans"], [{ key: "p0", name: "Classic Plan (Allianz)", price: "$265.00 total for 2 travelers", note: null, withTotal: { label: "Trip total with Classic Plan (Allianz)", value: "$1,690.98" } }], "Allianz's one price for the party shows as that total");
  assert.equal((await call("PUT", booking, { token: true, body: { protection: [{ name: "MSC Cruise Protection", per_person: "99", line: true }, { name: "OneTrip Prime (Allianz)", per_person: "129.50", line: false }] } })).status, 200);
  const offer = (await call("GET", pricePage)).json["doc"]["protection"];
  assert.deepEqual([offer["head"], offer["own"], offer["none"]], ["Travel protection", "I have my own policy", "No insurance for us"]);
  const bare = (offer["plans"] as Row[]).map(({ covers: _c, about: _a, source: _s, ...rest }) => rest);
  assert.deepEqual(bare, [
    { key: "p0", name: "MSC Cruise Protection", price: "$99.00 per person", note: "the cruise line's own plan", withTotal: { label: "Trip total with MSC Cruise Protection", value: "$1,623.98" } },
    { key: "p1", name: "OneTrip Prime (Allianz)", price: "$129.50 per person", note: null, withTotal: { label: "Trip total with OneTrip Prime (Allianz)", value: "$1,684.98" } },
  ], "each plan with its price per person and the trip total with it for the party of two");
  // Mark 2026-11-13 ("you should be able to pull coverage off the sites as needed, then store them for future use"): nothing is kept yet, so no
  // plan shows coverages; the cruise line's plan document is pulled in the background, kept in the database, and shows from then on
  assert.ok(!("covers" in (offer["plans"] as Row[])[0]!) && !("covers" in (offer["plans"] as Row[])[1]!), "nothing kept yet: no coverages shown, never a guess");
  const lineState = /,\s*([A-Z]{2})\s+\d{5}/.exec(String(tables["group_travelers"]![0]!["form_data"]["city_state_zip"] ?? ""))?.[1] ?? "";
  assert.match(lineState, /^[A-Z]{2}$/, "the lead's state is on the file");
  const pulls: string[] = [];
  mod.setLinePullForTests(async (cruiseLine: string, state: string) => {
    pulls.push(`${cruiseLine}|${state}`);
    return { status: "ready", plan: { cruise_line: "MSC Cruises", plan_name: "MSC Cruises Travel Insurance", product_code: "GR452", state, about: "MSC's own plan.", source_en: `From MSC Cruises' policy document GR452 for ${state} residents.`, source_es: "Del documento GR452.", source_url: "https://example.test/cert",
      benefits: [{ name: "Trip Cancellation", coverage: "100% of Trip Cost", limits: [] }, { name: "Travel Delay", coverage: "$600.00", limits: [{ name: "Daily Limit", value: "$200.00" }, { name: "Per plan", value: "$6,000.00" }] }] } };
  });
  await call("GET", booking, { token: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(pulls, [`${tables["groups"]![0]!["cruise_line"]}|${lineState}`], "pulled once, for the group's cruise line and the lead's state");
  assert.deepEqual(tables["protection_plans"]!.map((r) => [r["provider"], r["cruise_line"], r["plan_name"], r["product_code"], r["state"]]), [["cruise-line", "MSC Cruises", "MSC Cruises Travel Insurance", "GR452", lineState]], "kept in the database");
  assert.deepEqual(tables["protection_plan_benefits"]!.map((r) => [r["position"], r["parent_position"], r["name"], r["value"]]), [[0, null, "Trip Cancellation", "100% of Trip Cost"], [1, null, "Travel Delay", "$600.00"], [2, 1, "Daily Limit", "$200.00"], [3, 1, "Per plan", "$6,000.00"]], "its benefit table, line by line, a limit under its benefit");
  const kept = ((await call("GET", pricePage)).json["doc"]["protection"]["plans"] as Row[]);
  assert.deepEqual(kept[0]!["covers"], [{ name: "Trip Cancellation", coverage: "100% of Trip Cost", limits: [] }, { name: "Travel Delay", coverage: "$600.00", limits: [{ name: "Daily Limit", value: "$200.00" }, { name: "Per plan", value: "$6,000.00" }] }], "the cruise line's own plan now shows what it covers, from the database");
  assert.match(String(kept[0]!["source"]), /GR452/);
  assert.ok(!("covers" in kept[1]!), "the Allianz plan in this test was never fetched with coverages: none are shown");
  await call("GET", booking, { token: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(pulls.length, 1, "kept: it is not pulled again");
  mod.setLinePullForTests(async () => ({ status: "unavailable", reason: "not in this test" }));
  const protMail = String((await call("GET", `/groups/${GROUP_ID}/interests/${REPLY_ID}/price-preview`, { token: true })).json["html"]);
  assert.ok(!protMail.includes("MSC Cruise Protection") && protMail.includes(">See my quote</a>"), "the plans are on the private page, not in the email");
  const noPick = await call("POST", pricePage, { body: { action: "book" } });
  assert.deepEqual([noPick.status, noPick.json["field"], noPick.json["error"]], [400, "protection", "Choose your travel protection first."], "Book It says what to do first");
  // Mark 2026-11-12: the guest chooses in the pop-up BEFORE Book It; the choice is kept (the page and the PDF show it) and approves nothing
  assert.equal((await call("POST", pricePage, { body: { action: "protect", protection: "p9" } })).status, 400, "a plan that is not on the quote is not a choice");
  const chose = await call("POST", pricePage, { body: { action: "protect", protection: "p0" } });
  assert.deepEqual([chose.status, chose.json["state"], chose.json["protection"]], [200, "open", "p0"]);
  const withChoice = (await call("GET", pricePage)).json;
  assert.deepEqual([withChoice["protection"], withChoice["state"]], ["p0", "open"], "the page shows the choice and the quote is still open");
  // Mark 2026-11-13 ("that is why the video resides in the db so you do not call youtube"): the insurance video is our own booking video file
  assert.equal(withChoice["video"], "https://www.stillafloatcruising.com/media/booking/booking-01-travel-insurance-pros-and-cons.mp4");
  assert.ok(!/youtu/i.test(JSON.stringify(withChoice)), "nothing on the quote page points at YouTube");
  assert.equal(mails.length, 2, "choosing protection emails nobody");
  const changed = await call("POST", pricePage, { body: { action: "protect", protection: "p1" } });
  assert.equal(changed.json["protection"], "p1", "the choice can be changed until Book It");
  const pdfChosen = await call("GET", `/groups/${GROUP_ID}/interests/${REPLY_ID}/quote-pdf`, { token: true });
  assert.ok(pdfChosen.status === 200 && pdfChosen.text.startsWith("%PDF-"), "the PDF prints with the choice on it");
  assert.equal((await call("POST", pricePage, { body: { action: "book", protection: "p9" } })).status, 400, "a plan that is not on the quote is not a pick");
  const booked = await call("POST", pricePage, { body: { action: "book", protection: "p1" } });
  assert.deepEqual([booked.status, booked.json["state"]], [200, "approved"]);
  assert.deepEqual((await call("GET", booking, { token: true })).json["price"]["protection"], { key: "p1", label: "OneTrip Prime (Allianz), $129.50 per person" });
  // Mark 2026-11-11: "a confirmation email needs to go to the client once they hit 'book it' telling them I have their decision and that the
  // paperwork will arrive within 24 hours." From Mark alone, with the Cornerstone logo and the Seller of Travel numbers; it names their protection pick.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mails.length, 3, "one email to the guest for their Book It");
  assert.deepEqual([mails[2]!["to"], mails[2]!["subject"]], ["mmillham1@gmail.com", "I have your decision… Friends and Family 2027"]);
  const decided = String(mails[2]!["html"]);
  for (const piece of ["I have your decision to book.", "Your paperwork will arrive by email within 24 hours.", "The travel protection that's the best fit: OneTrip Prime (Allianz), $129.50 per person.", "Seller of Travel: CA #2158353-50", "cornerstone-white.png"]) assert.ok(decided.includes(piece), `the Book It email says ${piece}`);
  assert.ok(!/Mark (and|&amp;|y) /.test(decided), "signed by Mark alone");
  assert.equal((await call("GET", pricePage)).json["protection"], "p1", "the page shows the pick afterwards");
  for (const t of tables["group_travelers"]!) assert.deepEqual([t["form_data"]["insurance"]["choice"], t["form_data"]["insurance"]["plan"]], ["quote", "OneTrip Prime (Allianz): $129.50 per person"], "the pick is on every traveler of the cabin, in the paperwork's own words");
  // Mark 2026-11-13: the decision is marked as made on the quote, with the plan's name and its amount for the whole booking, so the paperwork states it
  for (const t of tables["group_travelers"]!) assert.deepEqual([t["form_data"]["insurance"]["from_quote"], t["form_data"]["insurance"]["name"], t["form_data"]["insurance"]["amount"]], [true, "OneTrip Prime (Allianz)", 259], "$129.50 a person, two travelers: $259 for the booking");
  assert.equal((await call("POST", pricePage, { body: { action: "book" } })).json["already"], true, "tapped twice, approved once");
  assert.equal((await call("GET", booking, { token: true })).json["price"]["approved_how"], "guest");
  const saidYes = ((await call("GET", `/groups/${GROUP_ID}/pipeline`, { token: true })).json["people"] as Row[]).find((x) => x["id"] === REPLY_ID)!;
  assert.deepEqual([saidYes["level"], saidYes["key"], saidYes["status"], saidYes["on"]], ["booked", "book-it", "Said Book It", "mark"], "after Book It the person is on the Booked level and the next step is Mark's");
  assert.match(String(saidYes["next"]), /book it with the cruise line.*send the paperwork/i);
  assert.equal(saidYes["protection"], "OneTrip Prime (Allianz), $129.50 per person", "the protection they picked rides along");
  // Mark 2026-11-09 ("read the quote, not make assumptions"): when the quote prices each guest apart and those lines are on the file, the guest reads
  // THOSE lines, guest by guest, as printed: nothing summed across guests. They show only while they still add up to the saved total cruise price.
  const perGuest = [{ name: "PAT EXAMPLE", cruise: 400, packaging: 0, addons: 100, insurance: 0, taxes: 76.79, total: 576.79, items: ["Dining package", "Drink package"] }, { name: "ANA EXAMPLE", cruise: 400, packaging: 0, addons: 100, insurance: 0, taxes: 76.79, total: 576.79, items: ["Dining package", "Drink package"] }];
  assert.equal((await call("PUT", booking, { token: true, body: { guest_prices: "two" } })).status, 400);
  const withGuests = await call("PUT", booking, { token: true, body: { guest_prices: perGuest } });
  assert.deepEqual(withGuests.json["guestPrices"], perGuest);
  const preview = await call("GET", `/groups/${GROUP_ID}/interests/${REPLY_ID}/price-preview`, { token: true });
  assert.equal(preview.status, 200);
  // the guest-by-guest lines are on the guest's private page (the email only links to it, Mark 2026-11-12)
  const matrix = (await call("GET", pricePage)).json["doc"]["matrix"] as Row;
  assert.deepEqual(matrix["names"], ["Pat Example", "Ana Example"]);
  const printed = JSON.stringify(matrix);
  for (const piece of ["Cruise fare", "Add-ons", "Add-ons for each guest", "Dining package", "Drink package", "$100.00", "$76.79", "Total per guest", "$576.79"]) assert.ok(printed.includes(piece), `the per-guest quote says ${piece}`);
  assert.ok(!printed.includes("$200.00"), "the two guests' add-ons are never shown as one doubled figure");
  assert.equal(mails.length, 3, "a preview sends nothing");
  // Mark 2026-11-14: the hold date can be typed on the Cruise tab; a real day only, and empty goes back to the quote's own day
  assert.equal((await call("PUT", booking, { token: true, body: { option_until: "12/15" } })).status, 400, "not a date");
  const held = await call("PUT", booking, { token: true, body: { option_until: "2026-12-15" } });
  assert.deepEqual([held.status, held.json["sheet"]["optionUntil"]["day"]], [200, "2026-12-15"], "the typed hold date shows on the booking");
  assert.equal((await call("PUT", booking, { token: true, body: { option_until: "" } })).status, 200);
  const off = await call("PUT", booking, { token: true, body: { guest_prices: [{ ...perGuest[0], total: 500 }, perGuest[1]] } });
  assert.equal(off.status, 200);
  const plainDoc = (await call("GET", pricePage)).json["doc"] as Row;
  assert.ok(plainDoc["matrix"] === null && JSON.stringify(plainDoc["cruise"]).includes("Premium Extra drinks"), "guest lines that no longer add up to the saved total are not shown: the cabin and the extras are");
  mails.length = 0;
  // Mark 2026-11-14: sending is the advisor's signing; without the advisor's own name typed, nothing goes out
  const unsigned = await call("POST", path, { token: true });
  assert.deepEqual([unsigned.status, unsigned.json["code"]], [400, "advisor-sign"]);
  assert.equal((await call("POST", path, { token: true, body: { advisor_name: "Someone Else" } })).status, 400);
  const done = await call("POST", path, { token: true, body: { advisor_name: "mark  millham" } });
  assert.deepEqual([done.status, done.json["success"], done.json["paperwork"]], [200, true, "sent"]);
  assert.equal(mails.length, 1);
  assert.equal(mails[0]!["to"], "mmillham1@gmail.com");
  assert.equal(mails[0]!["subject"], "Your travel paperwork for Friends and Family 2027");
  assert.equal((await call("POST", pricePage, { body: { action: "changes", text: "one more change" } })).status, 409, "once the paperwork is out a change goes through Mark");
  assert.ok(tables["group_travelers"]![0]!["form_token_hash"], "the link exists now");
  assert.deepEqual([replyRow()["status"], replyRow()["quote"]["paperwork"]], ["booked", "sent"]);
  const again = await call("POST", path, { token: true });
  assert.equal(again.json["already"], true);
  assert.equal(mails.length, 1, "pressed twice, sent once");
  } finally {
    delete process.env["GROUP_PII_KEY"];
  }
});

test("Mark 2026-11-05: the cruise line's quote Mark uploaded fills the booking confirmation's own fields; the booking completes only once the paperwork is out and every document is signed", async () => {
  namesIn();
  actionsAccept = true;
  await quoteStep(ANSWERS);
  assert.equal((await agree()).json["paperwork"], "booking");
  const booking = `/groups/${GROUP_ID}/interests/${REPLY_ID}/booking`, done = `/groups/${GROUP_ID}/interests/${REPLY_ID}/complete`;
  assert.equal((await call("POST", done)).status, 401, "Mark's token only");
  assert.equal((await call("GET", booking, { token: true })).json["carrier"], null, "no quote uploaded yet");
  // the read of his upload, as the reader leaves it on group_intakes
  (tables["group_intakes"] ??= []).push({ id: "in-1", filename: "msc quote.pdf", status: "ready", error: null, extracted: {
    booking_number: "MSC-778899", cabin_number: "12045", total_price: 1453.58, cabin_categories: [{ category: "Balcony Aurea", price_per_person: 686.79, deposit_per_person: 50 }],
    addons: [{ name: "Premium Extra drinks", price: 40, qty: 2, total: 80 }], guest_inclusions: ["Wi-Fi"], warnings: [],
  } });
  replyRow()["quote"] = { ...replyRow()["quote"], carrier_intake_id: "in-1" };
  const view = await call("GET", booking, { token: true });
  assert.deepEqual([view.json["carrier"]["filename"], view.json["carrier"]["status"]], ["msc quote.pdf", "ready"]);
  assert.deepEqual(view.json["carrier"]["read"], {
    booking_number: "MSC-778899", cabin_num: "12045", category: "Balcony Aurea", price_total: 1453.58, booking_total: 1453.58, deposit_amount: 100,
    addons: [{ name: "Premium Extra drinks", total: 80, includes: [] }], inclusions: ["Wi-Fi"], warnings: [], guests: [], option_until: null, option_until_time: null,
  });
  assert.equal(tables["group_cabins"]!.find((c) => c["id"] === CABIN_ID)!["booking_number"] ?? null, null, "nothing is saved until Mark has checked it and saved");
  // Mark 2026-11-14: a quote made in someone else's name supplies figures only; the names are this booking's travelers, the lead first
  const own = (view.json["review"]["travelers"] as Row[]).map((t) => String(t["name"]));
  const line = (name: string) => ({ name, cruise: 437, packaging: 0, addons: 40, insurance: 0, taxes: 145.39, total: 622.39, items: ["Premium Extra drinks"] });
  const strangers = ["ZED QUOTER", "YAN OTHER", "X THIRD", "W FOURTH"].slice(0, own.length);
  tables["group_intakes"]!.push({ id: "in-2", filename: "own quote.pdf", status: "ready", error: null, extracted: {
    total_price: 1244.78, cabin_categories: [{ category: "Balcony Aurea" }], addons: [{ name: `${strangers[0]}: Premium Extra drinks`, total: 40 }], guest_prices: strangers.map(line) } });
  replyRow()["quote"] = { ...replyRow()["quote"], carrier_intake_id: "in-2" };
  const renamed = (await call("GET", booking, { token: true })).json["carrier"]["read"];
  assert.deepEqual((renamed["guests"] as Row[]).map((x) => x["name"]), own, "the quote's guests carry this booking's names");
  assert.deepEqual([(renamed["guests"] as Row[])[0]!["total"], renamed["addons"][0]["name"]], [622.39, `${own[0]}: Premium Extra drinks`], "figures untouched; the add-on is named for the traveler");
  replyRow()["quote"] = { ...replyRow()["quote"], carrier_intake_id: "in-1" };
  const g = await call("GET", `/group-details/${LINK}`);
  assert.ok(!("carrier_intake_id" in g.json["quote"]), "the guest never gets the read's id");
  // not complete before the paperwork is out, nor before the signatures are back
  const early = await call("POST", done, { token: true });
  assert.deepEqual([early.status, early.json["error"]], [409, "The paperwork has not gone to this guest yet."]);
  replyRow()["quote"] = { ...replyRow()["quote"], paperwork: "sent" };
  tables["group_signatures"] ??= [];
  const waiting = await call("POST", done, { token: true });
  assert.equal(waiting.status, 409);
  assert.match(String(waiting.json["error"]), /^Not every document is signed yet: 0 of \d+ are back\.$/);
  assert.equal(replyRow()["booking_completed_at"] ?? null, null);
});

test("'Send my choices to Mark!' when every cabin of the category is taken files the travelers with no cabin and says so on Mark's item; a box that may not email the address holds the paperwork link", async () => {
  namesIn();
  actionsAccept = true;
  process.env["GROUP_FORMS_MAIL_ALLOW"] = "qa@example.test";
  tables["group_travelers"]!.push({ id: "t-0", group_id: GROUP_ID, cabin_id: CABIN_ID, is_lead: true, first_name: "Existing" });
  await quoteStep(ANSWERS);
  const r = await agree();
  assert.deepEqual([r.status, r.json["paperwork"]], [200, "booking"]);
  const mine = tables["group_travelers"]!.filter((t) => t["first_name"] !== "Existing");
  assert.deepEqual(mine.map((t) => t["cabin_id"]), [null, null], "no free Balcony Bella cabin: Mark places them");
  assert.equal(mails.length, 0, "nothing is emailed when the choices are sent");
  await wait(() => writes("actions").some((w) => w.method === "POST"));
  const item = writes("actions").find((w) => w.method === "POST")!.body;
  assert.match(item.body, /Travelers are on the file \(NO free Balcony Bella cabin: place them\)\. The price the guest saw is the starting price: nothing is agreed and the paperwork link is NOT sent yet/);
});

test("the quote step and the agreement refuse a wrong link and the bot trap like every other write, and the trap pretends no quote", async () => {
  namesIn();
  for (const token of ["A".repeat(43), "not-a-token"]) {
    assert.equal((await quoteStep(ANSWERS, token)).status, 404);
    assert.equal((await agree(token)).status, 404);
  }
  const bot = await quoteStep(ANSWERS, LINK, { website: "http://spam.example" });
  assert.deepEqual([bot.status, bot.json["success"], "quote" in bot.json], [200, true, false]);
  const bot2 = await agree(LINK, { website: "http://spam.example" });
  assert.deepEqual([bot2.status, bot2.json["success"], "paperwork" in bot2.json], [200, true, false]);
  assert.equal(replyRow()["quote"], undefined);
  assert.equal(replyRow()["quote_requested_at"], undefined);
  assert.equal(tables["group_travelers"]!.length, 0);
});

// ── The FlexPay video call (Mark 2026-11-05) ─────────────────────────────────────────────────────────────────────
// "it should bring up a scheduler for a video conference. M-S 10-8 and doesn't conflict with any meetings on my schedule already"

// The call rule reads the clock (open Monday to Saturday 10 AM to 8 PM Eastern, the next 24 hours only), so on the real clock
// these tests saw a different number of times every hour: on a Sunday between 10 and 11 AM Eastern only one or two times are on
// offer and a test that picks "the third time" had none (it stopped the 2026-12-06 release build). They run on a fixed clock
// instead: the coming Tuesday at 14:00 UTC (9 or 10 AM Eastern), a day with a full list. Only the date is faked, not timers.
function onAFullCallDay(t: TestContext): void {
  const d = new Date(); d.setUTCHours(14, 0, 0, 0);
  do d.setUTCDate(d.getUTCDate() + 1); while (d.getUTCDay() !== 2);
  t.mock.timers.enable({ apis: ["Date"], now: d });
}

test("the FlexPay video call: the scheduler opens once the names are in (Mark 2026-11-08: the quote page pops it up on the FlexPay yes, nothing of Mark's is waited for), the private link carries its address and never the video link, shows only times with no meeting, books one time with a video link and emails it, a re-priced quote keeps the time, and a second pick goes through Mark", async (t) => {
  onAFullCallDay(t);
  const KEY_HEX = "ab".repeat(32);
  process.env["GROUP_PII_KEY"] = KEY_HEX;
  try {
    const page = `/flexpay-call/${REPLY_ID}/${deriveCallKey(REPLY_ID, KEY_HEX)}`;
    replyRow()["quote"] = { answers: { ...ANSWERS } };
    assert.equal((await call("GET", page)).status, 404, "the names are not in yet: the quote step (where the pop-up lives) is not open");
    assert.equal((await call("GET", `/group-details/${LINK}`)).json["flexpayCallUrl"], null, "no way into the scheduler before the names are in");
    replyRow()["hold_requested_at"] = new Date().toISOString();
    assert.equal((await call("GET", `/group-details/${LINK}`)).json["flexpayCallUrl"], `/flexpay-call.html?r=${REPLY_ID}&k=${deriveCallKey(REPLY_ID, KEY_HEX)}`, "the private link carries the scheduler's address (relative, our own page)");
    assert.equal((await call("GET", `/flexpay-call/${REPLY_ID}/${"A".repeat(43)}`)).status, 404, "a wrong key");
    assert.equal((await call("GET", `/flexpay-call/${REPLY_ID}/${deriveCallKey(GROUP_ID, KEY_HEX)}`)).status, 404, "another reply's key");

    // a day of the rule with a meeting over its first time
    const day = ruleSlots(new Date()).sort((a, b) => b.slots.length - a.slots.length)[0]!; // the day with the most times (the rule now offers one or two days)
    const [taken, free] = [day.slots[0]!, day.slots[1]!];
    opsMeetings = [{ start: taken, end: free }];
    const open = await call("GET", page);
    assert.deepEqual([open.status, open.json["booked"], open.json["minutes"], open.json["tz"], open.json["firstName"]], [200, null, 30, "America/New_York", "Mark"]);
    assert.match(String(open.headers.get("cache-control")), /no-store/);
    const shown: string[] = open.json["days"].flatMap((d: Row) => d["slots"]);
    assert.equal(shown.includes(taken), false, "a time with a meeting on it is never offered");
    assert.equal(shown.includes(free), true);

    // the calendar does not answer: no times at all, never a guess
    opsUp = false;
    const quiet = await call("GET", page);
    assert.equal(quiet.status, 503);
    assert.match(String(quiet.json["error"]), /^The calendar is not answering right now\./);
    assert.equal("days" in quiet.json, false);
    assert.equal((await call("POST", page, { body: { start: free } })).status, 503);
    opsUp = true;

    // only a time the rule offers
    for (const bad of [undefined, "tomorrow", new Date(Date.parse(free) + 60_000).toISOString(), new Date(Date.now() - 3_600_000).toISOString()]) {
      const r = await call("POST", page, { body: { start: bad } });
      assert.deepEqual([r.status, r.json["error"], r.json["field"]], [400, "Pick one of the times shown.", "start"]);
    }
    // a meeting landed on it since the page was drawn
    opsTaken = true;
    const late = await call("POST", page, { body: { start: free } });
    assert.deepEqual([late.status, late.json["error"]], [409, "That time was just taken. These are the ones still open."]);
    assert.ok(Array.isArray(late.json["days"]));
    assert.equal(replyRow()["quote"]["flexpay_call"], undefined);
    opsTaken = false;
    // the bot trap books nothing
    const bot = await call("POST", page, { body: { start: free, website: "http://spam.example" } });
    assert.deepEqual([bot.status, "booked" in bot.json, opsBooked.length], [200, false, 0]);

    const ok = await call("POST", page, { body: { start: free } });
    assert.deepEqual([ok.status, ok.json["booked"]["start"], ok.json["booked"]["meetLink"], ok.json["email"]], [200, free, "https://meet.google.com/abc-defg-hij", "sent"]);
    assert.match(ok.json["booked"]["whenText"], / at \d{1,2}:\d{2}\s[AP]M Eastern$/);
    assert.equal(opsBooked.length, 1);
    assert.deepEqual([opsBooked[0]!["start"], opsBooked[0]!["minutes"], opsBooked[0]!["title"]], [free, 30, "FlexPay application: Mark Millham (Friends and Family 2027)"]);
    assert.match(opsBooked[0]!["request_id"], /^fp-[0-9a-f-]{36}-\d+$/);
    assert.deepEqual([replyRow()["quote"]["flexpay_call"]["start"], replyRow()["quote"]["flexpay_call"]["event_id"]], [free, "ev-1"]);
    assert.equal(mails.length, 1);
    assert.match(mails[0]!["subject"], /^Your FlexPay video call: /);
    assert.match(mails[0]!["html"], /https:\/\/meet\.google\.com\/abc-defg-hij/);
    assert.equal(tables["group_messages"]!.some((m) => m["template"] === "flexpay-call-booked" && m["status"] === "sent"), true);

    // once picked: the page shows the time, and a second pick is refused
    const again = await call("GET", page);
    assert.deepEqual([again.json["booked"]["start"], again.json["days"]], [free, []]);
    const second = await call("POST", page, { body: { start: day.slots[3]! } });
    assert.deepEqual([second.status, second.json["error"], second.json["booked"]["start"]], [409, "Your time is already set. To change it, call or text Mark at 919-346-6127.", free]);
    assert.equal(opsBooked.length, 1);
    // the guest's private link carries the time (for the line under the FlexPay pills), never the video link
    const details = await call("GET", `/group-details/${LINK}`);
    assert.equal(JSON.stringify(details.json).includes("meet.google.com"), false);
    assert.deepEqual(details.json["flexpayCall"], { start: free, whenText: ok.json["booked"]["whenText"] });
    // Mark 2026-11-08: the guest changes an answer after picking the time: the re-priced quote keeps the call
    namesIn();
    const repriced = await quoteStep(ANSWERS);
    assert.equal(repriced.status, 200, repriced.text);
    assert.deepEqual([replyRow()["quote"]["answers"]["flexpay"], replyRow()["quote"]["flexpay_call"]["start"], replyRow()["quote"]["flexpay_call"]["event_id"]], [true, free, "ev-1"]);
    assert.equal(JSON.stringify(repriced.json).includes("meet.google.com"), false, "the re-priced answer carries no video link");
    assert.equal(JSON.stringify(repriced.json).includes("flexpay_call"), false, "the re-priced answer carries no call row");
  } finally {
    delete process.env["GROUP_PII_KEY"];
  }
});

// Mark 2026-11-09: "if they want a phone meeting to plan, they should be able to schedule the meeting through a pop up like flexpay. we need to identify the
// type of meeting in my schedule so i know what im talking about."
test("the planning call: the same scheduler books a PHONE call from the choice page, before any names; the calendar entry names the type and the number to ring; Mark gets one item, the guest one email", async (t) => {
  onAFullCallDay(t);
  const KEY_HEX = "ab".repeat(32);
  process.env["GROUP_PII_KEY"] = KEY_HEX;
  actionsAccept = true;
  try {
    const key = deriveCallKey(REPLY_ID, KEY_HEX), page = `/flexpay-call/${REPLY_ID}/${key}`;
    const details = await call("GET", `/group-details/${LINK}`);
    assert.deepEqual([details.json["planCallUrl"], details.json["planCall"]], [`/flexpay-call.html?r=${REPLY_ID}&k=${key}&kind=plan`, null], "the way in is there from the moment the spot is saved");
    assert.equal((await call("GET", page)).status, 404, "the FlexPay call still waits for the names");
    const day = ruleSlots(new Date()).sort((a, b) => b.slots.length - a.slots.length)[0]!;
    const free = day.slots[1]!;
    replyRow()["phone"] = null;
    const open = await call("GET", `${page}?kind=plan`);
    assert.deepEqual([open.status, open.json["kind"], open.json["booked"], open.json["needsPhone"]], [200, "plan", null, true]);
    // a phone call needs a number to ring
    const noPhone = await call("POST", page, { body: { kind: "plan", start: free } });
    assert.deepEqual([noPhone.status, noPhone.json["field"], noPhone.json["error"]], [400, "phone", "Please enter the phone number Mark should call."]);
    assert.equal(opsBooked.length, 0);
    const ok = await call("POST", page, { body: { kind: "plan", start: free, phone: "919-555-0142" } });
    assert.deepEqual([ok.status, ok.json["booked"]["start"], ok.json["booked"]["meetLink"], ok.json["email"]], [200, free, null, "sent"]);
    assert.deepEqual([opsBooked.length, opsBooked[0]!["title"]], [1, "Trip planning call (phone): Mark Millham (Friends and Family 2027)"]);
    assert.match(opsBooked[0]!["description"], /PHONE call to plan the trip[\s\S]*Ring: 919-555-0142/);
    assert.match(opsBooked[0]!["request_id"], /^plan-[0-9a-f-]{36}-\d+$/);
    assert.deepEqual([replyRow()["quote"]["plan_call"]["start"], replyRow()["phone"], replyRow()["choice"]], [free, "919-555-0142", "call"]);
    assert.equal(replyRow()["quote"]["flexpay_call"], undefined, "a planning call is not the FlexPay call");
    assert.equal(mails.length, 1);
    assert.match(mails[0]!["subject"], /^Your planning call with Mark: /);
    assert.ok(String(mails[0]!["html"]).includes("It is a phone call: Mark rings you at 919-555-0142.") && !/meet\.google|cornerstone/i.test(String(mails[0]!["html"])));
    const item = tables["actions"]!.find((x) => x["source_ref"] === `group-call-${REPLY_ID}`)!;
    assert.match(String(item["title"]), /^Planning call booked · Mark Millham · /);
    assert.match(String(item["body"]), /PHONE planning call[\s\S]*Ring 919-555-0142/);
    // once picked: shown, not booked twice, and the choice page gets the time
    const second = await call("POST", page, { body: { kind: "plan", start: day.slots[3]! } });
    assert.equal(second.status, 409);
    assert.equal(opsBooked.length, 1);
    assert.deepEqual((await call("GET", `/group-details/${LINK}`)).json["planCall"], { start: free, whenText: ok.json["booked"]["whenText"] });
  } finally {
    delete process.env["GROUP_PII_KEY"];
  }
});

test("the FlexPay video call on a box that may not email the guest: the time is booked and the email is held", async (t) => {
  onAFullCallDay(t);
  const KEY_HEX = "cd".repeat(32);
  process.env["GROUP_PII_KEY"] = KEY_HEX;
  process.env["GROUP_FORMS_MAIL_ALLOW"] = "qa@example.test";
  try {
    replyRow()["quote"] = { answers: { ...ANSWERS } };
    replyRow()["hold_requested_at"] = new Date().toISOString();
    replyRow()["lang"] = "es";
    const free = ruleSlots(new Date()).sort((a, b) => b.slots.length - a.slots.length)[0]!.slots[2]!;
    const ok = await call("POST", `/flexpay-call/${REPLY_ID}/${deriveCallKey(REPLY_ID, KEY_HEX)}`, { body: { start: free } });
    assert.deepEqual([ok.status, ok.json["email"], ok.json["booked"]["start"]], [200, "held", free]);
    assert.match(ok.json["booked"]["whenText"], /hora del Este$/);
    assert.equal(mails.length, 0);
    assert.equal(tables["group_messages"]!.some((m) => m["template"] === "flexpay-call-booked" && m["status"] === "skipped"), true);
  } finally {
    delete process.env["GROUP_PII_KEY"];
    delete process.env["GROUP_FORMS_MAIL_ALLOW"];
  }
});

test("Mark 2026-11-12: a person can be deleted (the reply, its travelers, its items; the cabin goes back to held), a whole group too; a signed document or a recorded payment is a record and stops both", async () => {
  namesIn();
  actionsAccept = true;
  await quoteStep(ANSWERS);
  assert.equal((await agree()).json["paperwork"], "booking");
  const del = `/groups/${GROUP_ID}/interests/${REPLY_ID}/delete`;
  assert.equal((await call("POST", del)).status, 401, "Mark's token only");
  assert.equal((await call("POST", `/groups/${GROUP_ID}/interests/00000000-0000-4000-8000-000000000000/delete`, { token: true })).status, 404);
  const leadId = String(tables["group_interests"]![0]!["traveler_id"]);
  assert.ok(tables["group_travelers"]!.length === 2 && leadId);
  // a signed document is a record: the delete is refused in words that say what to do instead
  tables["group_signatures"] = [{ id: "s-1", group_id: GROUP_ID, traveler_id: leadId, doc_key: "cba" }];
  const kept = await call("POST", del, { token: true });
  assert.equal(kept.status, 409);
  assert.match(String(kept.json["error"]), /1 signed document on file.*cannot be deleted.*Close it as declined instead/);
  assert.equal((await call("DELETE", `/groups/${GROUP_ID}`, { token: true, body: { confirm: tables["groups"]![0]!["name"] } })).status, 409, "the group too");
  assert.equal(tables["group_interests"]!.length, 1, "nothing was removed");
  tables["group_signatures"] = [];
  tables["group_payments"] = [{ id: "p-1", group_id: GROUP_ID, cabin_id: CABIN_ID, paid_at: "2026-11-01T00:00:00Z" }];
  assert.match(String((await call("POST", del, { token: true })).json["error"]), /payment is recorded/);
  tables["group_payments"] = [];
  // nothing signed, nothing paid: the person goes
  tables["group_cabins"]!.find((c) => c["id"] === CABIN_ID)!["booking_number"] = "MSC-1";
  // Mark 2026-11-14 (paper trail): the person leaves the group, their trail stays; their planning call comes off the calendar
  const leaving = tables["group_interests"]![0]!;
  leaving["quote"] = { ...(leaving["quote"] ?? {}), plan_call: { start: "2026-12-01T15:00:00.000Z", minutes: 30, meet_link: null, event_id: "ev-plan-1", booked_at: "2026-11-14T22:49:00.000Z" } };
  tables["group_messages"] = [{ id: "m-1", group_id: GROUP_ID, to_email: "mmillham1@gmail.com", subject: "Your quote", status: "sent", audience: "client", template: "price-confirmation" }];
  tables["prospects"] = [{ id: "prospect-secret", email: "mmillham1@gmail.com" }];
  tables["contact_trail"] = []; opsCancelled = [];
  opsMailbox = [{ id: "g-1", address: "mmillham1@gmail.com", direction: "in", from: "Mark <mmillham1@gmail.com>", to: "mark@stillafloatcruising.com", subject: "Re: the cruise", snippet: "count us in", at: "2026-11-14T23:00:00Z" }];
  const gone = await call("POST", del, { token: true });
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.json["deleted"], { name: "Mark Millham", travelers: 2 });
  assert.deepEqual([opsCancelled, gone.json["calendar"]], [["ev-plan-1"], { calls: 1, removed: 1 }], "the planning call is taken off the calendar");
  assert.deepEqual([tables["group_messages"]!.length, tables["prospects"]!.length], [1, 1], "the email log and the contact record are kept");
  await new Promise((r) => setTimeout(r, 30));
  const trail = tables["contact_trail"]!;
  assert.deepEqual(trail.filter((r) => r["kind"] === "event").map((r) => [r["email"], r["name"], r["subject"], r["group_name"]]), [["mmillham1@gmail.com", "Mark Millham", "Removed from Friends and Family 2027", "Friends and Family 2027"]], "a line says they were removed");
  assert.deepEqual(trail.filter((r) => r["kind"] === "gmail").map((r) => [r["source_id"], r["direction"], r["subject"]]), [["gmail:g-1", "in", "Re: the cruise"]], "what the mailbox holds for them goes on the trail");
  assert.equal(tables["group_interests"]!.length, 0);
  assert.equal(tables["group_travelers"]!.length, 0);
  const cabin = tables["group_cabins"]!.find((c) => c["id"] === CABIN_ID)!;
  assert.deepEqual([cabin["status"], cabin["booking_number"], cabin["cabin_num"]], ["held", null, null], "the cabin is back in the block");
  assert.ok(tables["actions"]!.every((a) => a["status"] !== "open" && a["status"] !== "pending" || !String(a["source_ref"]).endsWith(REPLY_ID)), "Mark's items for that person are closed");
  // a whole group: the name must be typed, then everything of it goes
  const groupPath = `/groups/${GROUP_ID}`;
  assert.equal((await call("DELETE", groupPath)).status, 401, "Mark's token only");
  assert.equal((await call("DELETE", groupPath, { token: true, body: { confirm: "not the name" } })).status, 400, "the group's name must be typed");
  assert.equal((await call("DELETE", `/groups/00000000-0000-4000-8000-000000000000`, { token: true, body: { confirm: "x" } })).status, 404);
  const all = await call("DELETE", groupPath, { token: true, body: { confirm: tables["groups"]![0]!["name"] } });
  assert.equal(all.status, 200);
  assert.equal(tables["groups"]!.length, 0);
});

test("2026-11-12: deleting a person whose party has NO cabin takes their companions too (put on the file in the same moment), and nobody else's", async () => {
  const made = "2026-11-10T01:26:06.000Z";
  tables["group_interests"]![0]!["traveler_id"] = "t-lead";
  tables["group_interests"]![0]!["quote_requested_at"] = made;
  tables["group_travelers"] = [
    { id: "t-lead", group_id: GROUP_ID, cabin_id: null, is_lead: true, first_name: "Mark", last_name: "Millham", created_at: made },
    { id: "t-with", group_id: GROUP_ID, cabin_id: null, is_lead: false, first_name: "Ana", last_name: "Example", created_at: "2026-11-10T01:26:06.400Z" },
    { id: "t-other", group_id: GROUP_ID, cabin_id: null, is_lead: false, first_name: "Someone", last_name: "Else", created_at: "2026-11-09T09:00:00.000Z" },
  ];
  const gone = await call("POST", `/groups/${GROUP_ID}/interests/${REPLY_ID}/delete`, { token: true });
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.json["deleted"], { name: "Mark Millham", travelers: 2 });
  assert.deepEqual(tables["group_travelers"]!.map((t) => t["id"]), ["t-other"], "the companion went with the lead; a traveler from another time stayed");
});

test("Mark 2026-11-13: a cruise line's plan coverages can be pulled ahead of any booking; they are kept; what cannot be read is said and nothing is kept", async () => {
  const path = "/protection-plans/pull";
  assert.equal((await call("POST", path, { body: { cruise_line: "Norwegian Cruise Line", state: "NC" } })).status, 401, "Mark's token only");
  assert.equal((await call("POST", path, { token: true, body: { state: "NC" } })).status, 400);
  assert.equal((await call("POST", path, { token: true, body: { cruise_line: "Norwegian Cruise Line", state: "North" } })).status, 400);
  assert.equal((await call("POST", path, { token: true, body: { cruise_line: "No Such Line", state: "NC" } })).status, 409);
  mod.setLinePullForTests(async () => ({ status: "unavailable", reason: "the administrator's page gave no NWENCL04 document for NC" }));
  const no = await call("POST", path, { token: true, body: { cruise_line: "Norwegian Cruise Line", state: "nc" } });
  assert.equal(no.status, 502);
  assert.match(String(no.json["error"]), /Nothing was kept: the administrator's page gave no NWENCL04 document for NC/);
  assert.equal((tables["protection_plans"] ?? []).length, 0);
  mod.setLinePullForTests(async (_l: string, state: string) => ({ status: "ready", plan: { cruise_line: "Norwegian Cruise Line", plan_name: "NorwegianCare Travel Protection", product_code: "NWENCL04", state, about: "x", source_en: "From Norwegian's plan document.", source_es: "Del documento.", source_url: "https://example.test", benefits: [{ name: "Trip Delay", coverage: "$1,000", limits: [] }] } }));
  const yes = await call("POST", path, { token: true, body: { cruise_line: "Norwegian Cruise Line", state: "nc" } });
  assert.deepEqual([yes.status, yes.json["kept"], yes.json["plan"]["state"], yes.json["plan"]["benefits"].length], [200, true, "NC", 1]);
  assert.deepEqual(tables["protection_plans"]!.map((r) => [r["provider"], r["cruise_line"], r["plan_name"], r["state"]]), [["cruise-line", "Norwegian Cruise Line", "NorwegianCare Travel Protection", "NC"]]);
  // pulled again: the one row is refreshed, never doubled
  await call("POST", path, { token: true, body: { cruise_line: "Norwegian Cruise Line", state: "NC" } });
  assert.equal(tables["protection_plans"]!.length, 1);
  assert.equal(tables["protection_plan_benefits"]!.length, 1);
  mod.setLinePullForTests(async () => ({ status: "unavailable", reason: "not in this test" }));
});
