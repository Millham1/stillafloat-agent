// Is the person a PDF names someone already on a booking? (Mark 2026-12-17.) The same first name and one surname in common: "Mark Millham" is "Mark Allen
// Millham", and "Ana Smith Lopez" is "Ana Smith". It only offers the booking to Mark; nothing is matched without his press.
const words = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]+/g, " ").trim().split(" ").filter((w) => w.length > 1 && !["jr", "sr", "ii", "iii", "de", "la", "del", "mr", "mrs", "ms"].includes(w));
export function samePerson(a: string, b: string): boolean {
  const x = words(a), y = words(b);
  return x.length > 1 && y.length > 1 && x[0] === y[0] && x.slice(1).some((w) => y.slice(1).includes(w));
}
/** The open bookings any of these travelers is on, with who was found there. */
export function bookingsWith<T extends { closed: boolean; people?: string[] }>(bookings: T[], travelers: string[]): Array<{ booking: T; who: string[] }> {
  return bookings.filter((b) => !b.closed).map((booking) => ({ booking, who: travelers.filter((t) => (booking.people ?? []).some((p) => samePerson(p, t))) })).filter((x) => x.who.length > 0);
}

/** A document whose travelers are all somebody else (Mark 2026-12-17: another client's confirmation went onto a trip with no warning first). Names that are
 *  blank or only one word cannot be compared, so they never raise it. */
export function someoneElse(trip: string[], document: string[]): boolean {
  const known = (l: string[]) => l.filter((n) => words(n).length > 1), a = known(trip), b = known(document);
  return a.length > 0 && b.length > 0 && !b.some((x) => a.some((y) => samePerson(x, y)));
}

const WEEK = 7, at = (d: string) => Date.parse(`${d.slice(0, 10)}T12:00:00Z`) / 86_400_000;
/** Are the PDF's days within a week of the trip's? (Mark 2026-12-17: a car returned December 23 was asked about for a January 24 cruise.) A trip or a PDF
 *  with no date on it cannot be ruled out, so it is still asked about. */
export function nearTrip(trip: { sail_date: string | null; return_date?: string | null }, days: Array<string | null>): boolean {
  const pdf = days.filter((d): d is string => !!d).map(at).sort((a, b) => a - b);
  if (!trip.sail_date || !pdf.length) return true;
  const from = at(trip.sail_date), to = Math.max(from, at(trip.return_date ?? trip.sail_date));
  return pdf[0]! - to <= WEEK && from - pdf.at(-1)! <= WEEK;
}
