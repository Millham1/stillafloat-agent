import { test } from "node:test";
import * as assert from "node:assert/strict";
import type { CabinCategoryLine } from "./booking-extract";
import { readServiceCharges, serviceChargeFill, setServiceCharge, withServiceCharges } from "./quote-service-charge";

// Mark's MSC Seashore group contract (REQ669593-27, sailing 2027-10-03, 4 nights), as the reader gives its three rows.
const row = (code: string, category: string, count: number, fare: number, total: number, adult: number): CabinCategoryLine => ({
  category, code, count, price_per_person: total, deposit_per_person: 99, commissionable_fare: fare, ncf: 88, taxes: 61.79,
  price_third_fourth_adult: adult, price_child: 149.79, price_junior_child: 61.79,
});
const SEASHORE = [
  row("IB", "Interior Bella", 2, 139, 288.79, 218.79),
  row("OB", "Ocean View Bella", 2, 249, 398.79, 268.79),
  row("BR2", "Deluxe Balcony", 6, 319, 468.79, 308.79),
];

test("Mark's MSC Seashore quote: $68 of prepaid gratuities per person goes into every price but the junior child's", () => {
  const out = withServiceCharges(SEASHORE, [68, 68, 68]);
  assert.deepEqual(out.map((c) => [c.price_per_person, c.price_third_fourth_adult, c.price_child, c.price_junior_child, c.service_charge]), [
    [356.79, 286.79, 217.79, 61.79, 68],
    [466.79, 336.79, 217.79, 61.79, 68],
    [536.79, 376.79, 217.79, 61.79, 68],
  ]);
});

test("the fare, the non-commissionable fare, the taxes and the deposit are not touched: commission is paid on the fare alone", () => {
  const out = withServiceCharges(SEASHORE, [68, 68, 68]);
  for (let i = 0; i < out.length; i++) {
    const a = out[i]!, b = SEASHORE[i]!;
    assert.deepEqual([a.commissionable_fare, a.ncf, a.taxes, a.deposit_per_person, a.count, a.code, a.category],
      [b.commissionable_fare, b.ncf, b.taxes, b.deposit_per_person, b.count, b.code, b.category]);
  }
});

test("each row still adds up: fare + non-commissionable fare + taxes + prepaid gratuities is the price per person", () => {
  for (const c of withServiceCharges(SEASHORE, [68, 68, 68])) {
    assert.equal(Math.round((c.commissionable_fare! + c.ncf! + c.taxes! + c.service_charge!) * 100) / 100, c.price_per_person);
  }
});

test("setting the amount twice, changing it and clearing it never adds it twice", () => {
  const once = setServiceCharge(SEASHORE[2]!, 68);
  assert.equal(setServiceCharge(once, 68).price_per_person, 536.79);
  const changed = setServiceCharge(once, 72);
  assert.deepEqual([changed.price_per_person, changed.price_third_fourth_adult, changed.price_child, changed.service_charge], [540.79, 380.79, 221.79, 72]);
  const cleared = setServiceCharge(changed, null);
  assert.deepEqual(cleared, { ...SEASHORE[2]!, service_charge: null });
  assert.deepEqual(setServiceCharge(changed, 0), { ...SEASHORE[2]!, service_charge: null });
});

test("a category can carry its own amount (MSC Yacht Club is charged more), and one with none keeps its printed prices", () => {
  const out = withServiceCharges(SEASHORE, [68, null, 92]);
  assert.deepEqual(out.map((c) => [c.price_per_person, c.service_charge]), [[356.79, 68], [398.79, null], [560.79, 92]]);
});

test("amounts sent for fewer categories than the quote has leave the rest as they are; a price the quote did not print stays blank", () => {
  const blanks = { ...SEASHORE[0]!, price_third_fourth_adult: null, price_child: null };
  const out = withServiceCharges([blanks, SEASHORE[1]!], [68]);
  assert.deepEqual([out[0]!.price_per_person, out[0]!.price_third_fourth_adult, out[0]!.price_child], [356.79, null, null]);
  assert.deepEqual(out[1], SEASHORE[1]);
});

test("what the check page sends is read as dollars per person; blanks and zero mean none", () => {
  assert.deepEqual(readServiceCharges([68, "68.00", "", null, 0, " 92.5 "], 6), { ok: true, amounts: [68, 68, null, null, null, 92.5] });
  assert.deepEqual(readServiceCharges(undefined, 3), { ok: true, amounts: [] });
});

test("a figure that is not a dollar amount is refused in plain words, never saved", () => {
  for (const bad of [["sixty"], [-5], ["68.123"], [Number.NaN], ["$68"]]) {
    const r = readServiceCharges(bad, 3);
    assert.equal(r.ok, false, JSON.stringify(bad));
    if (!r.ok) assert.match(r.error, /prepaid gratuities for cabin category 1 are not a dollar amount/);
  }
  const slip = readServiceCharges([6800], 3);
  assert.equal(slip.ok, false);
  if (!slip.ok) assert.match(slip.error, /more than \$2000/);
  const tooMany = readServiceCharges([68, 68, 68, 68], 3);
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.match(tooMany.error, /4 cabin categories, but this quote has 3/);
  assert.equal(readServiceCharges("68", 3).ok, false);
});

// Mark, 2027-01-02: "Fill the box with $17 a night for MSC".
test("an MSC group contract opens with $17 a night filled in: $68 per person for his 4-night Seashore sailing, on every row", () => {
  const fill = serviceChargeFill({ cruise_line: "MSC Cruises", nights: 4, cabin_categories: SEASHORE });
  assert.deepEqual(fill, { line: "MSC", per_night: 17, nights: 4, amounts: [68, 68, 68], higher: [] });
  // and what the page then sends on Save gives the prices his Friends and Family quote printed for the balcony: 468.79 + 68
  assert.equal(withServiceCharges(SEASHORE, fill!.amounts)[2]!.price_per_person, 536.79);
});

test("the fill follows the nights of the sailing: 7 nights is $119", () => {
  assert.deepEqual(serviceChargeFill({ cruise_line: "MSC CRUISES", nights: 7, cabin_categories: SEASHORE })?.amounts, [119, 119, 119]);
});

test("nothing is filled for another cruise line, or when the quote prints no nights", () => {
  assert.equal(serviceChargeFill({ cruise_line: "Norwegian Cruise Line", nights: 4, cabin_categories: SEASHORE }), null);
  assert.equal(serviceChargeFill({ cruise_line: null, nights: 4, cabin_categories: SEASHORE }), null);
  assert.equal(serviceChargeFill({ cruise_line: "MSC Cruises", nights: null, cabin_categories: SEASHORE }), null);
  assert.equal(serviceChargeFill({ cruise_line: "MSC Cruises", nights: 0, cabin_categories: SEASHORE }), null);
});

test("a row that already carries the gratuities is never filled again: the quotator sheet's rows, and a row saved with an amount", () => {
  // MSC's quotator sheet: the double rate holds the non-commissionable fare, so the row prints none, and its 68 column is already in the price
  const quotator: CabinCategoryLine = { category: "Balcony Bella", code: "BB", count: 6, price_per_person: 536.79, deposit_per_person: 99,
    commissionable_fare: 468.79, ncf: null, taxes: 68, price_third_fourth_adult: 149.79, price_child: 149.79, price_junior_child: 61.79 };
  assert.equal(serviceChargeFill({ cruise_line: "MSC Cruises", nights: 4, cabin_categories: [quotator] }), null);
  const saved = withServiceCharges(SEASHORE, [68, null, null]);
  assert.deepEqual(serviceChargeFill({ cruise_line: "MSC Cruises", nights: 4, cabin_categories: saved })?.amounts, [null, 68, 68]);
});

// Mark, 2027-01-02: "increase for yacht club". His Friends and Family 2027 quote printed 92 for the Yacht Club row: 4 nights at $23.
test("a Yacht Club row fills at $23 a night: $92 for 4 nights, beside $68 for the other cabins", () => {
  const yc = row("YC1", "MSC Yacht Club Deluxe Suite", 1, 2079, 2228.79, 1088.79);
  const fill = serviceChargeFill({ cruise_line: "MSC Cruises", nights: 4, cabin_categories: [...SEASHORE, yc] });
  assert.deepEqual(fill, { line: "MSC", per_night: 17, nights: 4, amounts: [68, 68, 68, 92], higher: [{ name: "Yacht Club", per_night: 23 }] });
  // saved as the page sends it, the Yacht Club price per person is the printed 2,228.79 plus 92: the 2,320.79 his Friends and Family quote printed
  assert.equal(withServiceCharges([...SEASHORE, yc], fill!.amounts)[3]!.price_per_person, 2320.79);
});

test("Yacht Club is told by its name or by its code, and no other cabin is taken for it", () => {
  const amount = (code: string, category: string) => serviceChargeFill({ cruise_line: "MSC Cruises", nights: 4, cabin_categories: [row(code, category, 1, 100, 249.79, 149.79)] })!.amounts[0];
  assert.equal(amount("YIN", "Interior Suite"), 92, "the Yacht Club interior, by its code");
  assert.equal(amount("YJD", "Duplex Suite"), 92);
  assert.equal(amount("yc3", "Royal Suite"), 92);
  assert.equal(amount("", "MSC YACHT CLUB Owner's Suite"), 92, "by its name alone");
  assert.equal(amount("SR1", "Suite Aurea"), 68, "an Aurea suite is not Yacht Club");
  assert.equal(amount("BR2", "Deluxe Balcony"), 68);
});
