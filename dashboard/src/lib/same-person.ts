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
