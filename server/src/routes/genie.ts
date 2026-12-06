// genie.ts — the Vacation Genie API: the single-booking front door (Mark, 2026-11-24).
//
// The road, one call per step, every step after the first carrying the row's id and access key:
//   POST /genie/start     their name and email (the gate) -> a genie_sessions row
//   POST /genie/ships     the trip facts + the answers about them -> the ships. The Genie's own questions
//                         set where they sit on each ship virtue (lib/genie-interview genieProfile); the
//                         scoring is routes/cabins.ts suggestShips, Conga ratings included
//   POST /genie/sailings  the ship they went with -> her sailings inside their dates (our own table)
//   POST /genie/price     the sailing they picked -> the fare by room type (Cruise API, lib/genie-pricing)
//   (rooms)               the page calls the Room Concierge's own POST /cabins/recommend
//   POST /genie/finish    the cabins they picked + when to call -> the file goes to Mark
// And for Mark, behind his token: GET /genie/leads, POST /genie/leads/:id.
//
// This is lead-gen, not a booking engine: nothing here holds a room or takes money. The fare shown is the
// line's advertised figure and the page says Mark confirms it.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { getSupabase } from "../lib/persistence";
import { logger } from "../lib/logger";
import { sendMail } from "../lib/mailer";
import { CALL, zonedTime, callWhenText } from "../lib/flexpay-call";
import { opsBook, opsCancel } from "../lib/ops-schedule";
import { verifyTurnstile } from "../lib/turnstile";
import { clientIp } from "../lib/client-ip";
import { hourlyLimiter } from "../lib/hourly-limit";
import { requireToken } from "../lib/http-auth";
import { trailEvent, trailEmail } from "../lib/contact-trail";
import { keepOnTrail, pullMailboxFor } from "./contact-trail";
import { leadFromGenie, leadFollowsGenie } from "../lib/lead-store";
import { suggestShips } from "./cabins";
import { searchCruiseRows, shipCodes, shipNameKeys } from "../lib/cruise-api";
import {
  parseTrip, partyOf, guestsPerRoom, genieProfile, profileAxes, profileInWords, answersInWords, roomFor, shipFit, varyFits,
  type TripFacts, type GenieProfile, ADD_ON_WORD, cleanAddOns } from "../lib/genie-interview";
import { liveSailings, liveSailingsOf, shownPrice, shipLiveSailings, indexByShip, pairOfRoom, DESTINATION_CODES, type LiveAnswer } from "../lib/genie-live";
import {
  fareSearchBody, faresFromRows, guestsToAsk, sailingChoices, fareLine, fareAcross, soloPriced, withSoloPrices, STUDIO_LINE, type SoloFacts,
  type SailingFares, type SailingRow, type SailingChoice,
} from "../lib/genie-pricing";

const router: IRouter = Router();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): any => getSupabase();

const startLimited = hourlyLimiter(8);      // new interviews per address per hour
const stepLimited = hourlyLimiter(120);     // every other step
/** Fare lookups one interview may make: each is a paid search against a monthly allowance. */
const PRICE_LOOKUPS_MAX = 6;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9-]{1,60}$/;
const CABIN_RE = /^[A-Za-z0-9]{1,8}$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

interface Row {
  id: string; access_key: string; email: string; first_name: string; last_name: string; phone: string | null; lang: "en" | "es";
  trip: TripFacts | null; choices: number[] | null; answers_words: { key: string; title?: string; answer: string }[] | null;
  suggested_ships: string[] | null; ship_slug: string | null; ship_name: string | null; ship_line: string | null;
  sailing: SailingChoice | null; fares: SailingFares | null; price_lookups: number; cabins: string[] | null;
  call_when: string | null; call_event?: CallEvent | null; add_ons?: string[] | null; room_asked?: string | null; status: string; created_at: string; finished_at: string | null; mark_note: string | null;
  axes: Record<string, string> | null; traits: GenieProfile | null;
}

/** The interview a step belongs to, or null (and the reply already sent). The key is compared in constant time. */
async function sessionFor(req: Request, res: Response): Promise<Row | null> {
  if (stepLimited(clientIp(req))) { res.status(429).json({ error: "Too many requests. Give it a few minutes and try again." }); return null; }
  const b = (req.body ?? {}) as Record<string, unknown>;
  const id = typeof b["session"] === "string" ? b["session"] : "";
  const key = typeof b["key"] === "string" ? b["key"] : "";
  if (!UUID_RE.test(id) || key.length !== 48) { res.status(401).json({ error: "This interview has expired. Start again from the top." }); return null; }
  const { data, error } = await db().from("genie_sessions").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  const row = data as Row | null;
  const ok = !!row && row.access_key.length === key.length && timingSafeEqual(Buffer.from(row.access_key), Buffer.from(key));
  if (!ok) { res.status(401).json({ error: "This interview has expired. Start again from the top." }); return null; }
  return row;
}

async function patch(id: string, fields: Record<string, unknown>): Promise<void> {
  const { error } = await db().from("genie_sessions").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) throw new Error(error.message);
}

// ── 1. The gate: name and email ──────────────────────────────────────────────
router.post("/genie/start", async (req: Request, res: Response) => {
  try {
    if (startLimited(clientIp(req))) return res.status(429).json({ error: "Too many tries from this connection. Give it an hour, or email mark@stillafloatcruising.com." });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const first = String(b["firstName"] ?? "").trim().slice(0, 60);
    const last = String(b["lastName"] ?? "").trim().slice(0, 60);
    const email = trailEmail(b["email"]);
    const phone = String(b["phone"] ?? "").trim().slice(0, 30) || null;
    if (!first) return res.status(400).json({ error: "Add your first name." });
    if (!last) return res.status(400).json({ error: "Add your last name." });
    if (!email) return res.status(400).json({ error: "That email address does not look right. Check it and try again." });
    const turnstileOk = await verifyTurnstile((b["cf-turnstile-response"] as string) || null);
    if (!turnstileOk) return res.status(400).json({ error: "The spam check did not pass. Refresh the page and try again." });

    const key = randomBytes(24).toString("hex");
    const { data, error } = await db().from("genie_sessions")
      .insert({ access_key: key, email, first_name: first, last_name: last, phone, lang: b["lang"] === "es" ? "es" : "en" })
      .select("id").single();
    if (error) throw new Error(error.message);
    const id = (data as { id: string }).id;
    void keepOnTrail([trailEvent({ email, name: `${first} ${last}`, what: "Started the Vacation Genie", key: `genie-start:${id}` })]);
    logger.info({ id }, "genie: interview started");
    return res.json({ session: id, key });
  } catch (err) {
    logger.error({ err }, "genie/start failed");
    return res.status(500).json({ error: "Something broke on my end. Email mark@stillafloatcruising.com and I will take it from there." });
  }
});

/**
 * Our planned sailings for one ship inside the traveler's dates. planned_sailings names a ship as the
 * registry does; the fleet list sometimes carries the line in front ("Carnival Mardi Gras"), so both
 * spellings are asked for. One ship, one date range: the (ship_name, start_date) index answers it.
 */
async function plannedRowsFor(shipName: string, trip: Pick<TripFacts, "earliest" | "latest">): Promise<SailingRow[]> {
  const names = [...new Set([shipName, ...shipNameKeys(shipName)])];
  const rows: SailingRow[] = [];
  for (const n of names) {
    const { data, error } = await db().from("planned_sailings")
      .select("ship_name,operator,start_date,end_date,ports,source")
      .ilike("ship_name", n).gte("start_date", trip.earliest).lte("start_date", trip.latest)
      .order("start_date").limit(400);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as SailingRow[]));
  }
  return rows;
}

/** The fare service's answer for this trip, and the ships it carries. Either may be null: then the table decides. */
/**
 * A trip the destination search cannot be asked ("surprise me", or a destination the service has no word
 * for) is asked ship by ship instead (Mark's test of 2026-12-05: every ship came back "price unavailable").
 */
const askedByShip = (trip: Pick<TripFacts, "destination">) => !DESTINATION_CODES[trip.destination];
/** So is a destination whose answer is too long to read (genie-live LIVE_MAX_PAGES): each ship is asked for her sailings there. */
const shipByShip = (trip: Pick<TripFacts, "destination">, live: LiveAnswer | null) => live ? !!live.tooWide : askedByShip(trip);
const SHIP_ASK_CAP = 12;          // ships asked about in one interview, best fit first
const LINES_ENOUGH = 4;           // stop once this many lines have a fare to show: two picks, the third, one spare
const codeOf = (shipName: string, carried: Map<string, { code: string; line: string }>) =>
  shipNameKeys(shipName).map((k) => carried.get(k)).find(Boolean) ?? null;

/** The trip as the fare service is asked it: one guest alone in the room is asked, and shown, for one guest. */
const liveTrip = (trip: TripFacts) => ({ ...trip, solo: guestsPerRoom(trip) === 1 });

async function liveFor(trip: TripFacts, shipName?: string): Promise<{ live: LiveAnswer | null; carried: Map<string, { code: string; line: string }> | null }> {
  try {
    const live = await liveSailings(liveTrip(trip));
    if (shipName && shipByShip(trip, live)) {
      // one ship, every room type: her sailing list with a price on each
      const carried = await shipCodes();
      const code = codeOf(shipName, carried);
      const hers = code ? await shipLiveSailings(liveTrip(trip), code) : null;
      return hers ? { live: { complete: false, byShip: indexByShip(hers), sailings: hers.length }, carried } : { live: null, carried: null };
    }
    return { live, carried: live ? await shipCodes() : null };
  } catch (err) {
    logger.warn({ err }, "genie: live sailing search failed, using the table");
    return { live: null, carried: null };
  }
}
const isCarried = (shipName: string, carried: Map<string, { code: string; line: string }> | null) =>
  Boolean(carried && shipNameKeys(shipName).some((k) => carried.has(k)));

/**
 * Does this ship sail the trip? The fare service says so for a ship it lists. When its answer is complete
 * and it carries the ship but did not list her, she does not. Otherwise (a line it does not carry, a
 * wide-open question it could not finish, or no answer at all) our own table decides.
 */
async function sailsTheTrip(shipName: string, trip: TripFacts, live: LiveAnswer | null, carried: Map<string, { code: string; line: string }> | null): Promise<boolean> {
  if (live && liveSailingsOf(live, shipName)) return true;
  if (live?.complete && isCarried(shipName, carried)) return false;
  return sailingChoices(await plannedRowsFor(shipName, trip), trip, 1).length > 0;
}

// ── 2. Trip facts + personality answers -> the ships ────────────────────────
router.post("/genie/ships", async (req: Request, res: Response) => {
  try {
    const row = await sessionFor(req, res);
    if (!row) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const parsed = parseTrip(b["trip"], today());
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const choices = Array.isArray(b["choices"]) ? (b["choices"] as unknown[]).map((n) => Number(n)) : [];
    const { trip } = parsed;
    const profile = genieProfile(choices, trip.childAges.length > 0);
    if (!profile) return res.status(400).json({ error: "One of the questions about you has no answer. Go back and pick one." });
    // The room: what they said outright, or a balcony unless every test for an interior room passes.
    const verdict = roomFor(parsed.trip, choices);
    trip.room = verdict.room;
    // The labels only word the "I picked them because" line and gate the quiet-enclave offer; food and
    // active are the two that line reads as numbers. The ship itself is chosen from `profile`.
    const axes = profileAxes(profile);

    // Destination first: ask the fare service for sailings to where they want to go, in their dates and
    // length. It answers for the eleven lines it carries; the table answers for the rest.
    let { live, carried } = await liveFor(trip);
    // No destination to ask by: the answer is built ship by ship, as the fit order reaches each one.
    const byShip = shipByShip(trip, live);
    if (byShip) {
      try { carried = await shipCodes(); if (carried.size) live = { complete: false, byShip: new Map(), sailings: 0 }; }
      catch (err) { logger.warn({ err }, "genie: ship codes unavailable, using the table"); carried = null; }
    }

    // The suggested room's fare across a ship's sailings in their dates: the same Fare the price card shows,
    // figure or not, with the same words when there is none (genie-pricing fareAcross / fareSaid). One
    // place: the gate below and the ship card both read it.
    const roomFare = (shipName: string) => {
      const hers = live ? liveSailingsOf(live, shipName) ?? [] : [];
      return fareAcross(hers.map((x) => x.fares.find((f) => f.type === verdict.room)), verdict.room, row.lang);
    };
    // Ship by ship: one question each (the suggested room's pair), best fit first, only for a ship our table
    // says sails the trip, and no more once enough lines have a fare to show or the cap is reached.
    const asked = new Set<string>(), linesWithFare = new Set<string>();
    let askedN = 0;
    const askShip = async (shipName: string, line: string) => {
      if (!byShip || !live || !carried || asked.has(shipName)) return;
      if (askedN >= SHIP_ASK_CAP || linesWithFare.size >= LINES_ENOUGH) return;
      // One ship a line is shown, and the best-fitting one with a fare is already in hand: a sister ship
      // further down the list cannot be offered, so no question is spent on her (39 seconds on dev before this).
      if (linesWithFare.has(line)) return;
      const code = codeOf(shipName, carried);
      if (!code) return;
      asked.add(shipName);
      if (!sailingChoices(await plannedRowsFor(shipName, trip), trip, 1).length) return;
      askedN++;
      const hers = await shipLiveSailings(liveTrip(trip), code, [pairOfRoom(verdict.room)]);
      if (!hers?.length) return;
      for (const [k, v] of indexByShip(hers)) live.byShip.set(k, v);
      live.sailings += hers.length;
      if (roomFare(shipName).price !== null) linesWithFare.add(line);
    };
    // A ship is offered only when she has a sailing inside their dates, at their length, to where they
    // want to go (the same test the sailing list applies after they pick her), AND, Mark 2026-12-03, a
    // price to show for the room we are suggesting: "If a price is unavailable or sold out, select the
    // next best ships." A ship whose room is sold out or has no price is passed over for the next best fit.
    const suggest = (needFare: boolean) => suggestShips({
      personality: axes, party: partyOf(trip), budget: trip.budget, destination: trip.destination,
      traits: { food: profile.target.dining, active: profile.target.activity }, profile,
      available: async (ships) => {
        const open = new Set<string>();
        if (byShip) for (const sh of ships) await askShip(sh.ship, sh.line);
        await Promise.all(ships.map(async (sh) => {
          if (needFare && roomFare(sh.ship).price === null) return;
          if (await sailsTheTrip(sh.ship, trip, live, carried)) open.add(sh.slug);
        }));
        return open;
      },
    }, row.lang);
    // When no ship that sails the trip has a price for that room (the fare service gave no answer, or it
    // does not carry these lines), the page is never left empty: the best fits are shown and each card
    // says the price is unavailable.
    let out = await suggest(true);
    if (out && out.picks.length === 0) out = await suggest(false);
    if (!out) throw new Error("virtue matrix unavailable");

    // Why each ship fits THIS person, from the same profile and matrix row that chose her. The matrix
    // row itself stays on the server.
    // Her itinerary for the card: the sailing the card's price belongs to (so the price and the ports are the
    // same sailing), or her first sailing in their dates when no price is shown; and how many more she has.
    const itineraryOf = async (shipName: string, fare: { price: number | null }) => {
      const hers: (SailingChoice & { prices?: Partial<Record<string, number>> })[] = (live ? liveSailingsOf(live, shipName) : null)
        ?? sailingChoices(await plannedRowsFor(shipName, trip), trip, 12);
      if (!hers.length) return null;
      const x = (fare.price !== null ? hers.find((h) => h.prices?.[verdict.room] === fare.price) : null) ?? hers[0]!;
      return { start: x.start, nights: x.nights, from: x.from, ports: x.ports.slice(0, 14), more: hers.length - 1 };
    };
    const withFit = async <T extends { ship: string; virtues?: Record<string, number> }>(sh: T) => {
      const { virtues, ...rest } = sh;
      const roomFrom = roomFare(sh.ship);
      return { ...rest, fit: shipFit(profile, trip, virtues ?? {}), roomFrom, itinerary: await itineraryOf(sh.ship, roomFrom) };
    };
    // Ships shown together never repeat a sentence: a line an earlier ship used gets its second wording.
    const shown = varyFits(await Promise.all([...out.picks.map(withFit), ...(out.worthALook ? [withFit(out.worthALook)] : [])]));
    const picks = shown.slice(0, out.picks.length);
    const worthALook = out.worthALook ? shown[shown.length - 1]! : null;
    const shipFits = Object.fromEntries([...picks, ...(worthALook ? [worthALook] : [])].map((p) => [p.ship, p.fit]));

    await patch(row.id, {
      trip: { ...trip, roomWhy: verdict.why, roomTests: verdict.tests, shipFits }, choices, answers_words: answersInWords(choices), traits: profile, axes,
      suggested_ships: [...out.picks.map((p) => p.slug), ...(out.worthALook ? [out.worthALook.slug] : [])],
    });
    return res.json({ ...out, picks, worthALook, party: partyOf(trip), noSailings: out.picks.length === 0, room: verdict.room, roomWhy: verdict.toThem });
  } catch (err) {
    logger.error({ err }, "genie/ships failed");
    return res.status(500).json({ error: "I could not match a ship just now. Try again in a minute." });
  }
});

// ── 3. The ship they went with -> her sailings inside their dates ────────────
router.post("/genie/sailings", async (req: Request, res: Response) => {
  try {
    const row = await sessionFor(req, res);
    if (!row) return;
    if (!row.trip) return res.status(400).json({ error: "Answer the trip questions first." });
    const slug = String((req.body as Record<string, unknown>)["ship"] ?? "");
    if (!SLUG_RE.test(slug)) return res.status(400).json({ error: "Pick a ship first." });
    const { data: shipData } = await db().from("cabin_ships").select("slug,ship,line").eq("slug", slug).eq("in_fleet", true).maybeSingle();
    const ship = shipData as { slug: string; ship: string; line: string } | null;
    if (!ship) return res.status(404).json({ error: "I do not know that ship." });

    // The same answer the ship was offered on: the fare service's sailings when it carries her, our table when not.
    const { live, carried } = await liveFor(row.trip, ship.ship);
    const listed = live ? liveSailingsOf(live, ship.ship) : null;
    // Each sailing's price is the room their answers point to, not the interior (Mark, 2026-12-02).
    const sailings: SailingChoice[] = listed ? listed.slice(0, 12).map((x) => ({ ...x, ...shownPrice(x.prices, row.trip!.room, x.fares) }))
      : live?.complete && isCarried(ship.ship, carried) ? []
      : sailingChoices(await plannedRowsFor(ship.ship, row.trip), row.trip);
    await patch(row.id, { ship_slug: ship.slug, ship_name: ship.ship, ship_line: ship.line, sailing: null, fares: null, cabins: null });
    return res.json({ ship: { slug: ship.slug, ship: ship.ship, line: ship.line }, sailings });
  } catch (err) {
    logger.error({ err }, "genie/sailings failed");
    return res.status(500).json({ error: "I could not read the sailing list just now. Try again in a minute." });
  }
});

// ── 4. The sailing they picked -> the fare by room type ──────────────────────
const fareCache = new Map<string, { at: number; out: SailingFares }>();
const FARE_TTL_MS = 6 * 60 * 60 * 1000;

router.post("/genie/price", async (req: Request, res: Response) => {
  try {
    const row = await sessionFor(req, res);
    if (!row) return;
    if (!row.trip || !row.ship_name) return res.status(400).json({ error: "Pick a ship first." });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const start = String(b["start"] ?? "");
    if (!ISO_DAY.test(start) || start < row.trip.earliest || start > row.trip.latest) return res.status(400).json({ error: "Pick one of the sailing dates on the list." });
    const nights = Number.isInteger(b["nights"]) ? (b["nights"] as number) : null;
    const end = typeof b["end"] === "string" && ISO_DAY.test(b["end"]) ? b["end"] : null;
    const ports = Array.isArray(b["ports"]) ? (b["ports"] as unknown[]).filter((p): p is string => typeof p === "string").slice(0, 30).map((p) => p.slice(0, 80)) : [];
    const sailing: SailingChoice = { start, end, nights, ports, from: ports[0] ?? null };

    // No fare is a normal answer (the API does not carry every line): the page then says Mark will price it.
    let fares: SailingFares | null = null;
    let why: "ok" | "not-listed" | "limit" | "unavailable" = "unavailable";
    const codes = await shipCodes();
    const code = shipNameKeys(row.ship_name).map((k) => codes.get(k)).find(Boolean) ?? null;
    if (!code) why = "not-listed";
    else {
      const guests = guestsToAsk(guestsPerRoom(row.trip), code.line);
      const cacheKey = `${code.line}:${code.code}:${start}:${nights ?? "?"}:${guests}`;
      const hit = fareCache.get(cacheKey);
      if (hit && Date.now() - hit.at < FARE_TTL_MS) { fares = hit.out; why = "ok"; }
      else if (row.price_lookups >= PRICE_LOOKUPS_MAX) why = "limit";
      else {
        await patch(row.id, { price_lookups: row.price_lookups + 1 });
        const r = await searchCruiseRows(fareSearchBody({ lineCode: code.line, shipCode: code.code, start, guests }));
        if (r) {
          const out = faresFromRows(r.rows, { shipName: row.ship_name, lineCode: code.line, start, nights, guests });
          if (out.fares.length) {
            fares = out; why = "ok";
            if (fareCache.size > 300) fareCache.clear();
            fareCache.set(cacheKey, { at: Date.now(), out });
          } else why = "not-listed";
        }
      }
    }
    // One guest alone in the room (Mark 2026-12-05): say whether the single supplement is in the figure, and on Norwegian offer the
    // Studio rooms, which are built and priced for one guest. Decided from the trip, so a cached fare serves a couple and a solo alike.
    let solo: SoloFacts | null = null;
    const priced = code ? soloPriced(guestsPerRoom(row.trip), code.line) : null;
    if (priced && code) solo = { priced, studio: code.line === STUDIO_LINE ? await studiosOn(row.ship_slug) : null };
    if (priced === "two-in-a-room" && fares) fares = withSoloPrices(fares);
    await patch(row.id, { sailing, fares, cabins: null });
    return res.json({ sailing, fares, why, solo });
  } catch (err) {
    logger.error({ err }, "genie/price failed");
    return res.status(500).json({ error: "I could not get the fare just now. Try again in a minute." });
  }
});

// ── 5. Hand the file to Mark ─────────────────────────────────────────────────
const ROOM_WORD: Record<string, string> = { inside: "Interior", oceanview: "Ocean view", balcony: "Balcony", suite: "Suite", studio: "Studio" };

/** Why that room, and the four interior tests as they ran, for Mark's file. Nothing on a file from before the tree. */
function roomRows(t: TripFacts): [string, string][] {
  const x = t as TripFacts & { roomWhy?: unknown; roomTests?: unknown };
  const out: [string, string][] = [];
  if (typeof x.roomWhy === "string" && x.roomWhy) out.push(["Why that room", x.roomWhy]);
  for (const test of Array.isArray(x.roomTests) ? (x.roomTests as { name?: unknown; passed?: unknown; detail?: unknown }[]) : []) {
    if (typeof test.name !== "string") continue;
    out.push([`Interior test: ${test.name}`, `${test.passed === true ? "Yes" : "No"}. ${typeof test.detail === "string" ? test.detail : ""}`.trim()]);
  }
  return out;
}

/** The appointment the site put on Mark's calendar for this interview. */
export interface CallEvent { start: string; minutes: number; event_id: string | null; booked_at: string }

/** The call times the page sent ({ iso: "2026-12-08", t: "3:00 PM" }, on Mark's clock), as instants, in the order chosen: at most three,
 *  never one in the past, never one twice. Anything that is not a real day and time is dropped, not guessed at. */
export function callInstants(raw: unknown, now: Date): string[] {
  const out: string[] = [];
  for (const w of Array.isArray(raw) ? raw.slice(0, 3) : []) {
    const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String((w as Record<string, unknown> | null)?.["iso"] ?? ""));
    const t = /^(\d{1,2}):(\d{2}) (AM|PM)$/.exec(String((w as Record<string, unknown> | null)?.["t"] ?? ""));
    if (!d || !t) continue;
    const h12 = Number(t[1]), mi = Number(t[2]);
    if (h12 < 1 || h12 > 12 || mi > 59) continue;
    const y = Number(d[1]), mo = Number(d[2]), day = Number(d[3]);
    const check = new Date(Date.UTC(y, mo - 1, day));
    if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== day) continue;
    const at = zonedTime(y, mo, day, (h12 % 12) + (t[3] === "PM" ? 12 : 0), mi);
    const iso = at.toISOString();
    if (at.getTime() > now.getTime() && !out.includes(iso)) out.push(iso);
  }
  return out;
}

/** The whole file as rows of [label, value], for Mark's email and his dashboard. Plain words throughout. */
export function fileRows(row: Row): [string, string][] {
  const t = row.trip;
  const out: [string, string][] = [
    ["Name", `${row.first_name} ${row.last_name}`], ["Email", row.email], ["Phone", row.phone ?? "not given"],
  ];
  if (row.call_when) out.push(["Best time to call", row.call_when]);
  if (row.call_event) out.push(["On your calendar", `${callWhenText(row.call_event.start, "en")} (phone call, ${row.call_event.minutes} minutes)`]);
  else if (row.call_when && row.status !== "started") out.push(["On your calendar", "Nothing was added. Pick a time with them and add it yourself."]);
  if (t) {
    const kids = t.childAges.length ? `, ${t.childAges.length} ${t.childAges.length === 1 ? "child" : "children"} (ages ${t.childAges.join(", ")})` : "";
    out.push(
      ["Travelers", `${t.adults} ${t.adults === 1 ? "adult" : "adults"}${kids}`],
      ["Rooms", String(t.rooms)],
      ["Can sail", `${t.earliest} to ${t.latest}`],
      ["Trip length", t.nightsMin === t.nightsMax ? `${t.nightsMin} nights` : `${t.nightsMin} to ${t.nightsMax} nights`],
      ["Where", t.destination === "surprise" ? "Open: wherever the ship fits" : t.destination.replace(/_/g, " ")],
      ["Room their answers point to", ROOM_WORD[t.room] ?? t.room],
      ...roomRows(t),
      ["Matters most aboard", t.priority], ["Budget", t.budget],
      ["Seasick", t.seasick ? "Yes" : "No"], ["First cruise", t.firstCruise ? "Yes" : "No"],
      ["Occasion", t.occasion === "none" ? "None given" : t.occasion],
      ["Needs an accessible room or short distances", t.mobility ? "Yes" : "No"],
    );
    if (t.notes) out.push(["Their note", t.notes]);
  }
  if (row.ship_name) out.push(["Ship they chose", `${row.ship_name} (${row.ship_line ?? ""})`]);
  if (row.suggested_ships?.length) out.push(["Ships shown", row.suggested_ships.join(", ")]);
  // What each ship's card told them about why she fits, so Mark can speak to the same reasons on the call.
  const fits = (t as (TripFacts & { shipFits?: unknown }) | null)?.shipFits;
  if (fits && typeof fits === "object") for (const [ship, f] of Object.entries(fits as Record<string, { fits?: unknown; miss?: unknown }>)) {
    const lines = Array.isArray(f?.fits) ? (f.fits as unknown[]).filter((x): x is string => typeof x === "string") : [];
    if (lines.length) out.push([`Why ${ship} (told to them)`, lines.join(" ") + (typeof f.miss === "string" ? ` Not an exact match: ${f.miss}.` : "")]);
  }
  if (row.sailing) {
    out.push(["Sailing", `${row.sailing.start}${row.sailing.nights ? `, ${row.sailing.nights} nights` : ""}`]);
    if (row.sailing.ports.length) out.push(["Ports", row.sailing.ports.join(" · ")]);
  }
  const solo = t && row.fares ? soloPriced(guestsPerRoom(t), row.fares.lineCode) : null;
  if (t && guestsPerRoom(t) === 1) out.push(["Sailing alone", solo === "one-guest" ? "One guest in the room. The fares shown are for one guest alone: the line's single supplement is in them."
    : solo === "two-in-a-room" ? "One guest in the room. The fare service has no one-guest fare for this line, so the fares shown to them were calculated as the whole room for two. Check the line's own single supplement before you quote."
    : "One guest in the room. No fare was shown: price the single supplement."]);
  if (row.fares?.fares.length) for (const f of row.fares.fares) out.push(["Fare shown", fareLine(f, row.fares.guests, solo)]);
  else if (row.sailing) out.push(["Fare shown", "None: no fare came back for this sailing"]);
  if (row.room_asked && ROOM_WORD[row.room_asked]) {
    const f = row.fares?.fares.find((x) => x.type === row.room_asked);
    out.push(["Room type they asked for", row.room_asked === "studio" ? `Studio: built and priced for one guest, no single supplement. ${((s) => typeof s?.price === "number" ? `Shown at $${s.price.toLocaleString("en-US")}: the fare service's one-guest interior fare for this sailing.` : "No price was shown: get it from the line.")(row.fares?.fares.find((x) => x.type === "inside"))}` : `${ROOM_WORD[row.room_asked]}${f?.status === "sold_out" ? " (showed as sold out at the public price: check what you can get)" : f && f.price === null ? " (showed as: This price is currently unavailable. Check what you can get)" : ""}`]);
  }
  if (row.cabins?.length) out.push(["Cabins they picked", row.cabins.join(", ")]);
  if (row.add_ons) out.push(["Price into the quote", row.add_ons.length ? row.add_ons.map((k) => ADD_ON_WORD[k] ?? k).join(", ") : "Nothing extra: just the cruise"]);
  if (row.traits?.target) for (const [k, v] of profileInWords(row.traits)) out.push([`What the answers say: ${k}`, v]);
  for (const a of row.answers_words ?? []) out.push([`Asked: ${a.title ?? a.key}`, a.answer]);
  return out;
}

router.post("/genie/finish", async (req: Request, res: Response) => {
  try {
    const row = await sessionFor(req, res);
    if (!row) return;
    if (!row.trip) return res.status(400).json({ error: "Answer the trip questions first." });
    if (row.status !== "started") return res.json({ ok: true });   // sent already: one file, one email
    const b = (req.body ?? {}) as Record<string, unknown>;
    const cabins = [...new Set((Array.isArray(b["cabins"]) ? b["cabins"] : []).map((c) => String(c).trim()).filter((c) => CABIN_RE.test(c)))].slice(0, 24);
    const callWhen = String(b["callWhen"] ?? "").trim().slice(0, 200) || null;
    const addOns = cleanAddOns(b["addOns"]);
    const roomAsked = typeof b["roomAsked"] === "string" && ROOM_WORD[b["roomAsked"]] ? b["roomAsked"] : null;
    const phone = String(b["phone"] ?? "").trim().slice(0, 30) || row.phone;
    const finishedAt = new Date().toISOString();
    await patch(row.id, { cabins, call_when: callWhen, add_ons: addOns, room_asked: roomAsked, phone, status: "finished", finished_at: finishedAt });
    const name = `${row.first_name} ${row.last_name}`;

    // The call goes on Mark's calendar (Mark 2026-12-04): the first of their chosen times that holds no meeting. A time that is taken is
    // skipped for the next one; when the calendar does not answer, nothing is added and his email says so.
    let callEvent: CallEvent | null = null;
    for (const start of callInstants(b["callTimes"], new Date())) {
      const others = (callWhen ?? "").trim();
      const booked = await opsBook({
        start, minutes: CALL.minutes, title: `Cruise Genie call (phone): ${name}${row.ship_name ? ` (${row.ship_name})` : ""}`,
        description: ["PHONE call: ring the client. They picked this time in the Cruise Genie.", `Client: ${name}`, `Ring: ${phone ?? "no number given"}`, `Email: ${row.email}`,
          row.ship_name ? `Ship: ${row.ship_name}${row.sailing ? `, sailing ${row.sailing.start}` : ""}` : null, others ? `All the times they offered: ${others}` : null].filter(Boolean).join("\n"),
        requestId: `genie-${row.id}-${Math.floor(Date.parse(start) / 60_000)}`,
      });
      if (booked.ok) { callEvent = { start, minutes: CALL.minutes, event_id: booked.eventId, booked_at: new Date().toISOString() }; break; }
      if (booked.reason === "unreachable") { logger.warn({ id: row.id }, "genie: the calendar did not answer; no call was added"); break; }
    }
    if (callEvent) await patch(row.id, { call_event: callEvent });
    const full: Row = { ...row, cabins, call_when: callWhen, call_event: callEvent, add_ons: addOns, room_asked: roomAsked, phone, status: "finished", finished_at: finishedAt };

    // a finished interview is a lead (Mark 2026-12-05): the Leads page lists it and reads this file through it
    void leadFromGenie(full);
    void keepOnTrail([trailEvent({
      email: row.email, name, what: "Finished the Vacation Genie",
      detail: [row.ship_name, row.sailing?.start, cabins.length ? `cabins ${cabins.join(", ")}` : null].filter(Boolean).join(" · ") || null,
      key: `genie-finish:${row.id}`,
    })]);

    const table = fileRows(full).map(([k, v]) =>
      `<tr><td style="padding:6px 12px 6px 0;color:#475569;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:6px 0;color:#07183f;font-weight:600">${esc(v)}</td></tr>`).join("");
    const alertTo = process.env["APPROVAL_EMAIL"];
    if (alertTo) {
      void sendMail({
        to: alertTo, fromName: "Still Afloat Vacation Genie", replyTo: row.email,
        subject: `Vacation Genie: ${name}${row.ship_name ? `, ${row.ship_name}` : ""}${row.sailing ? `, ${row.sailing.start}` : ""}`,
        html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#07183f"><p>${esc(name)} finished the Vacation Genie and is waiting on your call.</p><table style="border-collapse:collapse">${table}</table><p>The full file is on the dashboard under Vacation Genie.</p></div>`,
      });
    }
    void sendMail({
      to: row.email, fromName: "Mark at Still Afloat",
      subject: "I have your trip. Here is what happens next",
      html: `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#07183f;max-width:560px">
<p>Hi ${esc(row.first_name)},</p>
<p>Your answers came through${row.ship_name ? `, along with ${esc(row.ship_name)}${row.sailing ? ` on ${esc(row.sailing.start)}` : ""}` : ""}. I will go through all of it myself and then get in touch to walk it with you.</p>${callEvent ? `
<p>I have us down for a phone call on ${esc(callWhenText(callEvent.start, "en"))}${phone ? `. I will ring you at ${esc(phone)}` : ""}.</p>` : ""}
<p>The fare you saw is the cruise line's advertised price today. Before I give you a final number I check it against the group rates and extras I can get you, so your quote may come back better than what the screen showed.</p>
<p>Nothing is booked and nothing is owed. If you think of something you forgot to tell me, reply to this email.</p>
<p>Mark Millham<br>Still Afloat Cruising</p></div>`,
    });
    logger.info({ id: row.id, ship: row.ship_slug }, "genie: file handed to Mark");
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err }, "genie/finish failed");
    return res.status(500).json({ error: "Your answers did not send. Try the button again, or email mark@stillafloatcruising.com." });
  }
});

/** The Studio rooms on a ship, from our own room data: how many, and on which decks. null when the ship has none. */
async function studiosOn(slug: string | null | undefined): Promise<{ rooms: number; decks: number[] } | null> {
  if (!slug) return null;
  const { data, error } = await db().from("cabins").select("deck").eq("ship_slug", slug).ilike("category", "studio%").limit(400);
  if (error) { logger.warn({ err: error.message, slug }, "genie: studio rooms not read"); return null; }
  const rows = (data ?? []) as Array<{ deck: number | null }>;
  if (!rows.length) return null;
  return { rooms: rows.length, decks: [...new Set(rows.map((r) => r.deck).filter((d): d is number => typeof d === "number"))].sort((a, b) => a - b) };
}

// ── Mark's side ──────────────────────────────────────────────────────────────
router.get("/genie/leads", requireToken, async (_req: Request, res: Response) => {
  try {
    const { data, error } = await db().from("genie_sessions").select("*").order("created_at", { ascending: false }).limit(300);
    if (error) throw new Error(error.message);
    const leads = ((data ?? []) as Row[]).map((r) => ({
      id: r.id, status: r.status, created_at: r.created_at, finished_at: r.finished_at,
      name: `${r.first_name} ${r.last_name}`, email: r.email, phone: r.phone,
      ship: r.ship_name, sailing: r.sailing?.start ?? null, mark_note: r.mark_note, file: fileRows(r),
    }));
    return res.json({ success: true, leads });
  } catch (err) {
    logger.error({ err }, "genie/leads failed");
    return res.status(500).json({ success: false, error: "Could not read the Vacation Genie files" });
  }
});

const MARK_STATUSES = new Set(["finished", "contacted", "quoted", "booked", "closed"]);
router.post("/genie/leads/:id", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? "");
    if (!UUID_RE.test(id)) return res.status(400).json({ success: false, error: "Unknown file" });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    if (typeof b["status"] === "string") {
      if (!MARK_STATUSES.has(b["status"])) return res.status(400).json({ success: false, error: "Unknown status" });
      fields["status"] = b["status"];
    }
    if (typeof b["mark_note"] === "string") fields["mark_note"] = b["mark_note"].slice(0, 2000) || null;
    if (!Object.keys(fields).length) return res.status(400).json({ success: false, error: "Nothing to change" });
    await patch(id, fields);
    if (fields["status"]) await leadFollowsGenie(id, fields["status"]);
    return res.json({ success: true });
  } catch (err) {
    logger.error({ err }, "genie/leads update failed");
    return res.status(500).json({ success: false, error: "Could not save that" });
  }
});

/**
 * Mark deletes a file he is done with (2026-11-25: "i dont want to keep dead files").
 *
 * The file goes; the person's paper trail stays (his ruling of 2026-11-14, confirmed for the Genie on
 * 2026-11-25: "Keep the trail"). A line saying the file was deleted is written to the trail FIRST, and
 * what his mailbox holds for them is pulled onto it, so the trail is whole before the row is gone. If the
 * line cannot be written the file is not deleted: a delete that loses the record is worse than a dead file.
 */
router.delete("/genie/leads/:id", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? "");
    if (!UUID_RE.test(id)) return res.status(400).json({ success: false, error: "Unknown file" });
    const { data, error } = await db().from("genie_sessions").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ success: false, error: "That file is not there any more. Reload the page." });
    const row = data as Row;
    const name = `${row.first_name} ${row.last_name}`.trim();
    const detail = [
      `Started ${String(row.created_at).slice(0, 10)}`,
      `status when deleted: ${row.status}`,
      row.ship_name ? `ship shown: ${row.ship_name}` : null,
      row.sailing?.start ? `sailing ${row.sailing.start}` : null,
    ].filter(Boolean).join(", ");
    const line = trailEvent({ email: row.email, name, what: "Vacation Genie file deleted", detail, key: `genie-deleted:${id}` });
    if (line && (await keepOnTrail([line])) === 0) {
      return res.status(500).json({ success: false, error: "The file was not deleted, because the line for their contact trail could not be written. Try again." });
    }
    // a client Mark deletes must not leave their call on his schedule (his 2026-11-14 rule for group guests, same here); a call already held stays
    if (row.call_event?.event_id && Date.parse(row.call_event.start) > Date.now()) {
      void opsCancel(row.call_event.event_id).then((off) => { if (!off) logger.warn({ id }, "genie: the call could not be taken off the calendar for a deleted file"); });
    }
    void pullMailboxFor(row.email, name || null).catch((e: unknown) =>
      logger.warn({ err: e instanceof Error ? e.message : String(e) }, "paper trail: the mailbox could not be read for a deleted Vacation Genie file"));
    const { error: de } = await db().from("genie_sessions").delete().eq("id", id);
    // the lead this file was (0082) goes with it; the trail line above is the record that stays
    if (!de) await db().from("prospects").delete().eq("source", "genie").eq("source_ref", id);
    if (de) throw new Error(de.message);
    return res.json({ success: true, deleted: { name: name || "This person" } });
  } catch (err) {
    logger.error({ err }, "genie/leads delete failed");
    return res.status(500).json({ success: false, error: "The file was not deleted. Try again." });
  }
});

export default router;
