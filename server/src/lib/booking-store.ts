// booking-store.ts — the writes behind an individual booking's path (rules: lib/booking-path.ts). Used by routes/bookings.ts (My Bookings),
// routes/group-intake.ts (a confirmation dropped on a booking) and the daily job in index.ts.
import { createAction, resolveActionsForSource } from "./actions";
import { bookingReply, cabinPatch, filledOnly, findSameBooking, matchTravelers, mergePayments, paymentAlerts, quoteAfterUpdate, type OnFile } from "./booking-path";
import { LEAD_STATUS_OF, bookingTotal, isClosed, leadTraveler, personName, stageOf, tripLine, type Stage } from "./bookings";
import { logger } from "./logger";
import { noCruise, tripDates } from "./no-cruise";
import { getSupabase } from "./persistence";

type Row = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): any => getSupabase();
const must = <T>(r: { data?: unknown; error?: { message: string } | null }, what: string): T => { if (r.error) throw new Error(`${what}: ${r.error.message}`); return r.data as T; };

const opening = new Map<string, Promise<Row | null>>();
/**
 * The booking's own reply row, made the first time it is asked for: with it the booking uses the group's quote page, Allianz and quote email as they
 * are. null = nobody is named on the booking yet (a reply belongs to a person). Two reads at once make one row.
 */
export function ensureReply(b: { group: Row; cabins: Row[]; travelers: Row[] }, intakeId: string | null = null): Promise<Row | null> {
  const id = String(b.group["id"]);
  const running = opening.get(id);
  if (running) return running;
  const work = (async () => {
    const lead = leadTraveler(b.travelers);
    if (!lead) return null;
    const have = (must<Row[]>(await db().from("group_interests").select("*").eq("group_id", id).order("created_at", { ascending: true }), "group_interests") ?? [])[0] ?? null;
    if (have) {
      if (have["traveler_id"]) return have;
      must(await db().from("group_interests").update({ traveler_id: lead["id"], updated_at: new Date().toISOString() }).eq("id", have["id"]), "group_interests");
      return { ...have, traveler_id: lead["id"] };
    }
    const row = bookingReply({
      groupId: id, lead, category: b.cabins[0]?.["category"] ?? null, party: Math.max(1, b.travelers.length), stage: stageOf(b.cabins),
      lang: lead["lang"] === "es" ? "es" : "en", intakeId: intakeId ?? b.group["source_intake_id"] ?? null,
      paperworkSent: b.travelers.some((t) => t["form_sent_at"]), now: new Date().toISOString(),
    });
    return must<Row>(await db().from("group_interests").insert(row).select("*").single(), "group_interests");
  })().finally(() => opening.delete(id));
  opening.set(id, work);
  return work;
}

/** The booking's lead follows its stage. Never throws: the booking is saved either way. */
export async function leadFollowsBooking(bookingId: string, stage: Stage): Promise<void> {
  const { error } = await db().from("prospects").update({ status: LEAD_STATUS_OF[stage], updated_at: new Date().toISOString() }).eq("booking_id", bookingId);
  if (error) logger.warn({ err: error.message, booking: bookingId }, "bookings: the lead did not follow the booking's stage");
}

/** The open booking this document belongs to, or null when it is new. */
export async function sameBookingOnFile(doc: { booking_number: string | null; email: string | null; ship: string | null; sail_date: string | null }): Promise<ReturnType<typeof findSameBooking>> {
  const groups = must<Row[]>(await db().from("groups").select("id, name, status, ship_name, sail_date").eq("booking_kind", "individual"), "groups") ?? [];
  if (!groups.length) return null;
  const ids = groups.map((g) => g["id"]);
  const cabins = must<Row[]>(await db().from("group_cabins").select("group_id, booking_number").in("group_id", ids), "group_cabins") ?? [];
  const leads = must<Row[]>(await db().from("group_travelers").select("group_id, email, is_lead").in("group_id", ids), "group_travelers") ?? [];
  const list: OnFile[] = groups.map((g) => ({
    id: String(g["id"]), name: String(g["name"] ?? ""), closed: isClosed(g), ship: g["ship_name"] ?? null, sail_date: g["sail_date"] ?? null,
    booking_number: cabins.find((c) => c["group_id"] === g["id"] && c["booking_number"])?.["booking_number"] ?? null,
    email: leads.find((t) => t["group_id"] === g["id"] && t["is_lead"])?.["email"] ?? null,
  }));
  return findSameBooking(list, doc);
}

/** What a booking holds today, for the update. null = there is no individual booking with that id. */
export async function readBooking(id: string): Promise<{ group: Row; cabins: Row[]; travelers: Row[]; payments: Row[]; travel: Row[] } | null> {
  const group = must<Row | null>(await db().from("groups").select("*").eq("id", id).eq("booking_kind", "individual").maybeSingle(), "groups");
  if (!group) return null;
  const list = async (table: string) => must<Row[]>(await db().from(table).select("*").eq("group_id", id).order("created_at", { ascending: true }), table) ?? [];
  const [cabins, travelers, payments, travel] = [await list("group_cabins"), await list("group_travelers"), await list("group_payments"), await list("group_travel")];
  return { group, cabins, travelers, payments, travel };
}

/** A trip with no cruise starts and ends with its pieces: its dates follow them each time they are saved (lib/no-cruise.ts). */
export async function tripDatesFollow(group: Row, chosen: Row[]): Promise<void> {
  const next = tripDates(chosen), day = (v: unknown) => (v ? String(v).slice(0, 10) : null);
  if (!noCruise(group) || (day(group["sail_date"]) === next.sail_date && day(group["return_date"]) === next.return_date)) return;
  must(await db().from("groups").update({ ...next, updated_at: new Date().toISOString() }).eq("id", group["id"]).eq("booking_kind", "individual"), "groups");
}

/** The booking's price was changed on the quote screen: its open final payment follows (the client's reminder carries that amount). */
export async function settlePayments(id: string): Promise<void> {
  const b = await readBooking(id);
  if (!b) return;
  for (const u of mergePayments(b.payments, [], bookingTotal(b.group, b.cabins)).update) must(await db().from("group_payments").update({ ...u.patch, updated_at: new Date().toISOString() }).eq("id", u.id), "group_payments");
}

export interface UpdateInput {
  intake: Row; stage: Stage;
  /** the booking file's columns as Mark checked them, with the document's terms */
  groupRow: Row;
  cabin: Row | null;
  /** the people on the document, the first one first */
  travelers: Row[];
  client: { email: string | null; phone: string | null };
  travel: Row[];
  /** the document's payment lines, worked out from the booking as it will stand */
  schedule: (b: { group: Row; cabins: Row[] }) => Row[];
}

/**
 * A second confirmation (or a new quote) brings the booking it belongs to up to date: the trip, the cabin, the stage, the people, the travel, the payments,
 * the PDF on file, the lead and the quote. Nothing is removed, and a blank on the document never wipes what is on file. Answers what changed, in words.
 */
export async function updateBooking(b: NonNullable<Awaited<ReturnType<typeof readBooking>>>, input: UpdateInput): Promise<{ group: Row; notes: string[] }> {
  const id = String(b.group["id"]), now = new Date().toISOString(), notes: string[] = [];
  const before = bookingTotal(b.group, b.cabins);
  const reply = await ensureReply(b);

  const { terms, ...rest } = input.groupRow;
  const patch = filledOnly(rest);
  for (const k of ["booking_kind", "source_intake_id", "status", "lang"]) delete patch[k];
  if (b.group["notes"]) delete patch["notes"];   // his own notes on the booking stay
  // a trip that had no cruise gets one: its places and dates were worked out from its pieces, and from here on they are the cruise's
  const gainsCruise = noCruise(b.group) && !!(patch["cruise_line"] || patch["ship_name"]);
  const group = must<Row>(await db().from("groups").update({ ...(gainsCruise ? { itinerary: [], sail_date: null, return_date: null } : {}), ...patch, terms: { ...(b.group["terms"] ?? {}), ...filledOnly(terms ?? {}) }, updated_at: now }).eq("id", id).select("*").single(), "groups");

  let cabin = b.cabins[0] ?? null;
  if (cabin) cabin = must<Row>(await db().from("group_cabins").update({ ...cabinPatch(cabin, input.cabin, input.stage), updated_at: now }).eq("id", cabin["id"]).select("*").single(), "group_cabins");
  else cabin = must<Row>(await db().from("group_cabins").insert({ ...(input.cabin ?? {}), ...cabinPatch({}, input.cabin, input.stage), group_id: id }).select("*").single(), "group_cabins");
  const cabins = [cabin!, ...b.cabins.slice(1)];

  const people = matchTravelers(b.travelers, input.travelers);
  const lead = leadTraveler(b.travelers);
  for (const { id: tid, row } of people.same) {
    const old = b.travelers.find((t) => String(t["id"]) === tid)!;
    const fill = Object.fromEntries(["middle_name", "loyalty_number", "notes"].filter((k) => row[k] && !old[k]).map((k) => [k, row[k]]));
    if (Object.keys(fill).length) must(await db().from("group_travelers").update(fill).eq("id", tid), "group_travelers");
  }
  if (people.added.length) {
    must(await db().from("group_travelers").insert(people.added.map((t, i) => ({ ...t, group_id: id, cabin_id: cabin!["id"], is_lead: !lead && i === 0 }))), "group_travelers");
    notes.push(`Added to the booking: ${people.added.map(personName).join(", ")}.`);
  }
  if (people.left.length) notes.push(`Not on the new document, still on the booking: ${people.left.map(personName).join(", ")}. Take them off on the full booking file if they are not going.`);
  const contact = filledOnly({ email: input.client.email, phone: input.client.phone });
  if (lead && Object.keys(contact).length) must(await db().from("group_travelers").update(contact).eq("id", lead["id"]), "group_travelers");

  // a flight, hotel or transfer the document prints again is the line already on file; only one it does not have is added
  const place = (t: Row) => ["kind", "direction", "from_place", "to_place"].map((k) => String(t[k] ?? "").toLowerCase()).join("|");
  const travel = input.travel.filter((t) => !b.travel.some((x) => place(x) === place(t)));
  if (travel.length) must(await db().from("group_travel").insert(travel.map((t) => ({ ...t, group_id: id }))), "group_travel");

  const after = bookingTotal(group, cabins);
  const pay = mergePayments(b.payments, input.schedule({ group, cabins }).map((p) => ({ ...p, group_id: id, cabin_id: cabin!["id"] })), after);
  for (const u of pay.update) must(await db().from("group_payments").update({ ...u.patch, updated_at: now }).eq("id", u.id), "group_payments");
  if (pay.insert.length) must(await db().from("group_payments").insert(pay.insert), "group_payments");

  must(await db().from("group_documents").insert({
    group_id: id, kind: "confirmation", title: input.intake["filename"], status: "filed", owner: "mark", completed_at: now, storage_path: input.intake["storage_path"],
    notes: "A newer confirmation or quote, dropped on the booking",
  }), "group_documents");

  const priceChanged = gainsCruise || (before !== null && after !== null && Math.abs(before - after) >= 0.005);
  if (reply) {
    const quote = quoteAfterUpdate((reply["quote"] ?? {}) as Row, { stage: input.stage, intakeId: String(input.intake["id"]), category: cabin!["category"] ?? null, party: Math.max(1, b.travelers.length + people.added.length), priceChanged, now });
    must(await db().from("group_interests").update({ quote, updated_at: now }).eq("id", reply["id"]), "group_interests");
    for (const k of ["group-price-change", "group-price-ok"]) await resolveActionsForSource("lead", `${k}-${reply["id"]}`, "done");
  } else await ensureReply({ group, cabins, travelers: (await readBooking(id))?.travelers ?? [] }, String(input.intake["id"]));
  await leadFollowsBooking(id, input.stage);

  const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
  if (gainsCruise) notes.unshift("This trip now has a cruise on it. The client sees it once you email the proposal again.");
  else if (priceChanged) notes.unshift(`The total went from ${money(before!)} to ${money(after!)}.`);
  const trip = ["ship_name", "sail_date", "return_date"].some((k) => b.group[k] && group[k] && String(b.group[k]) !== String(group[k]));
  if (b.travelers.some((t) => t["form_sent_at"]) && (priceChanged || trip)) notes.push("The client already has paperwork with the earlier details. Send the documents again so they sign the new ones.");
  return { group, notes };
}

// ── Payment reminders for Mark ────────────────────────────────────────────────

export const PAYMENT_ACTION = "booking_payment";
/** Once a day: a sale whose payment is due within three days, or late, is one item on Mark's list; an item whose payment is in (or whose booking closed) is taken off. */
export async function bookingPaymentTick(today: string): Promise<{ bookings: number; added: number; cleared: number }> {
  const out = { bookings: 0, added: 0, cleared: 0 };
  const groups = (must<Row[]>(await db().from("groups").select("*").eq("booking_kind", "individual"), "groups") ?? []).filter((g) => !isClosed(g));
  const asked = must<Row[]>(await db().from("actions").select("source_ref, status").eq("type", PAYMENT_ACTION), "actions") ?? [];
  const live = new Set<string>();
  for (const g of groups) {
    const b = await readBooking(String(g["id"]));
    if (!b || stageOf(b.cabins) !== "sale") continue;
    out.bookings++;
    for (const a of paymentAlerts({ client: personName(leadTraveler(b.travelers)) || String(g["name"]), trip: tripLine(g, "en"), payments: b.payments }, today)) {
      live.add(a.ref);
      if (asked.some((x) => x["source_ref"] === a.ref)) continue;   // said once, even after he closes the item
      const made = await createAction({ type: PAYMENT_ACTION, source_ref: a.ref, title: a.title, body: a.body, buttons: [{ label: "Open the booking", href: `/bookings?open=${g["id"]}` }] });
      if (made.created) out.added++;
    }
  }
  for (const x of asked) if (x["status"] === "pending" && !live.has(String(x["source_ref"]))) { await resolveActionsForSource(PAYMENT_ACTION, String(x["source_ref"]), "done"); out.cleared++; }
  return out;
}

/** The payment is in: its items leave Mark's list now, not at the next daily run. */
export async function clearPaymentItems(paymentId: string): Promise<void> {
  const rows = must<Row[]>(await db().from("actions").select("source_ref").eq("type", PAYMENT_ACTION).eq("status", "pending"), "actions") ?? [];
  for (const r of rows) if (String(r["source_ref"]).startsWith(`${paymentId}:`)) await resolveActionsForSource(PAYMENT_ACTION, String(r["source_ref"]), "done");
}

/** A piece filled from a supplier's PDF was saved: the PDF's line says which piece it became, so it stops waiting on Mark's screen (lib/piece-extract.ts). */
export async function markQuotesUsed(groupId: string, used: Array<{ source: string; piece: string }>): Promise<void> {
  for (const { source, piece } of used) {
    const [id, n] = source.split(":") as [string, string];
    const row = must<Row | null>(await db().from("group_intakes").select("id, extracted").eq("id", id).eq("group_id", groupId).maybeSingle(), "group_intakes");
    const x = row?.["extracted"], pieces = x?.reads === "pieces" && Array.isArray(x.pieces) ? (x.pieces as Row[]) : [];
    if (!pieces[Number(n)]) continue;
    must(await db().from("group_intakes").update({ extracted: { ...x, skipped: false, pieces: pieces.map((p, i) => (i === Number(n) ? { ...p, used_as: piece } : p)) }, updated_at: new Date().toISOString() }).eq("id", id), "group_intakes");
  }
}
