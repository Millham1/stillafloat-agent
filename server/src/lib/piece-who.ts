// piece-who.ts: whose trip a supplier's PDF is for (Mark 2026-12-17, of a car rental receipt that came up as an empty form: "instead of reading the client
// information off the pdf, it opens dialogue for me to enter manually ... It should only say new trip then read the info"). The same read that lists what
// is being sold also says who travels, where they are going, and whether it is paid for or only quoted. It fills the New trip form; Mark checks and saves.
//
//   - A name, an email or a phone number the PDF does not print is dropped, so a box is left empty before it is filled with a guess.
//   - The supplier's, the agency's and Mark's own contact details are never taken for the client's.
//   - A place counts only when its city is printed; its state or country may come from the airport the PDF names, and the form says so.
import { BUSINESS } from "./group-secure";
import { readPlace } from "./no-cruise";

type Row = Record<string, any>;
export interface Who {
  /** The client first, then everyone else the PDF names. */ travelers: Array<{ first_name: string; last_name: string }>;
  email: string | null; phone: string | null;
  /** As the form takes them: "Raleigh, North Carolina". */ places: string[];
  /** Places whose state or country is not printed beside them. */ worked_out: string[];
  /** Booked and paid, or a quote; null when the PDF does not say. */ stage: "sale" | "prospect" | null;
}
const nullable = { type: ["string", "null"] };
export const WHO_SCHEMA: Record<string, unknown> = {
  travelers: { type: "array", description: "every guest, passenger, driver or ticket holder named, the primary traveler first; empty when none is named",
    items: { type: "object", additionalProperties: false, properties: { first_name: nullable, last_name: nullable }, required: ["first_name", "last_name"] } },
  traveler_email: { ...nullable, description: "the traveler's own email, when printed" },
  traveler_phone: { ...nullable, description: "the traveler's own phone number, when printed" },
  going_to: { type: "array", items: { type: "string" }, description: "where the trip goes, each as 'City, State' in the USA or 'City, Country' elsewhere" },
};
export const WHO_RULES = `- travelers are the people who travel, as printed: full first name, then every surname together ("Maria Lopez Garcia" is first_name "Maria", last_name "Lopez Garcia"). Never the travel agent, the hotel, a company or a nickname in a greeting.
- traveler_email and traveler_phone are the traveler's own, never the supplier's, the hotel's or the agency's.
- going_to is the destination, never the city the traveler leaves home from: for a round trip flight the city flown to; for a hotel its city; for a car where it is picked up; for a ticket the venue's city. Write the state's or country's full name.`;

const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NOT_A_NAME = /^(?:traveler|traveller|guest|passenger|adult|child|driver|unknown|none|null|n\/?a|tba|tbd)\b/i;
/** "SAMPLE RIVERS" → "Sample Rivers"; a name already in ordinary case is left alone. */
export const nameCase = (s: string): string => (/[a-z]/.test(s) ? s : s.toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase()));
const word = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 60) : "");

/** Both names printed near each other, in either order ("LOPEZ/MARIA ANA MRS" counts). */
function printedName(first: string, last: string, flat: string): boolean {
  const a = esc(fold(first)), b = esc(fold(last));
  return !!a && !!b && new RegExp(`\\b${a}\\b.{0,30}\\b${b}\\b|\\b${b}\\b.{0,12}\\b${a}\\b`).test(flat);
}
const digits = (s: string) => s.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const SUPPLIER_MAILBOX = /^(?:info|support|help|service|customer\w*|contact|reservations?|bookings?|sales|no-?reply|do-?not-?reply|admin|office|agents?|travel\w*|feedback|care)[\w.-]*@/i;

/** Paid for or confirmed, or still a quote, by the words of the document; null when it says neither, and Mark picks. */
export function bookedOrQuoted(text: string): "sale" | "prospect" | null {
  if (/complete your booking|review (?:and|&) (?:book|pay)|continue to (?:payment|checkout)|\bquote (?:valid|expires|number|#|id)|\bquotation\b|price quote|\b(?:rental|hotel|flight|travel|your) quote\b|this is (?:a|not a) (?:quote|reservation)|quote only|not (?:yet )?(?:booked|confirmed|ticketed)|rooms?(?:\(s\))? held for/i.test(text)) return "prospect";
  if (/proof of payment|total paid|paid to|payment received|amount paid|reservation is (?:guaranteed|confirmed)|booking (?:is )?confirmed|you(?:'|’)?re (?:booked|confirmed|all set|going)|e-?ticket|ticket number|booked on\b|issued on\b|receipt\b|con\W{0,3}(?:fi)?rmation (?:number|no\b|#|code|room)|record locator/i.test(text)) return "sale";
  return null;
}

/** The model's answer about the people and places, checked against the document. Pure. */
export function readWho(raw: unknown, text: string): Who {
  const r = (raw && typeof raw === "object" ? raw : {}) as Row, flat = fold(text), lines = text.split("\n").map(fold);
  const travelers: Who["travelers"] = [];
  for (const t of (Array.isArray(r["travelers"]) ? r["travelers"] : []).slice(0, 12) as Row[]) {
    const first = nameCase(word(t?.["first_name"])), last = nameCase(word(t?.["last_name"]));
    if (!first || !last || NOT_A_NAME.test(first) || NOT_A_NAME.test(last) || /\d|@/.test(first + last) || !printedName(first, last, flat)) continue;
    if (!travelers.some((x) => fold(`${x.first_name} ${x.last_name}`) === fold(`${first} ${last}`))) travelers.push({ first_name: first, last_name: last });
  }
  const mail = word(r["traveler_email"]).toLowerCase();
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mail) && text.toLowerCase().includes(mail) && !SUPPLIER_MAILBOX.test(mail) && mail !== BUSINESS.email ? mail : null;
  // a phone number is the client's only when the PDF prints it on a line of theirs, not at the foot of the hotel's address
  const tel = word(r["traveler_phone"]), n = digits(tel), at = n.length >= 10 ? text.split("\n").findIndex((l) => l.replace(/\D/g, "").includes(n)) : -1;
  const near = at < 0 ? "" : lines.slice(Math.max(0, at - 2), at + 1).join(" ");
  const phone = at >= 0 && n !== digits(BUSINESS.phone) && !/^8(?:00|33|44|55|66|77|88)/.test(n) && /\b(?:guest|travell?er|passenger|driver|customer|mobile|cell|your phone|contact (?:phone|number))\b/.test(near) && !/\b(?:hotel|property|front desk|reservations|customer service|call us)\b/.test(near) ? tel : null;
  const places: string[] = [], worked_out: string[] = [];
  for (const g of (Array.isArray(r["going_to"]) ? r["going_to"] : []).slice(0, 8)) {
    const said = word(g).replace(/\s*\([^)]*\)/g, ""), city = fold(said.split(",")[0] ?? ""), stop = readPlace(said);
    if (!stop || !city || !` ${flat} `.includes(` ${city} `)) continue;
    const place = stop.place ?? stop.port, tail = place.split(",").at(-1)!.trim(), abbr = /,\s*([A-Z]{2})\b/.exec(word(g))?.[1];
    if (places.includes(place)) continue;
    places.push(place);
    if (!flat.includes(fold(tail)) && !(abbr && new RegExp(`\\b${abbr}\\b`).test(text)) && !new RegExp(`${esc(said.split(",")[0]!.trim())},\\s*[A-Z]{2}\\b`, "i").test(text)) worked_out.push(place);
  }
  return { travelers, email, phone, places, worked_out, stage: bookedOrQuoted(text) };
}
