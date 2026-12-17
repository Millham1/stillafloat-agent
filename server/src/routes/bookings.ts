// Mark's individual bookings (Mark 2026-12-09: "I will need something on the dashboard to review my bookings and be able to send the
// documentation to the client, with choices of which documents to send"). Mark's token only.
//   GET  /api/bookings                      every individual booking: the client, the trip, sale or prospect, money, paperwork
//   GET  /api/bookings/:id                  one booking to review: travelers, payments, filed PDFs, emails sent, and for each
//                                           traveler the documents Mark may send (to sign, to keep), ticked as he last chose
//   POST /api/bookings                      { client, stage, places, others?, lang?, lead_id?, new_booking?, intake_id?, cruise? } a new trip
//                                           cruise: { cruise_line, ship_name, sail_date, return_date, embark_port? } a cruise typed in by hand (Mark
//                                           2026-12-17: "I want both an automated and manual option"); places is then its ports, and may be blank
//                                           (Mark 2026-12-16): the file with the client on it, ready for its flights, hotels and the rest.
//                                           intake_id: the supplier's PDF it was started from (Mark 2026-12-17), filed on the new booking
//   POST /api/bookings/:id/stage            { stage: "sale" | "prospect" } the cabin's status, and the lead follows
//   POST /api/bookings/:id/close            { closed: true | false } close a sale once the trip is over or a prospect as not
//                                           booking (the lead follows: closed, and back to quoted on reopening), or reopen it
//   POST /api/bookings/:id/lead             put the client on the lead list (or link their lead) once the booking has their
//                                           email; the page calls it after the client's email is saved
//   POST /api/bookings/:id/send             { traveler_id, sign: [keys], read: [ids], note?, advisor_name? } one email to the
//                                           traveler's own address with what was ticked; logged on the booking (and so on the
//                                           paper trail). The dev box emails only its test addresses (GROUP_FORMS_MAIL_ALLOW).
//   POST /api/bookings/:id/payments/:pid/paid   { paid: true | false } a payment is in (or that was a slip): the client's reminder stops
//                                           and Mark's item for it closes
//   POST /api/bookings/:id/home             { traveler_id, city_state_zip, dob? } the client's home and birth date, which Allianz needs to price a plan
//   GET  /api/bookings/:id/documents/:did   a filed PDF for Mark to open (a 10-minute link)
// The client's own link to the PDFs Mark sent is GET /api/forms/docs/:token/:did (routes/group-forms.ts). Rules: lib/bookings.ts.
import { Router, type IRouter, type Request, type Response } from "express";
import { getSupabase } from "../lib/persistence";
import { requireToken } from "../lib/http-auth";
import { logger } from "../lib/logger";
import { noCruise, readPlaces, whereText } from "../lib/no-cruise";
import { slugify } from "../lib/group-file";
import { isPiecesRead } from "../lib/piece-extract";
import { fillItineraryVisas } from "../lib/visa-fill";
import { sendMail } from "../lib/mailer";
import { BUSINESS } from "../lib/group-secure";
import { leadFromBooking } from "../lib/lead-store";
import { PATH_STEPS, bookingPath, quoteForStage } from "../lib/booking-path";
import { clearPaymentItems, ensureReply, leadFollowsBooking, readBooking, sameBookingOnFile } from "../lib/booking-store";
import { withDisplayNames } from "../lib/group-marketing";
import { TRAVELER_COLS, checklistUrl, copiesAllUrl, copiesUrl, formUrl, issueToken, mailAllowed, packetStatuses } from "../lib/group-forms";
import { DOC_SPECS } from "../lib/group-documents";
import {
  CABIN_STATUS_OF, CLOSED_REFUSAL, CLOSED_STATUS, LEAD_STATUS_OF, OPEN_STATUS, bookingDocsEmail, closeRefusal, closedAs, isClosed, tripEnd, bookingTotal, docsUrl, isStage, leadTraveler, nextPayment, personName,
  planSend, readChoices, signChoices, stageOf, tripLine,
} from "../lib/bookings";

type Row = Record<string, any>;
const router: IRouter = Router();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): any => getSupabase();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const BUCKET = "group-docs";
const publicSite = () => (process.env["PUBLIC_URL"] || "https://stillafloatcruising.com").replace(/\/$/, "");

async function rowsIn(table: string, cols: string, col: string, ids: string[], order?: string): Promise<Row[]> {
  if (!ids.length) return [];
  let q = db().from(table).select(cols).in(col, ids);
  if (order) q = q.order(order, { ascending: true, nullsFirst: false });
  const { data, error } = await q;
  if (error) throw new Error(`${table}: ${error.message}`);
  return (data ?? []) as Row[];
}

const SIG_COLS = "id, group_id, traveler_id, doc_key, signer_role, signed_at, pdf_path";
const MSG_COLS = "id, group_id, traveler_id, template, to_email, subject, status, sent_at, error, created_at";

/** Everything one or more bookings need, read in one pass per table. */
async function loadBookings(ids?: string[]): Promise<Array<{ group: Row; cabins: Row[]; travelers: Row[]; payments: Row[]; documents: Row[]; signatures: Row[]; messages: Row[]; lead: Row | null; reply: Row | null }>> {
  let q = db().from("groups").select("*").eq("booking_kind", "individual");
  if (ids) q = q.in("id", ids);
  const { data, error } = await q.order("sail_date", { ascending: true, nullsFirst: false });
  if (error) throw new Error(error.message);
  const groups = (data ?? []) as Row[];
  const gids = groups.map((g) => g.id as string);
  const [cabins, travelers, payments, documents, signatures, messages, leads, replies] = await Promise.all([
    rowsIn("group_cabins", "*", "group_id", gids),
    rowsIn("group_travelers", TRAVELER_COLS, "group_id", gids, "created_at"),
    rowsIn("group_payments", "*", "group_id", gids, "due_date"),
    rowsIn("group_documents", "id, group_id, kind, title, status, storage_path, created_at", "group_id", gids),
    rowsIn("group_signatures", SIG_COLS, "group_id", gids),
    rowsIn("group_messages", MSG_COLS, "group_id", gids),
    rowsIn("prospects", "id, booking_id, status", "booking_id", gids),
    rowsIn("group_interests", "id, group_id, traveler_id, quote, created_at", "group_id", gids, "created_at"),
  ]);
  const by = (rows: Row[], gid: string) => rows.filter((r) => r.group_id === gid);
  return groups.map((group) => ({
    group, cabins: by(cabins, group.id), travelers: by(travelers, group.id), payments: by(payments, group.id),
    documents: by(documents, group.id), signatures: by(signatures, group.id),
    messages: by(messages, group.id).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
    lead: leads.find((l) => l.booking_id === group.id) ?? null,
    reply: replies.find((r) => r.group_id === group.id) ?? null,
  }));
}

function listItem(b: Awaited<ReturnType<typeof loadBookings>>[number]) {
  const { group, cabins, travelers, payments, signatures, messages } = b;
  const client = leadTraveler(travelers);
  const cabin = cabins[0] ?? null;
  const packets = packetStatuses({ group, cabins, travelers, signatures }).travelers;
  const required = Object.values(packets).reduce((n, p) => n + p.required.length, 0);
  const signed = Object.values(packets).reduce((n, p) => n + p.signed.length, 0);
  const paid = payments.filter((p) => p.paid_at).reduce((n, p) => n + (Number(p.amount) || 0), 0);
  const sent = messages.find((m) => m.status === "sent") ?? null;
  // the flights, hotels, cars and tickets on the proposal (lib/trip-proposal.ts), beside the cruise: the payments are the cruise line's
  const extras = Math.round(((client?.form_data?.trip?.chosen ?? []) as Row[]).reduce((n, r) => n + (Number(r?.price) || 0), 0) * 100) / 100;
  return {
    id: group.id, name: group.name, stage: stageOf(cabins), status: group.status,
    // a trip with no cruise (lib/no-cruise.ts): where it goes, and its pieces are the whole price
    no_cruise: noCruise(group), places: noCruise(group) ? whereText(group) : null,
    client: client ? { id: client.id, name: personName(client), email: client.email ?? null, phone: client.phone ?? null } : null,
    travelers: travelers.length, people: travelers.map(personName),
    cruise_line: group.cruise_line ?? null, ship: group.ship_name ?? null, sail_date: group.sail_date ?? null, return_date: group.return_date ?? null,
    nights: group.nights ?? null, embark_port: group.embark_port ?? null,
    booking_number: cabin?.booking_number ?? null, cabin_num: cabin?.cabin_num ?? null, category: cabin?.category ?? null, category_code: cabin?.category_code ?? null,
    extras_total: extras,
    total: bookingTotal(group, cabins), paid: Math.round(paid * 100) / 100, next_payment: nextPayment(payments),
    paperwork: { signed, required, sent: travelers.some((t) => t.form_sent_at) },
    last_sent: sent ? { at: sent.sent_at ?? sent.created_at, subject: sent.subject, to: sent.to_email } : null,
    lead_id: b.lead?.id ?? null, created_at: group.created_at,
    path: { steps: PATH_STEPS, ...bookingPath({ group, cabins, travelers, payments, reply: b.reply, signed, required }, new Date().toISOString().slice(0, 10)) },
    closed: isClosed(group), closed_as: isClosed(group) ? closedAs(cabins) : null, trip_end: tripEnd(group),
  };
}

/** The booking's lead: the linked one, else the client added to (or matched on) the lead list by their email. null = no email yet. */
async function ensureLead(b: Awaited<ReturnType<typeof loadBookings>>[number]): Promise<string | null> {
  if (b.lead?.id) return b.lead.id as string;
  const client = leadTraveler(b.travelers);
  if (!client?.email) return null;
  const stage = stageOf(b.cabins);
  const id = await leadFromBooking({
    leadId: client.prospect_id ?? null, bookingId: b.group.id, status: isClosed(b.group) && stage === "prospect" ? "closed" : LEAD_STATUS_OF[stage],
    firstName: client.first_name ?? "", lastName: client.last_name ?? null, email: client.email, phone: client.phone ?? null,
    lang: client.lang === "es" ? "es" : "en", travelers: Math.max(1, b.travelers.length),
    sailDate: b.group.sail_date ?? null, returnDate: b.group.return_date ?? null, ship: noCruise(b.group) ? whereText(b.group) || null : b.group.ship_name ?? null, line: b.group.cruise_line ?? null,
  });
  if (id) {
    const { error } = await db().from("group_travelers").update({ prospect_id: id }).eq("id", client.id);
    if (error) logger.warn({ err: error.message, booking: b.group.id }, "bookings: the client's lead was not noted on the traveler");
    b.lead = { id, booking_id: b.group.id, status: null };
  }
  return id;
}

function fail(req: Request, res: Response, err: unknown, what: string) {
  req.log?.error?.({ err }, what);
  return res.status(500).json({ success: false, error: (err as Error).message });
}

router.get("/bookings", requireToken, async (req: Request, res: Response) => {
  try {
    const all = await loadBookings();
    return res.json({ success: true, bookings: all.map(listItem) });
  } catch (err) {
    return fail(req, res, err, "bookings list failed");
  }
});

router.get("/bookings/:id", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? "");
    if (!UUID_RE.test(id)) return res.status(404).json({ success: false, error: "Unknown booking" });
    const [b] = await loadBookings([id]);
    if (!b) return res.status(404).json({ success: false, error: "Unknown booking" });
    const cabin = b.cabins[0] ?? null;
    b.reply = (await ensureReply(b)) ?? b.reply;
    const travelers = b.travelers.map((t) => {
      const { choices, chosen } = signChoices({ group: b.group, cabin: b.cabins.find((c) => c.id === t.cabin_id) ?? cabin, traveler: t, travelers: b.travelers, signatures: b.signatures });
      return {
        id: t.id, name: personName(t), is_lead: !!t.is_lead, email: t.email ?? null, phone: t.phone ?? null, dob: t.dob ?? null, home: t.form_data?.city_state_zip ?? null, lang: t.lang ?? "en",
        form_sent_at: t.form_sent_at ?? null, form_submitted_at: t.form_submitted_at ?? null, docs_sent_at: t.docs_sent_at ?? null,
        advisor_signed: !!t.form_data?.advisor?.name,
        sign: choices, chosen,
        read: readChoices({ documents: b.documents, signatures: b.signatures, travelerId: String(t.id) }),
      };
    });
    return res.json({
      success: true,
      booking: listItem(b),
      // the booking's quote: priced, emailed and answered through the group's own quote screens, on this id
      quote_id: b.reply?.id ?? null,
      itinerary: Array.isArray(b.group.itinerary) ? b.group.itinerary : [],
      inclusions: Array.isArray(b.group.inclusions) ? b.group.inclusions : [],
      travelers,
      payments: b.payments.map((p) => ({ id: p.id, kind: p.kind, amount: Number(p.amount) || 0, due_date: p.due_date ?? null, paid_at: p.paid_at ?? null })),
      documents: b.documents.filter((d) => d.storage_path).map((d) => ({ id: d.id, kind: d.kind, title: d.title, created_at: d.created_at })),
      signatures: b.signatures.map((s) => ({ traveler_id: s.traveler_id, title: DOC_SPECS[s.doc_key]?.title ?? s.doc_key, signed_at: s.signed_at })),
      messages: b.messages.slice(0, 50).map((m) => ({ id: m.id, template: m.template, to: m.to_email, subject: m.subject, status: m.status, at: m.sent_at ?? m.created_at, error: m.error })),
      advisor_name: BUSINESS.agentName,
    });
  } catch (err) {
    return fail(req, res, err, "booking read failed");
  }
});

/** A new trip: who is going and where, read off the supplier's PDF (lib/piece-who.ts) and checked by Mark, or typed when there is no PDF. */
router.post("/bookings", requireToken, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Row, client = (body["client"] && typeof body["client"] === "object" ? body["client"] : {}) as Row;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, 120) : null);
    const bad = (field: string, error: string) => res.status(400).json({ success: false, field, error });
    const stage = body["stage"], first = str(client["first_name"]), last = str(client["last_name"]), email = str(client["email"]), phone = str(client["phone"]);
    if (!first || !last) return bad(first ? "last_name" : "first_name", "Type the client's first and last name, then press the button again.");
    if (email && !EMAIL_OK.test(email)) return bad("email", "That email address does not look right. Check it, then press the button again.");
    const typed = (body["cruise"] && typeof body["cruise"] === "object" ? body["cruise"] : null) as Row | null, ymd = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
    let cruise: Row | null = null;
    if (typed) {
      cruise = withDisplayNames({ cruise_line: str(typed["cruise_line"]), ship_name: str(typed["ship_name"]), sail_date: ymd(typed["sail_date"]), return_date: ymd(typed["return_date"]), embark_port: str(typed["embark_port"]) });
      for (const [k, what] of [["cruise_line", "Type the cruise line"], ["ship_name", "Type the ship"], ["sail_date", "Pick the day it sails"], ["return_date", "Pick the day it returns"]] as const) if (!cruise[k]) return bad(k, `${what}, then press the button again.`);
      if (cruise["return_date"] <= cruise["sail_date"]) return bad("return_date", "The day it returns must be after the day it sails. Change it, then press the button again.");
      cruise["nights"] = Math.round((Date.parse(cruise["return_date"]) - Date.parse(cruise["sail_date"])) / 86_400_000);
    }
    const places = cruise && !str(body["places"]) ? { ok: true as const, stops: [] } : readPlaces(body["places"]);
    if (!places.ok) return bad("places", places.error);
    if (!isStage(stage)) return bad("stage", 'Pick "Prospect" or "Sale", then press the button again.');
    const others = (Array.isArray(body["others"]) ? (body["others"] as Row[]) : []).map((o) => ({ first_name: str(o?.["first_name"]), last_name: str(o?.["last_name"]) })).filter((o) => o.first_name || o.last_name).slice(0, 12);
    const half = others.find((o) => !o.first_name || !o.last_name);
    if (half) return bad("others", `Type the ${half.first_name ? "last" : "first"} name for "${half.first_name ?? half.last_name}" too, then press the button again.`);
    let pdf: Row | null = null;
    if (body["intake_id"]) {
      const { data, error } = UUID_RE.test(String(body["intake_id"])) ? await db().from("group_intakes").select("id, group_id, booking_kind, status, extracted").eq("id", body["intake_id"]).maybeSingle() : { data: null, error: null };
      if (error) throw new Error(`group_intakes: ${error.message}`);
      pdf = data as Row | null;
      if (!pdf || pdf["booking_kind"] !== "individual" || !isPiecesRead(pdf["extracted"])) return res.status(404).json({ success: false, error: "That PDF is not here any more. Drop it again." });
      if (pdf["group_id"]) return res.status(409).json({ success: false, on_booking: pdf["group_id"], error: "That PDF is already on a trip." });
    }
    const lang = body["lang"] === "es" ? "es" : "en", itinerary = places.stops;
    const name = (cruise ? [last, cruise["ship_name"], String(cruise["sail_date"]).slice(0, 7)].join(" — ") : `${first} ${last}: ${whereText({ itinerary })}`).slice(0, 180);

    const { data: mine, error: me } = await db().from("groups").select("id, name, status, slug").eq("booking_kind", "individual");
    if (me) throw new Error(`groups: ${me.message}`);
    const open = ((mine ?? []) as Row[]).filter((g) => !isClosed(g)), same = open.find((g) => String(g["name"]).toLowerCase() === name.toLowerCase())
      ?? (cruise ? (await sameBookingOnFile({ booking_number: null, email, ship: cruise["ship_name"], sail_date: cruise["sail_date"] }))?.booking as Row | undefined : undefined);
    if (same && body["new_booking"] !== true) return res.status(409).json({ success: false, same_booking: { id: same["id"], name: same["name"] }, error: `"${same["name"]}" is already on My Bookings. Open that one, or save this as a second trip.` });
    let group: Row | null = null;
    for (let n = 1; !group; n++) {
      const title = n === 1 ? name : `${name} (${n})`;
      if (open.some((g) => String(g["name"]).toLowerCase() === title.toLowerCase())) continue;
      const made = await db().from("groups").insert({ name: title, slug: slugify(title), booking_kind: "individual", status: OPEN_STATUS, lang, itinerary, ...(cruise ?? {}) }).select("*").single();
      if (made.error && (made.error.code !== "23505" || n > 30)) throw new Error(`groups: ${made.error.message}`);
      group = (made.data as Row | null) ?? null;
    }
    const id = String(group["id"]);
    void fillItineraryVisas(group);
    const { data: cabin, error: ce } = await db().from("group_cabins").insert({ group_id: id, status: CABIN_STATUS_OF[stage] }).select("id").single();
    if (ce) throw new Error(`group_cabins: ${ce.message}`);
    const people = [{ first_name: first, last_name: last, email, phone, is_lead: true }, ...others.map((o) => ({ ...o, email: null, phone: null, is_lead: false }))];
    const { error: te } = await db().from("group_travelers").insert(people.map((p) => ({ ...p, group_id: id, cabin_id: cabin.id, lang })));
    if (te) throw new Error(`group_travelers: ${te.message}`);
    const leadId = typeof body["lead_id"] === "string" && UUID_RE.test(body["lead_id"]) ? body["lead_id"] : null;
    const lead = await leadFromBooking({ leadId, bookingId: id, status: LEAD_STATUS_OF[stage], firstName: first, lastName: last, email, phone, lang, travelers: people.length, sailDate: cruise?.["sail_date"] ?? null, returnDate: cruise?.["return_date"] ?? null, ship: cruise?.["ship_name"] ?? whereText(group), line: cruise?.["cruise_line"] ?? null });
    if (lead) await db().from("group_travelers").update({ prospect_id: lead }).eq("group_id", id).eq("is_lead", true);
    const saved = await readBooking(id), reply = saved ? await ensureReply(saved) : null;
    if (pdf) { const { error: pe } = await db().from("group_intakes").update({ group_id: id, updated_at: new Date().toISOString() }).eq("id", pdf["id"]); if (pe) throw new Error(`group_intakes: ${pe.message}`); }
    return res.status(201).json({ success: true, id, name: group["name"], quote_id: reply?.["id"] ?? null });
  } catch (err) {
    return fail(req, res, err, "a new trip could not be made");
  }
});

router.post("/bookings/:id/stage", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? "");
    const stage = (req.body ?? {})["stage"];
    if (!UUID_RE.test(id)) return res.status(404).json({ success: false, error: "Unknown booking" });
    if (!isStage(stage)) return res.status(400).json({ success: false, error: 'Say "sale" or "prospect".' });
    const { data: g, error } = await db().from("groups").select("id, status").eq("id", id).eq("booking_kind", "individual").maybeSingle();
    if (error) throw new Error(error.message);
    if (!g) return res.status(404).json({ success: false, error: "Unknown booking" });
    if (isClosed(g)) return res.status(409).json({ success: false, error: CLOSED_REFUSAL });
    const { error: ce } = await db().from("group_cabins").update({ status: CABIN_STATUS_OF[stage] }).eq("group_id", id).in("status", ["held", "offered", "booked"]);
    if (ce) throw new Error(ce.message);
    await leadFollowsBooking(id, stage);
    const [b] = await loadBookings([id]);
    const reply = b ? await ensureReply(b) : null;
    const quote = reply ? quoteForStage((reply["quote"] ?? {}) as Row, stage, new Date().toISOString()) : null;
    if (quote) { const { error: qe } = await db().from("group_interests").update({ quote, updated_at: new Date().toISOString() }).eq("id", reply!["id"]); if (qe) throw new Error(`group_interests: ${qe.message}`); }
    return res.json({ success: true, stage });
  } catch (err) {
    return fail(req, res, err, "booking stage failed");
  }
});

router.get("/bookings/:id/documents/:did", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? ""); const did = String(req.params["did"] ?? "");
    if (!UUID_RE.test(id) || !UUID_RE.test(did)) return res.status(404).json({ success: false, error: "Unknown document" });
    const { data: d, error } = await db().from("group_documents").select("storage_path").eq("id", did).eq("group_id", id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!d?.storage_path) return res.status(404).json({ success: false, error: "Unknown document" });
    const { data: s, error: se } = await db().storage.from(BUCKET).createSignedUrl(d.storage_path, 600);
    if (se || !s?.signedUrl) throw new Error(se?.message ?? "no signed link");
    return res.json({ success: true, url: s.signedUrl });
  } catch (err) {
    return fail(req, res, err, "booking document link failed");
  }
});

router.post("/bookings/:id/close", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? "");
    const closed = (req.body ?? {})["closed"];
    if (!UUID_RE.test(id)) return res.status(404).json({ success: false, error: "Unknown booking" });
    if (typeof closed !== "boolean") return res.status(400).json({ success: false, error: 'Say closed: true to close the booking, or false to reopen it.' });
    const [b] = await loadBookings([id]);
    if (!b) return res.status(404).json({ success: false, error: "Unknown booking" });
    if (closed) {
      const why = closeRefusal(b.group, b.cabins, new Date().toISOString().slice(0, 10));
      if (why) return res.status(409).json({ success: false, error: why });
    }
    await ensureLead(b);
    const status = closed ? CLOSED_STATUS : OPEN_STATUS;
    if (b.group.status !== status) {
      const { error } = await db().from("groups").update({ status }).eq("id", id).eq("booking_kind", "individual");
      if (error) throw new Error(error.message);
      // A prospect who is not booking: the lead says so ("Closed, not booking"), and goes back to "Quote sent" on reopening.
      // A sale's lead stays "Booked" either way.
      if (closedAs(b.cabins) === "not-booking" && b.lead) {
        const { error: le } = await db().from("prospects").update({ status: closed ? "closed" : LEAD_STATUS_OF.prospect, updated_at: new Date().toISOString() }).eq("id", b.lead.id);
        if (le) logger.warn({ err: le.message, booking: id }, "bookings: the lead did not follow the booking's close");
      }
    }
    return res.json({ success: true, closed, closed_as: closedAs(b.cabins) });
  } catch (err) {
    return fail(req, res, err, "booking close failed");
  }
});

router.post("/bookings/:id/lead", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? "");
    if (!UUID_RE.test(id)) return res.status(404).json({ success: false, error: "Unknown booking" });
    const [b] = await loadBookings([id]);
    if (!b) return res.status(404).json({ success: false, error: "Unknown booking" });
    const lead = await ensureLead(b);
    return res.json({ success: true, lead_id: lead });
  } catch (err) {
    return fail(req, res, err, "booking lead failed");
  }
});

router.post("/bookings/:id/send", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? "");
    const body = (req.body ?? {}) as Row;
    if (!UUID_RE.test(id)) return res.status(404).json({ success: false, error: "Unknown booking" });
    const [b] = await loadBookings([id]);
    if (!b) return res.status(404).json({ success: false, error: "Unknown booking" });
    if (isClosed(b.group)) return res.status(409).json({ success: false, error: CLOSED_REFUSAL });
    const t = b.travelers.find((x) => x.id === body["traveler_id"]);
    if (!t) return res.status(400).json({ success: false, error: "Pick who the documents go to." });
    const to = String(t.email ?? "").trim();
    if (!EMAIL_OK.test(to)) return res.status(400).json({ success: false, field: "email", error: `${personName(t) || "This traveler"} has no email address on the booking. Type it in the Email box above, press Save, then press Send again.` });
    const cabin = b.cabins.find((c) => c.id === t.cabin_id) ?? b.cabins[0] ?? null;
    const sign = signChoices({ group: b.group, cabin, traveler: t, travelers: b.travelers, signatures: b.signatures }).choices;
    const read = readChoices({ documents: b.documents, signatures: b.signatures, travelerId: String(t.id) });
    const planned = planSend(body, { sign, read });
    if (!planned.ok) return res.status(400).json({ success: false, error: planned.error });
    const plan = planned.plan;
    // The advisor's signature on the documents to sign (Mark 2026-11-14): typed once, kept on the traveler's file.
    const advisorNeeded = plan.sign.length > 0 && !t.form_data?.advisor?.name;
    if (advisorNeeded && String(body["advisor_name"] ?? "").trim().toLowerCase() !== BUSINESS.agentName.toLowerCase()) {
      return res.status(400).json({ success: false, field: "advisor_name", error: `The documents to sign carry your signature as the advisor. Type your name, ${BUSINESS.agentName}, in the box beside Send, then press Send again.` });
    }
    if (!mailAllowed(to, process.env["GROUP_FORMS_MAIL_ALLOW"])) {
      const now = new Date().toISOString();
      await db().from("group_messages").insert({ group_id: id, cabin_id: t.cabin_id ?? null, traveler_id: t.id, audience: "client", template: "booking-documents", to_email: to, subject: "Travel documents (held)", status: "skipped", error: "held: this is the test site, which emails only its test addresses", created_at: now });
      return res.status(409).json({ success: false, held: true, error: `Held: this is the test site, and ${to} is not one of its test addresses. Nothing was sent.` });
    }

    const now = new Date().toISOString();
    const lang: "en" | "es" = t.lang === "es" || (t.lang == null && b.group.lang === "es") ? "es" : "en";
    const patch: Row = {};
    // what the links were before, put back if the email does not go out (the client's earlier links keep working)
    const { data: before, error: be } = await db().from("group_travelers")
      .select("packet_keys, form_token_hash, form_sent_at, docs_token_hash, docs_sent_at, docs_shared, checklist_token_hash, checklist_sent_at, copies_token_hash, copies_sent_at, form_data")
      .eq("id", t.id).single();
    if (be) throw new Error(`group_travelers: ${be.message}`);
    let signPart: { url: string; titles: string[] } | null = null;
    if (plan.sign.length) {
      const { token, hash } = issueToken();
      patch["packet_keys"] = plan.sign;
      patch["form_token_hash"] = hash;
      patch["form_sent_at"] = now;
      if (advisorNeeded) patch["form_data"] = { ...(t.form_data ?? {}), advisor: { name: BUSINESS.agentName, signed_at: now } };
      const titles = sign.filter((c) => plan.sign.includes(c.key)).map((c) => c.title.replace(/ \(the plan when one is chosen.*\)$/, ""));
      signPart = { url: formUrl(publicSite(), token), titles };
    }
    const readLinks: Array<{ title: string; url: string }> = [];
    const docIds = plan.read.filter((r) => r.id.startsWith("doc:")).map((r) => r.id.slice(4));
    if (docIds.length) {
      const { token, hash } = issueToken();
      Object.assign(patch, { docs_token_hash: hash, docs_sent_at: now, docs_shared: docIds });
      for (const r of plan.read.filter((x) => x.id.startsWith("doc:"))) readLinks.push({ title: lang === "es" && r.title.startsWith("The cruise line's confirmation") ? r.title.replace("The cruise line's confirmation", "La confirmación de la naviera") : r.title, url: docsUrl(publicSite(), token, r.id.slice(4)) });
    }
    if (plan.read.some((r) => r.id === "checklist")) {
      const { token, hash } = issueToken();
      Object.assign(patch, { checklist_token_hash: hash, checklist_sent_at: now });
      readLinks.push({ title: lang === "es" ? "Lista de pasaporte y documentos de viaje" : "Passport and travel document checklist", url: checklistUrl(publicSite(), token) });
    }
    if (plan.read.some((r) => r.id === "copies")) {
      const { token, hash } = issueToken();
      Object.assign(patch, { copies_token_hash: hash, copies_sent_at: now });
      const mine = b.signatures.filter((s) => s.traveler_id === t.id && s.pdf_path);
      for (const s of mine) readLinks.push({ title: `${DOC_SPECS[s.doc_key]?.title ?? s.doc_key} (${lang === "es" ? "firmado" : "signed"})`, url: copiesUrl(publicSite(), token, String(s.id)) });
      if (mine.length > 1) readLinks.push({ title: lang === "es" ? `Los ${mine.length} documentos firmados en un solo archivo (ZIP)` : `All ${mine.length} signed documents in one file (ZIP)`, url: copiesAllUrl(publicSite(), token) });
    }

    // The links are stored first, so they work the moment the email arrives.
    const { error: ue } = await db().from("group_travelers").update(patch).eq("id", t.id);
    if (ue) throw new Error(`group_travelers: ${ue.message}`);
    const mail = bookingDocsEmail({ lang, firstName: String(t.first_name ?? ""), trip: tripLine(b.group, lang), noCruise: noCruise(b.group), note: plan.note, sign: signPart, read: readLinks });
    const ok = await sendMail({ to, subject: mail.subject, html: mail.html, text: mail.text, fromName: BUSINESS.agentName, replyTo: BUSINESS.email });
    await db().from("group_messages").insert({
      group_id: id, cabin_id: t.cabin_id ?? null, traveler_id: t.id, audience: "client", template: "booking-documents",
      to_email: to, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? now : null, error: ok ? null : "mail sender refused or was unreachable",
    });
    if (!ok) {
      // every link and choice goes back to what it was
      const undo: Row = {};
      for (const k of Object.keys(patch)) undo[k] = (before as Row)[k] ?? null;
      await db().from("group_travelers").update(undo).eq("id", t.id);
      return res.status(502).json({ success: false, error: "The email did not go out. Nothing was sent; press Send again in a minute." });
    }
    // a sale's paperwork is out to the client: the quote page stops taking changes, as it does for a group guest (a prospect's quote stays open)
    if (plan.sign.length && stageOf(b.cabins) === "sale" && leadTraveler(b.travelers)?.id === t.id) {
      const reply = await ensureReply(b);
      if (reply) await db().from("group_interests").update({ quote: { ...((reply["quote"] ?? {}) as Row), paperwork: "sent" }, updated_at: now }).eq("id", reply["id"]);
    }
    // a booking the client was sent documents for: the lead's step follows when it was still "new" or "contacted"
    await db().from("prospects").update({ status: LEAD_STATUS_OF[stageOf(b.cabins)], updated_at: now }).eq("booking_id", id).in("status", ["new", "contacted"]);
    logger.info({ booking: id, traveler: t.id, sign: plan.sign.length, read: plan.read.length }, "bookings: documents emailed to the traveler's own address");
    return res.json({ success: true, sentTo: to, subject: mail.subject, sign: plan.sign.length, read: readLinks.length });
  } catch (err) {
    return fail(req, res, err, "booking documents send failed");
  }
});

router.post("/bookings/:id/payments/:pid/paid", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? ""), pid = String(req.params["pid"] ?? "");
    const paid = (req.body ?? {})["paid"];
    if (!UUID_RE.test(id) || !UUID_RE.test(pid)) return res.status(404).json({ success: false, error: "Unknown payment" });
    if (typeof paid !== "boolean") return res.status(400).json({ success: false, error: "Say paid: true, or false to take it back." });
    const { data: g, error: ge } = await db().from("groups").select("id, status").eq("id", id).eq("booking_kind", "individual").maybeSingle();
    if (ge) throw new Error(ge.message);
    if (!g) return res.status(404).json({ success: false, error: "Unknown booking" });
    if (isClosed(g)) return res.status(409).json({ success: false, error: CLOSED_REFUSAL });
    const now = new Date().toISOString();
    const { data, error } = await db().from("group_payments").update({ paid_at: paid ? now : null, updated_at: now }).eq("id", pid).eq("group_id", id).select("id").maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ success: false, error: "Unknown payment" });
    if (paid) await clearPaymentItems(pid);
    return res.json({ success: true, paid });
  } catch (err) {
    return fail(req, res, err, "booking payment failed");
  }
});

router.post("/bookings/:id/home", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? ""), body = (req.body ?? {}) as Row;
    if (!UUID_RE.test(id) || !UUID_RE.test(String(body["traveler_id"] ?? ""))) return res.status(404).json({ success: false, error: "Unknown booking" });
    const home = String(body["city_state_zip"] ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (home && !/^[^,]+, ?[A-Za-z]{2} \d{5}(-\d{4})?$/.test(home)) return res.status(400).json({ success: false, field: "home", error: "Type the home as city, state and ZIP, like this: Raleigh, NC 27601. Then press Save again." });
    const dob = String(body["dob"] ?? "").trim();
    const today = new Date().toISOString().slice(0, 10);
    if (dob && (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(Date.parse(`${dob}T12:00:00Z`)) || dob > today || dob < "1900-01-01")) return res.status(400).json({ success: false, field: "dob", error: "That birth date does not look right. Check it, then press Save again." });
    const [b] = await loadBookings([id]);
    const t = b?.travelers.find((x) => x.id === body["traveler_id"]);
    if (!t) return res.status(404).json({ success: false, error: "Unknown booking" });
    const { error } = await db().from("group_travelers").update({
      ...("dob" in body ? { dob: dob || null } : {}),
      ...("city_state_zip" in body ? { form_data: { ...(t.form_data ?? {}), city_state_zip: home || null } } : {}),
    }).eq("id", t.id);
    if (error) throw new Error(error.message);
    return res.json({ success: true });
  } catch (err) {
    return fail(req, res, err, "booking home failed");
  }
});

export default router;
