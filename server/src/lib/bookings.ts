// bookings.ts — the rules of Mark's individual bookings (Mark 2026-12-09: "I need to be able to add individual bookings now.
// same process where I can upload the confirmation, mark it as a sale or prospect and have all the info carried into the DB.
// I will need something on the dashboard to review my bookings and be able to send the documentation to the client, with
// choices of which documents to send").
//
// An individual booking is a booking file (groups, booking_kind 'individual') with one cabin. Nothing here is a second store:
//   sale or prospect    the cabin's status (booked = a sale, offered = a prospect holding a quote); the person's lead follows
//   documents to sign   group_travelers.packet_keys, read by packetFor (lib/group-documents.ts), the one packet rule
//   documents to read   the booking's filed PDFs (group_documents), the passport checklist and the signed copies, each on the
//                       private link the paperwork already uses for it
//   closed              groups.status 'closed': a sale once the trip is over (Mark 2026-12-09: "I also need a way to close the
//                       booking when it has completed travel"), a prospect who is not booking (Mark 2026-12-09: "add not
//                       booking for prospects"; their lead becomes "closed"). Open bookings stay 'draft'. A closed booking
//                       keeps its links working for the client, but its stage and sends wait until Mark reopens it.
// The routes are routes/bookings.ts; the page is dashboard/src/pages/bookings.tsx.
import { BUSINESS } from "./group-secure";
import { CHOOSABLE_DOCUMENTS, ALWAYS_CHOSEN, BOOKING_DOCUMENT, CARD_DOCUMENT, DOC_SPECS, cardHolderOf, isAdultOn, leadOfCabin, normalizePacketKeys, packetFor } from "./group-documents";
import { insuranceDocFor } from "./group-document-specs";
import { fmtLong } from "./group-document-kit";
import { displayName } from "./group-marketing";
import { noCruise, tripWords } from "./no-cruise";

type Row = Record<string, any>;

export type Stage = "sale" | "prospect";
export const STAGES: readonly Stage[] = ["sale", "prospect"];
export const isStage = (v: unknown): v is Stage => v === "sale" || v === "prospect";

/** The cabin status each stage writes, and the lead status that follows it (lib/leads.ts). */
export const CABIN_STATUS_OF: Record<Stage, string> = { sale: "booked", prospect: "offered" };
export const LEAD_STATUS_OF: Record<Stage, "booked" | "quoted"> = { sale: "booked", prospect: "quoted" };

/** Sale or prospect, as the cabins say it: a booked cabin makes it a sale. */
export function stageOf(cabins: Row[]): Stage {
  return cabins.some((c) => c.status === "booked") ? "sale" : "prospect";
}

// ── Closing a booking once the trip is over ──────────────────────────────────────────────────────────────
export const CLOSED_STATUS = "closed";
/** An individual booking's status while it is open (the intake saves it so; reopening puts it back). */
export const OPEN_STATUS = "draft";
export const isClosed = (group: Row | null | undefined): boolean => group?.status === CLOSED_STATUS;
export const CLOSED_REFUSAL = 'This booking is closed. Press "Reopen the booking" first.';
/** How a closed booking ended, as the cabins say it: a sale travelled, a prospect did not book. */
export type ClosedAs = "travel-completed" | "not-booking";
export const closedAs = (cabins: Row[]): ClosedAs => (stageOf(cabins) === "sale" ? "travel-completed" : "not-booking");

const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;
/** The day the trip ends: the return date, else the sail date plus the nights. null = not known. */
export function tripEnd(group: Row): string | null {
  if (ISO_DAY.test(String(group.return_date ?? ""))) return String(group.return_date).slice(0, 10);
  const nights = Number(group.nights);
  if (!ISO_DAY.test(String(group.sail_date ?? "")) || !Number.isFinite(nights) || nights <= 0) return null;
  const d = new Date(`${String(group.sail_date).slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + nights);
  return d.toISOString().slice(0, 10);
}

/** Why the booking cannot be closed yet, in words that name the fix; null = it can. today is "YYYY-MM-DD".
 * A prospect closes as not booking at any time; a sale only once the trip is over. */
export function closeRefusal(group: Row, cabins: Row[], today: string): string | null {
  if (isClosed(group)) return null;
  if (stageOf(cabins) !== "sale") return null;
  const end = tripEnd(group);
  if (!end && noCruise(group)) return 'Nothing on this trip has a date yet. Type the dates on its pieces, under "The quote or proposal", then close it.';
  if (!end) return "There is no return date on the booking. Type it on the full booking file, then close it.";
  if (end > today) return `The trip returns ${fmtLong(end)}. Close it once they are home.`;
  return null;
}

/** The traveler the booking is for: the lead, else the first named. */
export function leadTraveler(travelers: Row[]): Row | null {
  return travelers.find((t) => t.is_lead) ?? travelers[0] ?? null;
}

export const personName = (t: Row | null | undefined): string => [t?.first_name, t?.middle_name, t?.last_name].filter(Boolean).join(" ");

/** The booking's total: the cabins' prices (the intake puts the cruise line's printed total there, and the quote screen saves Mark's changes there),
 *  else the total the document printed. null = nothing known. */
export function bookingTotal(group: Row, cabins: Row[]): number | null {
  const sum = cabins.reduce((n, c) => n + (Number(c.price_total) || 0), 0);
  if (sum > 0) return Math.round(sum * 100) / 100;
  const printed = Number(group?.terms?.total_price);
  return Number.isFinite(printed) && printed > 0 ? printed : null;
}

/** The next unpaid payment line, soonest first. */
export function nextPayment(payments: Row[]): { kind: string; amount: number; due_date: string | null } | null {
  const open = payments.filter((p) => !p.paid_at).sort((a, b) => String(a.due_date ?? "9999").localeCompare(String(b.due_date ?? "9999")));
  const p = open[0];
  return p ? { kind: String(p.kind ?? "payment"), amount: Number(p.amount) || 0, due_date: p.due_date ?? null } : null;
}

// ── The documents Mark may choose ─────────────────────────────────────────────

export interface SignChoice {
  /** the key stored in packet_keys ("insurance" for the insurance document) */
  key: string;
  title: string;
  /** in the standard packet for this traveler: ticked when nothing has been chosen yet */
  standard: boolean;
  /** always sent (the information form) */
  locked: boolean;
  /** already signed by this traveler */
  signed: boolean;
  /** why it is not offered to this traveler (then it cannot be ticked) */
  not_for: string | null;
}

export interface ReadChoice { id: string; title: string; detail: string | null }

const signedKeys = (signatures: Row[], travelerId: string) => new Set(signatures.filter((s) => s.traveler_id === travelerId).map((s) => String(s.doc_key)));

/** What this traveler can be asked to sign, each with the title the client sees, ticked as Mark last chose (or as the standard packet). */
export function signChoices(input: { group: Row; cabin: Row | null; traveler: Row; travelers: Row[]; signatures: Row[] }): { choices: SignChoice[]; chosen: string[] } {
  const { group, cabin, traveler, travelers } = input;
  const lead = leadOfCabin(travelers, traveler);
  const minor = !!lead && !isAdultOn(traveler.dob, group?.sail_date);
  const isLead = !lead && !!traveler.is_lead && !!cabin;
  const standard = new Set(packetFor({ group, cabin, traveler: { ...traveler, packet_keys: null }, travelers }));
  const done = signedKeys(input.signatures, String(traveler.id));
  const ins = insuranceDocFor(lead ?? traveler);
  const choices: SignChoice[] = CHOOSABLE_DOCUMENTS.map((key) => {
    const real = key === "insurance" ? ins : key;
    const notFor = minor ? `${personName(lead)} signs for this traveler, who is under 18.`
      : key === BOOKING_DOCUMENT && noCruise(group) ? "There is no cruise on this booking."
      : key === BOOKING_DOCUMENT && !isLead ? "Only the cabin's lead signs the booking agreement."
      : key === CARD_DOCUMENT && !isLead ? "Only the cabin's lead signs the card authorization."
      : key === CARD_DOCUMENT && cardHolderOf(traveler) === "other" ? "The card is someone else's: its owner signs this on their own link."
      : null;
    const title = key === "insurance"
      ? `${DOC_SPECS[real]?.title ?? real} (the plan when one is chosen on the paperwork page, else the declination)`
      : DOC_SPECS[real]?.title ?? real;
    return { key, title, standard: standard.has(real), locked: key === ALWAYS_CHOSEN && !notFor, signed: done.has(real), not_for: notFor };
  });
  const saved = normalizePacketKeys(traveler.packet_keys);
  const chosen = (saved ?? choices.filter((c) => c.standard).map((c) => c.key)).filter((k) => !choices.find((c) => c.key === k)?.not_for);
  return { choices, chosen };
}

/** What can go out for the client to keep: each PDF filed on the booking, the passport checklist, and the copies they have signed. */
export function readChoices(input: { documents: Row[]; signatures: Row[]; travelerId: string }): ReadChoice[] {
  const out: ReadChoice[] = input.documents
    .filter((d) => typeof d.storage_path === "string" && d.storage_path)
    .map((d) => ({
      id: `doc:${d.id}`,
      title: d.kind === "confirmation" ? `The cruise line's confirmation${d.title ? ` (${d.title})` : ""}` : String(d.title ?? "Filed document"),
      detail: d.kind === "confirmation" ? "The PDF you uploaded, exactly as the cruise line sent it" : null,
    }));
  out.push({ id: "checklist", title: "Passport and travel document checklist", detail: "Prepared from the file as it stands today; never signed" });
  const n = input.signatures.filter((s) => s.traveler_id === input.travelerId && s.pdf_path).length;
  if (n) out.push({ id: "copies", title: `Their signed copies (${n})`, detail: "Every document they have signed so far, one PDF each" });
  return out;
}

export type SendPlan = { sign: string[]; read: ReadChoice[]; note: string | null };

/** Check what Mark ticked against what this traveler can be sent. A refusal names the fix. */
export function planSend(body: Row, choices: { sign: SignChoice[]; read: ReadChoice[] }): { ok: true; plan: SendPlan } | { ok: false; error: string } {
  const sign = Array.isArray(body["sign"]) ? (body["sign"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const read = Array.isArray(body["read"]) ? (body["read"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
  for (const k of sign) {
    const c = choices.sign.find((x) => x.key === k);
    if (!c) return { ok: false, error: `"${k}" is not a document this traveler can sign.` };
    if (c.not_for) return { ok: false, error: `${c.title}: ${c.not_for} Untick it, then press Send again.` };
  }
  const readPicked = read.map((id) => choices.read.find((x) => x.id === id));
  if (readPicked.some((x) => !x)) return { ok: false, error: "One of the documents to keep is no longer on this booking. Reload the page, then press Send again." };
  if (!sign.length && !read.length) return { ok: false, error: "Nothing is ticked. Tick at least one document to sign or to keep, then press Send again." };
  const note = typeof body["note"] === "string" && body["note"].trim() ? body["note"].trim().slice(0, 2000) : null;
  const keys = sign.length ? normalizePacketKeys(sign)! : [];
  return { ok: true, plan: { sign: keys, read: readPicked as ReadChoice[], note } };
}

// ── The email ─────────────────────────────────────────────────────────────────

/** The trip as the client reads it: "Norwegian Aqua, sailing Sunday, February 14, 2027". */
export function tripLine(group: Row, lang: "en" | "es"): string {
  if (noCruise(group)) return tripWords(group, lang);
  const when = fmtLong(group.sail_date);
  return [displayName(group.ship_name) || group.cruise_line || (lang === "es" ? "su crucero" : "the cruise"), when ? (lang === "es" ? `zarpa ${when}` : `sailing ${when}`) : ""].filter(Boolean).join(", ");
}

/**
 * The one email that carries what Mark chose: the private paperwork link with the documents to sign named, then a link per document to keep,
 * and his own note when he wrote one. Mark's register: warm, one cruise-smart tip, the facts. No line opens with "You".
 */
export function bookingDocsEmail(input: {
  lang: "en" | "es"; firstName: string; trip: string; note: string | null; noCruise?: boolean;
  sign: { url: string; titles: string[] } | null; read: Array<{ title: string; url: string }>;
}): { subject: string; text: string; html: string } {
  const es = input.lang === "es";
  const hello = es ? (input.firstName ? `Hola ${input.firstName},` : "Hola,") : (input.firstName ? `Hi ${input.firstName},` : "Hi,");
  const opening = es ? `Aquí están los documentos de ${input.trip}.` : `Here are the documents for ${input.trip}.`;
  const signHead = es ? "Para firmar, en su enlace privado (unos diez minutos; tenga el pasaporte a mano):" : "To sign, on a private link (about ten minutes; keep the passport handy):";
  const readHead = es ? "Para guardar:" : "To keep:";
  const tip = input.noCruise ? (es
    ? "Consejo de viajero: guarde todo en una sola carpeta con la copia del pasaporte. El día del viaje, cada papel en su lugar."
    : "Smart-traveler tip: keep all of it in one folder with a copy of the passport. Travel day goes faster when every paper has a home.") : es
    ? "Consejo de crucerista: guarde todo en una sola carpeta con la copia del pasaporte. El día del embarque, cada papel en su lugar."
    : "Smart-cruiser tip: keep all of it in one folder with a copy of the passport. Boarding day goes faster when every paper has a home.";
  const privacy = es ? "Los enlaces son solo para usted; por favor no los reenvíe." : "The links are private, so please don't forward them.";
  const fix = es ? `¿Preguntas o algo que corregir? Responda a este correo o llame al ${BUSINESS.phone}.` : `Questions, or something to fix? Reply to this email or call ${BUSINESS.phone}.`;
  const bye = input.noCruise ? (es ? "¡Buen viaje!" : "Safe travels!") : es ? "¡Nos vemos a bordo!" : "See you on board!";
  const sign = [BUSINESS.agentName, BUSINESS.tradeName, BUSINESS.contactLine.split(" · ").slice(1).join(" · ")];
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const textParts = [hello, opening];
  if (input.note) textParts.push(input.note);
  if (input.sign) textParts.push(`${signHead}\n${input.sign.titles.map((t) => `- ${t}`).join("\n")}\n${input.sign.url}`);
  if (input.read.length) textParts.push(`${readHead}\n${input.read.map((d) => `${d.title}\n${d.url}`).join("\n\n")}`);
  textParts.push(tip, privacy, fix, bye, sign.join("\n"));
  const text = textParts.join("\n\n") + "\n";

  const signLabel = es ? "Abrir mis documentos para firmar" : "Open the documents to sign";
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#07183f">`
    + `<p>${esc(hello)}</p><p>${esc(opening)}</p>`
    + (input.note ? `<p>${esc(input.note).replace(/\n/g, "<br>")}</p>` : "")
    + (input.sign ? `<p><strong>${esc(signHead)}</strong></p><ul>${input.sign.titles.map((t) => `<li>${esc(t)}</li>`).join("")}</ul><p><a href="${esc(input.sign.url)}" style="font-weight:bold">${esc(signLabel)}</a></p>` : "")
    + (input.read.length ? `<p><strong>${esc(readHead)}</strong></p><ul>${input.read.map((d) => `<li><a href="${esc(d.url)}">${esc(d.title)}</a></li>`).join("")}</ul>` : "")
    + `<p>${esc(tip)}</p><p>${esc(privacy)}</p><p>${esc(fix)}</p><p>${esc(bye)}</p><p>${sign.map(esc).join("<br>")}</p></div>`;
  const subject = input.sign
    ? (es ? `Sus documentos de viaje para firmar: ${input.trip}` : `Travel documents to sign: ${input.trip}`)
    : (es ? `Sus documentos de viaje: ${input.trip}` : `Travel documents: ${input.trip}`);
  return { subject, text, html };
}

/** The link to the booking's filed PDFs that Mark chose to send. */
export function docsUrl(publicSite: string, token: string, documentId: string): string {
  return `${publicSite.replace(/\/$/, "")}/api/forms/docs/${token}/${documentId}.pdf`;
}
