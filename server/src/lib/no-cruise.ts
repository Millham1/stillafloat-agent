// no-cruise.ts: a client's trip with no cruise on it (Mark 2026-12-16, asked "Do you sell trips with no cruise?": "Yes, build it"). Pure rules.
//
// It is an individual booking like any other: the same file, path, proposal, paperwork and close. What is different is worked out, never stored as a
// second kind: a booking with no cruise line and no ship HAS no cruise, so a cruise confirmation dropped on it later makes it a cruise booking.
//   where they are going   groups.itinerary, one stop a place (the advisory, visa and destination lines of the paperwork read it there)
//   when                   groups.sail_date / return_date, the first and last day of its pieces (tripDates, written whenever the pieces are saved)
//   the price              its pieces added up (form_data.trip.chosen); there is no cabin price
import { cleanValue, fmtLong } from "./group-document-kit";
import { matchPortName } from "./ports";
import { countryOfPort } from "./travel-advisories";

type Row = Record<string, any>;
export const noCruise = (g: Row | null | undefined): boolean => g?.["booking_kind"] === "individual" && !g["cruise_line"] && !g["ship_name"];
/** The direction a piece carries when there is no cruise for it to be before or after. */
export const WHOLE_TRIP = "trip";

// ── Where ─────────────────────────────────────────────────────────────────────

const STATES: Record<string, string> = Object.fromEntries(("AL Alabama|AK Alaska|AZ Arizona|AR Arkansas|CA California|CO Colorado|CT Connecticut|DE Delaware|FL Florida|GA Georgia|HI Hawaii|ID Idaho|IL Illinois|IN Indiana|IA Iowa|KS Kansas|KY Kentucky|LA Louisiana|ME Maine|MD Maryland|MA Massachusetts|MI Michigan|MN Minnesota|MS Mississippi|MO Missouri|MT Montana|NE Nebraska|NV Nevada|NH New Hampshire|NJ New Jersey|NM New Mexico|NY New York|NC North Carolina|ND North Dakota|OH Ohio|OK Oklahoma|OR Oregon|PA Pennsylvania|RI Rhode Island|SC South Carolina|SD South Dakota|TN Tennessee|TX Texas|UT Utah|VT Vermont|VA Virginia|WA Washington|WV West Virginia|WI Wisconsin|WY Wyoming|PR Puerto Rico")
  .split("|").map((x) => [x.slice(0, 2), x.slice(3)]));
const STATE_NAMES = new Set(Object.values(STATES).map((x) => x.toLowerCase()));
const plain = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, "and").replace(/\bst\b\.?/g, "saint").replace(/^the\s+/, "").replace(/[^a-z]+/g, " ").trim();
/** Every country by its English name, with the everyday names people type for some of them. */
const COUNTRIES: Map<string, string> = (() => {
  const names = new Intl.DisplayNames(["en"], { type: "region" }), out = new Map<string, string>(), AZ = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const a of AZ) for (const b of AZ) { const n = names.of(a + b); if (n && n !== a + b && !/unknown|pseudo|outlying|european union|eurozone|united nations/i.test(n)) out.set(plain(n), n); }
  for (const [typed, name] of [["uk", "United Kingdom"], ["great britain", "United Kingdom"], ["england", "England"], ["scotland", "Scotland"], ["wales", "Wales"], ["northern ireland", "United Kingdom"], ["turkey", "Turkey"], ["czech republic", "Czechia"],
    ["holland", "Netherlands"], ["bvi", "British Virgin Islands"], ["uae", "United Arab Emirates"], ["korea", "South Korea"], ["dubai", "United Arab Emirates"], ["tahiti", "French Polynesia"], ["bali", "Indonesia"]] as const) out.set(typed, name);
  return out;
})();
const USA = /^(u\.?s\.?a?\.?|united states( of america)?|america)$/i;

export interface Stop { port: string; /** what Mark typed, when the paperwork has to read the country instead */ place?: string }
/** One place as Mark types it ("Orlando, FL", "Cancun, Mexico"), or null when it names neither a state nor a country: the paperwork's travel advisory
 *  and visa lines are read by country, so the country is never guessed from a city's name. */
export function readPlace(raw: unknown): Stop | null {
  const parts = cleanValue(raw).split(",").map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  const tail = parts.at(-1)!, head = parts.slice(0, -1), up = tail.toUpperCase().replace(/\./g, "");
  let name: string, home = true;
  if (USA.test(tail)) name = "USA";
  else if (up === "DC" || /^district of columbia$/i.test(tail)) return { port: "Washington, USA", place: "Washington, DC" };
  else if (STATES[up]) name = STATES[up]!;
  else if (STATE_NAMES.has(tail.toLowerCase())) name = Object.values(STATES).find((x) => x.toLowerCase() === tail.toLowerCase())!;
  else { const c = COUNTRIES.get(plain(tail)); if (!c) return null; name = c; home = false; }
  const place = [...head, name].join(", ").slice(0, 120), want = home ? "United States" : countryOfPort(name);
  // a city that shares its name with a port somewhere else ("Victoria, Australia") is read by its country
  const country = (p: string) => countryOfPort(matchPortName(p)?.name ?? p);
  return country(place) === want ? { port: place } : { port: home ? "USA" : name, place };
}
/** "Where are they going?" as typed: one place, or several with a semicolon between them. */
export function readPlaces(raw: unknown): { ok: true; stops: Stop[] } | { ok: false; error: string } {
  const typed = (typeof raw === "string" ? raw : "").split(/[;\n]+/).map((x) => x.trim()).filter(Boolean).slice(0, 10);
  if (!typed.length) return { ok: false, error: "Type where they are going, like this: Orlando, Florida. For more than one place, put a semicolon between them." };
  const stops: Stop[] = [];
  for (const t of typed) {
    const s = readPlace(t);
    if (!s) return { ok: false, error: `Add the state or the country to "${t.slice(0, 60)}", like this: Orlando, Florida or Cancun, Mexico. The travel advisory and visa lines of the paperwork need it.` };
    if (!stops.some((x) => (x.place ?? x.port) === (s.place ?? s.port))) stops.push(s);
  }
  return { ok: true, stops };
}
/** The places of a trip with no cruise, as everyone reads them. */
export const placesOf = (g: Row | null | undefined): string[] => (Array.isArray(g?.["itinerary"]) ? (g!["itinerary"] as Row[]) : []).map((s) => cleanValue(s?.["place"]) || cleanValue(s?.["port"])).filter(Boolean);
export const whereText = (g: Row | null | undefined, lang: "en" | "es" = "en"): string => {
  const p = placesOf(g);
  return p.length < 2 ? p[0] ?? "" : `${p.slice(0, -1).join("; ")} ${lang === "es" ? "y" : "and"} ${p.at(-1)}`;
};

// ── When, and what it is called ───────────────────────────────────────────────

const DAY = /^\d{4}-\d{2}-\d{2}/;
/** The first and last day of a trip's pieces; both null while no piece has a date. */
export function tripDates(chosen: Row[]): { sail_date: string | null; return_date: string | null } {
  const days = chosen.flatMap((r) => [r["starts_at"], r["ends_at"], r["pkg"]?.["check_in"], r["pkg"]?.["check_out"]]).filter((d): d is string => typeof d === "string" && DAY.test(d)).map((d) => d.slice(0, 10)).sort();
  return { sail_date: days[0] ?? null, return_date: days.at(-1) ?? null };
}
/** "the trip to Orlando, Florida, starting March 3, 2027": in an email's sentence, and on Mark's own list. */
export function tripWords(g: Row, lang: "en" | "es"): string {
  const where = whereText(g, lang), when = fmtLong(g["sail_date"]), es = lang === "es";
  return [where ? (es ? `el viaje a ${where}` : `the trip to ${where}`) : es ? "el viaje" : "the trip", when ? (es ? `que empieza el ${when}` : `starting ${when}`) : ""].filter(Boolean).join(", ");
}
