// quote-service-charge.ts — prepaid gratuities inside a group's price per person.
//
// Mark, 2027-01-01, on his MSC Seashore group contract: "THE PRICE IS NOT TAKING THE PPD GRATUITIES INTO ACCOUNT
// SO THE PRICE IS WRONG." His group price per person is what the guest pays him for the cruise: the cruise line's
// Total Guest Price (fare + non-commissionable fare + government taxes) PLUS the service charges he prepays for
// the guest. MSC's group sales contract prints no amount for them ("Passengers (Ages 2+) may pre-pay Services
// Charges … Pricing is subject to change"), so nothing in the PDF can be read: the amount per person is typed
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

import type { CabinCategoryLine } from "./booking-extract";

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The most a prepaid service charge can be per person, in dollars: a typing slip ("6800" for "68.00") is refused, not saved. */
export const MAX_SERVICE_CHARGE = 2000;

export type ServiceChargeAmounts = Array<number | null>;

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
