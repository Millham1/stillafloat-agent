// genie-pricing.ts — the fare for ONE sailing, by room type, for the Vacation Genie. Pure parts; the one
// network call is handed in.
//
// Source: the RapidAPI "Cruise API" we already pay for (cruise-api.ts). Facts this file leans on, all
// checked against the live API on 2026-11-15 (memory: stillafloat-cruise-api-capabilities):
//   - one search for a ship and a departure date returns a row PER ROOM TYPE (I / O / B / S);
//   - a cruisetour shares the ship, date and length with the plain cruise and costs more, so
//     cruiseType OCEAN_TOUR rows are left out;
//   - the fare is the line's own advertised figure, taxes and fees in, US dollars, and what it COVERS
//     differs by line: Carnival and Royal Caribbean advertise per person, Disney the whole room. The
//     other lines are not checked yet, so their figure is shown as the line's advertised fare and Mark
//     confirms the total. A fare here is never a quote: the page says so and Mark finalizes it.
import type { CruiseApiItem, SearchBody } from "./cruise-api";

export type RoomType = "inside" | "oceanview" | "balcony" | "suite";
const TYPE_BY_CODE: Record<string, RoomType> = { I: "inside", O: "oceanview", B: "balcony", S: "suite" };
export const ROOM_TYPE_ORDER: readonly RoomType[] = ["inside", "oceanview", "balcony", "suite"];

/** What the advertised figure covers, by the API's line code. Only lines checked against the line's own page are listed. */
// Each checked against the line's own page for a live sailing (API figure, two guests, interior):
//   CA, RC  per person (checked 2026-11-15, carnival.com / royalcaribbean.com)      DI  whole room
//   PR  2026-11-27  princess.com: "$999 ... Price in USD, avg/person, 2 guests, includes taxes and fees" (API 999)
//   CU  2026-11-27  cunard.com: "From $2,579 per person ... based on double occupancy, includes taxes" (API 2579)
//   CE  2026-11-27  celebritycruises.com: "Starting from price displayed is per person" (API 1074.88; one guest 2337.38)
//   HA  2026-11-27  hollandamerica.com: "INSIDE FROM $749 pp" (API 869: per person, the page's headline is lower)
//   CO  2026-11-27  costacruises.com: "Total 2 Guests from $3,481 / Price per person from $1,740" (API 1780.65 = the per-person figure)
//   VI  2026-11-27  virginvoyages.com: "Estimated voyage total for 2 Sailors from: $1,490" (API 1490 = the total for two)
//   MS, NO  2026-11-27  Mark: "MSC is per person. Norwegian is per person." (My own page checks did not settle them:
//           msccruisesusa.com showed "Total Price $1,676.42" for two against an API 913; ncl.com's page could not be read.)
// All eleven lines the API carries are now listed. A line code that is not here still reads as unconfirmed.
export const PRICE_BASIS: Record<string, "per-person" | "room"> = {
  CA: "per-person", RC: "per-person", DI: "room", PR: "per-person", CU: "per-person", CE: "per-person", HA: "per-person", CO: "per-person", VI: "room", MS: "per-person", NO: "per-person",
};

/**
 * Lines whose fares the API only holds for two in a room. Measured 2026-12-05, one sailing a line, one guest against two:
 *   HA, CO  the API refuses a one-guest search (HTTP 422)
 *   MS      the API answers a one-guest search with the two-guest figure (MSC Seashore: 1401 both ways)
 * Every other line answers for one guest, and the figure is what one guest alone in the room pays, the single supplement in it:
 *   CA 1.88-1.95x one share of a room for two, RC 1.93-2.28x, PR 2.00x, CU 1.95-1.98x, CE 1.91-2.04x, NO 1.46-1.85x;
 *   DI and VI are priced by the room: one guest pays 0.88-0.97 (VI interior 0.73) of the price for two.
 * What the lines themselves say (their own pages, read 2026-12-05): Royal Caribbean "200% of the category rate"; Disney the
 * same total as two guests; Cunard typically 175-200% of the per-person fare; Costa a supplement that varies by sailing,
 * from 30%; Holland America "can be a cost difference"; Princess "some sailings". Carnival, Celebrity, MSC, Virgin and
 * Norwegian print no amount on their own sites.
 */
export const DOUBLE_ONLY = new Set(["CO", "HA", "MS"]);

/**
 * One guest alone in a room (Mark 2026-12-05: "we need to consider the single supplement when quoting one passenger").
 *   "one-guest"      the figure shown is what one guest alone pays: the line's single supplement is already in it
 *   "two-in-a-room"  the fare service only holds this line's fare for two in a room: what one guest alone pays is calculated
 *                    from it (Fare.soloPrice, the whole room for two) and shown as that guest's fare.
 * null when the room holds more than one guest.
 */
export type SoloPriced = "one-guest" | "two-in-a-room";
export function soloPriced(perRoom: number, lineCode: string): SoloPriced | null {
  if (perRoom !== 1) return null;
  return DOUBLE_ONLY.has(lineCode) ? "two-in-a-room" : "one-guest";
}
/** The fares with each one's calculated one-guest price on it, for a line the fare service only prices for two in a room. */
export function withSoloPrices(f: SailingFares): SailingFares {
  return { ...f, fares: f.fares.map((x) => ({ ...x, soloPrice: x.price === null || x.basis === "unconfirmed" ? null : x.basis === "per-person" ? Math.round(x.price * 2 * 100) / 100 : x.price })) };
}
/** Norwegian sells Studio rooms built and priced for one guest, with no single supplement (ncl.com, read 2026-12-05). */
export const STUDIO_LINE = "NO";
export interface SoloFacts { priced: SoloPriced; studio: { rooms: number; decks: number[] } | null }
const STATUSES = new Set(["available", "sold_out", "unavailable", "unknown"]);

export interface Fare {
  type: RoomType;
  /** null when the room type is sold out or the line gave no figure. */
  price: number | null;
  status: "available" | "sold_out" | "unavailable" | "unknown";
  basis: "per-person" | "room" | "unconfirmed";
  /** When the line's figure was last refreshed, ISO, or null. */
  asOf: string | null;
  /** A ship card or sailing list fare for ONE guest alone in the room (soloFare): `price` is what that guest pays. */
  forOne?: boolean;
  /** With forOne: the figure is the whole room for two, calculated, because the service has no one-guest fare for the line. */
  calculated?: boolean;
  /**
   * One guest alone, on a line the fare service only prices for two in a room: what that guest pays, CALCULATED (Mark 2026-12-05:
   * "you have the data to calculate a single traveller"). It is the whole room for two: twice a per-person fare, or a room fare as it
   * stands. That is the rule Royal Caribbean and Cunard print (200%) and Disney states (the same total as two guests), and what the
   * service's own one-guest fares come to on Carnival, Princess, Cunard and Celebrity (1.9 to 2.0 times one share).
   */
  soloPrice?: number | null;
  /** What every card says when there is no figure (fareSaid); null when there is one. Set where the fare is read. */
  said?: string | null;
}

/**
 * THE words for a fare with no figure, for every card that shows one (ship card, sailing list, price card,
 * room card, Mark's file). Mark 2026-12-03: sold out reads "Sold Out."; anything else with no figure reads
 * "This price is currently unavailable." A fare with a figure says nothing.
 */
export function fareSaid(f: Pick<Fare, "price" | "status"> | null | undefined, lang: "en" | "es" = "en"): string | null {
  if (f && f.price !== null) return null;
  if (f?.status === "sold_out") return lang === "es" ? "Agotado." : "Sold Out.";
  return lang === "es" ? "Este precio no está disponible por ahora." : "This price is currently unavailable.";
}

/**
 * THE reader of one fare-service row: its room type, figure and the service's own word for it. Every card's
 * fare comes through here (the ship cards and sailing list via lib/genie-live.ts, the price card via
 * faresFromRows below). null = the row names no room type we show.
 */
export function fareOfRow(r: CruiseApiItem, lineCode: string, lang: "en" | "es" = "en"): Fare | null {
  const type = TYPE_BY_CODE[r.roomTypeCategoryCode ?? ""];
  if (!type) return null;
  const status = (STATUSES.has(r.availabilityStatus ?? "") ? r.availabilityStatus : r.soldOut ? "sold_out" : "unknown") as Fare["status"];
  const price = status === "available" && typeof r.roomPriceWithTaxesFees === "number" && r.roomPriceWithTaxesFees > 0
    ? Math.round(r.roomPriceWithTaxesFees) : null;
  const fare: Fare = { type, price, status, basis: PRICE_BASIS[lineCode] ?? "unconfirmed", asOf: r.lastUpdateTimestamp ?? null };
  fare.said = fareSaid(fare, lang);
  return fare;
}

const SAID_RANK: Record<Fare["status"], number> = { available: 3, sold_out: 2, unavailable: 1, unknown: 0 };
/** Two rows for one room type on one sailing: the one with a figure wins, then the lower figure, then the firmer word. */
export function betterFare(had: Fare | undefined, next: Fare): Fare {
  if (!had) return next;
  if (had.price !== null || next.price !== null) return had.price === null ? next : next.price === null ? had : next.price < had.price ? next : had;
  return SAID_RANK[next.status] > SAID_RANK[had.status] ? next : had;
}

/**
 * A fare for one guest alone, for the ship cards and the sailing list (Mark 2026-12-05, on a solo test: "those prices
 * cannot be close to right. that would be closer to the per person fare not calculating the single supplement").
 * `f` is the service's ONE-guest fare, except on a line it only prices for two in a room (DOUBLE_ONLY), where `f` is
 * the fare for two and the one-guest figure is the whole room: twice a per-person fare, a room fare as it stands.
 */
export function soloFare(f: Fare, lineCode: string): Fare {
  if (!DOUBLE_ONLY.has(lineCode)) return { ...f, forOne: true };
  return { ...f, forOne: true, calculated: true, price: f.price !== null && f.basis === "per-person" ? Math.round(f.price * 200) / 100 : f.price };
}

/**
 * One room type across several sailings (a ship card: "balcony from"): the lowest figure when any sailing
 * has one; otherwise no figure, "sold_out" only when every sailing that lists the type says sold out,
 * "unavailable" when any says so, "unknown" when none lists it.
 */
export function fareAcross(fares: readonly (Fare | undefined)[], type: RoomType, lang: "en" | "es" = "en"): Fare {
  const got = fares.filter((f): f is Fare => !!f && f.type === type);
  const priced = got.filter((f) => f.price !== null && f.basis !== "unconfirmed").sort((a, b) => a.price! - b.price!)[0];
  if (priced) return priced;
  const said = got.map((f) => f.status).filter((s) => s === "sold_out" || s === "unavailable");
  const status: Fare["status"] = !said.length ? "unknown" : said.every((s) => s === "sold_out") ? "sold_out" : "unavailable";
  const out: Fare = { type, price: null, status, basis: got[0]?.basis ?? "unconfirmed", asOf: got[0]?.asOf ?? null };
  out.said = fareSaid(out, lang);
  return out;
}

export interface SailingFares {
  shipName: string; lineCode: string; start: string; nights: number | null;
  /** How many guests the fare was asked for (1 or 2: larger parties are priced by Mark). */
  guests: number;
  fares: Fare[];
  fetchedAt: string;
}

/** The guest count to ask the API for: it answers for one or two; a fuller room is Mark's to price. */
export function guestsToAsk(perRoom: number, lineCode: string): number {
  return perRoom <= 1 && !DOUBLE_ONLY.has(lineCode) ? 1 : 2;
}

export function fareSearchBody(o: { lineCode: string; shipCode: string; start: string; guests: number }): SearchBody {
  return {
    cruiseLineCodes: [o.lineCode], shipCodes: [o.shipCode], earliestStartDate: o.start, latestStartDate: o.start,
    numberOfGuests: [o.guests], pageSize: 10,
  };
}

/** Search rows -> one fare per room type for the sailing asked for. Empty fares = the API does not list it. */
export function faresFromRows(
  rows: readonly CruiseApiItem[],
  want: { shipName: string; lineCode: string; start: string; nights: number | null; guests: number },
  now = new Date(),
): SailingFares {
  const byType = new Map<RoomType, Fare>();
  for (const r of rows) {
    if (r.departureDate !== want.start) continue;
    if ((r.cruiseType ?? "OCEAN") !== "OCEAN") continue;
    if (want.nights !== null && typeof r.duration === "number" && r.duration !== want.nights) continue;
    const fare = fareOfRow(r, want.lineCode);
    if (!fare) continue;
    // Two rows for one type (it happens across occupancies): betterFare keeps the one to show.
    byType.set(fare.type, betterFare(byType.get(fare.type), fare));
  }
  return {
    shipName: want.shipName, lineCode: want.lineCode, start: want.start, nights: want.nights, guests: want.guests,
    fares: ROOM_TYPE_ORDER.filter((t) => byType.has(t)).map((t) => byType.get(t)!),
    fetchedAt: now.toISOString(),
  };
}

/** A fare in words, for Mark's summary and the client's email. No dollar sign tricks: whole dollars, plain. */
export function fareLine(f: Fare, guests: number, solo: SoloPriced | null = null): string {
  const name = { inside: "Interior", oceanview: "Ocean view", balcony: "Balcony", suite: "Suite" }[f.type];
  if (f.price === null) return `${name}: ${fareSaid(f)}${f.status === "sold_out" ? "" : ` (the fare service's word: ${f.status})`}`;
  const dollars = `$${f.price.toLocaleString("en-US")}`;
  if (solo === "two-in-a-room" && typeof f.soloPrice === "number") {
    return `${name}: $${f.soloPrice.toLocaleString("en-US")} for one guest alone in the room, taxes and fees included. CALCULATED as the whole room for two (${dollars} ${f.basis === "room" ? "for the room" : "per person, two in a room"}): the fare service has no one-guest fare for this line`;
  }
  const covers = f.basis === "per-person" ? `per person, ${guests === 1 ? "one in the room" : "two in a room"}`
    : f.basis === "room" ? `for the room, ${guests === 1 ? "one guest" : "two guests"}`
    : "as the line advertises it";
  return `${name}: ${dollars} ${covers}, taxes and fees included${solo === "one-guest" && f.basis !== "unconfirmed" ? " (the single supplement is in this figure)" : ""}`;
}

// ── sailings a ship offers inside the traveler's dates ───────────────────────

export interface SailingRow { ship_name: string; operator: string | null; start_date: string; end_date: string | null; ports: unknown; source: string }
export interface SailingChoice { start: string; end: string | null; nights: number | null; ports: string[]; from: string | null }

const dayDiff = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86_400_000);

/**
 * Which of the Genie's destinations a sailing goes to, read from its own itinerary: the port list that
 * arrives with the sailing's dates, from the same source, in the same pass. No map positions (Mark,
 * 2026-11-27: "the itinerary should be coming from the same API we get the sailing dates. It does not
 * need to rely on geopositioning"). The source prints every port with its island or country
 * ("Oranjestad Aruba, Netherlands Antilles", "Juneau, Alaska", "Cozumel, Mexico, Riviera Maya"), so the
 * name says where it is. A sailing goes to a destination when at least one port of call is there; the
 * home port usually is not, which is the point (Miami is not the Bahamas).
 *
 * The lines between Eastern and Southern (Guadeloupe and south is Southern, Antigua and north Eastern)
 * and what counts as Western are a judgment; they are here, in one place, to be corrected. "Dominicana"
 * is the Dominican Republic (Eastern), "Dominica" the island (Southern). Spain and France have Atlantic
 * coasts too, so their Mediterranean ports are named one by one or by "Riviera" / "Costa".
 */
const DESTINATION_PORTS: readonly [string, RegExp][] = [
  ["alaska", /\bAlaska\b/i],
  ["bahamas", /\bBahamas\b/i],
  ["mexican_riviera", /Mexic\w* Riviera|\bBaja\b|\b(Sonora|Sinaloa|Jalisco|Nayarit|Colima|Guerrero|Oaxaca|Chiapas)\b/i],
  ["w_caribbean", /Cozumel|Costa Maya|Riviera Maya|Yucatan|Progreso|\bBelize\b|Roatan|\bHonduras\b|Cayman|\bJamaica\b|Lim[oó]n\b|\bColon\b.*Panama|Santo Tomas de Castilla/i],
  ["e_caribbean", /Puerto Rico|Virgin Islands|\bUSVI\b|\bBVI\b|St\.? Thomas|St\.? Croix|Tortola|Virgin Gorda|Jost Van Dyke|S(?:ain)?t\.? Maarten|Sint Maarten|S(?:ain)?t\.? Martin|S(?:ain)?t\.? Kitts|\bNevis\b|\bAntigua\b|\bAnguilla\b|St\.? Barth|\bSaba\b|Montserrat|Dominicana|Dominican Republic|Turks|\bHaiti\b/i],
  ["s_caribbean", /\bAruba\b|\bBonaire\b|Cura[cç]ao|\bBarbados\b|S(?:ain)?t\.? Lucia|\bGrenada\b|Grenadines|S(?:ain)?t\.? Vincent|Martinique|\bDominica\b|Guadeloupe|Trinidad|\bTobago\b|Cartagena.*Colombia|Santa Marta/i],
  ["mediterranean", /\b(Italy|Sicily|Sardinia|Greece|Crete|Croatia|Montenegro|Slovenia|Albania|Malta|Cyprus|Corsica|Monaco|Turkey|Tunisia|Balearic|Gibraltar)\b|France Riviera|Spain Costa (Brava|Daurada|del Sol)|\b(Barcelona|Valencia|Malaga|Alicante|Tarragona|Almeria|Motril|Castellon)\b|Cartagena Spain/i],
];

/** The destinations a sailing's ports put it in, by each port's printed name. */
export function regionsOfPorts(ports: unknown): Set<string> {
  const out = new Set<string>();
  for (const p of Array.isArray(ports) ? ports : []) {
    const name = (p as { name?: unknown } | null)?.name;
    if (typeof name !== "string") continue;
    for (const [region, re] of DESTINATION_PORTS) if (re.test(name)) out.add(region);
  }
  return out;
}

/**
 * Our planned-sailings rows -> the choices to show: inside the dates, the right length, one row a
 * departure (the table holds the same sailing from more than one source), soonest first.
 */
export function sailingChoices(
  rows: readonly SailingRow[],
  want: { earliest: string; latest: string; nightsMin: number; nightsMax: number; destination?: string },
  limit = 12,
): SailingChoice[] {
  const seen = new Map<string, SailingChoice>();
  const region = want.destination && want.destination !== "surprise" ? want.destination : null;
  for (const r of rows) {
    if (r.start_date < want.earliest || r.start_date > want.latest) continue;
    const nights = r.end_date ? dayDiff(r.start_date, r.end_date) : null;
    if (nights !== null && (nights < want.nightsMin || nights > want.nightsMax)) continue;
    // They named where they want to go: a sailing counts only when one of its ports of call is there.
    if (region && !regionsOfPorts(r.ports).has(region)) continue;
    const ports = (Array.isArray(r.ports) ? r.ports : [])
      .map((p) => (p && typeof p === "object" && typeof (p as { name?: unknown }).name === "string" ? (p as { name: string }).name : ""))
      .filter(Boolean);
    const key = `${r.start_date}|${nights ?? "?"}`;
    const had = seen.get(key);
    // Prefer the row that knows its length and names the most ports.
    if (!had || ports.length > had.ports.length) {
      seen.set(key, { start: r.start_date, end: r.end_date, nights, ports: [...new Set(ports)], from: ports[0] ?? null });
    }
  }
  return [...seen.values()].sort((a, b) => a.start.localeCompare(b.start)).slice(0, limit);
}
