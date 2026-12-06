// ncl-confirmation.ts — Norwegian Cruise Line's individual CONFIRMATION (guest copy), read by the program.
//
// The confirmation is a fixed layout: every fact sits in the same place on every booking (reservation number, sailing line,
// two guest tables, "BOOKING COMPONENTS PER GUEST IN USD", payment schedule, payments applied, special requests, INCLUDED,
// and the itinerary table on the last page). A model asked to read it lost the travelers, every price line, the reservation
// number and most of the itinerary, and turned the boilerplate paragraphs into "deadlines" (Mark's own booking, 2026-12-05).
// So the facts the document prints in a fixed place are read here, by pattern, from the printed lines. Same rule as the
// rest of the reader (Mark 2026-11-09: "the agent was supposed to read the quote, not make assumptions"): every value is
// the printed one; nothing is guessed. Age is printed, a date of birth is not, so no date of birth is ever made up.
//
//   isNclConfirmation    — is this document laid out this way? (its own markers; anything else is left untouched)
//   readNclConfirmation  — text → the printed facts, plus what could not be found (`missing`)
//   applyNclConfirmation — the printed facts laid over a checked read (the model's, or an empty one)
//   paymentRowsFromConfirmation — the payment lines of the new file: the schedule, with the printed payments applied
//
// Card numbers: the payments line prints "PAID by VISA# *4242". Only the card brand is kept; the digits are never read
// into any value here (group_payments.method_note: "NEVER card details", migration 0041).

import { joinNotes } from "./booking-terms";
import type { BookingExtraction, ConfirmationGuest, ConfirmationPriceLine, GuestPrice, ItineraryStop, PrintedConfirmation } from "./booking-extract";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DMY = "(\\d{1,2})-([A-Za-z]{3,9})-(\\d{4})";
const MONEY = "-?[\\d,]+\\.\\d{2}";
const DOW = "(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)[a-z]*";

const pad = (n: number) => String(n).padStart(2, "0");
const num = (v: string) => Number(v.replace(/,/g, ""));
const eq = (a: number, b: number) => Math.abs(a - b) < 0.005;
const round2 = (n: number) => Math.round(n * 100) / 100;
const one = (l: string) => l.replace(/\s+/g, " ").trim();
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** "24-Jan-2027" → 2027-01-24. */
function dmy(day: string, mon: string, year: string): string | null {
  const m = MONTHS.indexOf(mon.toLowerCase().slice(0, 3));
  const d = Number(day), y = Number(year);
  return m < 0 || d < 1 || d > 31 || y < 2000 || y > 2100 ? null : `${y}-${pad(m + 1)}-${pad(d)}`;
}
const dateIn = (s: string | null | undefined): string | null => {
  const m = (s ?? "").match(new RegExp(DMY));
  return m ? dmy(m[1]!, m[2]!, m[3]!) : null;
};

/** "7:00 am" → 07:00, "4:00 pm" → 16:00. */
function clock(hm: string | undefined, ap: string | undefined): string | null {
  const m = (hm ?? "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m || !ap) return null;
  const h = (Number(m[1]) % 12) + (ap.toLowerCase() === "pm" ? 12 : 0);
  return `${pad(h)}:${m[2]}`;
}

/** Capitals as people write them: "DE LA CRUZ" → "De La Cruz", "O'NEIL-SMITH" → "O'Neil-Smith". Text that already has lower case is left alone. */
export function properCase(v: string | null): string | null {
  if (!v) return null;
  if (v !== v.toUpperCase()) return v;
  return v.toLowerCase().replace(/(^|[\s\-'’])([a-zà-ÿ])/g, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

const PLACE_UPPER = new Set(["US", "USA", "UK", "UAE"]);
/** A port as people write it: "MIAMI, FLORIDA, US" → "Miami, Florida, US". */
export function properPlace(v: string): string {
  if (v !== v.toUpperCase()) return v;
  return v.split(/(\s+|,)/).map((w) => (PLACE_UPPER.has(w) ? w : properCase(w) ?? w)).join("");
}

/** The document's own markers. A group contract, a quote or another line's confirmation has none of this. */
export function isNclConfirmation(text: string): boolean {
  return /^\s*CONFIRMATION\s*$/m.test(text) && /\bRESERVATION:/.test(text) && /LATITUDES REWARDS/.test(text)
    && /BOOKING COMPONENTS PER GUEST/.test(text) && /CATEGORY \/ STATEROOM:/.test(text);
}

export interface NclConfirmation {
  cruise_line: string | null;
  ship_name: string | null;
  sail_date: string | null;
  return_date: string | null;
  embark_port: string | null;
  booking_number: string | null;
  category_code: string | null;
  /** The stateroom number; null when the line has not assigned one. */
  cabin_number: string | null;
  itinerary: ItineraryStop[];
  /** The INCLUDED list, as printed ("2 x Wi-Fi Package: 150 mins"). */
  included: string[];
  /** The Gross Total of the booking. */
  total_price: number | null;
  /** The cruise line's protection plan as the guest table names it, in the document's own spelling. */
  protection_name: string | null;
  details: PrintedConfirmation;
  /** What the layout promises and this document did not give, in plain words. Empty when the whole confirmation was read. */
  missing: string[];
  /** Printed figures that do not agree with each other, for Mark to check. */
  warnings: string[];
}

/** The lines between a heading and the first line that ends the block. */
function block(lines: string[], start: RegExp, end: RegExp): string[] {
  const from = lines.findIndex((l) => start.test(l));
  if (from < 0) return [];
  const out: string[] = [];
  for (let i = from + 1; i < lines.length && !end.test(lines[i]!); i++) if (lines[i]!.trim()) out.push(lines[i]!);
  return out;
}

/** "MILLHAM MARK ALLEN" (last, first, middle) and "MARK ALLEN MILLHAM" (first, middle, last) are the same words turned round: the turn says where the surname ends. */
function splitName(lastFirst: string[], firstLast: string[]): { first: string; middle: string | null; last: string } | null {
  if (lastFirst.length < 2 || lastFirst.length !== firstLast.length) return null;
  const hits: number[] = [];
  for (let k = 1; k < lastFirst.length; k++) {
    if ([...lastFirst.slice(k), ...lastFirst.slice(0, k)].join(" ") === firstLast.join(" ")) hits.push(k);
  }
  if (hits.length !== 1) return null;
  const k = hits[0]!;
  return { last: lastFirst.slice(0, k).join(" "), first: lastFirst[k]!, middle: lastFirst.slice(k + 1).join(" ") || null };
}

const TITLES = new Set(["MR", "MRS", "MS", "MISS", "MSTR", "MASTER", "DR", "MX", "REV", "PROF"]);

/** Text → the printed facts, or null when the document is not a Norwegian confirmation. Pure. */
export function readNclConfirmation(text: string): NclConfirmation | null {
  if (!isNclConfirmation(text)) return null;
  const raw = text.split(/\r?\n/);
  const lines = raw.map(one);
  const flat = lines.join("\n");
  const missing: string[] = [];
  const warnings: string[] = [];
  const grab = (re: RegExp): RegExpMatchArray | null => flat.match(re);

  // ── The header block. A label can stand before or after its value ("4-Dec-2026 INVOICE DATE:"). ──
  const labelled = (label: string): string | null => {
    const l = lines.find((x) => x.includes(label));
    return l ? one(l.replace(label, " ")) || null : null;
  };
  const invoice_date = dateIn(labelled("INVOICE DATE:"));
  const booking_date = dateIn(labelled("BOOKING DATE:"));
  const booking_number = (labelled("RESERVATION:") ?? "").match(/\b\d{5,12}\b/)?.[0] ?? null;
  if (!booking_number) missing.push("the reservation number");

  const promo_codes: string[] = [];
  const promoAt = lines.findIndex((l) => /^PROMO CODES:/.test(l));
  if (promoAt >= 0) {
    const firstCode = one(lines[promoAt]!.replace(/^PROMO CODES:/, ""));
    for (const l of [firstCode, ...lines.slice(promoAt + 1)]) {
      if (!l) continue;
      if (!/^[A-Z0-9]{2,20}$/.test(l) || l === "CONFIRMATION") break;
      promo_codes.push(l);
    }
  }

  const cat = grab(/CATEGORY \/ STATEROOM: *(\S+) *\/ *(\S+)/);
  const category_code = cat?.[1] ?? null;
  const cabin_number = cat && /^\d{3,6}$/.test(cat[2]!) ? cat[2]! : null;
  if (!category_code) missing.push("the category");
  const sailing = grab(new RegExp(`SAILING: *${DMY} to ${DMY}`));
  const sail_date = sailing ? dmy(sailing[1]!, sailing[2]!, sailing[3]!) : null;
  const return_date = sailing ? dmy(sailing[4]!, sailing[5]!, sailing[6]!) : null;
  if (!sail_date || !return_date) missing.push("the sailing dates");
  const ship_name = grab(/SHIP: *(.+?)(?= (?:SAILING|CATEGORY \/ STATEROOM|VACATION):|$)/m)?.[1]?.trim() || null;
  if (!ship_name) missing.push("the ship");
  const vacation = grab(new RegExp(`VACATION: *${DMY} to ${DMY}`));
  const itinerary_title = grab(/^ITINERARY: *(.+)$/m)?.[1]?.trim() || null;
  const embark_port = grab(/EMBARKATION: *(.+?)(?= DISEMBARKATION:|$)/m)?.[1]?.trim() || null;
  const disembark_port = grab(/DISEMBARKATION: *(.+)$/m)?.[1]?.trim() || null;

  // ── The two guest tables. The first is "number, LAST FIRST MIDDLE, travel protection"; the second "title, FIRST MIDDLE LAST, tier, number, age". ──
  const rewardsAt = lines.findIndex((l) => /LATITUDES REWARDS/.test(l));
  const componentsAt = lines.findIndex((l) => /^BOOKING COMPONENTS PER GUEST/.test(l));
  const firstTable: Array<{ number: number; words: string[]; protection: string | null }> = [];
  let guestExtras = false;
  for (let i = 0; i < (rewardsAt < 0 ? 0 : rewardsAt); i++) {
    const cells = raw[i]!.trim().split(/\s{2,}/);
    if (!/^\d{1,2}$/.test(cells[0] ?? "") || !cells[1] || !/^[A-Z][A-Z .'’-]*$/.test(cells[1])) continue;
    firstTable.push({ number: Number(cells[0]), words: cells[1].split(" "), protection: cells[2]?.trim() || null });
    // air, a hotel before or after the cruise, or extra nights print further cells on the row: this reader does not place them
    if (cells.length > 3) guestExtras = true;
  }
  const secondTable: Array<{ title: string | null; words: string[]; tier: string | null; loyalty: string | null; age: number | null }> = [];
  if (rewardsAt >= 0) {
    for (let i = rewardsAt + 1; i < (componentsAt < 0 ? lines.length : componentsAt); i++) {
      const cells = raw[i]!.trim().split(/\s{2,}/).filter(Boolean);
      if (!cells.length || !/^[A-Z][A-Z .'’-]*$/.test(cells[0]!)) continue;
      const words = cells[0]!.split(" ");
      const title = TITLES.has(words[0]!.replace(/\.$/, "")) ? words.shift()!.replace(/\.$/, "") : null;
      const rest = cells.slice(1).join(" ").split(" ").filter(Boolean);
      const ageTok = rest.length && /^\d{1,3}$/.test(rest[rest.length - 1]!) ? rest.pop()! : null;
      const loyalty = rest.find((t) => /^\d{5,}$/.test(t)) ?? null;
      const tier = rest.filter((t) => t !== loyalty && /^[A-Za-z]/.test(t)).join(" ") || null;
      secondTable.push({ title, words, tier, loyalty, age: ageTok === null ? null : Number(ageTok) });
    }
  }
  const guests: ConfirmationGuest[] = firstTable.map((g, i) => {
    const second = secondTable[i] ?? null;
    const name = second ? splitName(g.words, second.words) : null;
    if (!name) warnings.push(`Guest ${g.number}: the two guest tables do not print the same name ("${g.words.join(" ")}"${second ? ` and "${second.words.join(" ")}"` : ""}), so the surname was taken as the first word. Check the name.`);
    const n = name ?? { last: g.words[0]!, first: g.words[1] ?? "", middle: g.words.slice(2).join(" ") || null };
    return {
      number: g.number, title: second?.title ?? null,
      first_name: properCase(n.first || null), middle_name: properCase(n.middle), last_name: properCase(n.last),
      age: name ? second!.age : null,
      loyalty_program: "Latitudes Rewards", loyalty_tier: name ? second!.tier : null, loyalty_number: name ? second!.loyalty : null,
      travel_protection: g.protection,
    };
  });
  if (!guests.length) missing.push("the guests");
  if (guestExtras) missing.push("air, hotel or extra nights printed on the guest rows");

  // ── "BOOKING COMPONENTS PER GUEST IN USD": a label, then Total, Guest 1, Guest 2 … ──
  const price_lines: ConfirmationPriceLine[] = [];
  if (componentsAt >= 0) {
    const rowRe = new RegExp(`^(.+?) ((?:${MONEY} ?)+)$`);
    for (let i = componentsAt + 1; i < lines.length; i++) {
      const l = lines[i]!;
      if (/^Total( Guest \d+)+$/.test(l)) continue;
      const m = l.match(rowRe);
      if (!m) break;
      const figures = m[2]!.trim().split(" ").map(num);
      price_lines.push({ label: m[1]!.trim(), total: figures[0]!, per_guest: figures.slice(1) });
    }
  }
  const gross = price_lines.find((p) => /^gross total$/i.test(p.label)) ?? null;
  const parts = price_lines.filter((p) => p !== gross);
  if (!gross || !parts.length) missing.push("the price lines");
  else {
    if (price_lines.some((p) => p.per_guest.length !== guests.length)) missing.push("a price for every guest on every price line");
    if (!eq(parts.reduce((n, p) => n + p.total, 0), gross.total)) warnings.push(`The price lines add up to ${round2(parts.reduce((n, p) => n + p.total, 0))}, but the Gross Total prints ${gross.total}. Check it against the PDF.`);
    for (const p of price_lines) if (p.per_guest.length && !eq(p.per_guest.reduce((n, v) => n + v, 0), p.total)) warnings.push(`${p.label}: the guests' figures add up to ${round2(p.per_guest.reduce((n, v) => n + v, 0))}, but the Total column prints ${p.total}. Check it against the PDF.`);
  }

  // ── Payment schedule and payments applied ("722.00 FINAL PAYMENT due on 5-Dec-2026 11:59 pm Eastern Time"; "PAID by VISA# *4242 on 4-Dec-2026 722.00"). ──
  const payment_schedule: PrintedConfirmation["payment_schedule"] = [];
  for (const l of block(lines, /^PAYMENT SCHEDULE$/, /^(PAYMENTS APPLIED|IMPORTANT|TOTAL PAYMENTS APPLIED)\b/)) {
    // the amount stands before the label on the real page; after the hour is read as well, in case a later version moves it
    const m = l.match(new RegExp(`^(?:(${MONEY}) )?(.+?) due on ${DMY}(.*)$`));
    if (!m) continue;
    const tail = m[6]!.trim().match(new RegExp(`^(.*?)(?:^| )(${MONEY})$`));
    const amount = m[1] ?? tail?.[2];
    payment_schedule.push({ label: m[2]!.trim(), due_date: dmy(m[3]!, m[4]!, m[5]!), due_time: (tail ? tail[1]! : m[6]!).trim() || null, amount: amount ? num(amount) : null });
  }
  const payments_applied: PrintedConfirmation["payments_applied"] = [];
  for (const l of block(lines, /^PAYMENTS APPLIED$/, /^(TOTAL PAYMENTS APPLIED|IMPORTANT)\b/)) {
    // the card brand only: the "#", the stars and the digits between the brand and "on" are skipped, never captured
    const m = l.match(new RegExp(`^PAID by ([A-Za-z][A-Za-z ]*?)[^A-Za-z]*on ${DMY} (${MONEY})$`));
    if (m) payments_applied.push({ method: m[1]!.trim(), paid_on: dmy(m[2]!, m[3]!, m[4]!), amount: num(m[5]!) });
  }
  const appliedTotal = grab(new RegExp(`^TOTAL PAYMENTS APPLIED (${MONEY})$`, "m"));
  const total_payments_applied = appliedTotal ? num(appliedTotal[1]!) : null;
  if (total_payments_applied !== null && !eq(payments_applied.reduce((n, p) => n + p.amount, 0), total_payments_applied)) {
    warnings.push(`The payments read add up to ${round2(payments_applied.reduce((n, p) => n + p.amount, 0))}, but TOTAL PAYMENTS APPLIED prints ${total_payments_applied}. Check the payments against the PDF.`);
  }

  // ── Special requests and the INCLUDED list ──
  const special_requests = block(lines, /^SPECIAL REQUESTS$/, /^(INCLUDED$|Full promotional terms|\*{5,}|--- page break ---)/);
  const included = block(lines, /^INCLUDED$/, /^(?!\d+ x )/);

  // ── The itinerary table: a day and date with the arrival time, a day and date with the departure time, the port, Dock/Tender, the guests. ──
  const itinerary: ItineraryStop[] = [];
  const tableAt = lines.findIndex((l) => l === "ITINERARY");
  const inSailing = (dayTok: string): string | null => {
    const [d, mon] = dayTok.split("-") as [string, string];
    for (const y of new Set([sail_date?.slice(0, 4), return_date?.slice(0, 4)])) {
      const date = y ? dmy(d, mon, y) : null;
      if (date && sail_date && return_date && date >= sail_date && date <= return_date) return date;
    }
    return null;
  };
  if (tableAt >= 0) {
    const stamp = `(${DOW}) (\\d{1,2}-[A-Za-z]{3,9})(?: (\\d{1,2}:\\d{2}) ?([ap]m))?`;
    const rowRe = new RegExp(`^${stamp}(?: ${stamp})? (.+?)(?: (Dock|Tender))?(?: (\\d+(?:;\\d+)*))?$`, "i");
    for (let i = tableAt + 1; i < lines.length; i++) {
      const m = lines[i]!.match(rowRe);
      if (!m) { if (itinerary.length) break; continue; }
      const date = inSailing(m[2]!);
      if (!date) warnings.push(`Itinerary: ${m[1]} ${m[2]} is not a day of the sailing (${sail_date ?? "?"} to ${return_date ?? "?"}), so that stop has no date. Check it against the PDF.`);
      const t1 = clock(m[3], m[4]), t2 = clock(m[7], m[8]);
      const place = m[9]!.trim();
      const departs = /^SHIP DEPARTS /i.test(place), arrives = /^SHIP ARRIVES AT /i.test(place);
      const port = /^AT SEA$/i.test(place) ? "At sea" : properPlace(place.replace(/^SHIP DEPARTS |^SHIP ARRIVES AT /i, ""));
      itinerary.push({
        day: date && sail_date ? Math.round((Date.parse(date) - Date.parse(sail_date)) / 86_400_000) + 1 : null,
        date, port,
        // two times: arrival then departure. One time: the ship leaves (first row) or arrives (last row); otherwise the time is not placed.
        arrive: t2 ? t1 : arrives ? t1 : null,
        depart: t2 ? t2 : departs ? t1 : null,
      });
      if (t1 && !t2 && !departs && !arrives) warnings.push(`Itinerary: ${port} prints one time (${m[3]} ${m[4]}) with no word on whether the ship arrives or leaves then. Left blank.`);
    }
  }
  if (itinerary.length < 2) missing.push("the itinerary table");

  const protections = [...new Set(guests.map((g) => g.travel_protection).filter((p): p is string => !!p))];
  const protectionRaw = protections.length === 1 ? protections[0]! : null;
  // the guest table prints the plan in capitals; the paragraphs print its name the way the line writes it ("NorwegianCare")
  const protection_name = protectionRaw ? text.match(new RegExp(protectionRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"))?.find((s) => s !== s.toUpperCase()) ?? protectionRaw : null;

  return {
    cruise_line: /Norwegian Cruise Line/.test(text) ? "Norwegian Cruise Line" : null,
    ship_name, sail_date, return_date, embark_port: embark_port ? properPlace(embark_port) : null, booking_number, category_code, cabin_number,
    itinerary, included, total_price: gross?.total ?? null, protection_name,
    details: {
      source: "ncl-confirmation", invoice_date, booking_date, promo_codes, itinerary_title,
      disembark_port: disembark_port ? properPlace(disembark_port) : null,
      vacation_start: vacation ? dmy(vacation[1]!, vacation[2]!, vacation[3]!) : null,
      vacation_end: vacation ? dmy(vacation[4]!, vacation[5]!, vacation[6]!) : null,
      guests, price_lines, payment_schedule, payments_applied, total_payments_applied, special_requests,
    },
    missing, warnings,
  };
}

const priceLine = (c: PrintedConfirmation, re: RegExp): ConfirmationPriceLine | null => c.price_lines.find((p) => re.test(p.label)) ?? null;

/** Each guest's printed price lines in the shape the booking card and the price email already show (GuestPrice). The fare, the taxes and the
 *  travel protection have their own line there; the confirmation's fee lines ("Admin Fees", "Administration Fee") go in the add-ons line under
 *  their printed names. The total is the guest's own Gross Total. */
function guestPrices(c: PrintedConfirmation): GuestPrice[] {
  const gross = priceLine(c, /^gross total$/i);
  if (!gross || c.price_lines.some((p) => p.per_guest.length !== c.guests.length)) return [];
  const fare = priceLine(c, /^guest fare$/i), taxes = priceLine(c, /^taxes/i), protection = priceLine(c, /^travel protection$/i);
  const others = c.price_lines.filter((p) => p !== gross && p !== fare && p !== taxes && p !== protection);
  return c.guests.map((g, i) => ({
    name: [g.first_name, g.middle_name, g.last_name].filter(Boolean).join(" "),
    cruise: fare?.per_guest[i] ?? 0, packaging: 0,
    addons: round2(others.reduce((n, p) => n + p.per_guest[i]!, 0)),
    insurance: protection?.per_guest[i] ?? 0, taxes: taxes?.per_guest[i] ?? 0,
    total: gross.per_guest[i] ?? null,
    items: others.filter((p) => p.per_guest[i]! > 0).map((p) => p.label),
  }));
}

/** "NorwegianCare: $75.00 per person", the way the file's protection-plan line is written; each guest's own figure when they differ. */
function protectionLine(n: NclConfirmation): string | null {
  const row = priceLine(n.details, /^travel protection$/i);
  if (!n.protection_name || !row || !row.per_guest.length || row.total <= 0) return null;
  const same = row.per_guest.every((v) => eq(v, row.per_guest[0]!));
  return same ? `${n.protection_name}: ${usd(row.per_guest[0]!)} per person` : `${n.protection_name}: ${row.per_guest.map((v, i) => `guest ${i + 1} ${usd(v)}`).join(", ")}`;
}

/** Warnings a checked read wrote about a field the printed layout has now filled: they no longer describe the file. */
const STALE = /^(Sail date|Return date|The sail date was blank|Total price|Final payment|Deposit deadline|Guest inclusion)\b/;

/**
 * The printed facts laid over a checked read. Whatever the confirmation prints in its fixed place wins; whatever it does not
 * print (air, a hotel, a cancellation table) stays as the read had it. The boilerplate's "45 days prior to your sailing"
 * (dietary requests) and "4 days before your sailing" (transfers) are advice to every guest, not dates of this booking:
 * a Norwegian confirmation carries no deadline list, and its one dated obligation is the payment schedule.
 */
export function applyNclConfirmation(x: BookingExtraction, n: NclConfirmation): BookingExtraction {
  const c = n.details;
  const nights = n.sail_date && n.return_date ? Math.round((Date.parse(n.return_date) - Date.parse(n.sail_date)) / 86_400_000) : null;
  const finalDue = c.payment_schedule.find((p) => /final payment/i.test(p.label))?.due_date ?? null;
  const depositDue = c.payment_schedule.find((p) => /deposit/i.test(p.label))?.due_date ?? null;
  const lead = c.guests[0];
  const modelCategory = x.cabin_categories.find((k) => k.code && n.category_code && k.code.toUpperCase() === n.category_code.toUpperCase())?.category ?? null;
  const prices = guestPrices(c);
  const paid = c.payments_applied.map((p) => `${usd(p.amount)}${p.method ? ` by ${p.method}` : ""}${p.paid_on ? ` on ${p.paid_on}` : ""}`);
  const gross = priceLine(c, /^gross total$/i);
  const notes = joinNotes([
    c.itinerary_title ? `Itinerary: ${c.itinerary_title}` : null,
    c.booking_date ? `Booked ${c.booking_date}${c.invoice_date ? `, invoice dated ${c.invoice_date}` : ""}` : null,
    c.promo_codes.length ? `Promo codes: ${c.promo_codes.join(", ")}` : null,
    c.special_requests.length ? `Special requests: ${c.special_requests.join("; ")}` : null,
    paid.length ? `Payments applied: ${paid.join("; ")}${c.total_payments_applied !== null && gross ? ` (total applied ${usd(c.total_payments_applied)} of ${usd(gross.total)})` : ""}` : null,
    x.notes,
  ]);
  const warnings = [
    ...x.warnings.filter((w) => !STALE.test(w)),
    ...n.warnings,
    ...(n.missing.length ? [`This Norwegian confirmation did not print, where the layout has it: ${n.missing.join("; ")}. Check those against the PDF.`] : []),
  ];
  return {
    ...x,
    cruise_line: n.cruise_line ?? x.cruise_line,
    ship_name: n.ship_name ?? x.ship_name,
    sail_date: n.sail_date ?? x.sail_date,
    return_date: n.return_date ?? x.return_date,
    nights: nights !== null && nights > 0 ? nights : x.nights,
    embark_port: n.embark_port ?? x.embark_port,
    itinerary: n.itinerary.length >= 2 ? n.itinerary : x.itinerary,
    booking_number: n.booking_number ?? x.booking_number,
    cabin_number: n.cabin_number ?? x.cabin_number ?? null,
    // one booking, one stateroom. The guests pay different amounts, so no "price per person" is filled: the cabin's price is the Gross Total.
    cabin_categories: n.category_code ? [{
      category: modelCategory, code: n.category_code, count: 1, price_per_person: null, deposit_per_person: null,
      commissionable_fare: null, ncf: null, taxes: null, price_third_fourth_adult: null, price_child: null, price_junior_child: null,
    }] : x.cabin_categories,
    cabins_held: n.category_code ? 1 : x.cabins_held,
    travelers: c.guests.length ? c.guests.map((g) => ({
      first_name: g.first_name, last_name: g.last_name, middle_name: g.middle_name, title: g.title, age: g.age,
      loyalty_number: g.loyalty_number, loyalty_tier: g.loyalty_tier, loyalty_program: g.loyalty_program,
    })) : x.travelers,
    organizer_name: x.organizer_name ?? (lead ? [lead.first_name, lead.last_name].filter(Boolean).join(" ") || null : null),
    total_price: n.total_price ?? x.total_price,
    final_payment_due: finalDue ?? x.final_payment_due,
    final_payment_days_before: finalDue ? null : x.final_payment_days_before,
    deposit_due: depositDue ?? x.deposit_due,
    guest_inclusions: n.included.length ? n.included : x.guest_inclusions,
    // an individual confirmation has no organizer's perks; a read that filed the INCLUDED lines there would list them twice
    amenities: n.included.length ? [] : x.amenities,
    ...(prices.length ? { guest_prices: prices } : {}),
    line_protection: protectionLine(n) ?? x.line_protection ?? null,
    deadlines: [],
    allotment_reviews: [],
    recall_date: null,
    notes,
    confirmation: c,
    warnings: [...new Set(warnings)],
  };
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const txt = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const figure = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const day = (v: unknown): string | null => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

/** A stored reading's confirmation block, back in its exact shape (the accept step reads it from group_intakes.extracted). Null when there is none. */
export function normalizeConfirmation(v: unknown): PrintedConfirmation | null {
  const r = rec(v);
  if (r["source"] !== "ncl-confirmation") return null;
  return {
    source: "ncl-confirmation",
    invoice_date: day(r["invoice_date"]), booking_date: day(r["booking_date"]),
    promo_codes: list(r["promo_codes"]).map(txt).filter((s): s is string => !!s),
    itinerary_title: txt(r["itinerary_title"]), disembark_port: txt(r["disembark_port"]),
    vacation_start: day(r["vacation_start"]), vacation_end: day(r["vacation_end"]),
    guests: list(r["guests"]).map(rec).map((g) => ({
      number: figure(g["number"]), title: txt(g["title"]), first_name: txt(g["first_name"]), middle_name: txt(g["middle_name"]), last_name: txt(g["last_name"]),
      age: figure(g["age"]), loyalty_program: txt(g["loyalty_program"]), loyalty_tier: txt(g["loyalty_tier"]), loyalty_number: txt(g["loyalty_number"]),
      travel_protection: txt(g["travel_protection"]),
    })),
    price_lines: list(r["price_lines"]).map(rec)
      .map((p) => ({ label: txt(p["label"]) ?? "", total: figure(p["total"]) ?? NaN, per_guest: list(p["per_guest"]).map(figure).filter((n): n is number => n !== null) }))
      .filter((p) => p.label && Number.isFinite(p.total)),
    payment_schedule: list(r["payment_schedule"]).map(rec)
      .map((p) => ({ label: txt(p["label"]) ?? "", due_date: day(p["due_date"]), due_time: txt(p["due_time"]), amount: figure(p["amount"]) }))
      .filter((p) => p.label),
    payments_applied: list(r["payments_applied"]).map(rec)
      // a card brand is letters only: anything with a digit in it is dropped, so no card number can ride in here
      .map((p) => ({ method: /^[A-Za-z][A-Za-z ]*$/.test(txt(p["method"]) ?? "") ? txt(p["method"]) : null, paid_on: day(p["paid_on"]), amount: figure(p["amount"]) ?? NaN }))
      .filter((p) => Number.isFinite(p.amount)),
    total_payments_applied: figure(r["total_payments_applied"]),
    special_requests: list(r["special_requests"]).map(txt).filter((s): s is string => !!s),
  };
}

type Row = Record<string, unknown>;

/**
 * The payment lines of a file opened from a confirmation: the schedule the dates give (lib/group-file missingSchedule), with each payment the
 * confirmation prints under PAYMENTS APPLIED marked on it. A payment whose amount is a scheduled line's amount pays that line; any other
 * payment is its own paid line. The reference is the reservation number (the confirmation prints no receipt number); the method is the card
 * brand only.
 */
export function paymentRowsFromConfirmation(x: BookingExtraction, schedule: Row[], ids: { group_id: string; cabin_id: string | null }): Row[] {
  const c = x.confirmation;
  const rows = schedule.map((r) => ({ ...r }));
  if (!c) return rows;
  for (const p of c.payments_applied) {
    const paidInfo: Row = {
      paid_at: p.paid_on ? `${p.paid_on}T12:00:00Z` : null,
      method_note: `Paid to the cruise line${p.method ? ` by ${p.method}` : ""}, as printed on the confirmation`,
      confirmation_ref: x.booking_number ? `Reservation ${x.booking_number}` : null,
    };
    if (!paidInfo["paid_at"]) continue;
    const match = rows.find((r) => !r["paid_at"] && typeof r["amount"] === "number" && eq(r["amount"], p.amount));
    if (match) Object.assign(match, paidInfo);
    else rows.push({ group_id: ids.group_id, cabin_id: ids.cabin_id, kind: "other", amount: p.amount, due_date: null, ...paidInfo, notes: "A payment printed under PAYMENTS APPLIED on the confirmation" });
  }
  return rows;
}

/** A traveler row's note from what the confirmation prints and the file has no column for: the loyalty tier, and the age with the date it was printed. */
export function travelerNote(t: BookingExtraction["travelers"][number], c: PrintedConfirmation | null | undefined): string | null {
  return joinNotes([
    t.loyalty_tier ? `${t.loyalty_program ?? "Loyalty"} tier: ${properCase(t.loyalty_tier)}` : null,
    typeof t.age === "number" ? `Age ${t.age} on the cruise line's confirmation${c?.invoice_date ? ` dated ${c.invoice_date}` : ""}` : null,
  ]);
}

/** The confirmation's facts that have no column on the file, for groups.terms: no guest names, ages or loyalty numbers (those go on the traveler rows). */
export function confirmationTerms(c: PrintedConfirmation): Record<string, unknown> {
  const { guests: _guests, ...rest } = c;
  return rest;
}
