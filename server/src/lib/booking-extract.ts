// booking-extract.ts — read a cruise line's group contract or quote and turn it
// into the fields of a group file (migration 0043, Mark 2026-10-02: "scrape the
// contracts / quotes to fill in the details").
//
// Two halves:
//   extractPdfText  — PDF bytes → plain text (pdfjs, pure JS, no native deps).
//   extractBooking  — text → BookingExtraction via llmJson (local box first,
//                     Claude fallback; job "groups.extract").
// normalizeExtraction is pure and tested: it tidies what the model returns
// (dates to YYYY-MM-DD, money to numbers, blanks to null) so the review form
// and the accept step never see a free-form value. The model is asked to
// return null for anything the document does not state — a blank on the form
// is honest, a guess is not.

import { llmJson } from "./llm";
import { applyNclConfirmation, normalizeConfirmation, readNclConfirmation } from "./ncl-confirmation";
import {
  WHOLE_DOCUMENT_CHARS, cutSections, isDoubleRateTable, joinNotes, rateRowCount, singleBookingMoney, verifyExtraction,
  type AllotmentReview, type CancellationRow, type Deadline,
} from "./booking-terms";

export const MAX_PDF_BYTES = 20 * 1024 * 1024;
/** Enough for any quote; keeps a 200-page brochure from blowing the context. */
export const MAX_TEXT_CHARS = 60_000;

export interface CabinCategoryLine {
  category: string | null;        // Inside / Ocean View / Balcony / Suite / the line's name
  code: string | null;            // the line's category code, e.g. 8C
  count: number | null;           // cabins of this category in the block
  price_per_person: number | null; // what one guest pays, 1st/2nd guest, taxes and fees in
  deposit_per_person: number | null;
  commissionable_fare: number | null;
  ncf: number | null;              // non-commissionable fare
  taxes: number | null;
  price_third_fourth_adult: number | null;
  price_child: number | null;
  price_junior_child: number | null;
  /** Prepaid gratuities per person that Mark put INTO the prices above on the quote check page (lib/quote-service-charge.ts): inside
   *  price_per_person, price_third_fourth_adult and price_child, never the junior child's. Absent or null: the prices are the quote's own. */
  service_charge?: number | null;
}

/** `includes…`: what the package of this name includes, from our own table (lib/package-inclusions.ts), not from the document. */
export interface AddOn { name: string; price: number; qty: number; total: number; includes?: string[]; includes_checked_on?: string; includes_source?: string }

export interface ItineraryStop {
  day: number | null;
  date: string | null;            // YYYY-MM-DD
  port: string | null;
  arrive: string | null;          // HH:MM or null
  depart: string | null;
}

/** One guest's price lines as the cruise line's confirmation prints them (Mark 2026-11-09: "the agent was supposed to read the quote, not make assumptions"). */
export interface GuestPrice { name: string; cruise: number; packaging: number; addons: number; insurance: number; taxes: number; total: number | null; items: string[] }
/** One guest as a cruise line's individual confirmation prints them. Age is printed; a date of birth is not, and is never made up. */
export interface ConfirmationGuest {
  number: number | null; title: string | null; first_name: string | null; middle_name: string | null; last_name: string | null;
  age: number | null; loyalty_program: string | null; loyalty_tier: string | null; loyalty_number: string | null; travel_protection: string | null;
}
/** One row of the confirmation's price table: its printed label, the Total column, and each guest's own figure in guest order. */
export interface ConfirmationPriceLine { label: string; total: number; per_guest: number[] }
/**
 * What an individual confirmation prints in a fixed place and the booking record has no field of its own for, read by the program
 * (lib/ncl-confirmation.ts), never by a model. Kept whole on the reading (group_intakes.extracted); the accept step files each fact.
 * `payments_applied.method` is the card brand only ("VISA"): no digit of a card number is ever read into it.
 */
export interface PrintedConfirmation {
  source: "ncl-confirmation";
  invoice_date: string | null;
  booking_date: string | null;
  promo_codes: string[];
  itinerary_title: string | null;
  disembark_port: string | null;
  vacation_start: string | null;
  vacation_end: string | null;
  guests: ConfirmationGuest[];
  price_lines: ConfirmationPriceLine[];
  payment_schedule: Array<{ label: string; due_date: string | null; due_time: string | null; amount: number | null }>;
  payments_applied: Array<{ method: string | null; paid_on: string | null; amount: number }>;
  total_payments_applied: number | null;
  special_requests: string[];
}
/** A guest named on the document. The extras are filled only by a confirmation that prints them. */
export interface ExtractedTraveler {
  first_name: string | null; last_name: string | null;
  middle_name?: string | null; title?: string | null; age?: number | null;
  loyalty_number?: string | null; loyalty_tier?: string | null; loyalty_program?: string | null;
}
export interface BookingExtraction {
  cruise_line: string | null;
  ship_name: string | null;
  sail_date: string | null;
  return_date: string | null;
  nights: number | null;
  embark_port: string | null;
  itinerary: ItineraryStop[];
  group_number: string | null;
  /** The group's NAME as the quote prints it ("Millham F/F 2027") — what the confirmation form offers as the file's name. Not the line's number. */
  group_name: string | null;
  booking_number: string | null;
  /** The stateroom number a single booking or quote prints (Mark 2026-11-05: the cruise line's quote fills the booking confirmation). */
  cabin_number?: string | null;
  cabins_held: number | null;
  cabin_categories: CabinCategoryLine[];
  deposit_per_person: number | null;
  deposit_due: string | null;
  names_due: string | null;
  final_payment_due: string | null;
  recall_date: string | null;
  amenities: string[];
  /** What the GUEST's fare includes, as printed (drinks package, Wi-Fi, gratuities …) — never amenity points. */
  guest_inclusions: string[];
  /** Paid add-ons printed on a single booking's confirmation ("Cruise Enhancements": a drinks package, Wi-Fi …), read by the program from the printed
   *  lines, never by the model. Not inclusions: the guest pays for these on top of the cabin. */
  addons?: AddOn[];
  /** A confirmation that prices each guest apart (MSC's confirmation page): every guest's own lines exactly as printed, never summed or split here. */
  guest_prices?: GuestPrice[];
  /** An optioned booking (MSC "Option valid until 6pm EST on: November 12, 2026"): the day the hold ends unless the deposit is paid, and the hour as printed. */
  option_until?: string | null;
  option_until_time?: string | null;
  /** The discount printed against the cabin fare on a single booking's confirmation, per guest. */
  discount_per_person?: number | null;
  organizer_name: string | null;
  travelers: ExtractedTraveler[];
  /** The cruise line's own protection plan as the document prices it ("NorwegianCare: $75.00 per person"): the file's line_protection. */
  line_protection?: string | null;
  /** The printed facts of an individual confirmation read by the program (Norwegian's guest copy). */
  confirmation?: PrintedConfirmation | null;
  total_price: number | null;
  notes: string | null;
  // Terms (2026-10-05). Dates in these come from code, not from a model.
  deposit_timing: "at_booking" | "by_date" | null;
  final_payment_days_before: number | null;
  allotment_reviews: AllotmentReview[];
  cancellation_schedule: CancellationRow[];
  cancellation_note: string | null;
  /** The group's dining setting as the quote prints it ("Early Dining"), for the booking agreement's dining line (Mark 2026-11-14). */
  group_dining?: string | null;
  deadlines: Deadline[];
  /** Air, hotel before the cruise and transfers, when the quote prints them (Mark 2026-10-10:
   *  "If the quote holds transfers, air and hotel then the fields prepopulate"). */
  travel_package: TravelPackage | null;
  /** What the checks in booking-terms.ts blanked or corrected, in plain words. */
  warnings: string[];
}

export type TransferRoute = "airport_to_hotel" | "hotel_to_port" | "airport_to_port" | "port_to_airport" | "port_to_hotel";
export interface TravelPackage {
  air: { included: boolean | null; description: string | null; from_city: string | null; price_per_person: number | null } | null;
  hotel_before: { included: boolean | null; name: string | null; city: string | null; nights: number | null; price_per_person: number | null } | null;
  transfers: Array<{ route: TransferRoute; included: boolean | null; provider: string | null; price_per_person: number | null }>;
}

const nullable = (type: string) => ({ type: [type, "null"] });
const CATEGORY_KEYS = [
  "category", "code", "count", "price_per_person", "deposit_per_person", "commissionable_fare", "ncf", "taxes",
  "price_third_fourth_adult", "price_child", "price_junior_child",
];
const REVIEW_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    properties: { date: nullable("string"), days_before: nullable("integer"), percent_retaken: nullable("integer"), note: nullable("string") },
    required: ["date", "days_before", "percent_retaken", "note"],
  },
};
const CANCELLATION_SCHEMA = {
  type: "array",
  description: "Only the rows that apply to this cruise's length and a standard stateroom",
  items: {
    type: "object",
    additionalProperties: false,
    properties: {
      from_days: { ...nullable("integer"), description: "Days before sailing the row starts (the larger number)" },
      to_days: nullable("integer"),
      penalty: { ...nullable("string"), description: "As printed" },
      percent: { ...nullable("integer"), description: "null when the penalty is the deposit" },
    },
    required: ["from_days", "to_days", "penalty", "percent"],
  },
};

const TRANSFER_ROUTES = ["airport_to_hotel", "hotel_to_port", "airport_to_port", "port_to_airport", "port_to_hotel"];
const TRAVEL_SCHEMA = {
  type: ["object", "null"],
  additionalProperties: false,
  description: "Air, hotel before the cruise and transfers ONLY when the document prints them (fly & cruise, hotel package, transfer options). Null when the document says nothing about them.",
  properties: {
    air: { type: ["object", "null"], additionalProperties: false,
      properties: { included: { type: ["boolean", "null"] }, description: nullable("string"), from_city: nullable("string"), price_per_person: nullable("number") },
      required: ["included", "description", "from_city", "price_per_person"] },
    hotel_before: { type: ["object", "null"], additionalProperties: false,
      properties: { included: { type: ["boolean", "null"] }, name: nullable("string"), city: nullable("string"), nights: nullable("integer"),
        price_per_person: { ...nullable("number"), description: "The hotel price exactly as printed. A hotel is priced per ROOM, not per guest: do not divide it by the number of guests" } },
      required: ["included", "name", "city", "nights", "price_per_person"] },
    transfers: { type: "array", items: { type: "object", additionalProperties: false,
      properties: { route: { type: "string", enum: TRANSFER_ROUTES }, included: { type: ["boolean", "null"] }, provider: nullable("string"), price_per_person: nullable("number") },
      required: ["route", "included", "provider", "price_per_person"] } },
  },
  required: ["air", "hotel_before", "transfers"],
};

export const BOOKING_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    cruise_line: nullable("string"),
    ship_name: nullable("string"),
    sail_date: { ...nullable("string"), description: "Embarkation date, YYYY-MM-DD" },
    return_date: { ...nullable("string"), description: "Disembarkation date, YYYY-MM-DD" },
    nights: nullable("integer"),
    embark_port: nullable("string"),
    itinerary: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          day: nullable("integer"),
          date: nullable("string"),
          port: nullable("string"),
          arrive: nullable("string"),
          depart: nullable("string"),
        },
        required: ["day", "date", "port", "arrive", "depart"],
      },
    },
    group_number: { ...nullable("string"), description: "The cruise line's group id / group booking number" },
    group_name: { ...nullable("string"), description: "The group's NAME as printed on the quote (for example the text after \"Group Name\"), not the line's group number. Null when none is printed." },
    booking_number: { ...nullable("string"), description: "Individual booking / reservation number, if this is one booking" },
    cabin_number: { ...nullable("string"), description: "The stateroom / cabin NUMBER assigned on one booking or one quote, as printed (for example 12045). Null when none is assigned (a guarantee) and for a group contract. Never a category code." },
    cabins_held: { ...nullable("integer"), description: "Total cabins held in the group block" },
    cabin_categories: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          category: nullable("string"),
          code: nullable("string"),
          count: nullable("integer"),
          price_per_person: { ...nullable("number"), description: "Total price one guest pays (1st/2nd guest, double occupancy), taxes and fees included" },
          deposit_per_person: nullable("number"),
          commissionable_fare: nullable("number"),
          ncf: { ...nullable("number"), description: "Non-commissionable fare" },
          taxes: { ...nullable("number"), description: "Government taxes and fees per guest" },
          price_third_fourth_adult: nullable("number"),
          price_child: nullable("number"),
          price_junior_child: nullable("number"),
        },
        required: CATEGORY_KEYS,
      },
    },
    deposit_per_person: nullable("number"),
    deposit_due: { ...nullable("string"), description: "Date the deposit is due, YYYY-MM-DD" },
    names_due: { ...nullable("string"), description: "Date passenger names are due to the line, YYYY-MM-DD" },
    final_payment_due: { ...nullable("string"), description: "Final payment date, YYYY-MM-DD" },
    recall_date: { ...nullable("string"), description: "Date unsold cabins are released back to the line, YYYY-MM-DD" },
    amenities: { type: "array", items: { type: "string" }, description: "Group amenities / perks for the ORGANIZER (amenity points, free berths, cocktail party), one per entry, as stated" },
    guest_inclusions: { type: "array", items: { type: "string" }, description: "What the guest's price INCLUDES for the guest, as printed: a drinks package, Wi-Fi, gratuities, specialty dining, onboard credit per cabin. One per entry, the document's own words. Never amenity points, taxes or fees." },
    addons: {
      type: "array",
      description: "Paid add-ons printed on a single booking's confirmation, on top of the cabin (under \"Cruise Enhancements\" or similar): a drinks package, Wi-Fi, excursions. One per printed line with its name as printed, the unit price, the quantity and the line total. Not what the fare includes. An empty list when none are printed.",
      items: {
        type: "object", additionalProperties: false,
        properties: { name: { type: "string" }, price: { type: "number" }, qty: { type: "integer" }, total: { type: "number" } },
        required: ["name", "price", "qty", "total"],
      },
    },
    discount_per_person: { ...nullable("number"), description: "The discount printed against the cabin fare for one guest (\"Discount(s)\"), as a positive number; null when none" },
    organizer_name: nullable("string"),
    travelers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: { first_name: nullable("string"), last_name: nullable("string") },
        required: ["first_name", "last_name"],
      },
    },
    total_price: nullable("number"),
    notes: { ...nullable("string"), description: "Anything else a travel advisor must not miss: penalties, deadlines, conditions. Two or three sentences at most." },
    deposit_timing: { type: ["string", "null"], enum: ["at_booking", "by_date", null], description: "at_booking when the deposit is due when each cabin is booked; by_date when a calendar date is printed" },
    final_payment_days_before: { ...nullable("integer"), description: "When the document says final payment is due N days before sailing" },
    allotment_reviews: REVIEW_SCHEMA,
    cancellation_schedule: CANCELLATION_SCHEMA,
    cancellation_note: { ...nullable("string"), description: "The footnote under the cancellation table, as printed" },
    travel_package: TRAVEL_SCHEMA,
  },
  required: [
    "cruise_line", "ship_name", "sail_date", "return_date", "nights", "embark_port", "itinerary",
    "group_number", "group_name", "booking_number", "cabin_number", "cabins_held", "cabin_categories", "deposit_per_person",
    "deposit_due", "names_due", "final_payment_due", "recall_date", "amenities", "guest_inclusions", "addons", "discount_per_person", "organizer_name",
    "travelers", "total_price", "notes",
    "deposit_timing", "final_payment_days_before", "allotment_reviews", "cancellation_schedule", "cancellation_note", "travel_package",
  ],
};

export const SYSTEM_PROMPT = `You read cruise line group contracts, group quotes and individual booking confirmations for a travel advisor and fill in a booking record.
Rules:
- Copy only what the document states. If a field is not in the document, return null (or an empty list). Never guess, infer, calculate or fill a typical value.
- Dates as YYYY-MM-DD. Money as plain numbers in the document's currency, no symbols. Per-person figures stay per person.
- Cabin categories: one entry per category line in the block, with the line's own code when printed.
- Amenities: the group's perks exactly as written (onboard credit, free berths, cocktail party, etc.), one per entry.
- The organizer is the group leader / contact named on the contract, not the travel agency.
- Keep "notes" to the deadlines, penalties and conditions an advisor must act on.`;

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};

/** Accepts YYYY-MM-DD, MM/DD/YYYY, "March 1, 2027", "1 Mar 2027", "24-Jan-2027"; anything else → null. */
export function normalizeDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return ymd(+m[1]!, +m[2]!, +m[3]!);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const y = m[3]!.length === 2 ? 2000 + +m[3]! : +m[3]!;
    return ymd(y, +m[1]!, +m[2]!);
  }
  m = s.match(/^([a-záéíóú]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/i);
  if (m) {
    const mo = MONTHS[m[1]!.toLowerCase().slice(0, m[1]!.toLowerCase() === "sept" ? 4 : 3)] ?? MONTHS[m[1]!.toLowerCase()];
    if (mo) return ymd(+m[3]!, mo, +m[2]!);
  }
  m = s.match(/^(\d{1,2})\s+(?:de\s+)?([a-záéíóú]+)\.?,?\s+(?:de\s+)?(\d{4})$/i);
  if (m) {
    const key = m[2]!.toLowerCase();
    const mo = MONTHS[key] ?? MONTHS[key.slice(0, 3)];
    if (mo) return ymd(+m[3]!, mo, +m[1]!);
  }
  // Norwegian's confirmation prints "24-Jan-2027" (Mark's own booking, 2026-12-05)
  m = s.match(/^(\d{1,2})-([a-záéíóú]{3,10})\.?-(\d{4})$/i);
  if (m) {
    const key = m[2]!.toLowerCase();
    const mo = MONTHS[key] ?? MONTHS[key.slice(0, 3)];
    if (mo) return ymd(+m[3]!, mo, +m[1]!);
  }
  return null;
}

function ymd(y: number, mo: number, d: number): string | null {
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function normalizeMoney(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
  if (typeof v !== "string") return null;
  const digits = v.replace(/[^0-9.-]/g, "");
  if (!/\d/.test(digits)) return null;
  const n = Number(digits);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function normalizeInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/[^0-9-]/g, "")) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function str(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s : null;
}

/** A line from the top of a quote ("Packages: Cruise Only", "Group Classification: Affinity", "Group Name: …", "Cabins 12",
 * "Total rate $11,850.96", "Agency: …"): the label, then a colon or dash, the end of the line, or a figure. Not a perk. */
const HEADER_LINE = /^\s*(packages?|(?:group )?classification|group name|cabins(?: held)?|(?:group )?total rate|agency)\s*(?::|[-–—]\s|(?=\s*$|\s+[\d$]))/i;

/** "Group Name: Millham F/F 2027." → "Millham F/F 2027". */
function cleanGroupName(v: string | null): string | null {
  if (!v) return null;
  const t = v.replace(/^\s*group name\s*[:\-–—]?\s*/i, "").replace(/\s+/g, " ").replace(/\.+$/, "").trim();
  return t || null;
}

/** Tidy a raw model answer into the exact shape the review form expects. */
/** "IB", "BR2", "YC1", "8C": short, no spaces, mostly capitals and digits. "Interior Bella" is not a code. */
export function looksLikeCategoryCode(v: string | null | undefined): boolean {
  if (!v) return false;
  const t = v.trim();
  return t.length >= 1 && t.length <= 5 && !/\s/.test(t) && /^[A-Z0-9]+$/.test(t);
}

export function normalizeExtraction(raw: unknown): BookingExtraction {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const itinerary: ItineraryStop[] = list(r["itinerary"])
    .map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>) : {}))
    .map((x) => ({
      day: normalizeInt(x["day"]),
      date: normalizeDate(x["date"]),
      port: str(x["port"]),
      arrive: str(x["arrive"]),
      depart: str(x["depart"]),
    }))
    .filter((x) => x.port || x.date);
  const cabin_categories: CabinCategoryLine[] = list(r["cabin_categories"])
    .map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>) : {}))
    .map((x) => ({
      category: str(x["category"]),
      code: str(x["code"]),
      count: normalizeInt(x["count"]),
      price_per_person: normalizeMoney(x["price_per_person"]),
      deposit_per_person: normalizeMoney(x["deposit_per_person"]),
      commissionable_fare: normalizeMoney(x["commissionable_fare"]),
      ncf: normalizeMoney(x["ncf"]),
      taxes: normalizeMoney(x["taxes"]),
      price_third_fourth_adult: normalizeMoney(x["price_third_fourth_adult"]),
      price_child: normalizeMoney(x["price_child"]),
      price_junior_child: normalizeMoney(x["price_junior_child"]),
      ...(normalizeMoney(x["service_charge"]) !== null ? { service_charge: normalizeMoney(x["service_charge"]) } : {}),
    }))
    .filter((x) => x.category || x.code)
    // A model sometimes fills the two labels the wrong way round ("code": "Interior Bella", "category": "IB" —
    // Mark's MSC quotator, 2026-10-19). A code is short, mostly capitals and digits, and has no spaces; a name is not.
    .map((x) => (looksLikeCategoryCode(x.category) && !looksLikeCategoryCode(x.code) && (x.code ?? "").includes(" ")
      ? { ...x, category: x.code, code: x.category }
      : x));
  const travelers = list(r["travelers"])
    .map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>) : {}))
    .map((x): ExtractedTraveler => {
      // what a confirmation read by the program added (a stored reading comes back through here on accept); a model's answer has none of these
      const age = normalizeInt(x["age"]);
      const extras: Array<[keyof ExtractedTraveler, string | null]> = [
        ["middle_name", str(x["middle_name"])], ["title", str(x["title"])], ["loyalty_number", str(x["loyalty_number"])],
        ["loyalty_tier", str(x["loyalty_tier"])], ["loyalty_program", str(x["loyalty_program"])],
      ];
      return {
        first_name: str(x["first_name"]), last_name: str(x["last_name"]),
        ...Object.fromEntries(extras.filter(([, v]) => v !== null)),
        ...(age !== null && age <= 130 ? { age } : {}),
      };
    })
    .filter((x) => x.first_name || x.last_name);
  const confirmation = normalizeConfirmation(r["confirmation"]);
  const lineProtection = str(r["line_protection"]);
  // "Cruise Only" is the package type, not something the guest gets; "Group Dining: Early Dining" is a group setting,
  // not a perk — both go to the notes instead (Mark's MSC quotator, 2026-10-19). The quote's header block is no perk list
  // either: the box also wrote "Packages: Cruise Only" and "Group Classification: Affinity" as amenities, and could as well
  // write the group name, the cabin count, the total rate or the agency as one. Packages and classification are kept in the
  // notes like the dining line; the others are fields the form already has, so they are dropped.
  const isPackageType = (x: string) => /^\s*(?:packages?\s*[:\-–—]\s*)?cruise[- ]only\s*$/i.test(x);
  const isDiningSetting = (x: string) => /\b(group )?dining\b/i.test(x) && !/package|specialty/i.test(x);
  const headerLabel = (x: string): string | null => HEADER_LINE.exec(x)?.[1]?.toLowerCase().replace(/^group /, "") ?? null;
  const isNoteHeader = (x: string) => ["package", "packages", "classification"].includes(headerLabel(x) ?? "");
  const amenitiesRaw = list(r["amenities"]).map(str).filter((x): x is string => !!x);
  const guestRaw = list(r["guest_inclusions"]).map(str).filter((x): x is string => !!x);
  const amenities = amenitiesRaw.filter((x) => !isDiningSetting(x) && !isPackageType(x) && !headerLabel(x));
  const guest_inclusions = [...new Set(guestRaw.filter((x) => !/amenity point/i.test(x) && !isPackageType(x) && !headerLabel(x)))];
  const extraNotes: string[] = [...new Set([
    ...amenitiesRaw.filter((x) => isDiningSetting(x) || isNoteHeader(x)),
    ...guestRaw.filter(isNoteHeader),
  ].map((x) => x.replace(/\s+/g, " ").trim()))];
  // Mark 2026-11-14 ("this should be populated"): the dining setting is also kept on its own, so the booking agreement can tick it.
  // A stored reading has it only in the notes ("Group Dining: Early Dining"), so the notes are read too.
  const diningValue = (x: string | null | undefined) => /\b(?:group\s+)?dining\s*[:\-–—]\s*([A-Za-z' ]{3,40}?)(?=\s+Group\b|[.;,\n]|$)/i.exec(x ?? "")?.[1]?.trim() || null;
  const groupDining = str(r["group_dining"]) ?? diningValue(amenitiesRaw.find(isDiningSetting)) ?? diningValue(str(r["notes"]));
  // A group NUMBER is assigned by the line; a quote often prints only the group NAME ("Millham F/F 2027"). Words with
  // spaces are a name, never a number: keep it in the notes for Mark and leave the number blank.
  const groupNumberRaw = str(r["group_number"]);
  const groupNumberIsName = !!groupNumberRaw && /\s/.test(groupNumberRaw.trim()) && /[a-z]/i.test(groupNumberRaw) && !/^(grp|group|id|no\.?|#)\s*[:#]?\s*[\w-]+$/i.test(groupNumberRaw.trim());
  if (groupNumberIsName) extraNotes.unshift(`Group name on the quote: ${groupNumberRaw.trim().replace(/\.+$/, "")}.`);
  // The group's name for the confirmation form: the field the box filled, else the name it wrote where the number goes, else a
  // "Group Name: …" line it wrote as an amenity, else the sentence an earlier read left in the notes (an intake read before
  // this field existed keeps its name only there).
  const groupName = cleanGroupName(str(r["group_name"]))
    ?? (groupNumberIsName ? cleanGroupName(groupNumberRaw) : null)
    ?? cleanGroupName(amenitiesRaw.map((x) => /^\s*group name\s*[:\-–—]\s*(.+)$/i.exec(x)?.[1] ?? null).find((x) => !!x) ?? null)
    ?? cleanGroupName(/Group name on the quote:\s*(.+?)\.(?=\s|$)/i.exec(str(r["notes"]) ?? "")?.[1] ?? null);
  const obj = (x: unknown) => (x && typeof x === "object" ? (x as Record<string, unknown>) : {});
  const allotment_reviews: AllotmentReview[] = list(r["allotment_reviews"]).map(obj)
    .map((x) => ({ date: normalizeDate(x["date"]), days_before: normalizeInt(x["days_before"]), percent_retaken: normalizeInt(x["percent_retaken"]), note: str(x["note"]) }))
    .filter((x) => x.date || x.days_before !== null);
  const cancellation_schedule: CancellationRow[] = list(r["cancellation_schedule"]).map(obj)
    .map((x) => ({
      from_days: normalizeInt(x["from_days"]), to_days: normalizeInt(x["to_days"]),
      from_date: normalizeDate(x["from_date"]), to_date: normalizeDate(x["to_date"]),
      penalty: str(x["penalty"]), percent: normalizeInt(x["percent"]),
    }))
    .filter((x) => x.from_days !== null || x.to_days !== null);
  const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
  const tpRaw = r["travel_package"] && typeof r["travel_package"] === "object" ? (r["travel_package"] as Record<string, unknown>) : null;
  let travel_package: TravelPackage | null = null;
  if (tpRaw) {
    const a = tpRaw["air"] && typeof tpRaw["air"] === "object" ? obj(tpRaw["air"]) : null;
    const h = tpRaw["hotel_before"] && typeof tpRaw["hotel_before"] === "object" ? obj(tpRaw["hotel_before"]) : null;
    const air = a && (str(a["description"]) || str(a["from_city"]) || normalizeMoney(a["price_per_person"]) !== null || bool(a["included"]) !== null)
      ? { included: bool(a["included"]), description: str(a["description"]), from_city: str(a["from_city"]), price_per_person: normalizeMoney(a["price_per_person"]) } : null;
    const hotel_before = h && (str(h["name"]) || str(h["city"]) || normalizeInt(h["nights"]) !== null || normalizeMoney(h["price_per_person"]) !== null || bool(h["included"]) !== null)
      ? { included: bool(h["included"]), name: str(h["name"]), city: str(h["city"]), nights: normalizeInt(h["nights"]), price_per_person: normalizeMoney(h["price_per_person"]) } : null;
    const transfers = list(tpRaw["transfers"]).map(obj)
      .filter((t) => typeof t["route"] === "string" && TRANSFER_ROUTES.includes(t["route"] as string))
      .map((t) => ({ route: t["route"] as TransferRoute, included: bool(t["included"]), provider: str(t["provider"]), price_per_person: normalizeMoney(t["price_per_person"]) }));
    if (air || hotel_before || transfers.length) travel_package = { air, hotel_before, transfers };
  }
  const deadlines: Deadline[] = list(r["deadlines"]).map(obj)
    .map((x) => ({ date: normalizeDate(x["date"]), days_before: normalizeInt(x["days_before"]) ?? 0, text: str(x["text"]) ?? "" }))
    .filter((x) => x.text);
  const timing = r["deposit_timing"];

  const sail_date = normalizeDate(r["sail_date"]);
  const return_date = normalizeDate(r["return_date"]);
  let nights = normalizeInt(r["nights"]);
  if (nights === null && sail_date && return_date) {
    const d = Math.round((Date.parse(return_date) - Date.parse(sail_date)) / 86_400_000);
    if (d > 0 && d < 200) nights = d;
  }
  const cabins_held = normalizeInt(r["cabins_held"]) ?? (cabin_categories.length
    ? cabin_categories.reduce((n, c) => n + (c.count ?? 0), 0) || null
    : null);
  const deposit_per_person = normalizeMoney(r["deposit_per_person"])
    ?? cabin_categories.map((c) => c.deposit_per_person).find((x) => x !== null) ?? null;

  return {
    cruise_line: str(r["cruise_line"]),
    guest_inclusions,
    addons: list(r["addons"]).map((a): AddOn | null => {
      const o = a && typeof a === "object" ? (a as Record<string, unknown>) : null;
      const name = o ? str(o["name"]) : null, price = o ? normalizeMoney(o["price"]) : null, total = o ? normalizeMoney(o["total"]) : null;
      const qty = o ? normalizeInt(o["qty"]) ?? 1 : 1;
      if (!name || price === null || total === null) return null;
      const includes = o ? list(o["includes"]).map(str).filter((i): i is string => !!i) : [];
      const checked = o ? str(o["includes_checked_on"]) : null, source = o ? str(o["includes_source"]) : null;
      return { name, price, qty, total, ...(includes.length ? { includes, ...(checked ? { includes_checked_on: checked } : {}), ...(source ? { includes_source: source } : {}) } : {}) };
    }).filter((a): a is AddOn => !!a),
    discount_per_person: normalizeMoney(r["discount_per_person"]),
    travel_package,
    ship_name: str(r["ship_name"]),
    sail_date,
    return_date,
    nights,
    embark_port: str(r["embark_port"]),
    itinerary,
    group_number: groupNumberIsName ? null : groupNumberRaw,
    group_name: groupName,
    booking_number: str(r["booking_number"]),
    cabin_number: str(r["cabin_number"]),
    cabins_held,
    cabin_categories,
    deposit_per_person,
    deposit_due: normalizeDate(r["deposit_due"]),
    names_due: normalizeDate(r["names_due"]),
    final_payment_due: normalizeDate(r["final_payment_due"]),
    recall_date: normalizeDate(r["recall_date"]),
    amenities,
    organizer_name: str(r["organizer_name"]),
    travelers,
    ...(lineProtection ? { line_protection: lineProtection } : {}),
    ...(confirmation ? { confirmation } : {}),
    total_price: normalizeMoney(r["total_price"]),
    notes: joinNotes([str(r["notes"]), ...extraNotes]),
    deposit_timing: timing === "at_booking" || timing === "by_date" ? timing : null,
    final_payment_days_before: normalizeInt(r["final_payment_days_before"]),
    allotment_reviews,
    cancellation_schedule,
    cancellation_note: str(r["cancellation_note"]),
    group_dining: groupDining,
    deadlines,
    warnings: list(r["warnings"]).map(str).filter((x): x is string => !!x),
  };
}

/** Which fields the document gave us — the form marks the rest "not found". */
export function foundFields(x: BookingExtraction): string[] {
  return (Object.keys(x) as Array<keyof BookingExtraction>).filter((k) => {
    if (k === "warnings") return false;
    const v = x[k];
    if (k === "travel_package") { const tp = x.travel_package; return !!tp && (!!tp.air || !!tp.hotel_before || tp.transfers.length > 0); }
    return Array.isArray(v) ? v.length > 0 : v !== null;
  });
}

/** Group-level travel rows (air, hotel before, transfers) for group_travel from what the quote printed. */
export function travelRowsFromExtraction(x: BookingExtraction): Array<Record<string, unknown>> {
  const tp = x.travel_package;
  if (!tp) return [];
  const rows: Array<Record<string, unknown>> = [];
  // A hotel night is priced per room (Mark 2026-10-20), a flight and a transfer per person.
  const money = (n: number | null, unit: "person" | "room" = "person") => (n === null ? "" : ` · $${n.toFixed(2)} per ${unit}`);
  const incl = (b: boolean | null) => (b === true ? "included in the quote" : b === false ? "offered, not included" : "see the quote");
  if (tp.air) rows.push({ kind: "flight", direction: "pre", provider: tp.air.description, from_place: tp.air.from_city, to_place: null,
    price_per_person: tp.air.price_per_person, price_unit: "person", included: tp.air.included === true, source: "quote", notes: `Air: ${incl(tp.air.included)}${money(tp.air.price_per_person)}` });
  if (tp.hotel_before) rows.push({ kind: "hotel", direction: "pre", provider: tp.hotel_before.name, from_place: tp.hotel_before.city, to_place: null,
    reference: tp.hotel_before.nights ? `${tp.hotel_before.nights} night${tp.hotel_before.nights === 1 ? "" : "s"}` : null,
    price_per_person: tp.hotel_before.price_per_person, price_unit: "room", included: tp.hotel_before.included === true, source: "quote", notes: `Hotel before the cruise: ${incl(tp.hotel_before.included)}${money(tp.hotel_before.price_per_person, "room")}` });
  const place = (p: string) => ({ airport: "Airport", hotel: "Hotel", port: "Cruise port" }[p] ?? p);
  for (const t of tp.transfers) {
    const [from, to] = t.route.split("_to_") as [string, string];
    rows.push({ kind: "transfer", direction: from === "port" ? "post" : "pre", provider: t.provider, from_place: place(from), to_place: place(to),
      price_per_person: t.price_per_person, price_unit: "person", included: t.included === true, source: "quote", notes: `Transfer ${place(from).toLowerCase()} → ${place(to).toLowerCase()}: ${incl(t.included)}${money(t.price_per_person)}` });
  }
  return rows;
}

/** The cabins to open on the group from the category lines (one row per cabin). */
export function cabinRowsFromExtraction(x: BookingExtraction, kind: "group" | "individual"): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  // A confirmation read by the program is ONE booked stateroom: its number, its category code, the reservation number, and the booking's printed
  // Gross Total as the cabin's price (the guests pay different amounts, so it is never "one guest's price × 2"). No deposit is printed, so none is set.
  // Every guest carrying the line's travel protection, with a Travel Protection amount printed, is insurance accepted.
  if (kind === "individual" && x.confirmation) {
    const c = x.confirmation, cat = x.cabin_categories[0];
    const protection = c.price_lines.find((p) => /^travel protection$/i.test(p.label));
    const insured = c.guests.length > 0 && c.guests.every((g) => !!g.travel_protection) && !!protection && protection.total > 0;
    return [{
      cabin_num: x.cabin_number ?? null,
      category: cat?.category ?? null,
      category_code: cat?.code ?? null,
      price_total: x.total_price,
      deposit_amount: null,
      status: "booked",
      booking_number: x.booking_number,
      ...(insured ? { insurance: "accepted" } : {}),
      notes: joinNotes([
        c.special_requests.length ? `Special requests on the confirmation: ${c.special_requests.join("; ")}` : null,
        c.promo_codes.length ? `Promo codes: ${c.promo_codes.join(", ")}` : null,
      ]),
    }];
  }
  for (const c of x.cabin_categories) {
    const n = kind === "individual" ? 1 : c.count ?? 0;
    for (let i = 0; i < n; i++) {
      rows.push({
        category: c.category,
        category_code: c.code,
        // Prices in a quote are per person; a cabin is sold double-occupancy.
        price_total: c.price_per_person !== null ? Math.round(c.price_per_person * 2 * 100) / 100 : null,
        deposit_amount: c.deposit_per_person !== null ? Math.round(c.deposit_per_person * 2 * 100) / 100 : null,
        status: kind === "individual" ? "booked" : "held",
        booking_number: kind === "individual" ? x.booking_number : null,
      });
    }
  }
  if (rows.length === 0) {
    const n = kind === "individual" ? 1 : x.cabins_held ?? 0;
    for (let i = 0; i < n; i++) {
      rows.push({
        status: kind === "individual" ? "booked" : "held",
        booking_number: kind === "individual" ? x.booking_number : null,
        deposit_amount: x.deposit_per_person !== null ? x.deposit_per_person * 2 : null,
      });
    }
  }
  return rows;
}

// ── I/O ───────────────────────────────────────────────────────────────────────

/** PDF bytes → text. Returns "" for a scanned (image-only) PDF. */
export async function extractPdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: bytes, useSystemFonts: true, isEvalSupported: false }).promise;
  const pages: string[] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      let line = "";
      let out = "";
      for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
        if (typeof item.str !== "string") continue;
        line += item.str;
        if (item.hasEOL) { out += line.trimEnd() + "\n"; line = ""; }
        else line += " ";
      }
      out += line.trimEnd();
      pages.push(out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n"));
      if (pages.join("\n").length > MAX_TEXT_CHARS) break;
    }
  } finally {
    await doc.destroy();
  }
  return pages.join("\n\n--- page break ---\n\n").trim().slice(0, MAX_TEXT_CHARS);
}

export type ReaderProvider = { provider: "local" | "anthropic"; model: string; fellBackFrom?: string };

/** How long the AI box gets for ONE question before Claude takes over. Node's
 * fetch gives up at 300 s whatever we ask for (the box sends nothing until it
 * has finished writing), so the ceiling is just under that. A section takes the
 * box about 25 s; a whole short document about a minute. */
export function readerTimeoutMs(): number {
  const v = Number(process.env["BOOKING_READER_LOCAL_TIMEOUT_MS"]);
  return Number.isFinite(v) && v >= 30_000 ? Math.min(v, 290_000) : 240_000;
}

/** Plain-English label for the dashboard: who read the document. */
export function describeProvider(p: ReaderProvider | null): string {
  if (!p) return "unknown";
  if (p.provider === "local") return "AI box";
  const why = p.fellBackFrom && /timeout|aborted/i.test(p.fellBackFrom) ? "the AI box ran out of time"
    : p.fellBackFrom ? "the AI box could not answer" : "the AI box is not set up for this job";
  return `Claude (${why})`;
}

/** The same, for a document read in several parts. */
export function describeProviders(ps: ReaderProvider[]): string {
  if (!ps.length) return "unknown";
  const claude = ps.filter((p) => p.provider === "anthropic");
  if (!claude.length) return "AI box";
  if (claude.length === ps.length) return describeProvider(claude[0]!);
  return `AI box, with ${claude.length} of ${ps.length} parts read by Claude`;
}

const SINGLE_MONEY_QUESTION =
  `These are the money lines of ONE guest's booking confirmation. Fill in: commissionable_fare (the Cabin Fare), discount_per_person ` +
  `(the Discount(s) against the fare, a positive number, or null), taxes (Govt. Taxes & Fees), ncf (Required Cruise Fees & Expenses), ` +
  `price_per_person (the Passenger Total for the guest: the cabin only, never the Total Booking Amount), ` +
  `addons (every line under Cruise Enhancements: its printed name, unit price, quantity and line total; an empty list when there are none), ` +
  `total_price (the Total Booking Amount).`;

/** The focused answer goes over the whole read's: the discount, the add-ons, the booking total and the cabin's own figures. */
export function mergeSingleMoney(raw: Record<string, unknown>, m: Record<string, unknown>): void {
  raw["addons"] = m["addons"];
  raw["discount_per_person"] = m["discount_per_person"];
  if (m["total_price"] != null) raw["total_price"] = m["total_price"];
  const cats = Array.isArray(raw["cabin_categories"]) ? (raw["cabin_categories"] as Array<Record<string, unknown>>) : [];
  if (cats[0]) for (const k of ["price_per_person", "commissionable_fare", "taxes", "ncf"] as const) if (m[k] != null) cats[0][k] = m[k];
}

const SINGLE_MONEY_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    commissionable_fare: nullable("number"), discount_per_person: nullable("number"), taxes: nullable("number"), ncf: nullable("number"),
    price_per_person: nullable("number"), total_price: nullable("number"),
    addons: (BOOKING_SCHEMA["properties"] as Record<string, unknown>)["addons"],
  },
  required: ["commissionable_fare", "discount_per_person", "taxes", "ncf", "price_per_person", "total_price", "addons"],
};

const SECTION_SYSTEM = `You read one section of a cruise line group contract, quote or booking confirmation for a travel advisor.
Copy only what the section states. If something is not stated, return null (or an empty list). Never calculate, infer or guess a value.
Money as plain numbers, no symbols. Dates as YYYY-MM-DD.`;

const pick = (schema: Record<string, unknown>, keys: string[]): Record<string, unknown> => {
  const props = (schema["properties"] ?? {}) as Record<string, unknown>;
  return { type: "object", additionalProperties: false, properties: Object.fromEntries(keys.map((k) => [k, props[k]])), required: keys };
};

/** The quotator's rate rows: the box names them, the program reads the figures. */
const NAMED_ROWS_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    cabin_categories: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: { category: nullable("string"), code: nullable("string"), count: nullable("integer") },
        required: ["category", "code", "count"],
      },
    },
    guest_inclusions: (BOOKING_SCHEMA["properties"] as Record<string, unknown>)["guest_inclusions"],
  },
  required: ["cabin_categories", "guest_inclusions"],
};

type Ask = <T>(what: string, section: string, question: string, schema: Record<string, unknown>, maxTokens: number) => Promise<T | null>;

/** A long document, one short section per question, each answered in seconds by the box. */
async function readBySection(text: string, kind: "group" | "individual", ask: Ask): Promise<Record<string, unknown>> {
  const s = cutSections(text);
  const what = kind === "group" ? "a GROUP contract or group quote" : "an INDIVIDUAL booking confirmation or quote";
  const basics = s.basics ? await ask<Record<string, unknown>>("the ship and sailing details", s.basics,
    `These lines come from ${what}. Fill in: cruise_line, ship_name, ` +
    `sail_date (the day the ship leaves its first port: the Departure date, or day 1 of the itinerary. NEVER the date a quote was created or expires, and never a "Create on" or "Expire on" date), ` +
    `return_date (the Arrival date, or the last day of the itinerary), nights (the Duration), embark_port, ` +
    `itinerary (one entry per day listed: day number, date, port, arrive and depart as 24-hour HH:MM times; a "--:--" or a missing time is null), ` +
    `group_number (the line's group id, a number), group_name (the group's NAME as printed, e.g. the text after \"Group Name\"; null if none), booking_number, cabin_number (the stateroom number of one booking; null for a group), organizer_name (the group's own leader; the travel agency and the advisor named after \"Attention\" are not the organizer), ` +
    `travelers (guests named, else an empty list), amenities (the group's perks as written, one per entry; else an empty list). ` +
    `Where a row of labels (Destination, Departure, Arrival, Ship, Duration) is followed by their values, the values come in the same order.`,
    pick(BOOKING_SCHEMA, ["cruise_line", "ship_name", "sail_date", "return_date", "nights", "embark_port", "itinerary", "group_number", "group_name", "booking_number", "cabin_number", "organizer_name", "travelers", "amenities"]), 1200) : null;

  // MSC's group quotator: no dollar signs, no total column. The program reads every figure off the printed row
  // (booking-terms checkCategory), so the box only names the rows — a third of the words, and exact numbers.
  const doubleRate = isDoubleRateTable(s.rates);
  const rates = s.rates ? await ask<Record<string, unknown>>("the price table", s.rates,
    doubleRate
      ? `The table's header reads "double Rates, 3rd/4th Adult Rate, 3rd/4th Child Rate, 3rd/4th Jr Child Rate". Each row is: category code, category name, ` +
        `the number of cabins held in the block (a whole number right after the name; 0 is a real answer), then the rates, then taxes and fees for guests 1 to 4.\n\n` +
        `Fill in cabin_categories: one entry per row of the table, every row, with code (the row's first word), category (its name) and count (cabins held). ` +
        `Do not copy any price: the program reads the prices from the printed row. Also fill guest_inclusions: what the guest's price INCLUDES for the guest as printed ` +
        `(a drinks package, Wi-Fi, gratuities …); never amenity points, taxes or fees. "Cruise Only" means nothing is included beyond the cruise: an empty list.`
      : `In a rate table the total price a guest pays is the largest per-person figure for that guest type: it equals the commissionable fare plus the ` +
        `non-commissionable fare plus the government tax. The numbers in each row follow the order of the column headers.\n\n` +
        `Fill in cabin_categories: one entry per cabin category row, with category (its name), code, count (cabins in the block), ` +
        `commissionable_fare (1st/2nd guest), ncf, taxes, price_per_person (total price, 1st/2nd guest), price_third_fourth_adult, price_child, ` +
        `price_junior_child (total prices), deposit_per_person (only if the row prints one). Also fill guest_inclusions: what the ` +
        `guest's price INCLUDES for the guest as printed near the table (a drinks package, Wi-Fi, gratuities …); never amenity points, taxes or fees; else an empty list.`,
    doubleRate ? NAMED_ROWS_SCHEMA : pick(BOOKING_SCHEMA, ["cabin_categories", "guest_inclusions"]),
    // About 100 tokens a row with every price, 45 with only the name; a 12-row table must not be cut off mid-answer.
    doubleRate ? Math.min(3000, Math.max(800, 250 + rateRowCount(s.rates) * 45)) : Math.min(3000, Math.max(1000, 250 + rateRowCount(s.rates) * 110))) : null;

  const cats = Array.isArray(rates?.["cabin_categories"]) ? (rates!["cabin_categories"] as Array<Record<string, unknown>>) : [];
  const held = cats.reduce((n, c) => n + (typeof c["count"] === "number" ? c["count"] : 0), 0);
  const payments = s.payments ? await ask<Record<string, unknown>>("the deposit and payment terms", s.payments,
    `${held ? `This booking holds ${held} staterooms. ` : ""}Fill in: deposit_per_person (the deposit each guest pays to book a standard stateroom), ` +
    `deposit_timing (at_booking when it is due when the cabin is booked, by_date when a calendar date is printed, else null), ` +
    `deposit_due (only a printed calendar date), names_due (only a printed calendar date), final_payment_days_before, ` +
    `final_payment_due (only a printed calendar date), total_price (only for a single booking).`,
    pick(BOOKING_SCHEMA, ["deposit_per_person", "deposit_timing", "deposit_due", "names_due", "final_payment_days_before", "final_payment_due", "total_price"]), 300) : null;

  const nights = typeof basics?.["nights"] === "number" ? basics["nights"] : null;
  const cancellation = s.cancellation ? await ask<Record<string, unknown>>("the cancellation schedule", s.cancellation,
    `${nights ? `This is a ${nights}-night cruise in a standard stateroom (not a suite club). ` : ""}Fill in cancellation_schedule: one entry per row that applies to this cruise ` +
    `(from_days, to_days, penalty as printed, percent as a number or null when the penalty is the deposit), and cancellation_note (the footnote, as printed).`,
    pick(BOOKING_SCHEMA, ["cancellation_schedule", "cancellation_note"]), 500) : null;

  // Air, hotel before, transfers — only asked when the document has lines about them.
  const travel = s.travel ? await ask<Record<string, unknown>>("air, hotel and transfers", s.travel,
    `Fill in travel_package from these lines: air (included true/false when the document says so, description as printed, from_city, price_per_person), ` +
    `hotel_before (the hotel the night before the cruise: name, city, nights, price_per_person, included; a hotel is priced per ROOM, so give the price as printed and never divide it by the guests), transfers (one entry per transfer the document offers: ` +
    `route one of airport_to_hotel, hotel_to_port, airport_to_port, port_to_airport, port_to_hotel; included; provider; price_per_person). ` +
    `If the lines do not describe air, a hotel or transfers, return travel_package as null.`,
    pick(BOOKING_SCHEMA, ["travel_package"]), 500) : null;

  if (!basics && !rates && !payments && !cancellation) throw new Error("No part of the document could be read");
  const merged: Record<string, unknown> = { ...basics, ...rates, ...payments, ...cancellation, ...travel };
  // A single booking's confirmation read as a group document (the intake page): its money lines get their own short question.
  const money = singleBookingMoney(text);
  if (money) {
    const m = await ask<Record<string, unknown>>("the money lines", money, SINGLE_MONEY_QUESTION, SINGLE_MONEY_SCHEMA, 600);
    if (m) mergeSingleMoney(merged, m);
  }
  return merged;
}

/**
 * A raw read → the checked booking record. Pure: the tidy-up, the gate (booking-terms verifyExtraction), and then, for an INDIVIDUAL booking
 * whose document is a Norwegian confirmation, the facts that confirmation prints in a fixed place laid over the read (lib/ncl-confirmation.ts).
 * Any other document, and every group contract or quote, leaves here exactly as the gate left it.
 */
export function finishRead(raw: Record<string, unknown>, warnings: string[], text: string, kind: "group" | "individual"): BookingExtraction {
  const checked = verifyExtraction(normalizeExtraction({ ...raw, warnings }), text);
  const printed = kind === "individual" ? readNclConfirmation(text) : null;
  return printed ? applyNclConfirmation(checked, printed) : checked;
}

/** Who read a document no AI was asked about. */
export const READ_BY_PROGRAM = "the program, from the printed layout (no AI)";

export async function extractBooking(
  text: string,
  kind: "group" | "individual",
  onProviders?: (ps: ReaderProvider[]) => void,
): Promise<BookingExtraction> {
  const providers: ReaderProvider[] = [];
  const warnings: string[] = [];
  let raw: Record<string, unknown>;
  // An individual Norwegian confirmation prints every fact of the booking in a fixed place, and the program reads all of it (Mark's own booking,
  // 2026-12-05: the AI read lost the travelers, the prices and the reservation number). When nothing the layout promises is missing, no AI is
  // asked at all: the read is instant, costs nothing and is the same every time. When something IS missing (air or a hotel on the guest rows, a
  // changed layout) the AI reads the document as before and the printed facts go over its answer; if the AI cannot answer, the printed facts stand.
  const printed = kind === "individual" ? readNclConfirmation(text) : null;
  if (printed && printed.missing.length === 0) {
    onProviders?.(providers);
    return finishRead({}, warnings, text, kind);
  }
  // A GROUP quote is always read by section (2026-10-18/19: Mark's real MSC quotator — 2 pages, 3,433 characters, 12 rate
  // rows — asked whole produced a ~2,000-token answer that the AI box writes at ~10 tokens/s; our 240-second patience
  // cut it at 85% and the Claude fallback had no balance). Focused questions keep every answer short; only a short
  // INDIVIDUAL confirmation is read in one call.
  try {
  if (kind !== "group" && text.length <= WHOLE_DOCUMENT_CHARS) {
    raw = await llmJson<Record<string, unknown>>({
      job: "groups.extract",
      system: SYSTEM_PROMPT,
      user:
        `This document is an INDIVIDUAL booking confirmation or quote. ` +
        `Fill in the booking record from it. On a single booking's confirmation: price_per_person is the cabin's PASSENGER TOTAL for one guest ` +
        `(fare − discount + taxes and fees), never the Total Booking Amount; discount_per_person is the discount printed against the fare; ` +
        `every line under "Cruise Enhancements" (or any paid add-on such as a drinks package) goes in addons with its printed name, price, quantity and line total; ` +
        `total_price is the Total Booking Amount.\n\n<document>\n${text}\n</document>`,
      schema: BOOKING_SCHEMA,
      maxTokens: 4000,
      timeoutMs: readerTimeoutMs(),
      onProvider: (p) => { providers.push(p); },
    });
    // One short question about the money lines alone: the whole-document answer lost the add-on and took the booking total for the cabin.
    const money = singleBookingMoney(text);
    if (money) {
      try {
        const m = await llmJson<Record<string, unknown>>({
          job: "groups.extract",
          system: SECTION_SYSTEM,
          user: `<section>\n${money}\n</section>\n\n${SINGLE_MONEY_QUESTION}`,
          schema: SINGLE_MONEY_SCHEMA,
          maxTokens: 600,
          timeoutMs: readerTimeoutMs(),
          onProvider: (p) => { providers.push(p); },
        });
        mergeSingleMoney(raw, m);
      } catch (err) {
        warnings.push(`Could not read the money lines (${err instanceof Error ? err.message : String(err)}). Check the price, discount and add-ons by hand.`);
      }
    }
  } else {
    const ask: Ask = async (what, section, question, schema, maxTokens) => {
      try {
        return await llmJson({
          job: "groups.extract",
          system: SECTION_SYSTEM,
          user: `<section>\n${section}\n</section>\n\n${question}`,
          schema,
          maxTokens,
          timeoutMs: readerTimeoutMs(),
          onProvider: (p) => { providers.push(p); },
        });
      } catch (err) {
        warnings.push(`Could not read ${what} (${err instanceof Error ? err.message : String(err)}). Fill those fields in by hand.`);
        return null;
      }
    };
    raw = await readBySection(text, kind, ask);
  }
  } catch (err) {
    // a Norwegian confirmation the AI could not read at all still has what the program read from its printed layout
    if (!printed) throw err;
    warnings.push(`The AI could not read this confirmation (${err instanceof Error ? err.message : String(err)}); only what the program read from the printed layout is filled in.`);
    raw = {};
  }
  onProviders?.(providers);
  return finishRead(raw, warnings, text, kind);
}
