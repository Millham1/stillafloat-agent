// genie-live.ts — the Vacation Genie's ship search on the fare service's own destination search.
//
// Mark, 2026-11-27: "you are thinking about it backwards I think. itinerary follows destination." and
// "the destination should be pulled with the pricing." The traveler names where they want to go; we ask
// the fare service (RapidAPI Cruise API) for sailings TO THAT DESTINATION inside their dates and length,
// and what comes back is the itinerary and the price together. Checked live the same day: his own trip
// (May 2027, six to eight nights, Southern Caribbean, interior) came back as 20 sailings in 2 searches.
//
// The service carries eleven lines. For a ship it does not carry (Margaritaville at Sea, a few others)
// the caller falls back to our own planned_sailings table; see routes/genie.ts.
//
// Cost: one search a page of ten, one request a second. A page cap keeps a wide-open request ("any
// length, six months") from spending the month's allowance; past the cap the answer is marked incomplete
// and the caller checks the table for the ships the pages did not reach.

import { searchCruiseRows, type SearchBody } from "./cruise-api";
import { shipNameKeys, type CruiseApiItem } from "./cruise-api-core";
import { PRICE_BASIS, DOUBLE_ONLY, soloFare, fareOfRow, betterFare, fareSaid, ROOM_TYPE_ORDER, type Fare, type SailingChoice, type RoomType } from "./genie-pricing";

/** The Genie's destination words in the fare service's own codes (GET /destinations, read 2026-11-27). */
export const DESTINATION_CODES: Record<string, string> = {
  e_caribbean: "CE",      // Caribbean (Eastern)
  w_caribbean: "CW",      // Caribbean (Western)
  s_caribbean: "CS",      // Caribbean (Southern)
  bahamas: "BH",          // Bahamas
  alaska: "AK",           // Alaska
  mediterranean: "MA",    // Mediterranean (All)
  mexican_riviera: "MC",  // Mexico & Central America: the service has no narrower word for the Riviera
};

/**
 * Pages read for one question, for each pair of room types (ten rows a page, a second apart; the service
 * refuses a larger page, HTTP 400 "Number must be less than or equal to 10", read 2026-12-06).
 *
 * A question whose first answer says it runs longer than this is TOO WIDE to read: it is not read at all,
 * and the caller asks ship by ship instead (shipLiveSailings). Mark's test of 2026-12-06, the Bahamas in
 * January for three to five nights, is 238 rows a pair: the old cap of eight pages read the first 80,
 * soonest sailings first, took 33 seconds, and showed a ship "from $688" whose later sailing was $468.
 */
export const LIVE_MAX_PAGES = 3;
const TTL_MS = 6 * 60 * 60 * 1000;

/** Cheapest first: the type shown when the suggested one is not listed is the nearest one below it, else above. */
const TYPE_ORDER: readonly RoomType[] = ["inside", "oceanview", "balcony", "suite"];

/**
 * Every room type, two to a search: the service refuses more than two codes in one search (HTTP 400,
 * "Cannot specify more than 2 room type category codes", read 2026-12-02).
 *
 * All four are asked, not interior alone. Checked live 2026-12-02 on Mark's own trip (May 2027, Southern
 * Caribbean, six to eight nights): interior alone found 20 sailings; all four found 22, because three
 * sailings list no interior fare at all. And the price shown has to be the room we are suggesting (Mark,
 * 2026-12-02: "you should present the pricing for the cabin suggested").
 */
export const ROOM_CODE_PAIRS: readonly (readonly [string, string])[] = [["I", "O"], ["B", "S"]];

export interface LiveTrip {
  earliest: string; latest: string; nightsMin: number; nightsMax: number; destination: string;
  /** One guest alone in the room: every fare is asked and shown for one guest (genie-pricing soloFare). */
  solo?: boolean;
}

/**
 * The lines the service refuses a one-guest question for (HTTP 422, read 2026-12-05). Its one-guest answer to
 * a destination simply leaves them out (233 rows for two, 195 for one, the 38 missing all theirs), so a solo
 * trip asks for them separately, for two; the service takes at most two line codes in one search. MSC, the
 * third line with no one-guest fare, comes back in the one-guest answer with its fare for two.
 */
export const SOLO_REFUSED_LINES: readonly string[] = ["CO", "HA"];
/** Pages read for those two lines, for each pair of room types. */
export const SOLO_EXTRA_PAGES = 3;

/** A sailing as the fare service lists it: the choice the page shows, plus whose it is and the interior fare. */
export interface LiveSailing extends SailingChoice {
  ship: string;
  lineCode: string;
  /** The service's own name for the cruise ("7-Day Western Caribbean from Galveston, TX"). */
  name: string | null;
  /** The service's destination names for it ("Caribbean (Western)", …). */
  destinations: string[];
  /** Each room type's lowest fare, taxes and fees in, as the line advertises it. A type that is sold out
   *  or not offered on this sailing is absent. */
  prices: Partial<Record<RoomType, number>>;
  /** One fare per room type the service returned a row for, read by the same reader as the price card
   *  (genie-pricing fareOfRow): figure or not, and the service's own word. `prices` is drawn from these. */
  fares: Fare[];
  /** What that figure covers for this line. */
  basis: "per-person" | "room" | "unconfirmed";
  /** Every fare here is for one guest alone in the room: the page says "for one guest", not "per person". */
  forOne?: boolean;
}

/**
 * The search for one page of the traveler's question, or null when the service cannot be asked it:
 * "surprise me" names no destination, and a window that is already over has nothing to search.
 * The service refuses a start date before today (HTTP 422), so the window is pulled up to today.
 */
export function liveSearchBody(trip: LiveTrip, today: string, page: number, codes: readonly string[] = ROOM_CODE_PAIRS[0]!, lines?: readonly string[]): SearchBody | null {
  const code = DESTINATION_CODES[trip.destination];
  if (!code) return null;
  const from = trip.earliest < today ? today : trip.earliest;
  if (trip.latest < from) return null;
  return {
    earliestStartDate: from, latestStartDate: trip.latest, durationMin: trip.nightsMin, durationMax: trip.nightsMax,
    ...(lines ? { cruiseLineCodes: [...lines] } : {}),
    destinations: [code], roomTypeCategoryCodes: [...codes], numberOfGuests: [trip.solo && !lines ? 1 : 2], cruiseTypes: ["OCEAN"], page, pageSize: 10,
  };
}

const addDays = (iso: string, n: number) => new Date(Date.parse(iso + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);

/** Search rows -> sailings, one per departure of a ship, soonest first, each with every fare the rows gave. Days at sea are not ports. */
export function liveSailingsFromRows(rows: readonly CruiseApiItem[], solo = false): LiveSailing[] {
  const seen = new Map<string, LiveSailing>();
  const byType = new Map<string, Map<RoomType, Fare>>();
  for (const r of rows) {
    const ship = r.shipHydrated?.fullName, start = r.departureDate;
    if (!ship || !start || !/^\d{4}-\d{2}-\d{2}$/.test(start)) continue;
    if ((r.cruiseType ?? "OCEAN") !== "OCEAN") continue;
    const nights = typeof r.duration === "number" ? r.duration : null;
    const names = new Map((r.itineraryPortsHydrated ?? []).map((h) => [h.portCode ?? "", h.portName ?? ""]));
    const ports: string[] = [];
    for (const code of r.itineraryPorts ?? []) {
      if (/^XZ/.test(code)) continue;                       // "XZAS1" and its kin: a day at sea
      const name = names.get(code);
      if (name && ports[ports.length - 1] !== name) ports.push(name);
    }
    const lineCode = r.cruiseLineCode ?? r.shipHydrated?.cruiseLineCode ?? "";
    const key = `${ship}|${start}|${nights ?? "?"}`;
    const read = fareOfRow(r, lineCode);
    const fare = read && solo ? soloFare(read, lineCode) : read;
    const had = seen.get(key);
    if (had) { if (fare) byType.get(key)!.set(fare.type, betterFare(byType.get(key)!.get(fare.type), fare)); continue; }
    byType.set(key, new Map(fare ? [[fare.type, fare]] : []));
    seen.set(key, {
      start, end: nights !== null ? addDays(start, nights) : null, nights, ports: [...new Set(ports)], from: ports[0] ?? null,
      ship, lineCode, name: r.cruiseName ?? null,
      destinations: (r.itineraryDestinationsHydrated ?? []).map((d) => d.name ?? "").filter(Boolean),
      prices: {}, fares: [], basis: PRICE_BASIS[lineCode] ?? "unconfirmed", ...(solo ? { forOne: true } : {}),
    });
  }
  for (const [key, s] of seen) {
    s.fares = ROOM_TYPE_ORDER.filter((t) => byType.get(key)!.has(t)).map((t) => byType.get(key)!.get(t)!);
    for (const f of s.fares) if (f.price !== null) s.prices[f.type] = f.price;
  }
  return [...seen.values()].sort((a, b) => a.start.localeCompare(b.start) || a.ship.localeCompare(b.ship));
}

export interface LiveAnswer {
  /** false = the pages ran out before the list did, or a later page failed: ships not listed may still sail. */
  complete: boolean;
  /** Every spelling of a ship's name (shipNameKeys) -> her sailings. */
  byShip: Map<string, LiveSailing[]>;
  sailings: number;
  /** The question runs past LIVE_MAX_PAGES and was not read: nothing is listed here, ask ship by ship. */
  tooWide?: boolean;
}

/** Index sailings under every spelling of their ship's name. Exported for tests. */
export function indexByShip(sailings: readonly LiveSailing[]): Map<string, LiveSailing[]> {
  const byName = new Map<string, LiveSailing[]>();
  for (const s of sailings) { const l = byName.get(s.ship) ?? []; l.push(s); byName.set(s.ship, l); }
  const out = new Map<string, LiveSailing[]>();
  for (const [name, list] of byName) out.set(shipNameKeys(name)[0]!, list);
  for (const [name, list] of byName) for (const k of shipNameKeys(name).slice(1)) if (!out.has(k)) out.set(k, list);
  return out;
}

const cache = new Map<string, { at: number; out: LiveAnswer }>();

/**
 * Ask the fare service for the traveler's sailings. null = it could not be asked (no destination named,
 * the service is off, the day's allowance is spent, or the first page failed): use the table.
 */
export async function liveSailings(
  trip: LiveTrip,
  search: (b: SearchBody) => Promise<{ rows: CruiseApiItem[]; totalResults: number; totalPages: number } | null> = (b) => searchCruiseRows(b),
  now = new Date(),
): Promise<LiveAnswer | null> {
  const today = now.toISOString().slice(0, 10);
  if (!liveSearchBody(trip, today, 1)) return null;
  const key = [trip.earliest, trip.latest, trip.nightsMin, trip.nightsMax, trip.destination, trip.solo ? "one" : "two"].join("|");
  const hit = cache.get(key);
  if (hit && now.getTime() - hit.at < TTL_MS) return hit.out;

  const rows: CruiseApiItem[] = [];
  let complete = true;
  for (const [n, codes] of ROOM_CODE_PAIRS.entries()) {
    let done = false;
    for (let page = 1; page <= LIVE_MAX_PAGES; page++) {
      const r = await search(liveSearchBody(trip, today, page, codes)!);
      if (!r) { if (n === 0 && page === 1) return null; break; }
      if (n === 0 && page === 1 && r.totalPages > LIVE_MAX_PAGES) {
        const wide: LiveAnswer = { complete: false, byShip: new Map(), sailings: 0, tooWide: true };
        if (cache.size > 200) cache.clear();
        cache.set(key, { at: now.getTime(), out: wide });
        return wide;
      }
      rows.push(...r.rows);
      if (page >= r.totalPages || r.rows.length === 0) { done = true; break; }
    }
    if (!done) complete = false;
  }
  // One guest: the two lines the one-guest answer leaves out, asked for two (their fare for one is calculated).
  if (trip.solo) for (const codes of ROOM_CODE_PAIRS) {
    let done = false;
    for (let page = 1; page <= SOLO_EXTRA_PAGES; page++) {
      const r = await search(liveSearchBody(trip, today, page, codes, SOLO_REFUSED_LINES)!);
      if (!r) break;
      rows.push(...r.rows);
      if (page >= r.totalPages || r.rows.length === 0) { done = true; break; }
    }
    if (!done) complete = false;
  }
  const sailings = liveSailingsFromRows(rows, !!trip.solo);
  const out: LiveAnswer = { complete, byShip: indexByShip(sailings), sailings: sailings.length };
  if (cache.size > 200) cache.clear();
  cache.set(key, { at: now.getTime(), out });
  return out;
}

/** Pages read for one ship's sailings in a trip, for each pair of room types: thirty rows covers a month of short sailings. */
export const SHIP_MAX_PAGES = 3;
/** The room type's own pair in ROOM_CODE_PAIRS: the one search that answers for the room we are suggesting. */
export const pairOfRoom = (room: RoomType): readonly [string, string] =>
  ROOM_CODE_PAIRS.find((p) => p.includes(({ inside: "I", oceanview: "O", balcony: "B", suite: "S" } as const)[room]))!;

/**
 * One page of ONE ship's sailings in the traveler's dates and length. This is the question for a trip the
 * destination search cannot be asked ("surprise me" names no destination): Mark's test of 2026-12-05,
 * anywhere in January for three to five nights, is about 500 rows fleet-wide and 4 to 12 for one ship.
 */
export function shipSearchBody(trip: LiveTrip, today: string, page: number, codes: readonly string[], ship: { code: string; line: string }): SearchBody | null {
  const from = trip.earliest < today ? today : trip.earliest;
  if (trip.latest < from) return null;
  const where = DESTINATION_CODES[trip.destination];
  return {
    cruiseLineCodes: [ship.line], shipCodes: [ship.code], ...(where ? { destinations: [where] } : {}),
    earliestStartDate: from, latestStartDate: trip.latest, durationMin: trip.nightsMin, durationMax: trip.nightsMax,
    roomTypeCategoryCodes: [...codes], numberOfGuests: [trip.solo && !DOUBLE_ONLY.has(ship.line) ? 1 : 2], cruiseTypes: ["OCEAN"], page, pageSize: 10,
  };
}

const shipCache = new Map<string, { at: number; rows: CruiseApiItem[] }>();

/**
 * One ship's sailings in the trip, with fares for the room-type pairs asked (all four types by default).
 * null = the service could not be asked or its first page failed: use the table. Each pair is kept for
 * six hours, so the pair asked for the ship card is not asked again for her sailing list.
 */
export async function shipLiveSailings(
  trip: LiveTrip, ship: { code: string; line: string },
  pairs: readonly (readonly [string, string])[] = ROOM_CODE_PAIRS,
  search: (b: SearchBody) => Promise<{ rows: CruiseApiItem[]; totalResults: number; totalPages: number } | null> = (b) => searchCruiseRows(b),
  now = new Date(),
): Promise<LiveSailing[] | null> {
  const today = now.toISOString().slice(0, 10);
  const rows: CruiseApiItem[] = [];
  let answered = false;
  for (const codes of pairs) {
    if (!shipSearchBody(trip, today, 1, codes, ship)) return null;
    const key = [ship.line, ship.code, trip.destination, trip.earliest, trip.latest, trip.nightsMin, trip.nightsMax, codes.join(""), trip.solo ? "one" : "two"].join("|");
    const hit = shipCache.get(key);
    if (hit && now.getTime() - hit.at < TTL_MS) { rows.push(...hit.rows); answered = true; continue; }
    const got: CruiseApiItem[] = [];
    let ok = false;
    for (let page = 1; page <= SHIP_MAX_PAGES; page++) {
      const r = await search(shipSearchBody(trip, today, page, codes, ship)!);
      if (!r) break;
      ok = true;
      got.push(...r.rows);
      if (page >= r.totalPages || r.rows.length === 0) break;
    }
    if (!ok) continue;
    answered = true;
    if (shipCache.size > 400) shipCache.clear();
    shipCache.set(key, { at: now.getTime(), rows: got });
    rows.push(...got);
  }
  return answered ? liveSailingsFromRows(rows, !!trip.solo) : null;
}

/** Her sailings in a live answer, by any spelling of her name. */
export function liveSailingsOf(answer: LiveAnswer, shipName: string): LiveSailing[] | null {
  for (const k of shipNameKeys(shipName)) { const l = answer.byShip.get(k); if (l) return l; }
  return null;
}

/** What the page shows as a sailing's price: which room type, its figure, and the suggested type when it is not listed. */
export interface ShownPrice { fromPrice: number | null; priceType: RoomType | null; wantedMissing: RoomType | null; /** fareSaid for the suggested room when it has no figure. */ wantedSaid?: string | null }

/**
 * The fare to show for a sailing when `room` is the room we suggested: that room's fare when the line
 * lists one; otherwise the nearest type below it, then above, and `wantedMissing` says the suggested room
 * is not listed for this date, so the figure is never passed off as the suggested room's.
 */
export function shownPrice(prices: Partial<Record<RoomType, number>>, room: RoomType, fares: readonly Fare[] = []): ShownPrice {
  if (prices[room] !== undefined) return { fromPrice: prices[room]!, priceType: room, wantedMissing: null, wantedSaid: null };
  const at = TYPE_ORDER.indexOf(room);
  const next = [...TYPE_ORDER.slice(0, at).reverse(), ...TYPE_ORDER.slice(at + 1)].find((t) => prices[t] !== undefined) ?? null;
  return { fromPrice: next ? prices[next]! : null, priceType: next, wantedMissing: room, wantedSaid: fareSaid(fares.find((f) => f.type === room) ?? null) };
}
