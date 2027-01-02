// quote-service-charge.ts — prepaid gratuities inside a group's price per person.
//
// Mark, 2027-01-01, on his MSC Seashore group contract: "THE PRICE IS NOT TAKING THE PPD GRATUITIES INTO ACCOUNT
// SO THE PRICE IS WRONG." His group price per person is what the guest pays him for the cruise: the cruise line's
// Total Guest Price (fare + non-commissionable fare + government taxes) PLUS the service charges he prepays for
// the guest. MSC's group sales contract prints no amount for them ("Passengers (Ages 2+) may pre-pay Services
// Charges … Pricing is subject to change"), so nothing in the PDF can be read: the amount per person is set
// on the quote check page, one per cabin category (MSC Yacht Club carries a higher charge than the other cabins).
//
// One rule, kept here and nowhere else:
//   - the amount goes INTO the price of every guest who pays it: the 1st/2nd guest, the 3rd/4th adult, the child;
//   - the junior child (under 2) pays none: the contract prints "No Service Charges will be applied for children
//     under the age of 2 years old", and MSC's quotator prints 0 for that guest;
//   - the row remembers the amount (`service_charge`), so the printed price is always the price minus it. Setting
//     the amount again, changing it or clearing it never adds it twice.
//
// The fare, the non-commissionable fare and the taxes are never touched: commission is paid on the fare alone.
//
// Mark, 2027-01-02: "Fill the box with $17 a night for MSC". So for an MSC group contract the check page opens with
// the box already filled: $17 a night times the nights of the sailing (his Friends and Family 2027 quote printed 68
// for 4 nights). It is an offer for him to check: he can change or clear it, and only what the page sends on Save
// goes into the prices. Nothing is filled for a quote whose rows already carry the gratuities (MSC's quotator sheet
// prints them in its own column and the reader adds that column in), for another cruise line, or for an individual
// booking.
//
// Mark, 2027-01-02, told that a Yacht Club row would fill at $17 like the rest while his Friends and Family quote
// printed $23 a night for Yacht Club (92 for 4 nights): "increase for yacht club". So a Yacht Club row fills at $23
// a night.

import type { CabinCategoryLine } from "./booking-extract";

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The most a prepaid service charge can be per person, in dollars: a typing slip ("6800" for "68.00") is refused, not saved. */
export const MAX_SERVICE_CHARGE = 2000;

export type ServiceChargeAmounts = Array<number | null>;

/** A cabin type that is charged more per night than the rest of the ship: told by its name on the quote, or by its code. */
export interface HigherServiceCharge { name: string; category: RegExp; code: RegExp; per_night: number }

/** What a cruise line charges per person per night when the guest prepays the service charges, by Mark's word. One line per cruise line. */
export const SERVICE_CHARGE_PER_NIGHT: Array<{ name: string; line: RegExp; per_night: number; higher: HigherServiceCharge[] }> = [
  { name: "MSC", line: /\bmsc\b/i, per_night: 17,   // Mark 2027-01-02
    // "YC1 MSC Yacht Club Deluxe Suite" on his quotes; MSC's Yacht Club codes are YC…, YIN (interior) and YJD (duplex).
    higher: [{ name: "Yacht Club", category: /yacht\s*club/i, code: /^(YC[A-Z0-9]*|YIN|YJD)$/i, per_night: 23 }] },   // Mark 2027-01-02
];

/**
 * The amounts the quote check page opens with: which cruise line's rate, for how many nights, and one amount per cabin category
 * (null = left empty). `higher` names the cabin types on THIS quote that were filled at their own, higher rate.
 */
export interface ServiceChargeFill { line: string; per_night: number; nights: number; amounts: ServiceChargeAmounts; higher: Array<{ name: string; per_night: number }> }

/**
 * The prepaid gratuities to offer on the check page for a group quote that prints none: the cruise line's nightly rate
 * times the nights, or the cabin type's own higher rate (MSC Yacht Club). A row is filled only when it prints its own non-commissionable fare (the group contract's layout,
 * whose Total Guest Price is fare + non-commissionable fare + taxes and nothing else) and carries no gratuities yet.
 * Null when there is nothing to offer: another cruise line, no nights on the quote, or no such row.
 */
export function serviceChargeFill(read: { cruise_line: string | null; nights: number | null; cabin_categories: CabinCategoryLine[] }): ServiceChargeFill | null {
  const rate = SERVICE_CHARGE_PER_NIGHT.find((r) => r.line.test(read.cruise_line ?? ""));
  const nights = read.nights;
  if (!rate || typeof nights !== "number" || !Number.isInteger(nights) || nights < 1 || nights > 60) return null;
  const higher: Array<{ name: string; per_night: number }> = [];
  const amounts: ServiceChargeAmounts = read.cabin_categories.map((c) => {
    if (c.price_per_person === null || c.ncf === null || c.ncf === undefined || (c.service_charge ?? 0) > 0) return null;
    const own = rate.higher.find((h) => h.category.test(c.category ?? "") || h.code.test((c.code ?? "").trim()));
    const amount = round2((own ? own.per_night : rate.per_night) * nights);
    if (amount > MAX_SERVICE_CHARGE) return null;
    if (own && !higher.some((h) => h.name === own.name)) higher.push({ name: own.name, per_night: own.per_night });
    return amount;
  });
  return amounts.some((a) => a !== null) ? { line: rate.name, per_night: rate.per_night, nights, amounts, higher } : null;
}

/**
 * What the quote check page sent: one amount per cabin category, in the order the categories are shown; null, "" or 0
 * for a category that carries none. Refused in plain words when a figure is not a dollar amount.
 */
export function readServiceCharges(raw: unknown, rows: number): { ok: true; amounts: ServiceChargeAmounts } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, amounts: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "The prepaid gratuities did not arrive as one amount per cabin category. Reload the page, then press Save again." };
  if (raw.length > rows) return { ok: false, error: `Prepaid gratuities were sent for ${raw.length} cabin categories, but this quote has ${rows}. Reload the page, then press Save again.` };
  const amounts: ServiceChargeAmounts = [];
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (v === null || v === undefined || v === "") { amounts.push(null); continue; }
    const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+(\.\d{1,2})?\s*$/.test(v) ? Number(v) : NaN;
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: `The prepaid gratuities for cabin category ${i + 1} are not a dollar amount. Type the amount per person, for example 68 or 68.00, then press Save again.` };
    if (n > MAX_SERVICE_CHARGE) return { ok: false, error: `The prepaid gratuities for cabin category ${i + 1} read $${n} per person, which is more than $${MAX_SERVICE_CHARGE}. Check the amount, then press Save again.` };
    amounts.push(n > 0 ? round2(n) : null);
  }
  return { ok: true, amounts };
}

/** Put a prepaid service charge per person on one category (null or 0 takes it off). The junior child's price stays as printed. */
export function setServiceCharge(c: CabinCategoryLine, amount: number | null): CabinCategoryLine {
  const was = c.service_charge ?? 0;
  const now = amount !== null && amount > 0 ? round2(amount) : 0;
  const shift = (p: number | null): number | null => (p === null ? null : round2(p - was + now));
  return {
    ...c,
    price_per_person: shift(c.price_per_person),
    price_third_fourth_adult: shift(c.price_third_fourth_adult),
    price_child: shift(c.price_child),
    service_charge: now > 0 ? now : null,
  };
}

/** Every category with its prepaid service charge inside its prices. A category with no amount sent keeps the one it has. */
export function withServiceCharges(cats: CabinCategoryLine[], amounts: ServiceChargeAmounts): CabinCategoryLine[] {
  return cats.map((c, i) => (i < amounts.length ? setServiceCharge(c, amounts[i] ?? null) : c));
}
