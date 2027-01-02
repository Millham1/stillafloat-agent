// booking-terms.ts — the parts of reading a quote that code does better than a
// model (Mark 2026-10-05: the reader "missed the deposits and payment dates").
//
// Measured on the first real quote (MSC, 5 pages): a model asked for the whole
// record put prices in the wrong column, did date arithmetic wrong and invented
// two deadlines. So:
//   * Dates that the document gives as "N days prior to sailing" are found by
//     pattern and worked out here from the sail date. A model never does the sum.
//   * A long document is cut into short sections (prices, payments,
//     cancellation, the header) so the AI box answers each in seconds.
//   * Every number and date a model returns must be printed in the document.
//     If it is not, the field is blanked and a plain warning says why. A blank
//     on the form is honest; a guess is not.

import { normalizeDate, type AddOn, type BookingExtraction, type CabinCategoryLine, type GuestPrice } from "./booking-extract";

export interface AllotmentReview {
  date: string | null;             // YYYY-MM-DD
  days_before: number | null;
  percent_retaken: number | null;  // share of the UNSOLD cabins the line takes back
  note: string | null;             // a special condition, in the document's words
}

export interface CancellationRow {
  from_days: number | null;        // days before sailing the row starts (the larger number)
  to_days: number | null;
  from_date: string | null;        // worked out from the sail date
  to_date: string | null;
  penalty: string | null;          // as printed
  percent: number | null;          // null when the penalty is the deposit
}

export interface Deadline {
  date: string | null;
  days_before: number;
  text: string;                    // the document's sentence
}

const DAY_MS = 86_400_000;

export function addDays(ymd: string, days: number): string | null {
  const t = Date.parse(`${ymd}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  return new Date(t + days * DAY_MS).toISOString().slice(0, 10);
}

export function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Note fragments joined into sentences: a fragment that does not already end in . ! or ? gets ". "
 * before the next one, and a period is never doubled ("Early Dining Group total rate $…" ran together
 * on Mark's MSC quotator read, 2026-10-19). Blank fragments are skipped; null when nothing is left.
 */
export function joinNotes(parts: ReadonlyArray<string | null | undefined>): string | null {
  let out = "";
  for (const part of parts) {
    const t = (part ?? "").trim().replace(/^\.+\s*/, "");
    if (!t) continue;
    out = out ? `${out}${/[.!?]$/.test(out) ? " " : ". "}${t}` : t;
  }
  return out || null;
}

/**
 * A money figure as quotes print it: "$1,234.56", "$403", or a bare "468.79" — MSC's group
 * quotator prints no dollar signs at all (Mark's Millham F/F 2027 quote, 2026-10-18). A bare
 * figure counts only with two decimals and at least two digits before the point, so a date,
 * a time, a percentage, a count or a "68/68/68/0" fee column never passes for one.
 */
const MONEY_FIGURE = /\$\s?\d[\d,]*(?:\.\d+)?|(?<![\d.,])(?:\d{1,3}(?:,\d{3})+|\d{2,})\.\d{2}(?!\d|[.,]\d)/g;

/** The money figures on a line, as numbers, in the order they are printed. */
const figuresOf = (line: string): number[] => (line.match(MONEY_FIGURE) ?? []).map((f) => Number(f.replace(/[$,\s]/g, "")));

/** Is this amount printed in the document? 575.8 matches "$575.80" (or a bare "575.80"); 403 does not match "403.50" or "1403". */
export function moneyAppears(text: string, n: number): boolean {
  if (!Number.isFinite(n)) return false;
  const [int, dec] = Math.abs(n).toFixed(2).split(".") as [string, string];
  const intPat = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",?");
  const decPat = dec === "00" ? "(?:\\.00)?" : dec.endsWith("0") ? `\\.${dec[0]}0?` : `\\.${dec}`;
  return new RegExp(`(?<![\\d.,])${intPat}${decPat}(?!\\d|[.,]\\d)`).test(text);
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Is this date printed in the document, in any of the ways quotes print dates? */
export function dateAppears(text: string, ymd: string): boolean {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const [y, mo, d] = [m[1]!, +m[2]!, +m[3]!];
  const mon = MONTH_NAMES[mo - 1]!;
  const pats = [
    `(?<!\\d)${ymd}(?!\\d)`,
    `(?<![\\d/])0?${mo}/0?${d}/(?:${y}|${y.slice(2)})(?!\\d)`,
    `(?<!\\d)0?${d}\\s+(?:de\\s+)?${mon}[a-z]*\\.?,?\\s+(?:de\\s+)?${y}`,
    `\\b${mon}[a-z]*\\.?\\s+0?${d}(?:st|nd|rd|th)?,?\\s+${y}`,
    // "24-Jan-2027": Norwegian's confirmation (Mark's own booking, 2026-12-05: the sail date, the return date and the final payment date were
    // all read right and all blanked as "not printed")
    `(?<![\\d-])0?${d}-${mon}[a-z]*\\.?-${y}(?!\\d)`,
  ];
  return pats.some((p) => new RegExp(p, "i").test(text));
}

/**
 * Is this day and month printed without a year ("26-Jan", "26 Jan", "Jan 26")? An itinerary table prints its days that way; the year is the
 * sailing's. Only the caller knows whether the date lies inside a sailing whose own dates are printed in full, so this is never used alone.
 */
export function dayMonthAppears(text: string, ymd: string): boolean {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const mon = MONTH_NAMES[+m[2]! - 1]!, d = +m[3]!;
  const pats = [
    `(?<![\\d-])0?${d}[-\\s]${mon}[a-z]*\\.?(?![a-z]|[-\\s,]+(?:19|20)\\d{2}\\b)`,
    `\\b${mon}[a-z]*\\.?\\s+0?${d}(?:st|nd|rd|th)?(?![\\d:]|,?\\s+(?:19|20)\\d{2}\\b)`,
  ];
  return pats.some((p) => new RegExp(p, "i").test(text));
}

const DAYS_BEFORE = /\b(\d{1,3})\s+days?\s+(?:prior\s+to|before)\s+(?:the\s+|your\s+)?(?:sailing|sail|departure|cruise|embarkation)(?:\s+date)?/i;
const PRINTED_DATE = /\b(\d{1,2}\/\d{1,2}\/\d{2,4})\b/;

function sentences(text: string): string[] {
  return collapse(text).split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/).map((s) => s.trim()).filter(Boolean);
}

/** Drop a glued-on ALL-CAPS section heading from the front of a sentence. */
function stripHeading(s: string): string {
  return s.replace(/^[A-Z][A-Z ,&/()'-]{4,}(?=\s+(?:\d|[A-Z](?:[a-z]|\s[a-z])))\s+/, "");
}

export interface FoundDeadlines {
  reviews: AllotmentReview[];
  deadlines: Deadline[];
  finalPaymentDays: number | null;
  warnings: string[];
}

/**
 * Every "N days prior to sailing" sentence in the document, sorted into the
 * allotment reviews (the line takes unsold cabins back), the final payment and
 * everything else. Dates come from the sail date; a printed date wins and a
 * disagreement is reported.
 */
export function findDeadlines(text: string, sailDate: string | null): FoundDeadlines {
  const all = sentences(text);
  const out: FoundDeadlines = { reviews: [], deadlines: [], finalPaymentDays: null, warnings: [] };
  const seen = new Set<string>();
  for (let i = 0; i < all.length; i++) {
    const s = all[i]!;
    const m = s.match(DAYS_BEFORE);
    if (!m) continue;
    const days = Number(m[1]);
    if (!Number.isInteger(days) || days < 1 || days > 400) continue;
    const computed = sailDate ? addDays(sailDate, -days) : null;
    const printed = normalizeDate(s.slice(m.index ?? 0).match(PRINTED_DATE)?.[1] ?? null);
    if (printed && computed && printed !== computed) {
      out.warnings.push(`The document prints ${printed} for "${days} days before sailing", but ${days} days before ${sailDate} is ${computed}. The printed date was kept; check it.`);
    }
    const date = printed ?? computed;

    const after: string[] = [];
    for (let j = i + 1; j < all.length && after.length < 2; j++) {
      if (DAYS_BEFORE.test(all[j]!)) break;
      after.push(all[j]!);
    }
    // Judge by the words around the match: table text has no full stops, so a
    // "sentence" can carry a whole unrelated table in front of it.
    const near = s.slice(Math.max(0, (m.index ?? 0) - 160));
    const context = [near, ...after].join(" ");
    const isFinal = /final payment|balance (?:is )?due/i.test(near);
    const isReview = !isFinal && /review|retaken|recall|releas/i.test(context) && /allotment|unsold|inventory/i.test(context);

    if (isFinal) {
      if (out.finalPaymentDays === null) out.finalPaymentDays = days;
      continue;
    }
    if (isReview) {
      const percents = [...context.matchAll(/(\d{1,3})\s?%/g)].map((p) => Number(p[1]));
      const ofUnsold = context.match(/(\d{1,3})\s?%\s+of\s+the\s+(?:remaining\s+)?unsold/i);
      const condition = [near, ...after].filter((x) => /\bif (?:no|none)\b/i.test(x)).map(stripHeading).join(" ");
      out.reviews.push({
        date,
        days_before: days,
        percent_retaken: ofUnsold ? Number(ofUnsold[1]) : percents.length ? percents[percents.length - 1]! : null,
        note: condition || null,
      });
      continue;
    }
    const lead = (m.index ?? 0) > 200 ? `…${s.slice((m.index ?? 0) - 200).replace(/^\S*\s/, "")}` : stripHeading(s);
    const textOut = lead.slice(0, 280);
    const key = `${days}|${textOut.slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.deadlines.push({ date, days_before: days, text: textOut });
  }
  out.reviews.sort((a, b) => (b.days_before ?? 0) - (a.days_before ?? 0));
  out.deadlines.sort((a, b) => b.days_before - a.days_before);
  out.deadlines = out.deadlines.slice(0, 20);
  return out;
}

// ── Sections ──────────────────────────────────────────────────────────────────

/** A document at or under this size is read in one question; a longer one by section. */
export const WHOLE_DOCUMENT_CHARS = 8_000;
const SECTION_CHARS = 5_000;
/** A section under this many characters says too little to answer from. */
const SECTION_MIN_CHARS = 200;

/**
 * The lines that match, each with some lines around it, in document order. `after` may be a
 * function when some lines (a row of column labels whose values follow below) need more room.
 */
export function sliceLines(text: string, hit: (line: string) => boolean, before: number, after: number | ((line: string) => number), maxChars = SECTION_CHARS): string {
  const lines = text.split("\n");
  const keep = new Set<number>();
  lines.forEach((line, i) => {
    if (!hit(line)) return;
    const ahead = typeof after === "function" ? after(line) : after;
    for (let j = Math.max(0, i - before); j <= Math.min(lines.length - 1, i + ahead); j++) keep.add(j);
  });
  let out = "";
  let last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    const piece = (last >= 0 && i > last + 1 ? "[...]\n" : "") + lines[i] + "\n";
    if (out.length + piece.length > maxChars) break;
    out += piece;
    last = i;
  }
  return out.trim();
}

const amounts = (line: string) => (line.match(MONEY_FIGURE) ?? []).length;

/** How many money figures a line carries (with or without a dollar sign). */
export const countMoneyFigures = amounts;

/** How many rows of a price table a section holds (a row carries three or more money figures). */
export const rateRowCount = (section: string): number => section.split("\n").filter((l) => amounts(l) >= 3).length;

/**
 * MSC's group quotator header: "category double Rates 3rd/4th Adult Rate 3rd/4th Child Rate
 * 3rd/4th Jr Child Rate". Its rows are code, name, cabins held, SEVEN rates (double; 3rd, 4th
 * adult; 3rd, 4th child; 3rd, 4th junior child) and a "68/68/68/0" column of taxes and fees for
 * guests 1 to 4. No dollar signs, no total column.
 */
const DOUBLE_RATE_HEADER = /double\s+rates?\b[\s\S]{0,40}?3rd\/4th\s+adult[\s\S]{0,40}?3rd\/4th\s+child[\s\S]{0,40}?3rd\/4th\s+(?:jr|junior)\.?\s+child/i;
export const isDoubleRateTable = (text: string): boolean => DOUBLE_RATE_HEADER.test(text);

export interface Sections { basics: string; rates: string; payments: string; cancellation: string
  /** Lines about air, hotel-before and transfers (fly & cruise packages) — Mark 2026-10-10. */
  travel: string;
}

/** What a browser prints around a saved page (the stamp and the address line), which is not the quote. */
const PRINT_NOISE = /^\s*(?:https?:\/\/\S.*|\d{1,2}\/\d{1,2}\/\d{2,4},\s+\d{1,2}:\d{2}\s?[AP]M\b.*)$/i;

const DATE_IN_LINE = /\b\d{1,2}\s+[A-Za-z]{3,9}\.?,?\s+\d{4}\b|\b[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/;
const WEEKDAY = /\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/i;
/** A port-call row: a weekday or a day number, a date, and a 24-hour time or "--:--" ("3 Tue 11 May 2027 Ocean Cay …, Bahamas 08:00 --:--"). */
const itineraryRow = (l: string) =>
  DATE_IN_LINE.test(l) && /\b\d{1,2}:\d{2}\b|--:--/.test(l) && (WEEKDAY.test(l) || /^\s*\d{1,2}\s/.test(l));

/** Words that mark the labels of the header block of a quote (all on short lines; prose that merely mentions a ship does not). */
const BASICS_LABEL = new RegExp([
  "\\bship(?: name)?\\b", "sailing date", "sail date", "embark", "group (?:id|name|number|#)", "\\bitinerary\\b", "\\bnights?\\b", "duration",
  "attention:", "amenit", "booking (?:number|#)", "confirmation (?:number|#)", "cruise line",
  // The MSC group quotator (2026-10-18): a row of column labels, then the values, and a SUMMARY block of "Label value" lines.
  "\\b(?:departure|arrival)\\s*:", "\\bdestination\\b",
  "^\\s*(?:group\\s+)?(?:classification|dining)\\b", "^\\s*(?:packages?|cabins|total rate|expire[sd]?\\s+on|create[ds]?\\s+on)\\b",
  "^\\s*day\\s+date\\s+port\\b",
].join("|"), "i");

/**
 * The quote cut into the short parts the AI box answers in seconds. A SHORT document is its own
 * section: whatever comes out under SECTION_MIN_CHARS for the header, the prices or the payments
 * is the whole text instead, so the box is never asked about an empty or near-empty section
 * (Mark's quotator, 2026-10-18: the cut found nothing, the box answered two empty questions and
 * the sail date came out as the date the quote was created). The cancellation and air/hotel
 * sections stay empty when the document says nothing about them, and are then not asked.
 */
export function cutSections(text: string): Sections {
  const clean = text.split("\n").filter((l) => !PRINT_NOISE.test(l)).join("\n");
  const lines = clean.split("\n");
  // Price table: its rows carry several money figures (with or without a dollar sign); the column headers sit above them.
  const rows = lines.map((l, i) => (amounts(l) >= 3 ? i : -1)).filter((i) => i >= 0);
  let rates = "";
  if (rows.length) {
    const end = rows[rows.length - 1]!;
    // The header sits just above the first row. It is never trimmed away to make the section fit.
    let header = -1;
    for (let i = rows[0]! - 1; i >= Math.max(0, rows[0]! - 4); i--) {
      if (amounts(lines[i]!) === 0 && /\b(?:rates?|fares?|price|adult|child|double|category|cabin|stateroom|occupancy|allotment)\b/i.test(lines[i]!)) { header = i; break; }
    }
    const keepFrom = header >= 0 ? header : rows[0]!;
    let start = Math.max(0, rows[0]! - 45);
    let block = lines.slice(start, end + 2).join("\n");
    while (block.length > SECTION_CHARS && start < keepFrom) block = lines.slice(++start, end + 2).join("\n");
    rates = block.trim();
  }
  const dayRange = (l: string) => /\d+\s*[–—-]\s*\d+\s+days|\d+\s+days or more/i.test(l);
  const hasTable = lines.some(dayRange);
  const s: Sections = {
    basics: sliceLines(
      clean,
      (l) => (l.length <= 120 && BASICS_LABEL.test(l)) || /\b\d{1,2}:\d{2}\s?(?:am|pm)\b/i.test(l) || itineraryRow(l),
      0,
      // A row of column labels ("Destination: Departure: Arrival: Ship: Duration (Nights):") has its values on the lines below it.
      (l) => (/departure\s*:/i.test(l) && /arrival\s*:/i.test(l) ? 6 : 1),
    ),
    rates,
    payments: sliceLines(clean, (l) => !dayRange(l) && /deposit|final payment|balance|payment (?:is |are )?due|names?\b.{0,40}\bdue|paid in full/i.test(l), 1, 1),
    // The table rows themselves when there is a table; else the sentences about cancelling.
    cancellation: hasTable
      ? sliceLines(clean, dayRange, 4, 2)
      : sliceLines(clean, (l) => /cancel|penalt|non-?refundable/i.test(l), 1, 1),
    // Air, hotel before the cruise, transfers (a fly & cruise or hotel package printed on the quote).
    travel: sliceLines(clean, (l) => /\b(air|airfare|flights?|fly\b|hotel|pre-?cruise|post-?cruise|transfers?|shuttle|motor ?coach)\b/i.test(l) && !/\bbalcony|interior|suite\b/i.test(l), 1, 1),
  };
  if (text.length <= WHOLE_DOCUMENT_CHARS) {
    for (const k of ["basics", "rates", "payments"] as const) if (s[k].length < SECTION_MIN_CHARS) s[k] = clean.trim();
  }
  return s;
}

// ── Checking a model's answer against the document ────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100;

const eq = (a: number, b: number) => Math.abs(a - b) < 0.005;

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The price-table row that carries this category: by its code as a whole word first (so "BA" is not found inside "Balcony"), then by its name. */
function rateLine(text: string, c: CabinCategoryLine): string | null {
  const lines = text.split("\n").filter((l) => amounts(l) >= 3);
  if (c.code && c.code.length >= 2) {
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRe(c.code)}(?![A-Za-z0-9])`, "i");
    const hit = lines.find((l) => re.test(l));
    if (hit) return hit;
  }
  const name = c.category && c.category.length >= 2 ? c.category.toLowerCase() : null;
  return (name && lines.find((l) => l.toLowerCase().includes(name))) || null;
}

/** The money figures (with or without a dollar sign) on the price-table row that carries this category's code or name. */
function rateRow(text: string, c: CabinCategoryLine): number[] | null {
  const line = rateLine(text, c);
  return line ? figuresOf(line) : null;
}

interface DoubleRateRow {
  count: number | null;       // cabins held: the whole number right before the first rate
  rates: number[];            // the seven rates, in the header's order
  fees: number[];             // taxes and fees for guests 1 to 4 ("68/68/68/0")
}

/** One row of the quotator's double-rate table, or null when the row does not have the shape the header promises. */
function doubleRateRow(line: string | null): DoubleRateRow | null {
  if (!line) return null;
  const rates = figuresOf(line);
  const feeCol = line.match(/(?<![\d./])(\d+(?:\.\d{1,2})?(?:\/\d+(?:\.\d{1,2})?){3})(?=\s|$)/);
  if (rates.length !== 7 || !feeCol) return null;
  const first = new RegExp(MONEY_FIGURE.source).exec(line);
  const count = first ? line.slice(0, first.index).match(/\s(\d{1,4})\s*$/) : null;
  return { count: count ? Number(count[1]) : null, rates, fees: feeCol[1]!.split("/").map(Number) };
}

/** The money lines of a single booking's confirmation (the cabin's fare lines through the totals), for the one short question the AI box answers
 *  well: the whole document in one pass lost the add-on and read the booking total as the cabin price (Mark 2026-11-04). "" when there are none. */
export function singleBookingMoney(text: string): string {
  const lines = text.split("\n");
  const from = lines.findIndex((l) => /^\s*cabin fare\b/i.test(l));
  if (from < 0) return "";
  const to = lines.findIndex((l, i) => i > from && /total stateroom amount/i.test(l));
  const body = lines.slice(Math.max(0, from - 1), to > from ? to + 1 : from + 14);
  const totals = lines.filter((l, i) => (to < 0 || i > to) && /total booking amount|gross amount|discounts applied/i.test(l)).slice(0, 4);
  return [...body, ...totals].join("\n").trim();
}

/**
 * A single booking's confirmation ("Cabin Fare $499.00 … Discount(s) $249.50 … Passenger Total $382.50 … Cruise Enhancements: NAME $699.00 1 $699.00 …
 * Total Booking Amount $1,081.50") is not a rate table: the cabin price is the passenger total, the discount comes off the fare, and the
 * enhancements are paid on top. Read off the printed lines by the program (Mark 2026-11-04: the drinks package, "Ultimate License to Chill",
 * was missed and the booking total was compared against the fare). Null for any document that is not laid out this way.
 */
export interface SingleBooking { fare: number; discount: number; tax: number | null; fees: number | null; passengerTotal: number; addons: AddOn[]; bookingTotal: number | null }
export function readSingleBooking(text: string): SingleBooking | null {
  const flat = collapse(text);
  const money = (re: RegExp): number | null => { const m = flat.match(re); return m ? Number(m[1]!.replace(/,/g, "")) : null; };
  const fare = money(/Cabin Fare \$ ?([\d,]+\.\d{2})/i);
  const passengerTotal = money(/Passenger Total \$ ?([\d,]+\.\d{2})/i);
  if (fare === null || passengerTotal === null) return null;
  const addons: AddOn[] = [];
  const block = flat.match(/Cruise Enhancements Price Qnty Total (.*?)(?:TOTAL STATEROOM AMOUNT|RESERVATION SUMMARY|$)/i)?.[1] ?? "";
  for (const m of block.matchAll(/([A-Z][A-Za-z0-9&'’.,\- ]*?) \$ ?([\d,]+\.\d{2}) (\d{1,2}) \$ ?([\d,]+\.\d{2})/g)) {
    const price = Number(m[2]!.replace(/,/g, "")), qty = Number(m[3]), total = Number(m[4]!.replace(/,/g, ""));
    if (eq(price * qty, total)) addons.push({ name: m[1]!.trim().replace(/\b([A-Z])([A-Z]+)\b/g, (_a, f: string, r: string) => f + r.toLowerCase()).replace(/(?<=\S )(To|Of|The|And|A|In|On|For)(?= )/g, (w) => w.toLowerCase()), price, qty, total });
  }
  return {
    fare, passengerTotal, addons,
    discount: money(/Discount\(s\) \$ ?([\d,]+\.\d{2})/i) ?? 0,
    tax: money(/Govt\. Taxes & Fees \$ ?([\d,]+\.\d{2})/i),
    fees: money(/Required Cruise Fees & Expenses \$ ?([\d,]+\.\d{2})/i),
    bookingTotal: money(/Total Booking Amount:? \$ ?([\d,]+\.\d{2})/i),
  };
}


/**
 * A model reads the right row but can take a figure from the wrong column. A
 * rate row is arithmetic: total = fare + non-commissionable + tax. So the
 * columns are settled by the sums that work, not by the model's choice.
 * The MSC quotator has no totals to add up: its columns are settled by position
 * under the printed header (see doubleRateRow).
 */
function checkCategory(c: CabinCategoryLine, text: string, flat: string, groupDeposit: number | null, warnings: string[], doubleRate: boolean): CabinCategoryLine {
  const label = [c.code, c.category].filter(Boolean).join(" ") || "a cabin category";
  const out = { ...c };
  const row = rateRow(text, c);
  const inRow = (n: number | null) => n !== null && !!row && row.some((r) => eq(r, n));
  const derived = new Set<keyof CabinCategoryLine>();

  const dr = doubleRate ? doubleRateRow(rateLine(text, c)) : null;
  if (dr) {
    // What the printed row says wins over what the model put in each box.
    const put = (k: keyof CabinCategoryLine, v: number | null, what: string) => {
      if (v === null) return;
      if (out[k] !== null && out[k] !== v) warnings.push(`${label}: ${what} was read as ${out[k]}, but the printed row has ${v}. ${v} was used.`);
      (out[k] as number | null) = v;
    };
    const [dbl, ad3, ad4, ch3, ch4, jr3, jr4] = dr.rates as [number, number, number, number, number, number, number];
    put("count", dr.count, "the number of cabins held");
    put("commissionable_fare", dbl, "the double rate");
    put("price_third_fourth_adult", eq(ad3, ad4) ? ad3 : null, "the 3rd/4th adult rate");
    put("price_child", eq(ch3, ch4) ? ch3 : null, "the 3rd/4th child rate");
    put("price_junior_child", eq(jr3, jr4) ? jr3 : null, "the 3rd/4th junior-child rate");
    const tax = dr.fees[0] === dr.fees[1] ? dr.fees[0]! : null;
    put("taxes", tax, "the taxes and fees");
    out.ncf = null;                         // the double rate already includes the NCF; no separate NCF column is printed
    if (out.deposit_per_person !== null) {
      warnings.push(`${label}: the deposit per person was read as ${out.deposit_per_person}, but the quote prints no deposit on the row. Left blank.`);
      out.deposit_per_person = null;
    }
    // Rate and taxes are printed apart, and adding two printed figures is not a guess.
    if (out.commissionable_fare !== null && out.taxes !== null) {
      const total = round2(out.commissionable_fare + out.taxes);
      if (out.price_per_person !== null && out.price_per_person !== total) {
        warnings.push(`${label}: the price per person was read as ${out.price_per_person}; the double rate ${out.commissionable_fare} plus taxes and fees ${out.taxes} is ${total}. ${total} was used.`);
      }
      out.price_per_person = total;
      derived.add("price_per_person");
      warnings.push("This quote prints the double rate and the taxes and fees apart. The price per person is the double rate plus the taxes and fees, added up here from the two printed figures; the 3rd/4th guest figures are the printed rates, before taxes and fees. Check against the PDF.");
    }
  } else if (row && inRow(out.commissionable_fare)) {
    const fare = out.commissionable_fare!;
    const sums = (total: number) => {
      const pairs: Array<[number, number]> = [];
      for (let i = 0; i < row.length; i++) for (let j = i + 1; j < row.length; j++) {
        if (eq(fare + row[i]! + row[j]!, total) && !pairs.some((p) => eq(p[0], row[i]!) && eq(p[1], row[j]!))) pairs.push([row[i]!, row[j]!]);
      }
      // A guest who sails at a $0 fare pays the fees and the tax alone, so that guest's total is printed on the row too, and "$0 + that
      // total" adds up as well as the real pair does (Mark's MSC Seashore quote, 2027-01-01: $0 child fare, $88 + $61.79 = $149.79).
      // Two printed amounts win over a zero and their sum; a zero pair stands only when it is the one way the row adds up.
      const printed = pairs.filter((p) => p[0] > 0 && p[1] > 0);
      return printed.length ? printed : pairs;
    };
    // The total is the row figure the fare adds up to; prefer the model's when it works.
    const totals = [out.price_per_person, ...row].filter((t): t is number => t !== null && t > fare && inRow(t) && sums(t).length === 1);
    const total = totals[0] ?? null;
    if (total !== null) {
      const [ncf, tax] = sums(total)[0]!;
      if (out.price_per_person !== total) {
        warnings.push(`${label}: the price per person was read as ${out.price_per_person ?? "blank"}, but fare ${fare} + non-commissionable ${ncf} + tax ${tax} = ${total} on that row. ${total} was used; check it against the PDF.`);
      }
      out.price_per_person = total;
      out.ncf = ncf;
      out.taxes = tax;
      // Extra-guest totals: the other figures on the row that are a fare plus the same fees.
      const extra = row.filter((p, i) => !eq(p, total) && row.indexOf(p) === i
        && row.some((f) => f > 0 && !eq(f, p) && (eq(f + ncf + tax, p) || (row.some((z) => z === 0) && eq(f + tax, p)))));
      // The row prints its parts, then the totals: fares, fees, tax, then one total per kind of guest. When the three figures after the
      // 1st/2nd guest's total are each a printed fare + a printed fee + the tax, they are the 3rd/4th adult, child and junior child
      // totals, a $0 fare or a $0 fee included (a child at a $0 fare pays fees + tax; a junior child at $0 and $0 pays the tax alone).
      const iNcf = row.findIndex((v) => eq(v, ncf));
      const iTax = row.findIndex((v, k) => k > iNcf && eq(v, tax));
      const iTotal = iTax < 0 ? -1 : row.findIndex((v, k) => k > iTax && eq(v, total));
      const after = iTotal < 0 ? [] : row.slice(iTotal + 1);
      const fares = row.slice(0, Math.max(iNcf, 0)), fees = iTax < 0 ? [] : row.slice(iNcf, iTax);
      const adds = (p: number) => fares.some((f) => fees.some((n) => eq(f + n + tax, p)));
      if (after.length === 3 && after.every(adds)) {
        [out.price_third_fourth_adult, out.price_child, out.price_junior_child] = [after[0]!, after[1]!, after[2]!];
      } else if (extra.length === 3) {
        [out.price_third_fourth_adult, out.price_child, out.price_junior_child] = [extra[0]!, extra[1]!, extra[2]!];
      }
    }
  }
  // A deposit read off the fare table is a fare-table figure, not a deposit.
  if (groupDeposit !== null && (out.deposit_per_person === null || (out.deposit_per_person !== groupDeposit && inRow(out.deposit_per_person)))) {
    out.deposit_per_person = groupDeposit;
  }
  const money: Array<keyof CabinCategoryLine> = [
    "price_per_person", "deposit_per_person", "commissionable_fare", "ncf", "taxes",
    "price_third_fourth_adult", "price_child", "price_junior_child",
  ];
  for (const k of money) {
    const v = out[k] as number | null;
    if (v !== null && !derived.has(k) && !moneyAppears(flat, v)) {
      warnings.push(`${label}: ${String(k).replace(/_/g, " ")} was read as ${v}, which is not printed in the document. Left blank.`);
      (out[k] as number | null) = null;
    }
  }
  // Prepaid gratuities Mark put into the price (lib/quote-service-charge.ts) are part of it, so a row that carries them still adds up.
  const gratuities = out.service_charge ?? 0;
  if (out.commissionable_fare !== null && out.ncf !== null && out.taxes !== null && out.price_per_person !== null
    && !eq(out.commissionable_fare + out.ncf + out.taxes + gratuities, out.price_per_person)) {
    warnings.push(`${label}: fare ${out.commissionable_fare} + non-commissionable ${out.ncf} + tax ${out.taxes}${gratuities ? ` + prepaid gratuities ${gratuities}` : ""} does not equal the price per person ${out.price_per_person}. Check this row against the PDF.`);
  }
  return out;
}

// "-" and "--:--" both mean "no time here"; a bare clock time is 24-hour ("08:00") or 12-hour ("4:00 PM").
const TIME = /(?<=\s)(?:[-–—]+(?::[-–—]+)?|\d{1,2}:\d{2}\s?(?:[ap]m)?)(?=\s|$)/gi;
function clock(tok: string): string | null {
  const m = tok.match(/^(\d{1,2}):(\d{2})\s?([ap]m)?$/i);
  if (!m) return null;
  let h = +m[1]!;
  if (m[3]) h = (h % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
  return h < 24 ? `${String(h).padStart(2, "0")}:${m[2]}` : null;
}

/**
 * Arrival and departure straight off the itinerary row ("-" means none), so a dash cannot shift the columns.
 * A row with ONE time is the first call (the ship leaves) or the last (the ship arrives): the quotator prints
 * no dash for the time that does not exist.
 */
function stopTimes(text: string, port: string | null, date: string | null, place: "first" | "last" | "middle"): { arrive: string | null; depart: string | null } | null {
  if (!port || !date) return null;
  const name = port.toLowerCase().split(",")[0]!.trim();
  const line = text.split("\n").find((l) => l.toLowerCase().includes(name) && dateAppears(l, date) && /\d{1,2}:\d{2}/.test(l));
  if (!line) return null;
  const toks = line.slice(line.toLowerCase().indexOf(name) + name.length).match(TIME) ?? [];
  if (toks.length >= 2) return { arrive: clock(toks[0]!), depart: clock(toks[1]!) };
  const only = toks.length === 1 ? clock(toks[0]!) : null;
  if (only && place === "first") return { arrive: null, depart: only };
  if (only && place === "last") return { arrive: only, depart: null };
  return null;
}

/** The dates a quote prints about itself ("Create on 18 Oct 2026", "Expire on 03 Nov 2026"): never a sailing date. */
function quoteAdminDates(text: string): Array<{ label: string; date: string }> {
  const out: Array<{ label: string; date: string }> = [];
  const re = /\b(create[ds]?\s+on|expire[sd]?\s+on|expir(?:y|ation)\s+date|valid\s+(?:until|through|till)|quote\s+date)\s*:?\s*(\d{1,2}\s+[A-Za-z]{3,9}\.?,?\s+\d{4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})/gi;
  for (const m of text.matchAll(re)) {
    const date = normalizeDate(m[2]!);
    if (date) out.push({ label: `${m[1]!.replace(/\s+/g, " ")} ${m[2]!}`, date });
  }
  return out;
}

/** The group total and the commission a quote prints in its summary block, for the notes. */
export function quoteTotals(text: string): { total: number | null; commission: string | null } {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => /^\s*total\s+rate\b/i.test(l));
  if (i < 0) return { total: null, commission: null };
  const total = figuresOf(lines[i]!)[0] ?? null;
  // The label of the percentage does not come through in the PDF text: it stands alone on a line under the total.
  const pct = lines.slice(i + 1, i + 5).map((l) => l.match(/^\s*(\d{1,2}(?:\.\d+)?)\s?%\s*$/)).find(Boolean);
  return { total, commission: pct ? `${pct[1]} %` : null };
}

/** Is this amount printed on, or right beside, a line that talks about the deposit? (A taxes column also prints "68".) */
function depositPrinted(text: string, n: number): boolean {
  const lines = text.split("\n");
  return lines.some((l, i) => /deposit/i.test(l) && moneyAppears(collapse(lines.slice(Math.max(0, i - 1), i + 2).join(" ")), n));
}

/**
 * The gate between a model's answer and the confirmation form. Blanks anything
 * not printed in the document, replaces every "N days before sailing" date
 * with the worked-out one, and lists what it changed in `warnings`.
 */
/** The per-guest price block of a confirmation that prints one ("NAME • Cruise $ … • Packaging item(s) added: $ … • Add Ons $ … • Insurance $ … •
 *  Taxes (where applicable) $ …", then "Total Booking Price NAME $ …" and the booking's own "Total Booking Price $ …"). Every figure is the printed one;
 *  the add-on names are the lines printed under each guest's "Additional items:". Nothing is added up, split or guessed. Null when the layout is not there. */
export function readGuestPrices(text: string): { guests: GuestPrice[]; bookingTotal: number | null } | null {
  const flat = collapse(text), num = (v: string) => Number(v.replace(/,/g, ""));
  const M = "\\$ ?([\\d,]+\\.\\d{2})";
  const totals = [...flat.matchAll(new RegExp(`Total Booking Price ([A-Z][A-Z .'\\-]*?) ${M}`, "g"))].map((m) => ({ name: m[1]!.trim(), total: num(m[2]!) }));
  const blocks = [...flat.matchAll(new RegExp(`([A-Z][A-Z .'\\-]*?) • Cruise(?: With Discount)? ${M} • Packaging item\\(s\\) added: ${M} • Add Ons ${M} • Insurance ${M} • Taxes \\(where applicable\\) ${M}`, "g"))];
  if (!blocks.length) return null;
  // the names and what is printed under each one's "Additional items:"
  const items = new Map<string, string[]>();
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim());
  for (let i = 0; i < lines.length; i++) {
    if (!/^Name and Last Name$/i.test(lines[i]!)) continue;
    const name = lines[i + 1] ?? "", list: string[] = [];
    if (/^Additional items:?$/i.test(lines[i + 2] ?? "")) for (let j = i + 3; j < lines.length && lines[j] && !/^(Name and Last Name|PAYMENT DETAILS)$/i.test(lines[j]!); j++) list.push(lines[j]!);
    if (name) items.set(name.toUpperCase(), list);
  }
  const known = [...new Set([...totals.map((t) => t.name), ...items.keys()])].sort((a, b) => b.length - a.length);
  const guests = blocks.map((m): GuestPrice => {
    const raw = m[1]!.trim();
    const name = known.find((k) => raw.toUpperCase().endsWith(k.toUpperCase())) ?? raw.replace(/^PAYMENT DETAILS /i, "");
    return {
      name, cruise: num(m[2]!), packaging: num(m[3]!), addons: num(m[4]!), insurance: num(m[5]!), taxes: num(m[6]!),
      total: totals.find((t) => t.name.toUpperCase() === name.toUpperCase())?.total ?? null, items: items.get(name.toUpperCase()) ?? [],
    };
  });
  const grand = flat.match(new RegExp(`Total Booking Price ${M}`));
  return { guests, bookingTotal: grand ? num(grand[1]!) : null };
}

export function verifyExtraction(x: BookingExtraction, text: string): BookingExtraction {
  const flat = collapse(text);
  const warnings = [...x.warnings];
  const out: BookingExtraction = { ...x };
  const doubleRate = isDoubleRateTable(flat);

  // The date a quote was created, or the date it expires, is not a sailing date (the quotator, 2026-10-18).
  const admin = quoteAdminDates(text);
  // An itinerary table can print its days without the year ("Tue 26-Jan"): such a day counts as printed when the sailing's own first and last
  // day are printed in full and the day lies between them.
  const sailPrinted = x.sail_date && dateAppears(flat, x.sail_date) ? x.sail_date : null;
  const returnPrinted = x.return_date && dateAppears(flat, x.return_date) ? x.return_date : null;
  const stopDatePrinted = (d: string) => dateAppears(flat, d)
    || (!!sailPrinted && !!returnPrinted && d >= sailPrinted && d <= returnPrinted && dayMonthAppears(flat, d));
  out.itinerary = out.itinerary
    .map((s) => (s.date && (!stopDatePrinted(s.date) || admin.some((a) => a.date === s.date)) ? { ...s, date: null } : s))
    .map((s, i, all) => ({ ...s, ...(stopTimes(text, s.port, s.date, i === 0 ? "first" : i === all.length - 1 ? "last" : "middle") ?? {}) }));

  const dateField = (k: "sail_date" | "return_date" | "deposit_due" | "names_due" | "recall_date", name: string) => {
    const v = out[k];
    if (v && !dateAppears(flat, v)) {
      warnings.push(`${name} was read as ${v}, which is not printed in the document. Left blank.`);
      out[k] = null;
    }
  };
  dateField("sail_date", "Sail date");
  if (out.return_date && !dateAppears(flat, out.return_date)) {
    const fromNights = out.sail_date && out.nights ? addDays(out.sail_date, out.nights) : null;
    if (fromNights !== out.return_date) dateField("return_date", "Return date");
  }
  for (const [k, name] of [["sail_date", "Sail date"], ["return_date", "Return date"]] as const) {
    const hit = out[k] ? admin.find((a) => a.date === out[k]) : undefined;
    if (hit) {
      warnings.push(`${name} was read as ${out[k]}, which is the date printed in "${hit.label}", not a sailing date. Left blank.`);
      out[k] = null;
    }
  }
  // Day 1 of the itinerary is the day the ship sails; a printed date is a printed date.
  const dayOne = out.itinerary.find((s) => s.day === 1 && s.date);
  if (!out.sail_date && dayOne) {
    out.sail_date = dayOne.date;
    warnings.push(`The sail date was blank; day 1 of the itinerary (${dayOne.date}) was used.`);
  }
  if (!out.return_date && out.sail_date && out.nights) out.return_date = addDays(out.sail_date, out.nights);
  dateField("deposit_due", "Deposit deadline");
  dateField("names_due", "Names-due date");

  for (const k of ["deposit_per_person", "total_price"] as const) {
    const v = out[k];
    if (v !== null && !moneyAppears(flat, v)) {
      warnings.push(`${k === "deposit_per_person" ? "Deposit per person" : "Total price"} was read as ${v}, which is not printed in the document. Left blank.`);
      out[k] = null;
    }
  }
  if ((doubleRate || readSingleBooking(text)) && out.deposit_per_person !== null && !depositPrinted(text, out.deposit_per_person)) {
    // a single booking's confirmation prints no deposit: the blank is the right answer, not something for Mark to check (2026-11-04)
    if (doubleRate) warnings.push(`Deposit per person was read as ${out.deposit_per_person}, but no line about the deposit prints that amount. Left blank.`);
    out.deposit_per_person = null;
  }
  const heldBefore = out.cabin_categories.reduce((n, c) => n + (c.count ?? 0), 0);
  // A single booking's confirmation (Mark 2026-11-04): the AI box reads the discount and the paid add-ons; the program only checks them.
  // An add-on stays only when its name and price are printed; one the document prints and the read left out is flagged, never filled in here.
  const single = readSingleBooking(text);
  // A confirmation that prices each guest apart (MSC's confirmation page; Mark 2026-11-09: "it doubled all of the extras which is incorrect. the agent
  // was supposed to read the quote, not make assumptions"). The AI box answered differently on each read (the whole add-on amount on each name, then
  // the amount split three ways), so these figures come from the printed lines only: each guest's own Cruise, Add Ons, Taxes and total, as printed,
  // and the add-ons are one line PER GUEST at that guest's printed amount. No figure is summed, split or carried from one guest to another.
  const printed = readGuestPrices(text);
  if (printed) {
    out.guest_prices = printed.guests;
    out.addons = printed.guests.filter((g) => g.addons > 0).map((g) => ({ name: `${g.name}: ${g.items.length ? g.items.join(", ") : "Add Ons"}`, price: g.addons, qty: 1, total: g.addons }));
    if (printed.bookingTotal !== null) out.total_price = printed.bookingTotal;
  }
  out.addons = (out.addons ?? []).filter((a) => {
    const words = a.name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
    const ok = words.some((w) => flat.toLowerCase().includes(w)) && moneyAppears(flat, a.price);
    if (!ok) warnings.push(`Add-on "${a.name}" ($${a.price}) was read, but its name and price are not printed in the document. Left out.`);
    return ok;
  });
  if (out.discount_per_person !== null && out.discount_per_person !== undefined && !moneyAppears(flat, out.discount_per_person)) {
    warnings.push(`The discount was read as ${out.discount_per_person}, which is not printed in the document. Left blank.`);
    out.discount_per_person = null;
  }
  if (single) {
    for (const a of single.addons) {
      if (!out.addons.some((x) => eq(x.total, a.total) && x.name.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.length >= 4 && a.name.toLowerCase().includes(w)))) {
        warnings.push(`The document prints a paid add-on, ${a.name} ($${a.price} × ${a.qty}), that the read did not list. Add it by hand.`);
      }
    }
    const cabin = out.cabin_categories[0];
    if (cabin && cabin.price_per_person !== null && !eq(cabin.price_per_person, single.passengerTotal)) {
      warnings.push(`The cabin price was read as ${cabin.price_per_person}, but the passenger total prints ${single.passengerTotal} (the booking total, ${single.bookingTotal ?? "?"}, also counts the add-ons). Check it against the PDF.`);
    }
  }
  if (single) {
    // a single booking's confirmation prints no deposit unless a deposit line says so: the booking total is not one
    out.cabin_categories = out.cabin_categories.map((c) => c.deposit_per_person !== null && !depositPrinted(text, c.deposit_per_person) ? { ...c, deposit_per_person: null } : c);
  }
  const discounted = (out.discount_per_person ?? 0) > 0;
  out.cabin_categories = out.cabin_categories.map((c) => {
    if (!discounted) return checkCategory(c, text, flat, out.deposit_per_person, warnings, doubleRate);
    // fare + fees = price is not the sum when a discount comes off the fare: the check below replaces it
    const keep: string[] = [];
    const checked = checkCategory(c, text, flat, out.deposit_per_person, keep, doubleRate);
    warnings.push(...keep.filter((w) => !/does not equal the price per person/.test(w)));
    if (checked.commissionable_fare !== null && checked.price_per_person !== null) {
      const sum = round2(checked.commissionable_fare - (out.discount_per_person ?? 0) + (checked.ncf ?? 0) + (checked.taxes ?? 0));
      if (!eq(sum, checked.price_per_person)) warnings.push(`The cabin: fare ${checked.commissionable_fare} − discount ${out.discount_per_person} + fees ${checked.ncf ?? 0} + taxes ${checked.taxes ?? 0} is ${sum}, but the price per person was read as ${checked.price_per_person}. Check this row against the PDF.`);
    }
    return checked;
  });
  if (printed) {
    // the guests' printed totals are the booking's printed total, and each guest's lines are that guest's total: checked, never corrected
    for (const g of printed.guests) if (g.total !== null && !eq(g.cruise + g.packaging + g.addons + g.insurance + g.taxes, g.total)) warnings.push(`${g.name}: the printed lines add up to ${round2(g.cruise + g.packaging + g.addons + g.insurance + g.taxes)}, but the guest's Total Booking Price prints ${g.total}. Check it against the PDF.`);
    const sum = round2(printed.guests.reduce((n, g) => n + (g.total ?? 0), 0));
    if (out.total_price !== null && printed.guests.every((g) => g.total !== null) && !eq(sum, out.total_price)) warnings.push(`The guests' totals add up to ${sum}, but the Total Booking Price prints ${out.total_price}. Check it against the PDF.`);
  } else if ((out.addons.length || discounted) && out.total_price !== null && out.cabin_categories[0]?.price_per_person != null) {
    const addonSum = round2(out.addons.reduce((n, a) => n + a.total, 0)), cab = out.cabin_categories[0]!.price_per_person!;
    if (!eq(cab + addonSum, out.total_price)) warnings.push(`The cabin ${cab} plus the add-ons ${addonSum} is ${round2(cab + addonSum)}, but the total booking amount was read as ${out.total_price}. Check it against the PDF.`);
  }
  const held = out.cabin_categories.reduce((n, c) => n + (c.count ?? 0), 0);
  if (out.cabins_held === heldBefore && held !== heldBefore) out.cabins_held = held;   // it was only the rows' sum, and a row was corrected
  // The quotator's summary prints the block's size on its own line ("Cabins 12"); the rows must add up to it.
  const printedCabins = text.match(/^\s*cabins\s+(\d{1,4})\s*$/im);
  if (printedCabins) {
    const n = Number(printedCabins[1]);
    if (held > 0 && n !== held) warnings.push(`The quote says Cabins ${n}, but the category rows add up to ${held}. Check the cabins held on each row.`);
    if (doubleRate && out.cabins_held !== n) out.cabins_held = n;
  }
  if (out.deposit_timing === "at_booking" && !/(?:at|upon|with)\s+(?:the\s+)?(?:time\s+of\s+)?booking/i.test(flat)) out.deposit_timing = null;
  if (out.deposit_timing === "by_date" && !out.deposit_due) out.deposit_timing = null;
  if (out.deposit_timing === "at_booking") out.deposit_due = null;

  // Deadlines: found by pattern, dated by arithmetic.
  const found = findDeadlines(text, out.sail_date);
  warnings.push(...found.warnings);
  // Guest inclusions: keep one only when the document prints its distinctive words (the model must not invent a perk).
  const flatLower = flat.toLowerCase();
  out.guest_inclusions = (out.guest_inclusions ?? []).filter((inc) => {
    if ((out.addons ?? []).some((a) => a.name.toLowerCase() === inc.trim().toLowerCase())) return false;   // a paid add-on is listed as one, not as a perk
    const words = inc.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
    const ok = words.length > 0 && words.some((w) => flatLower.includes(w));
    if (!ok) warnings.push(`Guest inclusion "${inc}" is not printed in the document. Left out.`);
    return ok;
  });
  // Travel package (air / hotel before / transfers): every price must be printed in the document.
  if (out.travel_package) {
    const tp = { ...out.travel_package };
    const checkPrice = (label: string, v: number | null): number | null => {
      if (v !== null && !moneyAppears(flat, v)) { warnings.push(`${label} price was read as ${v}, which is not printed in the document. Left blank.`); return null; }
      return v;
    };
    if (tp.air) tp.air = { ...tp.air, price_per_person: checkPrice("Air", tp.air.price_per_person) };
    if (tp.hotel_before) tp.hotel_before = { ...tp.hotel_before, price_per_person: checkPrice("Hotel before the cruise", tp.hotel_before.price_per_person) };
    tp.transfers = tp.transfers.map((t) => ({ ...t, price_per_person: checkPrice(`Transfer ${t.route.replace(/_/g, " ")}`, t.price_per_person) }));
    out.travel_package = tp;
  }
  out.deadlines = found.deadlines;
  if (found.reviews.length) {
    out.allotment_reviews = found.reviews;
  } else {
    out.allotment_reviews = out.allotment_reviews
      .map((r) => {
        const worked = out.sail_date && r.days_before ? addDays(out.sail_date, -r.days_before) : null;
        const date = r.date && dateAppears(flat, r.date) ? r.date : worked;
        return { ...r, date };
      })
      .filter((r) => r.date);
  }
  if (out.allotment_reviews.length) {
    const reviews = out.allotment_reviews;
    out.recall_date = (reviews.find((r) => r.percent_retaken === 100 && !r.note) ?? reviews[reviews.length - 1]!).date;
  } else {
    dateField("recall_date", "The date unsold cabins go back");
  }

  // An OPTIONED booking prints when the hold ends ("Option valid until 6pm EST on: November 12, 2026"): that is the deposit's deadline, never the final
  // payment (Mark 2026-11-10: "the confirmation shows a deposit date of 11/12"; the reader had filed it as the final payment and then warned about it).
  const option = flat.match(/Option valid until\s*([^:]{0,30}?)\s*on\s*:?\s*([A-Za-z]+\.? \d{1,2},? \d{4}|\d{1,2}\/\d{1,2}\/\d{2,4})/i);
  const optionDate = option ? normalizeDate(option[2]!) : null;
  if (optionDate) {
    out.option_until = optionDate;
    out.option_until_time = option![1]!.trim() || null;
    if (out.final_payment_due === optionDate) out.final_payment_due = null;
    if (!out.deposit_due) out.deposit_due = optionDate;
  }
  // "0 days before sailing" is not a final payment rule: a read of 0 is no rule at all
  if (out.final_payment_days_before === 0) out.final_payment_days_before = null;
  const days = found.finalPaymentDays ?? out.final_payment_days_before;
  if (found.finalPaymentDays !== null && out.final_payment_days_before !== null && found.finalPaymentDays !== out.final_payment_days_before) {
    warnings.push(`Final payment: the document says ${found.finalPaymentDays} days before sailing; the reader said ${out.final_payment_days_before}. ${found.finalPaymentDays} was used.`);
  }
  out.final_payment_days_before = days;
  const worked = days !== null && out.sail_date ? addDays(out.sail_date, -days) : null;
  if (out.final_payment_due && dateAppears(flat, out.final_payment_due)) {
    if (worked && worked !== out.final_payment_due) {
      warnings.push(`Final payment: the document prints ${out.final_payment_due}, but ${days} days before sailing is ${worked}. The printed date was kept; check it.`);
    }
  } else {
    if (out.final_payment_due && !worked) warnings.push(`Final payment date was read as ${out.final_payment_due}, which is not printed in the document. Left blank.`);
    out.final_payment_due = worked;
  }

  out.cancellation_schedule = out.cancellation_schedule
    .filter((r) => {
      const ok = (n: number | null) => n === null || new RegExp(`(?<!\\d)${n}(?!\\d)`).test(flat);
      const good = (r.from_days !== null || r.to_days !== null) && ok(r.from_days) && ok(r.to_days) && (r.percent === null || new RegExp(`(?<!\\d)${r.percent}\\s?%`).test(flat));
      if (!good) warnings.push(`A cancellation row (${r.from_days ?? "?"} to ${r.to_days ?? "?"} days, ${r.penalty ?? "no penalty read"}) does not match the document. Left out.`);
      return good;
    })
    .map((r) => {
      const hi = r.from_days !== null && r.to_days !== null ? Math.max(r.from_days, r.to_days) : r.from_days;
      const lo = r.from_days !== null && r.to_days !== null ? Math.min(r.from_days, r.to_days) : r.to_days;
      return {
        ...r,
        from_days: hi,
        to_days: lo,
        from_date: out.sail_date && hi !== null ? addDays(out.sail_date, -hi) : null,
        to_date: out.sail_date && lo !== null ? addDays(out.sail_date, -lo) : null,
      };
    })
    .sort((a, b) => (b.from_days ?? 9999) - (a.from_days ?? 9999));

  // The group total and the commission have no field on the file; they go in the notes so nothing is lost.
  const totals = quoteTotals(text);
  const noted: string[] = [];
  if (totals.total !== null && !moneyAppears(out.notes ?? "", totals.total)) {
    noted.push(`Group total rate $${totals.total.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, as printed on the quote.`);
  }
  if (totals.commission && !/commission/i.test(out.notes ?? "")) noted.push(`Commission ${totals.commission}, printed on its own line under the total rate.`);
  if (noted.length) out.notes = joinNotes([out.notes, ...noted]);

  out.warnings = [...new Set(warnings)];
  return out;
}
