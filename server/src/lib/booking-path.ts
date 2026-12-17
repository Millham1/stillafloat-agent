// booking-path.ts — the path an individual booking walks (Mark 2026-12-16, of "Lead → Quote → Client answers → Book and send paperwork →
// Signed → Reminders → Closed": "Yes, that matches"). Pure: no database, no clock.
//
// Nothing here is a second way of working. An individual booking carries one reply row (group_interests), exactly as a group guest does, so the
// quote page, "Book It / I need changes", Allianz and the quote email are the group's own (routes/group-details.ts). What this file holds:
//   bookingReply       that row, for a client who never filled in a group page
//   bookingPath        the step the booking is on, and what it needs from Mark
//   mergePayments …    a second confirmation brings the same booking up to date instead of making another one
// The writes are lib/booking-store.ts; the routes are routes/bookings.ts and routes/group-intake.ts.
import { CABIN_STATUS_OF, closedAs, isClosed, leadTraveler, stageOf, tripEnd, type Stage } from "./bookings";
import { fmtLong } from "./group-document-kit";
import { noCruise } from "./no-cruise";

type Row = Record<string, any>;
const cents = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

// ── The reply row ─────────────────────────────────────────────────────────────

/** Mark's yes for a sale: the client agreed before the booking was entered, so the price needs no "Book It". */
export const soldPrice = (now: string): Row => ({ sent: null, sent_at: null, approved_at: now, approved_how: "mark", changes: [], changes_open: false, protection: null });

/** The reply row of an individual booking. The quote is an empty one of version 1: there were no group choices, the price is the cabin's. */
export function bookingReply(input: { groupId: string; lead: Row; category: string | null; party: number; stage: Stage; lang: "en" | "es"; intakeId: string | null; paperworkSent: boolean; now: string }): Row {
  const { lead, now } = input;
  return {
    group_id: input.groupId, first_name: lead["first_name"] || lead["last_name"] || "Client", last_name: lead["last_name"] ?? null, email: lead["email"] ?? null, phone: lead["phone"] ?? null,
    lang: input.lang, guests: input.party, status: "contacted", traveler_id: lead["id"], prospect_id: lead["prospect_id"] ?? null, quote_requested_at: now,
    quote: {
      version: 1, computed_at: now, answers: { cabin: input.category ?? "", flexpay: false, drinks: null, insurance: "", travel: [], needs: {} },
      category: input.category ?? "", cabinKey: "", party: input.party, lines: [], total: 0, totalText: "", toQuote: [],
      deposit: null, depositText: null, depositPerPersonText: null, balance: null, balanceText: null, finalPaymentText: null, note: "", flexpay: false,
      paperwork: input.stage === "sale" && input.paperworkSent ? "sent" : "booking",
      ...(input.intakeId ? { carrier_intake_id: input.intakeId } : {}),
      ...(input.stage === "sale" ? { price: soldPrice(now) } : {}),
    },
  };
}

const priceOf = (reply: Row | null): Row => {
  const p = reply?.["quote"] && typeof reply["quote"] === "object" ? (reply["quote"] as Row)["price"] : null;
  return p && typeof p === "object" ? (p as Row) : {};
};

/** The reply's quote after Mark presses Sale or Prospect: a sale is a yes; back to prospect takes back only a yes Mark recorded himself. null = nothing changes. */
export function quoteForStage(quote: Row, stage: Stage, now: string): Row | null {
  const price = (quote["price"] && typeof quote["price"] === "object" ? quote["price"] : {}) as Row;
  if (stage === "sale") return price["approved_at"] ? null : { ...quote, price: { ...soldPrice(now), ...price, approved_at: now, approved_how: "mark", changes_open: false } };
  if (!price["approved_at"] || price["approved_how"] !== "mark") return null;
  return { ...quote, paperwork: "booking", price: { ...price, approved_at: null, approved_how: null } };
}

/** The reply's quote after a new confirmation or quote was accepted onto the booking. A prospect's changed price is a new quote: an earlier yes no longer
 *  counts, and the path asks for the quote email again (requoted_at; the next quote email drops it, routes/group-details.ts). */
export function quoteAfterUpdate(quote: Row, input: { stage: Stage; intakeId: string; category: string | null; party: number; priceChanged: boolean; now: string }): Row {
  const price = (quote["price"] && typeof quote["price"] === "object" ? quote["price"] : {}) as Row;
  const next: Row = { ...quote, carrier_intake_id: input.intakeId, party: input.party, ...(input.category ? { category: input.category } : {}) };
  if (input.stage === "sale") return quoteForStage(next, "sale", input.now) ?? next;
  if (!price["sent_at"] && !price["approved_at"]) return next;
  if (!input.priceChanged && price["changes_open"] !== true) return next;
  return { ...next, price: { ...price, approved_at: null, approved_how: null, protection: null, requoted_at: input.now } };
}

// ── The step ──────────────────────────────────────────────────────────────────

export const PATH_STEPS = ["Lead", "Quote", "Client answers", "Book and send paperwork", "Signed", "Reminders", "Closed"] as const;
/** What the one button on the path opens. */
/** "sale" records the sale itself (a trip with no cruise has no cruise line's confirmation to drop). */
export type PathAction = "file" | "quote" | "confirmation" | "documents" | "payments" | "close" | "sale";
export interface PathView {
  /** index into PATH_STEPS; every step before it is done */
  step: number;
  status: string;
  next: string;
  on: "mark" | "client" | "done";
  action: PathAction | null;
  /** other things the booking needs from Mark, each saying what to do */
  also: string[];
}

const DAY = 86_400_000;
const daysTo = (from: string, to: string) => Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / DAY);
const PAYMENT_WORD: Record<string, string> = { deposit: "deposit", final: "final payment" };
const paymentWord = (p: Row) => PAYMENT_WORD[String(p["kind"])] ?? "payment";

export interface DuePayment { id: string; what: string; amount: number; due: string; days: number }
/** The unpaid payments of a booking that carry an amount and a date, soonest first. days: until it is due (negative = late). */
export function duePayments(payments: Row[], today: string): DuePayment[] {
  return payments.filter((p) => !p["paid_at"] && p["due_date"] && (num(p["amount"]) ?? 0) > 0)
    .map((p) => ({ id: String(p["id"]), what: paymentWord(p), amount: Number(p["amount"]), due: String(p["due_date"]).slice(0, 10), days: daysTo(today, String(p["due_date"])) }))
    .sort((a, b) => a.due.localeCompare(b.due));
}

const NOT_SENT: Record<string, string> = { held: "this site may not email that address", "no-email": "there is no email address on the booking", failed: "the mail service refused it" };

export function bookingPath(b: { group: Row; cabins: Row[]; travelers: Row[]; payments: Row[]; reply: Row | null; signed: number; required: number }, today: string): PathView {
  const { group, cabins, travelers } = b;
  const at = (step: number, status: string, next: string, on: PathView["on"], action: PathAction | null, also: string[] = []): PathView => ({ step, status, next, on, action, also });
  const sale = stageOf(cabins) === "sale";
  if (isClosed(group)) return at(6, closedAs(cabins) === "travel-completed" ? "Closed: travel completed" : "Closed: not booking", "Nothing: closed", "done", null);

  const client = leadTraveler(travelers);
  if (!client) return at(1, "Nobody is named on this booking", "Add the client's name on the full booking file", "mark", "file");
  const also: string[] = [];
  if (!client["email"]) also.push("There is no email address for the client, so no quote, paperwork or reminder can reach them. Type it under Travelers and press Save.");

  const price = priceOf(b.reply), unsent = Array.isArray(price["unsent"]) ? (price["unsent"] as unknown[]).map(String) : [];
  const last = price["changes_open"] === true && Array.isArray(price["changes"]) ? (price["changes"] as Row[]).at(-1) : undefined;
  const names = (Array.isArray(last?.["items"]) ? (last!["items"] as Row[]) : []).map((x) => String(x["title"]));
  const none = noCruise(group);   // no cruise on it: every step reads its pieces instead of a cruise line's booking (lib/no-cruise.ts)
  const pieces = none ? (Array.isArray(client["form_data"]?.["trip"]?.["chosen"]) ? (client["form_data"]["trip"]["chosen"] as Row[]) : []) : [];
  if (sale) {
    if ((b.reply?.["quote"] as Row | null)?.["paperwork"] !== "sent") {
      if (last) also.push(`The client asked for changes on the proposal: ${names.length ? names.join("; ") : `"${String(last["text"] ?? "")}"`}. Update it under "The quote or proposal", then email it again.`);
      else if (unsent.length) also.push(`Changed since the client last saw the proposal: ${unsent.join("; ")}. Email it again under "The quote or proposal".`);
    }
    const end = tripEnd(group);
    if (end && end <= today) return at(5, `Home since ${fmtLong(end)}`, "Close the booking: travel completed", "mark", "close", also);
    for (const p of duePayments(b.payments, today)) {
      if (p.days < 0) also.push(`The ${p.what} of ${usd(p.amount)} was due ${fmtLong(p.due)} and is not marked paid. Press "Mark paid" if it is in; if not, call them.`);
      else if (p.days <= 14) also.push(`The ${p.what} of ${usd(p.amount)} is due ${fmtLong(p.due)}. Press "Mark paid" once it is in.`);
    }
    const toBook = pieces.filter((p) => !p["confirmation"]).map((p) => String(p["label"] ?? p["kind"]));
    if (!none && !cabins.some((c) => c["booking_number"])) return at(3, "Sold, with no cruise line booking number yet", "Book it with the cruise line, then drop their confirmation here", "mark", "confirmation", also);
    const quote = (b.reply?.["quote"] ?? {}) as Row;
    const out = quote["paperwork"] === "sent" || travelers.some((t) => t["form_sent_at"]);
    if (!out && none && !pieces.length) return at(3, "Sold, with nothing on the trip yet", "Add the flights, hotels and everything else on it", "mark", "quote", also);
    if (!out && toBook.length) return at(3, `Sold, still to be booked: ${toBook.join("; ")}`, "Book each one, then type its confirmation number on it and save", "mark", "quote", also);
    if (!out) return at(3, none ? "Every piece is booked" : "Booked with the cruise line", "Send the client the documents to sign", "mark", "documents", also);
    if (b.signed < b.required) return at(4, `Paperwork is out: ${b.signed} of ${b.required} signed`, "Waiting on the client: signatures", "client", null, also);
    const due = duePayments(b.payments, today)[0];
    return at(5, "Everything is signed", due && due.days >= 0 ? `Nothing for you today. Next: the ${due.what} of ${usd(due.amount)}, due ${fmtLong(due.due)}` : "Nothing for you until the trip", "done", null, also);
  }

  const sail = group["sail_date"] ? String(group["sail_date"]).slice(0, 10) : null;
  if (sail && sail < today) return at(2, none ? `The trip was to start ${fmtLong(sail)}` : `The sailing left ${fmtLong(sail)}`, "Close it: not booking", "mark", "close");
  if (unsent.length && !last) return at(1, `${price["approved_at"] ? "Said yes, then it changed" : "Changed since the client saw it"}: ${unsent.join("; ")}`, "Email the updated proposal, so they answer the new one", "mark", "quote", also);
  if (price["approved_at"]) return at(3, price["approved_how"] === "mark" ? "Said yes (you recorded it)" : "Said Book It", none ? "Press Sale, then book each piece" : "Book it with the cruise line, then drop their confirmation here and pick Sale", "mark", none ? "sale" : "confirmation", also);
  if (none && !pieces.length) return at(1, "Nothing is on the proposal yet", "Add the flights, hotels and everything else on it", "mark", "quote", also);
  if (names.length) return at(1, `Asked for changes: ${names.join("; ")}`, unsent.length ? "Finish the pieces they named, then email the proposal again" : "Update the pieces they named, then email the proposal again", "mark", "quote", also);
  if (price["requoted_at"]) return at(1, "New quote on the booking since the last quote email", "Check the price, then email the quote again", "mark", "quote", also);
  if (price["changes_open"] === true) {
    const said = Array.isArray(price["changes"]) ? String((price["changes"] as Row[]).at(-1)?.["text"] ?? "") : "";
    return at(1, said ? `Asked for changes: "${said}"` : "Asked for changes", none ? "Update the pieces, then email the proposal again" : "Re-quote with the cruise line, drop the new quote here, then email it", "mark", none ? "quote" : "confirmation", also);
  }
  if (!price["sent_at"]) return at(1, `The ${none ? "proposal" : "quote"} has not been emailed`, `Check the price, then email the ${none ? "proposal" : "quote"}`, "mark", "quote", also);
  if (price["sent"] !== "sent") return at(1, `The quote email did not go out: ${NOT_SENT[String(price["sent"])] ?? "no reason kept"}`, "Email the quote again", "mark", "quote", also);
  return at(2, "Quote emailed", "Waiting on the client: Book It or changes", "client", null, also);
}

// ── A new confirmation for the same booking ───────────────────────────────────

const key = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
/** The same person on two documents: the same last name, and the same first word of the first name ("MARY ANN SMITH" and "Mary Smith"). */
export function samePerson(a: Row, b: Row): boolean {
  const first = (r: Row) => key(r["first_name"]).split(" ")[0] ?? "";
  return !!first(a) && first(a) === first(b) && key(a["last_name"]) === key(b["last_name"]);
}

/** The travelers of a new document against those on the booking: who is there already, who is new, who the document no longer names (never removed here). */
export function matchTravelers(onFile: Row[], onDocument: Row[]): { same: Array<{ id: string; row: Row }>; added: Row[]; left: Row[] } {
  const rest = [...onFile];
  const same: Array<{ id: string; row: Row }> = [], added: Row[] = [];
  for (const row of onDocument) {
    const i = rest.findIndex((t) => samePerson(t, row));
    if (i < 0) { added.push(row); continue; }
    same.push({ id: String(rest.splice(i, 1)[0]!["id"]), row });
  }
  return { same, added, left: onDocument.length ? rest : [] };
}

/** The payment lines of a new document laid over the ones on the booking. A line that is paid stays as it is; an open one takes the new amount and date
 *  (and keeps its id, so a reminder already sent is not sent again); a payment the document says is in pays its line; nothing is ever removed.
 *  With the booking's total known, the open final payment is what is left after every other line: a deposit the cruise line already took is not asked for
 *  twice (the client's payment reminder carries this amount). A new booking is the same thing with nothing on file. */
export function mergePayments(onFile: Row[], fresh: Row[], total: number | null): { update: Array<{ id: string; patch: Row }>; insert: Row[] } {
  const rest = [...onFile];
  const take = (f: (r: Row) => boolean): Row | undefined => { const i = rest.findIndex(f); return i < 0 ? undefined : rest.splice(i, 1)[0]; };
  const same = (a: unknown, b: unknown) => num(a) !== null && num(b) !== null && Math.abs(Number(a) - Number(b)) < 0.005;
  const update: Array<{ id: string; patch: Row }> = [], insert: Row[] = [];
  for (const r of [...fresh].sort((a, b) => Number(!!b["paid_at"]) - Number(!!a["paid_at"]))) {
    if (r["paid_at"]) {
      if (take((x) => !!x["paid_at"] && same(x["amount"], r["amount"]))) continue;   // on file as paid already
      const open = take((x) => !x["paid_at"] && same(x["amount"], r["amount"]));
      if (open) update.push({ id: String(open["id"]), patch: { paid_at: r["paid_at"], method_note: r["method_note"] ?? null, confirmation_ref: r["confirmation_ref"] ?? null } });
      else insert.push(r);
      continue;
    }
    const open = take((x) => !x["paid_at"] && x["kind"] === r["kind"]);
    if (open) {
      const patch: Row = {};
      if (num(r["amount"]) !== null && !same(open["amount"], r["amount"])) patch["amount"] = r["amount"];
      if (r["due_date"] && String(open["due_date"] ?? "").slice(0, 10) !== String(r["due_date"]).slice(0, 10)) patch["due_date"] = r["due_date"];
      if (Object.keys(patch).length) update.push({ id: String(open["id"]), patch });
    } else if (!take((x) => !!x["paid_at"] && x["kind"] === r["kind"])) insert.push(r);
  }
  if (total === null || total <= 0) return { update, insert };
  const after = onFile.map((r) => ({ ...r, ...(update.find((u) => u.id === String(r["id"]))?.patch ?? {}) }) as Row);
  const isFinal = (r: Row) => r["kind"] === "final" && !r["paid_at"];
  const left = cents(total - [...after, ...insert].filter((r) => !isFinal(r)).reduce((n, r) => n + (num(r["amount"]) ?? 0), 0));
  const open = after.find(isFinal);
  if (open && !same(open["amount"], Math.max(0, left))) {
    const id = String(open["id"]), was = update.find((u) => u.id === id);
    // nothing left: the other payments cover it, so the line closes with them
    const lastPaid = [...after, ...insert].map((r) => r["paid_at"]).filter(Boolean).map(String).sort().at(-1);
    const patch: Row = left > 0 ? { amount: left } : { amount: 0, ...(lastPaid ? { paid_at: lastPaid, method_note: "Covered by the other payments on the booking" } : {}) };
    if (was) Object.assign(was.patch, patch); else update.push({ id, patch });
  }
  // the document's own figure may have been worked back to what is on file already: that is no change
  const real = update.filter((u) => Object.entries(u.patch).some(([k, v]) => { const was = onFile.find((r) => String(r["id"]) === u.id)?.[k]; return k === "amount" ? !same(was, v) : was !== v; }));
  return { update: real, insert: insert.flatMap((r) => (!isFinal(r) ? [r] : open || left <= 0 ? [] : [{ ...r, amount: left }])) };
}

/** The booking file's columns a new document may change, with only what it actually says: a blank never wipes what is on file. The name stays Mark's. */
export function filledOnly(row: Row): Row {
  return Object.fromEntries(Object.entries(row).filter(([k, v]) => k !== "name" && k !== "slug" && v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0)));
}

/** The cabin's columns after a new document: what it says, Mark's stage, and no deck left over from another cabin. */
export function cabinPatch(onFile: Row, fresh: Row | null, stage: Stage): Row {
  const patch = filledOnly(fresh ?? {});
  delete patch["notes"];
  patch["status"] = CABIN_STATUS_OF[stage];
  if (patch["cabin_num"] && onFile["cabin_num"] && String(patch["cabin_num"]) !== String(onFile["cabin_num"]) && !patch["deck"]) patch["deck"] = null;
  return patch;
}

// ── Is this booking on file already? ──────────────────────────────────────────

const plain = (v: unknown) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
export interface OnFile { id: string; name: string; closed: boolean; booking_number: string | null; email: string | null; ship: string | null; sail_date: string | null }
/** The open booking a dropped document belongs to: the same reservation number, or the same client on the same sailing. null = it is new. */
export function findSameBooking(list: OnFile[], doc: { booking_number: string | null; email: string | null; ship: string | null; sail_date: string | null }): { booking: OnFile; by: "number" | "client" } | null {
  const open = list.filter((b) => !b.closed);
  const byNumber = plain(doc.booking_number) ? open.find((b) => plain(b.booking_number) === plain(doc.booking_number)) : undefined;
  if (byNumber) return { booking: byNumber, by: "number" };
  const email = (doc.email ?? "").trim().toLowerCase();
  if (!email || !doc.sail_date) return null;
  const byClient = open.find((b) => (b.email ?? "").trim().toLowerCase() === email && String(b.sail_date ?? "").slice(0, 10) === doc.sail_date!.slice(0, 10) && plain(b.ship) === plain(doc.ship));
  return byClient ? { booking: byClient, by: "client" } : null;
}

// ── Payment reminders for Mark ────────────────────────────────────────────────

export interface PaymentAlert { ref: string; title: string; body: string }
/** The payments Mark hears about today: three days ahead, and once when the day has passed. The client's own reminders are the journey's (14 and 3 days). */
export function paymentAlerts(b: { client: string; trip: string; payments: Row[] }, today: string): PaymentAlert[] {
  return duePayments(b.payments, today).filter((p) => p.days <= 3).map((p) => (p.days < 0
    ? { ref: `${p.id}:${p.due}:late`, title: `Payment is late: ${b.client}`, body: `The ${p.what} of ${usd(p.amount)} for ${b.trip} was due ${fmtLong(p.due)} and is not marked paid. Press "Mark paid" on the booking if it is in; if not, call them.` }
    : { ref: `${p.id}:${p.due}:soon`, title: `Payment due ${fmtLong(p.due)}: ${b.client}`, body: `The ${p.what} of ${usd(p.amount)} for ${b.trip} is due ${fmtLong(p.due)}. Check it with them, then press "Mark paid" on the booking once it is in.` }));
}
