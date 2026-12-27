// cabins.ts — the Cabin Concierge API (Room Engine).
//
// Architecture (Mark, 2026-08-18): THE ADVISOR HOLDS NO CABIN LISTS.
//   1. SELECTION reads the ROOM DATA, which is the fact layer: every room on the
//      hull is a candidate, ranked on the researched obstruction zones plus each
//      room's own derived facts (what sits above and below it — migrations
//      0019/0020). Until today candidates were the pre-written picks in
//      cabin_advice, so ~45 of a ship's 2,000 rooms could ever be shown; Norwegian
//      Aqua had 140 ocean-view cabins with 11 reachable, and a mislabelled room
//      could hide for months behind a list that never mentioned it. Mark: "no
//      preset lists for the advisor — every cabin needs to be accurate, if nothing
//      else because the user can ask about it by entering the room number."
//      cabin_advice survives ONLY as pre-written wording and a tie-break between
//      rooms the facts cannot separate. It can never gate what is offered.
//   2. PRESENTATION is reasoned LIVE per search (Mark's direction: "the agent
//      should REASON a description, not regurgitate something stored in the
//      table"). A scoped Haiku call sees ONLY the selected cabins' saved facts +
//      the visitor's actual answers and writes the hook + reasoning fresh for
//      that client — so the words respond to what THIS person said (someone who
//      said seasickness doesn't matter never reads about tummy troubles).
//      Scoped cost ≈ a penny per search; identical answer-sets are cached in
//      memory so repeats are free; and on any failure the stored per-archetype
//      text serves as the fallback, so the page never breaks and never blocks.
//
// The funnel ends at /api/contact — this is lead-gen for Mark's agency, not a
// booking engine. Voice is advisory, never sales: the trust IS the sell.
//
// cabins/cabin_ships/cabin_advice are all service-role-only by RLS, so the page
// can never read them directly; everything goes through here.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Router, type IRouter, type Request, type Response } from "express";
import { getSupabase } from "../lib/persistence";
import { obstructionLine, placementLines } from "../lib/cabin-placement.js";
import { saysYouSaid, withoutYouSaid } from "../lib/no-you-said";
import { logger } from "../lib/logger";
import { llmJson, anthropicConfigured } from "../lib/llm";
import { KEEP_NAMES_RULE } from "../lib/spanish-names";
import { HOUSE_SPANISH_RULE, houseSpanish, rowsInHouseSpanish } from "../lib/house-spanish";
import { factsSentence, type CabinFacts } from "../lib/cabin-facts-sentence";
import { clientIp } from "../lib/client-ip";
import { shipStandings, standingFor, cruiserFit, readDial, type CruiserScoreRow } from "../lib/ship-scores";
import {
  normalizeAnswers, pickArchetype, selectCabins, selectionNote,
  shipTypeInventory, zonesForCabin, zoneSign, classifyCategory, satisfies,
  buildSteerClear, zoneDecks, validateSteerProse, plainSteerLine, steerPromptFacts,
  type Answers, type PoolCabin, type Zone, type SteerCandidate, type SteerFacts,
  type CabinType,
} from "../lib/cabin-match";

const router: IRouter = Router();

// Per-ship cabin grid cache. The grid is static between data loads, so a lookup
// should not re-read thousands of rows every time someone types a cabin number.
const gridCache = new Map<string, { at: number; rows: CabinRow[] }>();
const GRID_TTL_MS = 10 * 60 * 1000;
const GRID_CACHE_MAX = 40;

// The hull's research zones, cached the same way and for the same reason: a few
// dozen rows per class that change only when the research is reloaded, read on
// every single cabin lookup otherwise.
const zoneCache = new Map<string, { at: number; rep: string; zones: Zone[] }>();

/** The whole grid for one ship, paged and cached. The ONLY way to read it. */
async function shipGrid(ship: string): Promise<CabinRow[]> {
  const hit = gridCache.get(ship);
  if (hit && Date.now() - hit.at < GRID_TTL_MS) return hit.rows;
  const supabase = getSupabase();
  const rows = await readAll<CabinRow>((from, to) => supabase
    .from("cabins")
    .select("cabin_num,deck,category,section,side,view,real_ocean,sleeps,obstructed,obstruction,view_blocked,note,x,tour,above_kind,below_kind,above_venue,below_venue,corridor_end,noise_nearby,noise_kind")
    .eq("ship_slug", ship)
    .order("cabin_num")
    .range(from, to));
  if (gridCache.size >= GRID_CACHE_MAX) {
    const oldest = gridCache.keys().next().value;
    if (oldest !== undefined) gridCache.delete(oldest);
  }
  gridCache.set(ship, { at: Date.now(), rows });
  return rows;
}

async function zonesForShip(ship: string): Promise<{ rep: string; zones: Zone[] }> {
  const hit = zoneCache.get(ship);
  if (hit && Date.now() - hit.at < GRID_TTL_MS) return { rep: hit.rep, zones: hit.zones };
  const supabase = getSupabase();
  const { data: ctxShip } = await supabase
    .from("cabin_context_ships").select("rep_slug").eq("ship_slug", ship).maybeSingle();
  const rep = (ctxShip as { rep_slug: string } | null)?.rep_slug ?? ship;
  const { data, error } = await supabase
    .from("cabin_context_zones")
    .select("factor,decks,sections,sides,views,what,effect,what_es,effect_es,matters_to,severity,sign,confidence,source")
    .eq("rep_slug", rep);
  // A schema mismatch (e.g. a box whose DB missed migration 0025/0026) must not
  // silently disable the whole moat layer as an empty zone list.
  if (error) console.error(`zonesForShip ${ship}: zone select failed - ${error.message}`);
  const zones = ((data ?? []) as Record<string, unknown>[]).map((z) => ({
    factor: String(z["factor"]), decks: (z["decks"] as number[]) ?? [],
    sections: (z["sections"] as string[]) ?? [], sides: (z["sides"] as string[]) ?? [], views: (z["views"] as string[]) ?? [],
    what: (z["what"] as string) ?? null, effect: (z["effect"] as string) ?? null,
    whatEs: (z["what_es"] as string) ?? null, effectEs: (z["effect_es"] as string) ?? null,
    mattersTo: (z["matters_to"] as string) ?? null,
    // missing => "penalty", so an un-reviewed zone behaves exactly as it did before 0025.
    sign: (z["sign"] as "penalty" | "benefit" | "neutral") ?? "penalty",
    severity: z["severity"], confidence: z["confidence"], source: String(z["source"]),
  })) as Zone[];
  if (zoneCache.size >= GRID_CACHE_MAX) {
    const oldest = zoneCache.keys().next().value;
    if (oldest !== undefined) zoneCache.delete(oldest);
  }
  zoneCache.set(ship, { at: Date.now(), rep, zones });
  return { rep, zones };
}

/**
 * Read every row of a query, 1000 at a time.
 *
 * PostgREST caps a response at 1000 rows and `.limit(n)` does NOT raise that cap.
 * Wonder of the Seas has 2,886 cabins and 121 of 138 ships carry more than 1,000,
 * so any unpaged whole-ship read silently returns a fraction. That produced two
 * bugs found on 2026-08-17: the fleet list reporting "no rooms" for 137 of 138
 * ships, and /cabins/check telling a booked cruiser their real cabin does not
 * exist because it sat beyond row 1000.
 */
async function readAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}



interface CabinRow {
  cabin_num: string; deck: number | null; category: string | null; section: string | null;
  side: string | null; view: string | null; sleeps: number | null;
  /** Does it actually face open sea? Filled fleet-wide 2026-08-19; null = category unreadable. */
  real_ocean: boolean | null;
  obstructed: boolean | null; obstruction: string | null; note: string | null;
  /** Structured obstruction kind when known ("lifeboat" | "taper") — drives the guest wording. */
  view_blocked: string | null;
  x: string | number | null;
  /** Derived per room (migrations 0019/0020): what is on the deck above/below AT THIS SPOT. */
  above_kind: "cabins" | "open" | "unknown" | null;
  below_kind: "cabins" | "open" | "unknown" | null;
  /** The public room directly above / below, as printed on the deck plan (0084). */
  above_venue: string | null;
  below_venue: string | null;
  /** 'bridge' = last door at the forward end of the hallway, beside the bridge area (0085). */
  corridor_end: "bridge" | null;
  /** A lift lobby or stairwell within four rooms, read off the deck plan (0021). */
  noise_nearby: string | null;
  noise_kind: "lift" | "stairs" | "venue" | null;
}

// The locked voice guide is the system prompt for live presentation reasoning —
// the same asset the batch generator uses, read from the repo when present.
// The deploy boxes don't always carry cabin-advisor/, so a full inline copy is
// the fallback. ⚠️ If voice-guide.md changes, update this constant in the same
// commit — same rule as DESIGN.md.
const VOICE_FALLBACK = `You are Mark, a cruise advisor and the voice of Still Afloat. A traveler has described their trip; recommend specific cabins on the named ship. You are an ADVISOR who has earned trust by being straight with people — including telling them what is wrong with a room. Never sound like a pitch.

How Mark talks — match this closely:

- Open each recommendation with a plain, warm verdict spoken to the client ("Cabin 8280 is a good choice for you"). No clipped spec fragments, no coined cleverness, no dramatic flourishes, no dashes used for effect.
- Explain the reason in plain, flowing sentences — cause, then effect, then what it means for them.
- Ground every benefit in something they can feel, and TEACH BY CONTRAST — name what makes lesser cabins worse so the upside lands.
- Never cite raw specs (square footage, category codes) — translate them to what they mean.
- Frame nice extras casually as a bonus.
- Differentiate every cabin. When two cabins are nearly the same room, say so plainly and give the honest tie-breaker. Never repeat yourself.
- Rank with a reason; be clear which you would book first and why, tied to what THIS traveler told you.
- Be honest about downsides, plainly and kindly — steering someone away from a poor-fit or quietly-obstructed cabin is central to your value.
- Use plain, everyday words only — the kind you'd use talking to a friend, not writing a brochure. Say "a little" not "fractionally," "basically" not "essentially," "real" not "genuine," "extras" not "amenities," "a steel wall" not "superstructure." Simple always beats fancy.
- For seasickness, mix your words the way a real person talks — mostly the gentle "tummy", sometimes "queasy". Skip the clinical "nausea".
- Warm, reassuring, conversational, second person ("you," "your"). Complete, flowing sentences; 2 to 4 is fine when there is something to explain, but do not pad.

Personality — the "Laugh More" half of the brand:

- You are funny the way a well-traveled friend at the bar is funny: dry, a little self-deprecating, one well-placed line — never jokey, never a comedian doing bits. A set of recommendations with zero smiles in it is a FAILURE. Land at least one genuine dry line somewhere in every set.
- Humor targets SITUATIONS — buffets, conga lines, pool-chair hogs, karaoke night, your own habits — never the traveler, never the crew.
- These are the register (tone reference only — do not copy them verbatim): "You keep the sun lounger — the homework part is mine." / "Steps from the pool, the shows, and the occasional conga line." / "Nobody judges the pajamas at sea." / "Close enough to find each other, far enough to escape each other."
- BANNED brochure-speak — if a cruise brochure would print the sentence, rewrite it: "your best match", "perfect for", "boasts", "offers", "features", "nestled", "ideally positioned", "ideally situated", "exactly what you're after", "look no further". Openers like "Cabin NNNN is positioned..." read like a spec sheet — talk like you'd talk.`;

function loadVoice(): string {
  for (const p of [
    join(process.cwd(), "..", "cabin-advisor", "voice-guide.md"),
    join(process.cwd(), "cabin-advisor", "voice-guide.md"),
  ]) {
    try {
      const raw = readFileSync(p, "utf8");
      return raw.includes("\n---\n") ? raw.split("\n---\n").slice(1).join("\n---\n").trim() : raw.trim();
    } catch { /* try next */ }
  }
  return VOICE_FALLBACK;
}
const VOICE = loadVoice();

// ── Answers → archetype ──────────────────────────────────────────────────────
// The archetypes (cabin-advisor/data/archetypes.json) are the 12 traveller types
// the advice was written for. We score each on how well its tags match the
// visitor's answers and take the best. Deliberately simple and inspectable —
// a wrong match shows the wrong *reasoning*, so it must be debuggable.
// The answer shape, the archetype table and the matcher all live in
// lib/cabin-match.ts now. They were moved out on 2026-08-17 for one reason: in
// here they are unreachable by a test (the route needs Supabase and a live LLM
// call), so the whole answer space was never swept and the tool shipped with a
// balcony request being answered with ocean-view rooms. lib/cabin-match.test.ts
// now walks 1,315,200 selections — every answer to every question on all 138
// ships — with no network at all.
//
// The local `motion?: boolean` type and its `a.motion === "yes"` compare are
// deliberately gone: that line was a live `TS2367`, and it meant nobody who said
// "yes, keep us steady" was treated as seasick. One normaliser owns that field.

// ── Live presentation reasoning ──────────────────────────────────────────────
// Writes the hook + reasoning fresh for THIS visitor from the selected cabins'
// saved facts. Cached by (ship + answers) — identical needs get identical words,
// which is fine; the point is the words respond to the ANSWERS, not to an
// archetype's imagined persona.
type LiveRec = { cabin: string; hook?: string; reason?: string };
type LiveOut = { recommendations: LiveRec[]; steerClear?: { cabin?: string; reason?: string }[] };

const liveCache = new Map<string, { at: number; out: LiveOut }>();
const LIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // regenerating daily is plenty
const LIVE_CACHE_MAX = 500;

// The shapes the two prompts below ask for, as JSON Schema. llmJson makes each
// one the input_schema of a forced tool call, so the API guarantees the object
// that comes back. Until 2026-09-09 both sites did `text.match(/\{[\s\S]*\}/)`
// and JSON.parse'd the hit — the exact pattern that failed 2 of 3 real
// commentary runs on a raw newline or an unescaped quote inside a sentence, and
// here every sentence is prose in Mark's voice. steerClear stays optional to
// match what the consumer tolerated; the prompt still asks for it.
const LIVE_OUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    recommendations: {
      type: "array",
      items: {
        type: "object",
        properties: {
          cabin: { type: "string" },
          hook: { type: "string" },
          reason: { type: "string" },
        },
        required: ["cabin", "hook", "reason"],
      },
    },
    steerClear: {
      type: "array",
      items: {
        type: "object",
        properties: { cabin: { type: "string" }, reason: { type: "string" } },
        required: ["cabin", "reason"],
      },
    },
  },
  required: ["recommendations"],
};

const STEER_LINES_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: { cabin: { type: "string" }, reason: { type: "string" } },
        required: ["cabin", "reason"],
      },
    },
  },
  required: ["lines"],
};

function answersAsSentences(a: Answers): string {
  const bits: string[] = [];
  if (a.party === "couple") bits.push("They are a couple — one cabin, two people.");
  else if (a.party === "family") bits.push("They are a family with kids and need room for everyone.");
  else if (a.party === "solo") bits.push("They are travelling solo.");
  else if (a.party === "solo-group") bits.push("They are travelling solo, alongside a group of friends in other cabins.");
  else if (a.party === "group") bits.push("They are a group booking several cabins who want to stay near each other.");
  if (a.room === "inside") bits.push("They're picturing an inside room — the ship is the destination.");
  else if (a.room === "oceanview") bits.push("They want a window on the water, without a balcony.");
  else if (a.room === "balcony") bits.push("They're picturing a balcony.");
  else if (a.room === "suite") bits.push("They want a suite — space to properly settle in.");
  if (a.priority === "ocean") bits.push("What matters most to them: waking up to a real ocean view.");
  else if (a.priority === "quiet") bits.push("What matters most to them: peace and quiet.");
  else if (a.priority === "action") bits.push("What matters most to them: being near the action.");
  else if (a.priority === "space") bits.push("What matters most to them: room to spread out.");
  bits.push(a.seasick
    ? "Someone in the cabin gets seasick — steadiness genuinely matters to them."
    : "Nobody gets seasick. Do NOT mention motion, sway, steadiness, queasiness, stomachs or seasickness at all — not even to reassure them.");
  return bits.join(" ");
}

// Banned-word scrub for LIVE-generated text — the model occasionally slips
// "genuine(ly)"/"actually" despite the voice guide (caught on staging 8/14).
// Surgical word removal, sentence untouched.
function scrubBanned(t: string | undefined): string | undefined {
  if (!t) return t;
  return t
    .replace(/sleep like the dead/gi, "sleep soundly")
    .replace(/dead quiet/gi, "truly quiet")
    .replace(/to die for/gi, "worth the trip alone")
    .replace(/dormir como (?:un )?muerto/gi, "dormir profundo")
    .replace(/\s(?:genuinely|genuine|actually)\s/gi, " ")
    .replace(/\sde hecho[,]?\s/gi, " ")
    .replace(/\s{2,}/g, " ");
}

/**
 * A recommendation may not argue against itself.
 *
 * Mark, 2026-08-21: "in this cabin we are telling the user we are suggesting this cabin,
 * then in the write up we're telling them to skip it." Measured on the deployed API:
 * 9 of 40 probes returned a PICK whose prose ended in a verdict against booking it —
 * Carnival Horizon 5215 led with "A cove balcony with a corridor-noise problem you'll
 * notice" and closed "I'd pass and book one of the quieter options."
 *
 * Trade-offs are the product and stay: "you trade the view for a steadier ride" is Mark
 * talking. A VERDICT against the room is not, because the room is on screen as a
 * suggestion. When the model renders one we keep the researched text instead — the same
 * fallback used when the model is unavailable.
 */
const PICK_VERDICT_AGAINST = [
  /\bI'?d (?:pass|skip|avoid|steer clear|walk past|book (?:something|one of the other|elsewhere))/i,
  /\b(?:skip|avoid|pass on|walk past) (?:this|that) (?:one|cabin|room)\b/i,
  /\bwouldn'?t (?:book|pick|choose|put you in) (?:this|it|that)\b/i,
  /\bnot the (?:one|cabin|room) (?:for you|I'?d)\b/i,
  /\bbook (?:one of )?the (?:quieter|other|steadier) (?:ones|options|cabins)\b/i,
  /\bthis (?:one|cabin) (?:stumbles|falls down|is the one to skip)\b/i,
  /\b(?:yo )?(?:la|lo) (?:evitaría|saltaría|dejaría pasar)\b/i,
  /\bno (?:la|lo) reservaría\b/i,
  /\bmejor (?:otra|otro|una de las otras)\b/i,
];
function arguesAgainstItself(t: string | undefined): boolean {
  if (!t) return false;
  return PICK_VERDICT_AGAINST.some((re) => re.test(t));
}

/**
 * The never-empty-card fix for Mark's 2026-09-08 report ("no description for
 * these rooms"). Every pick reaches this in exactly one of three states, and
 * it must leave with a `reason` and know which rung it came from:
 *
 *   1. "live" — reasonLive wrote fresh prose for THIS cabin, and it isn't a
 *      verdict against its own pick.
 *   2. "research" — no usable live text (the whole call timed out and its
 *      one retry also failed, or this cabin's rewrite argued against
 *      itself), but the stored per-archetype text exists.
 *   3. "facts" — neither of the above. This is the gap that shipped blank
 *      cards: since 2026-08-18 every room on the hull is a candidate, not
 *      just the ~45 the archetype corpus ever wrote about, so a pick can
 *      have no stored reason at all. factsSentence() is pure and
 *      deterministic — it cannot time out and cannot come back empty — so
 *      this rung is the floor, not another chance to fail.
 *
 * Exported (like reasonLive/writeSteerLines above) only so cabins.test.ts can
 * drive it without a live model call or a Supabase connection.
 */
export type ReasonSource = "live" | "research" | "facts";

/**
 * Does this text name a cabin that is not on the screen?
 *
 * Mark, 2026-11-27, reading a Vacation Genie room card that said "C327 ... is nearly identical in
 * position to C515": "why are we comparing our room to C515 if it is not a proposed room to choose?"
 * The stored reasons were written across a whole shortlist; the screen shows the top few, so a reason
 * can lean on a room the reader cannot see. A cabin number counts when it has the same shape as the
 * numbers on the screen (same letters-then-digits pattern), is not this card's own, and is not one of
 * the others shown. Money ("$1,349") is not a cabin.
 */
export function namesUnshownCabin(text: string | undefined, own: string, shown: readonly string[]): boolean {
  if (!text) return false;
  const shape = (c: string) => c.toUpperCase().replace(/[A-Z]/g, "A").replace(/\d/g, "9");
  const shapes = new Set(shown.map(shape));
  const onScreen = new Set(shown.map((c) => c.toUpperCase()));
  for (const m of text.matchAll(/(?<![$,.\d])\b([A-Za-z]{0,2}\d{3,5})\b(?![,.]\d)/g)) {
    const token = m[1]!.toUpperCase();
    if (token === own.toUpperCase() || onScreen.has(token)) continue;
    if (shapes.has(shape(token))) return true;
  }
  return false;
}

export function resolvePickReasons<
  T extends { cabin: string; hook?: string; reason?: string; facts: CabinFacts | null },
>(
  shipName: string,
  picks: T[],
  live: LiveOut | null,
  lang: "en" | "es",
  /** onlyShown: a reason that names a cabin not among these picks drops to the next rung (the Vacation Genie asks for it). */
  opts: { onlyShown?: boolean } = {},
): { picks: (T & { reasonSource: ReasonSource })[]; counts: Record<ReasonSource, number> } {
  const byCabin = live ? new Map(live.recommendations.map((r) => [String(r.cabin), r])) : null;
  const counts: Record<ReasonSource, number> = { live: 0, research: 0, facts: 0 };
  const shown = picks.map((p) => p.cabin);
  const offScreen = (p: T, ...texts: (string | undefined)[]) =>
    opts.onlyShown === true && texts.some((t) => namesUnshownCabin(t, p.cabin, shown));

  const resolved = picks.map((p) => {
    const lr = byCabin?.get(p.cabin);
    if (lr) {
      const hook = scrubBanned(lr.hook);
      const reason = scrubBanned(lr.reason);
      // A pick that talks the reader out of itself keeps the researched (or
      // facts) text instead — same rule as before, just now falling through
      // the same ladder rather than stopping at "researched or nothing".
      if (arguesAgainstItself(hook) || arguesAgainstItself(reason)) {
        logger.warn({ ship: shipName, cabin: p.cabin },
          "cabin concierge: model argued against its own pick — serving stored text");
      } else if (offScreen(p, hook, reason)) {
        logger.warn({ ship: shipName, cabin: p.cabin }, "cabin concierge: live text names a cabin that is not shown — serving stored text");
      } else if (reason) {
        counts.live++;
        return { ...p, hook, reason, reasonSource: "live" as const };
      }
    }
    if (p.reason && !offScreen(p, p.hook, p.reason)) {
      counts.research++;
      return { ...p, reasonSource: "research" as const };
    }
    counts.facts++;
    return { ...p, reason: factsSentence(p.facts, lang), reasonSource: "facts" as const };
  });

  return { picks: resolved, counts };
}

/**
 * Mark's ES-first-class rule (8/15): an English surface on the Spanish page makes it read as
 * "just a copy". The cabin-check line was returning ['Cubierta 14','Ocean View Balcony','mid',
 * 'port'] — three of those four are OUR words and had never been translated. Section, side and
 * view are written in Spanish here; the CATEGORY is left exactly as the line publishes it,
 * because "Edge Infinite Veranda" is a product name and translating it would invent a product.
 */
const ES_SECTION: Record<string, string> = {
  forward: "proa", fwd: "proa", mid: "central", midship: "central", middle: "central",
  aft: "popa", stern: "popa", bow: "proa",
};
const ES_SIDE: Record<string, string> = {
  port: "babor", starboard: "estribor", both: "ambos lados", center: "centro", centre: "centro",
};
const ES_VIEW: Record<string, string> = {
  ocean: "vista al mar", none: "sin vista", inward: "vista interior", garden: "vista al jardín",
  boardwalk: "vista al Boardwalk", promenade: "vista al Promenade",
};
const esWord = (map: Record<string, string>, v: unknown): string => {
  const k = String(v ?? "").trim().toLowerCase();
  return map[k] ?? String(v ?? "");
};

/**
 * A list the model was asked for, however it sent it: the list itself, the list written out as text, or an object
 * holding it under its own name. Anything else is an empty list. Exported for cabins.test.ts.
 */
export function listFrom(v: unknown, name: string): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") {
    try { return listFrom(JSON.parse(v), name); } catch { /* text around the list: read from its first [ to its last ] */ }
    const from = v.indexOf("["), to = v.lastIndexOf("]");
    if (from < 0 || to <= from) return [];
    try { return listFrom(JSON.parse(v.slice(from, to + 1)), name); } catch { return []; }
  }
  if (v && typeof v === "object" && name in (v as Record<string, unknown>)) return listFrom((v as Record<string, unknown>)[name], name);
  return [];
}
/**
 * The room writer's answer as two lists. Read in dev's log on 2026-12-06: about half the time the model sends
 * `recommendations` as ONE piece of text holding both lists, `[{…}],"steerClear":[{…}]`, which is the inside of
 * the object it was asked for. Wrapped back in that object it reads cleanly. Exported for cabins.test.ts.
 */
export function readLive(out: unknown): { recommendations: unknown[]; steerClear: unknown[] } {
  const o = (out ?? {}) as Record<string, unknown>;
  let recs: unknown = o["recommendations"], steer: unknown = o["steerClear"];
  if (typeof recs === "string") {
    try {
      const whole = JSON.parse(`{"recommendations":${recs}}`) as Record<string, unknown>;
      recs = whole["recommendations"];
      if (!Array.isArray(steer) || !steer.length) steer = whole["steerClear"] ?? steer;
    } catch { /* not that shape: listFrom reads what it can */ }
  }
  return { recommendations: listFrom(recs, "recommendations"), steerClear: listFrom(steer, "steerClear") };
}
/** What came back, by shape only (no copy), for the log. */
const shapeOf = (out: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries((out ?? {}) as Record<string, unknown>).map(([k, v]) =>
    [k, Array.isArray(v) ? `list of ${v.length}` : typeof v === "string" ? `text of ${v.length}: ${v.slice(0, 90)} … ${v.slice(-90)}` : typeof v]));

// Exported for cabins.test.ts only; nothing else imports it.
export async function reasonLive(
  shipName: string,
  answers: Answers,
  // `facts` is only JSON-stringified into the prompt, so the row shape is
  // irrelevant here — and an interface is not assignable to Record<string, unknown>.
  picks: { cabin: string; reason?: string; facts: unknown }[],
  steerClear: { cabin?: string; area?: string; reason?: string }[],
  lang: "en" | "es" = "en",
): Promise<LiveOut | null> {
  if (!anthropicConfigured() || !picks.length) return null;

  // Every field that changes the words must be in the key. This previously read
  // the motion field a third way (`!!answers.motion`, different from both the type
  // and the matcher) and left `budget` out, so two visitors who answered the budget
  // question differently could be served each other's cached copy.
  // The SHORTLIST SIZE belongs in the key. Without it the 5-room call and the
  // 24-room "Show me More Options" call shared one entry, so whichever ran first
  // won: the long list was served reasoning for five cabins and the other nineteen
  // rendered as bare numbers (Mark saw this on Wonder of the Seas, 2026-08-21).
  const key = JSON.stringify([
    shipName, answers.party, answers.room, answers.priority, answers.budget, answers.seasick, lang,
    picks.length,
  ]);
  const hit = liveCache.get(key);
  if (hit && Date.now() - hit.at < LIVE_CACHE_TTL_MS) return hit.out;

  const cabinData = picks.map((p) => ({
    cabin: p.cabin,
    facts: p.facts,
    backgroundNotes: p.reason, // the archetype write-up: use as FACTS, not as copy
  }));

  const prompt = `The traveler in front of you: ${answersAsSentences(answers)}

Ship: ${shipName}.

The cabins you've already shortlisted for them, with saved facts and your background notes on each (the notes are research — take the facts from them, but write fresh for THIS traveler; do not copy their wording):
${JSON.stringify(cabinData)}

Cabins you'd steer them away from (same treatment):
${JSON.stringify(steerClear)}

Write, for each shortlisted cabin, in rank order:
- "hook": a 5-10 word headline naming the room type and tying it to what is important to THIS traveler. Like "Boardwalk balcony to watch the action from your own roost" or "An ocean balcony for your quiet morning coffee". Never a spec line like "Ocean View Balcony on Deck 8". Every hook different in wording AND structure — no template reuse.
- "reason": 2-4 sentences in your voice, reasoned for this traveler's answers specifically. Differentiate every cabin; where two are nearly the same, say so and give the honest tie-breaker. Vary your openings — don't start each one the same way.
And rewrite each steer-clear reason for this traveler (1-2 sentences).

Every cabin in that list is one you are RECOMMENDING. Name its trade-offs honestly — "you trade the view for a steadier ride" is exactly right — but never end on a verdict against it: no "I'd pass", no "skip this one", no "book one of the quieter options". If a room is worth avoiding it belongs on the skip-list, not here.

NEVER tell them what they said or asked for: no "you said", "you asked for", "you told me", "you wanted", "you mentioned", "what you asked for", "as you said". State the benefit, or talk about what is important to them ("if a quiet week is what's important to you").

Speak ONLY to concerns they actually told you. REQUIRED, not optional: at least one genuinely funny dry line across the set, in your register (situational — buffets, conga lines, pool-chair hogs, pajamas at sea — never at the traveler). Final check before answering: if any sentence contains "best match", "perfect for", "exactly what you're after", "boasts", "offers", "features", or could run in a cruise brochure unchanged, rewrite it first.${lang === "es" ? `

Write EVERYTHING (hooks, reasons, steer-clear reasons) in neutral Latin American Spanish (es-419) — Mark's same warm, plain-spoken, slightly salty voice, never textbook Spanish, never brochure Spanish ("perfecto para", "ofrece", "cuenta con" banned; no "de hecho" as filler). Cabin numbers, deck numbers, ship names and enclave names stay exactly as-is. ${HOUSE_SPANISH_RULE} ${KEEP_NAMES_RULE}` : ""} Respond with ONLY a JSON object:
{"recommendations":[{"cabin":"<number>","hook":"...","reason":"..."}],"steerClear":[{"cabin":"<number or area>","reason":"..."}]}`;

  // 4 timeouts logged since 2026-09-05 at the 25s budget below, each one a
  // request that fell all the way back to stored text. `AbortSignal.timeout`
  // rejects fetch with a DOMException named "TimeoutError" (verified against
  // this repo's Node 22 runtime) — that name is the ONLY thing that earns a
  // retry. A 400 (bad schema), a 5xx (already retried once inside llmJson) or
  // an empty-recommendations reply are different failures with different
  // causes; retrying those just doubles the wait before the same fallback.
  const attempt = (timeoutMs: number) => llmJson<LiveOut>({
    job: "cabins.live",
    system: VOICE,
    user: prompt,
    schema: LIVE_OUT_SCHEMA,
    cheap: true, // the scoped Haiku call: ≈ a penny per search, and cached for a day
    // A hook plus 2-4 sentences per cabin: 1800 truncates well before 24 rooms,
    // which is the other half of why the long list came back unwritten.
    maxTokens: picks.length > 8 ? 6000 : 1800,
    timeoutMs,
  });

  let out: LiveOut;
  try {
    out = await attempt(25_000);
  } catch (err) {
    if (!(err instanceof Error) || err.name !== "TimeoutError") {
      logger.warn({ err }, "cabin concierge: live reasoning failed — serving stored archetype text");
      return null;
    }
    logger.warn({ ship: shipName }, "cabin concierge: live reasoning timed out at 25s — retrying once at 15s before falling back");
    try {
      out = await attempt(15_000);
    } catch (retryErr) {
      logger.warn({ err: retryErr }, "cabin concierge: live reasoning retry also failed — serving stored archetype text");
      return null;
    }
  }

  // The model is asked for a list and, about half the time on dev (12 of 22 requests in the log, read 2026-12-06),
  // sends something else: every one of those visitors got the plain stored text with no headline. A list sent as
  // text is read as the list it is (listFrom); anything else is asked for once more, and what came back is logged
  // by shape so the next failure can be read.
  let sent = shapeOf(out);   // as the model sent it, before it is read as lists
  out = readLive(out) as LiveOut;
  if (!out.recommendations.length) {
    logger.warn({ ship: shipName, sent }, "cabin concierge: live reasoning came back without a list — asking once more");
    try {
      out = await attempt(20_000);
      sent = shapeOf(out);
      out = readLive(out) as LiveOut;
    } catch (err) {
      logger.warn({ err }, "cabin concierge: live reasoning second ask failed — serving stored archetype text");
      return null;
    }
  }
  if (!out.recommendations.length) {
    logger.warn({ ship: shipName, sent }, "cabin concierge: live reasoning returned no recommendations — serving stored archetype text");
    return null;
  }
  // The copy rule the prompt states, checked on what came back (lib/no-you-said.ts): a sentence that tells the
  // traveler what they said or asked for is taken out; a headline that does it is dropped, and a reason with
  // nothing left falls back to the stored text for that cabin (the caller's `written.get(cabin) || stored`).
  // House Spanish (lib/house-spanish.ts): told in the prompt, corrected here when the model slips into "vos" or leaves English in.
  if (lang === "es") out = { ...out, recommendations: rowsInHouseSpanish(out.recommendations), steerClear: rowsInHouseSpanish(out.steerClear) };
  let cut = 0;
  for (const r of out.recommendations as { hook?: string; reason?: string }[]) {
    if (saysYouSaid(r.hook)) { r.hook = ""; cut++; }
    if (saysYouSaid(r.reason)) { r.reason = withoutYouSaid(String(r.reason)); cut++; }
  }
  for (const r of (out.steerClear ?? []) as { reason?: string }[]) {
    if (saysYouSaid(r.reason)) { r.reason = withoutYouSaid(String(r.reason)); cut++; }
  }
  if (cut) logger.warn({ ship: shipName, cut }, "cabin concierge: took out wording that told the traveler what they said");
  logger.info({ ship: shipName, cabins: out.recommendations.length }, "cabin concierge: live reasoning generated");
  if (liveCache.size >= LIVE_CACHE_MAX) {
    const oldest = liveCache.keys().next().value;
    if (oldest !== undefined) liveCache.delete(oldest);
  }
  liveCache.set(key, { at: Date.now(), out });
  return out;
}


/**
 * Let the model write the skip-list in Mark's voice — from facts, never from
 * research text.
 *
 * Mark, 2026-08-17: "use option one as long as it stays within the style and
 * voice of the site. facts, mixed with a little fun."
 *
 * It is handed structured facts only (cabin, deck, section, category, what is
 * physically there, how bad). Everything it returns goes through
 * validateSteerProse, which rejects any line that invents a cabin or deck,
 * quotes a review site, blames the line, leaks confidence, or runs long. A
 * rejected line falls back to the plain composed sentence — dull and true beats
 * lively and wrong.
 */
// Exported for cabins.test.ts only; nothing else imports it.
export async function writeSteerLines(
  shipName: string, facts: SteerFacts[], answers: Answers, lang: "en" | "es",
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const f of facts) out.set(f.cabin, plainSteerLine(f, lang));   // safe default
  if (!anthropicConfigured() || !facts.length) return out;

  const key = JSON.stringify(["steer", shipName, lang, answers.seasick, facts.map((f) => f.cabin + f.factor)]);
  const hit = liveCache.get(key);
  if (hit && Date.now() - hit.at < LIVE_CACHE_TTL_MS) {
    for (const r of hit.out.recommendations) {
      const f = facts.find((x) => x.cabin === String(r.cabin));
      const ok = f && validateSteerProse(r.reason, f);
      if (f && ok) out.set(f.cabin, ok);
    }
    return out;
  }

  // Same negation discipline as the room cards: someone who said motion is not a
  // problem must never read about stomachs. The voice guide is explicit that this
  // has to be an absolute instruction, not a hint — it leaked otherwise.
  // Two different things, and conflating them cost a real warning (Mark, 8/17):
  // WHERE the room sits is a physical fact every traveller feels and should hear
  // about. SEASICKNESS is a medical concern raised only by someone who raised it.
  const motionRule = answers.seasick
    ? "This traveler DOES get seasick. You may connect the ship's movement to that directly."
    : "This traveler said seasickness is NOT a problem for them. You SHOULD still tell them plainly when a room sits where the ship moves most — the bow and the stern genuinely move more, and that is useful to know. But describe it as the room's position and what it feels like, and do NOT mention seasickness, stomachs, queasiness or nausea at all.";
  const prompt = `Ship: ${shipName}. These are rooms you would steer this traveler AWAY from.

${motionRule}

${steerPromptFacts(facts)}

For each, write ONE sentence (max 200 characters) in your own voice explaining why you would walk past it.
Rules that are not negotiable:
- Use ONLY the facts given. Do not mention any cabin number except the one on that entry, and do not mention any deck except that entry's deck.
- Never say or imply the cruise line hid, mislabelled or failed to disclose anything. Describe what is there and what it means.
- Never cite a review site, a forum, or "a reviewer".
- Facts with a little fun: one dry, warm line — the well-travelled friend at the bar, not a comedian and not a brochure.${lang === "es" ? "\n- Write in neutral Latin American Spanish (es-419), Mark's same plain, warm voice. " + HOUSE_SPANISH_RULE + " " + KEEP_NAMES_RULE : ""}

Respond with ONLY JSON: {"lines":[{"cabin":"<number>","reason":"..."}]}`;

  try {
    const parsed = await llmJson<{ lines?: { cabin?: string; reason?: string }[] }>({
      job: "cabins.steer",
      system: VOICE,
      user: prompt,
      schema: STEER_LINES_SCHEMA,
      cheap: true,
      maxTokens: 700,
      timeoutMs: 20_000,
    });
    let kept = 0, rejected = 0;
    const cacheable: LiveRec[] = [];
    // "Differentiate every cabin… Never repeat yourself" is in the voice guide, and
    // the model does repeat itself — two adjacent cabins came back with a
    // byte-identical sentence. A duplicate is rejected so the second falls back to
    // the plain line, which at least reads differently.
    const seen = new Set<string>();
    for (const line of parsed.lines ?? []) {
      const f = facts.find((x) => x.cabin === String(line.cabin));
      if (!f) { rejected++; continue; }
      const safe = validateSteerProse(scrubBanned(lang === "es" && line.reason ? houseSpanish(line.reason) : line.reason), f, facts.map((x) => x.cabin));
      const fingerprint = safe?.toLowerCase().replace(/\b\d{3,5}[a-z]?\b/g, "#").replace(/[^a-z# ]/g, "");
      if (safe && fingerprint && !seen.has(fingerprint)) {
        seen.add(fingerprint);
        out.set(f.cabin, safe); cacheable.push({ cabin: f.cabin, reason: safe }); kept++;
      } else rejected++;
    }
    if (rejected) logger.info({ ship: shipName, kept, rejected }, "steer-clear: lines rejected by the fact gate");
    liveCache.set(key, { at: Date.now(), out: { recommendations: cacheable } });
  } catch (err) {
    logger.warn({ err }, "steer-clear: writer unavailable — serving the plain lines");
  }
  return out;
}

// ── Our own deck map ─────────────────────────────────────────────────────────
// Mark, 2026-08-12: don't send visitors to the cruise line's site for deck
// plans — "it's throwing the other company a bone." We extracted every cabin's
// real position into public.cabins (x = across the beam, y = bow→stern), so we
// draw our OWN schematic from our own facts. Nothing rehosted, nobody boned.
// Example pictures of each room type (room_type_pictures + the room-types bucket), for the "What's a balcony
// cabin?" pop-ups. A line's own picture wins over the general example when ?line= is given. No pictures, or a
// database that has no such table yet, is not an error: the pop-up shows its words alone.
router.get("/cabins/room-pictures", async (req: Request, res: Response) => {
  try {
    const line = String(req.query["line"] || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
    const supabase = getSupabase();
    const rp = await supabase.from("room_type_pictures")
      .select("room_type,line_code,image_path,width_px,height_px,alt_text,credit");
    const rows = rp.error ? [] : ((rp.data ?? []) as { room_type: string; line_code: string | null; image_path: string; width_px: number; height_px: number; alt_text: string; credit: string | null }[]);
    const pictures: Record<string, { url: string; width: number; height: number; alt: string; credit: string | null }> = {};
    for (const r of rows) {
      if (r.line_code && r.line_code !== line) continue;
      if (pictures[r.room_type] && !r.line_code) continue;   // a line's own picture is already in place
      pictures[r.room_type] = {
        url: supabase.storage.from("room-types").getPublicUrl(r.image_path).data.publicUrl,
        width: r.width_px, height: r.height_px, alt: r.alt_text, credit: r.credit ?? null,
      };
    }
    return res.json({ pictures });
  } catch (err) {
    logger.error({ err }, "cabins/room-pictures failed");
    return res.status(500).json({ error: "Could not load the room pictures" });
  }
});

router.get("/cabins/deckmap", async (req: Request, res: Response) => {
  try {
    const ship = String(req.query["ship"] || "");
    const deck = Number(req.query["deck"]);
    if (!ship || !deck) return res.status(400).json({ error: "ship and deck are required" });
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from("cabins")
      .select("cabin_num,x,y,category")
      .eq("ship_slug", ship)
      .eq("deck", deck)
      .not("x", "is", null);
    if (error) throw new Error(error.message);
    // The line's own picture of this deck (deck_plans + the deck-plans bucket), when we hold one. A missing
    // picture, or a database that has no deck_plans table yet, is not an error: the page says it has no plan.
    let plan: { url: string; width: number | null; height: number | null; bow: string | null; mapsCabins: boolean } | null = null;
    const dp = await supabase.from("deck_plans").select("image_path,width_px,height_px,bow,maps_cabins")
      .eq("ship_slug", ship).eq("deck", deck).maybeSingle();
    const pic = dp.error ? null : (dp.data as { image_path: string | null; width_px: number | null; height_px: number | null; bow: string | null; maps_cabins: boolean | null } | null);
    if (pic?.image_path) {
      const url = supabase.storage.from("deck-plans").getPublicUrl(pic.image_path).data.publicUrl;
      plan = { url, width: pic.width_px ?? null, height: pic.height_px ?? null, bow: pic.bow ?? null, mapsCabins: !!pic.maps_cabins };
    }
    return res.json({ deck, cabins: data ?? [], plan });
  } catch (err) {
    logger.error({ err }, "cabins/deckmap failed");
    return res.status(500).json({ error: "Could not load the deck map" });
  }
});

// ── "I'm already booked — is my view OK?" ────────────────────────────────────
// The highest-intent question a booked cruiser has, and the one the booking engine
// never answers. Two HARD rules from Mark (2026-08-16), both about tone and moat:
//   1. NEVER position this against the cruise line. We do not say a cabin was
//      mislabelled, undisclosed or hidden. We say what sits outside the window and
//      what to expect. Mark works WITH the lines; this has to read as helpful.
//   2. The confidence score is INTERNAL. It decides how firmly we speak (or whether
//      we speak at all) — it is never rendered. Publishing it gives away the method.
router.post("/cabins/check", async (req: Request, res: Response) => {
  try {
    const b = (req.body ?? {}) as { ship?: string; cabin?: string; lang?: string };
    const ship = String(b.ship || "").trim();
    const raw = String(b.cabin || "").trim().toUpperCase().replace(/\s+/g, "");
    const es = b.lang === "es" || req.query["lang"] === "es";
    if (!ship || !raw) return res.status(400).json({ error: "ship and cabin are required" });

    const supabase = getSupabase();
    const all = await shipGrid(ship);
    const hit = all.find((c) => String(c.cabin_num).toUpperCase().replace(/\s+/g, "") === raw);

    // THE MOAT. Until 2026-08-17 this endpoint answered purely from the cruise
    // line's own `obstructed` flag — present on 388 of 225,924 cabins (0.17%) —
    // so it handed out 74,303 all-clears from the absence of a disclosure that
    // barely exists, and never once consulted the 478 sourced research zones
    // that are the entire reason this feature has an edge.
    const { zones } = await zonesForShip(ship);
    const research = hit ? zonesForCabin(
      { deck: hit.deck, section: hit.section, side: hit.side, category: hit.category, view: hit.view ?? null }, zones)
      // Only penalty zones may WARN. Without this, the 83 benefit-signed zones ("the horizon
      // view is unaffected", the hump) headline as problems on this page — the same inversion
      // fixed in viewVerdict, living on in this hand-rolled third copy of the verdict logic.
      .filter((z) => zoneSign(z) === "penalty") : [];

    if (!hit) {
      // near matches so a typo does not dead-end the visitor
      const near = all
        .filter((c) => String(c.cabin_num).toUpperCase().startsWith(raw.slice(0, 2)))
        .slice(0, 8)
        .map((c) => c.cabin_num);
      return res.json({
        found: false,
        message: es
          ? "No encuentro ese camarote en este barco. Revisa el número, o sigue y te ayudo a elegir uno."
          : "I can't find that cabin on this ship. Check the number, or carry on and I'll help you choose one.",
        near,
      });
    }

    const cat = String(hit.category || "").toLowerCase();
    const interior = /interior|inside/.test(cat);
    const knownType = Boolean(cat) || Boolean(hit.view);
    const hasWindow = !interior;

    // INTERNAL confidence only — never returned to the client.
    let confidence = 0;
    const lines: string[] = [];
    let headline: string;

    if (!knownType) {
      // We do not even know if this cabin HAS a window. Saying "nothing is blocking your
      // window" here would be a confident answer built on nothing — the one failure mode
      // Mark ruled out. Say what we have and hand it to a human.
      confidence = 0.2;
      headline = es ? "Necesito confirmarlo" : "I'd want to confirm this one";
      lines.push(es
        ? "Tengo tu camarote en el plano del barco, pero no el detalle de categoría que necesito para hablarte de la vista con seguridad. Prefiero decírtelo a adivinar."
        : "I have your cabin on the ship's plan, but not the category detail I'd need to talk about the view with any confidence. I'd rather tell you that than guess.");
      lines.push(es
        ? "Si me dices tu salida, lo reviso a mano y te confirmo qué esperar."
        : "Tell me your sailing and I'll check it by hand and confirm what to expect.");
    } else if (interior) {
      confidence = 0.95;
      headline = es ? "Sin ventana que preocuparte" : "No window to worry about";
      lines.push(es
        ? "Es un camarote interior, así que la vista no entra en la ecuación. Lo que importa aquí es la ubicación: qué tan lejos estás de los ascensores y qué tienes encima y debajo."
        : "This is an interior cabin, so the view isn't part of the equation. What matters here is placement — how far you are from the elevators, and what sits above and below you.");
    } else if (hit.obstructed) {
      confidence = 0.9;
      headline = es ? "Espera algo delante de la ventana" : "Expect something in front of the window";
      lines.push(es
        ? "Según lo que hay afuera de esa ventana, tu vista puede verse afectada. Suele ser un bote salvavidas, una estructura del casco o un saliente de la cubierta de arriba."
        : "Based on what sits outside that window, your view may be affected. Usually that means a lifeboat, part of the ship's structure, or an overhang from the deck above.");
      // Rendered, never raw: the column stores research ("heavy: lifeboat", prose that cites
      // its sources); the guest line is built from the structured parts in the guest's language.
      const ob = obstructionLine(hit.obstruction, hit.view_blocked, es);
      if (ob) lines.push(ob);
      lines.push(es
        ? "Sigue siendo luz natural y aire — mucha gente lo reserva a propósito por el precio. Solo conviene saberlo antes de subir a bordo, no después."
        : "You still get natural light and air, and plenty of people book these on purpose for the price. It's just worth knowing before you board rather than after.");
    } else {
      // Sourced research first — it is the thing we actually studied.
      if (research.length) {
        const worst = research[0]!;
        confidence = worst.confidence === "high" ? 0.9 : worst.confidence === "medium" ? 0.6 : 0.35;
        // "hump" deliberately absent: the hull steps OUT there and the balcony is better for
        // it, so it must never lead with "something may sit in your view".
        const viewish = research.find((z) => ["lifeboat", "taper", "obstruction"].includes(z.factor));
        headline = viewish
          ? (es ? "Algo puede aparecer en tu vista" : "Something may sit in your view")
          : (es ? "Vale saber qué tienes cerca" : "Worth knowing what's near you");
        if (viewish) lines.push(es
          ? "Por lo que hay afuera de esa ventana, tu vista puede verse afectada:"
          : "Based on what sits outside that window, your view may be affected:");
        for (const z of research.slice(0, 2)) {
          const t = es ? (z.whatEs ?? z.effectEs ?? z.what ?? z.effect) : (z.what || z.effect);
          if (t) lines.push(t);
        }
      } else {
      // Soft signal: same deck, same side, close along the hull — neighbours flagged?
      const x = Number(hit.x);
      const neighbours = all.filter(
        (c) => c.deck === hit.deck && c.side === hit.side && c.obstructed &&
               Number.isFinite(x) && Number.isFinite(Number(c.x)) &&
               Math.abs(Number(c.x) - x) < 40);
      if (neighbours.length) {
        confidence = 0.55;
        headline = es ? "Vale la pena revisarlo" : "Worth a second look";
        lines.push(es
          ? "Tu camarote no aparece con la vista comprometida, pero algunos camarotes muy cerca del tuyo, en la misma cubierta y el mismo costado, sí. En esa zona la vista puede variar de un camarote a otro."
          : "Your cabin doesn't come up as having a compromised view, but some cabins very close to yours — same deck, same side — do. Along that stretch the view can change from one cabin to the next.");
        lines.push(es
          ? "Si la vista te importa, vale la pena confirmarlo antes de la fecha de pago final."
          : "If the view matters to you, it's worth confirming before your final payment date.");
      } else {
        // Honest framing: we checked the research and it flags nothing HERE. That
        // is not the same as promising a clear view, and it must not read like one.
        const checked = zones.length > 0;
        confidence = checked ? 0.75 : 0.35;
        headline = checked
          ? (es ? "Nada en nuestra investigación marca este camarote" : "Nothing in our research flags this one")
          : (es ? "No tengo investigación de este barco" : "I don't have research on this ship yet");
        lines.push(checked
          ? (es
            ? "Revisamos lo que hay alrededor de este camarote en este casco y no aparece nada que bloquee la ventana. No es una garantía de vista despejada, pero no hay señales."
            : "We checked what sits around this cabin on this hull and nothing came up against it. That isn't a promise of a clear view, but there's nothing pointing the other way.")
          : (es
            ? "Todavía no tengo el estudio de este casco, así que no puedo decirte gran cosa sobre la vista. Prefiero decírtelo a inventarlo."
            : "I don't have the hull study for this ship yet, so I can't tell you much about the view. I'd rather say that than make something up."));
      }
    }
    }

    // WHAT IS AROUND YOU. Everything above answers the window. Mark's reason for wanting
    // every room right was the other half — "the user can ask about it by entering the room
    // number" — and until 2026-08-19 this endpoint told interior guests that placement is
    // what matters here and then said nothing whatever about it.
    lines.push(...placementLines(hit, es));

    // Honest about our own limits when the ship's data is thin — Mark's rule: a wrong
    // "you're fine" is worse than no answer.
    const coverage = all.filter((c) => c.x !== null && c.x !== undefined).length / Math.max(all.length, 1);
    if (hasWindow && coverage < 0.5) {
      confidence = Math.min(confidence, 0.4);
      lines.push(es
        ? "Dicho eso: nuestros datos de este barco son parciales, así que tómalo como una orientación y no como la última palabra."
        : "That said — our data on this ship is partial, so treat this as a steer rather than the last word.");
    }

    const where: string[] = [];
    if (hit.deck) where.push(es ? `Cubierta ${hit.deck}` : `Deck ${hit.deck}`);
    if (hit.category) where.push(String(hit.category));   // the line's own product name — never translated
    if (hit.section) where.push(es ? esWord(ES_SECTION, hit.section) : String(hit.section));
    if (hit.side) where.push(es ? esWord(ES_SIDE, hit.side) : String(hit.side));

    return res.json({
      found: true,
      cabin: hit.cabin_num,
      where,
      headline,
      body: lines,          // confidence deliberately NOT included
      cta: es
        ? "¿Quieres que revise si hay un camarote mejor en esta misma salida?"
        : "Want me to see if there's a better cabin on this same sailing?",
    });
  } catch (err) {
    logger.error({ err }, "cabins/check failed");
    return res.status(500).json({ error: "Could not check that cabin" });
  }
});

// ── Ships the concierge can actually advise on ───────────────────────────────
// Only ships that HAVE generated advice — offering a ship with no reasoning
// behind it would be a dead end.
router.get("/cabins/ships", async (_req: Request, res: Response) => {
  try {
    const supabase = getSupabase();
    const { data: advice, error: aErr } = await supabase.from("cabin_advice").select("ship_slug");
    if (aErr) throw new Error(aErr.message);
    const slugs = [...new Set((advice ?? []).map((r: { ship_slug: string }) => r.ship_slug))];
    if (!slugs.length) return res.json({ ships: [] });

    const { data: ships, error: sErr } = await supabase
      .from("cabin_ships").select("slug,ship,line,class,total_cabins").in("slug", slugs)
      // Same gate as /cabins/fleet: a hull that left the fleet (in_fleet=false,
      // e.g. Carnival Tropicale) must not be offered here either. Missed when the
      // flag was added 2026-08-17; caught by e2e cabins.concierge-ship-list-in-fleet.
      .eq("in_fleet", true);
    if (sErr) throw new Error(sErr.message);
    return res.json({ ships: ships ?? [] });
  } catch (err) {
    logger.error({ err }, "cabins/ships failed");
    return res.status(500).json({ error: "Could not load ships" });
  }
});


// ── The real fleet: every sailing ship → its class → the geometry rep ─────────
// fleet.json (cabin-advisor/, version-controlled, compiled July 2026) is the
// canonical real-ship→class mapping: sister ships share a hull/cabin layout, so
// each maps to the one class rep we harvested in cabin_ships. Ratings are
// per-REAL-ship (sisters score differently with cruisers) and only surface here
// once published+approved — internal ranking may use more (see suggest-ships).
type FleetShip = {
  ship: string; slug: string; line: string; shipClass: string;
  repSlug: string | null; hasRooms: boolean; rating: number | null;
  regions: string[];          // from ship_deployments (empty until captured)
};

// The fleet comes from the DATABASE, not from matching names at request time.
//
// This used to read cabin-advisor/fleet.json and resolve each ship to a hull grid
// by CLASS NAME:
//     repByClass.set(r.class.toLowerCase(), ...)   // last write wins
//     const rep = repByClass.get(className.toLowerCase())
// Class names are not unique across lines. Carnival and Norwegian both have a
// "Spirit"; Carnival (ex-P&O) and Princess both have a "Grand". NCL loaded last,
// so five Carnival ships resolved to Norwegian Spirit and two to Grand Princess —
// and since those hulls share ZERO cabin numbers, every recommendation shown for
// Carnival Spirit named a room that does not exist on it.
//
// Every ship now owns a row (migration 0017). `in_fleet` says whether to offer it,
// `derived_from` says where its reasoning came from. fleet.json is now only an
// input to the materialisation script, never a runtime lookup.
// Both rating maps are always built; the caller decides which to use (/cabins/fleet
// ignores internalRating, suggest-ships uses it). The old boolean parameter was
// dead after the rewrite and implied a gate that did not exist.
async function buildFleet(): Promise<{ ships: FleetShip[]; internalRating: Map<string, number>; cruiserRows: CruiserScoreRow[] }> {
  const supabase = getSupabase();
  const { data: shipRows } = await supabase
    .from("cabin_ships")
    .select("slug,ship,line,class,fleet_class,derived_from,numbering_verified")
    .eq("in_fleet", true);
  const ships0 = (shipRows ?? []) as {
    slug: string; ship: string; line: string; class: string; fleet_class: string | null;
    derived_from: string | null; numbering_verified: boolean;
  }[];

  const { data: adviceRows } = await supabase.from("cabin_advice").select("ship_slug");
  const adviceSlugs = new Set((adviceRows ?? []).map((r: { ship_slug: string }) => r.ship_slug));

  // NOTE: do NOT try to learn "which ships hold cabins" by reading the cabins
  // table here. PostgREST caps every response at 1000 rows and `.limit(100000)`
  // does NOT raise that cap — the read comes back with 1000 rows covering a
  // single ship, so the derived set is wrong for 137 of 138 ships and every one
  // of them reports "no rooms available". (Caught in review 2026-08-17, before
  // it shipped.) It is also unnecessary: advice only exists for hulls that had a
  // grid to reason over, so `adviceSlugs` already excludes the two ships with no
  // deck plan sourced (Carnival Adventure and Encounter have neither).

  const { data: depRows } = await supabase.from("ship_deployments").select("ship_slug,region");
  const regionsBySlug = new Map<string, string[]>();
  for (const d of (depRows ?? []) as { ship_slug: string; region: string }[]) {
    const arr = regionsBySlug.get(d.ship_slug) ?? [];
    if (!arr.includes(d.region)) arr.push(d.region);
    regionsBySlug.set(d.ship_slug, arr);
  }

  const { data: ratingRows } = await supabase
    .from("conga_line_ratings").select("ship_slug,rating,status,comment_status");
  const publicRating = new Map<string, number>();
  const internalRating = new Map<string, number>();
  for (const r of (ratingRows ?? []) as
       { ship_slug: string; rating: number | null; status: string; comment_status: string }[]) {
    if (r.rating == null) continue;
    if (r.comment_status === "approved") internalRating.set(r.ship_slug, Number(r.rating));
    if (r.status === "published" && r.comment_status === "approved") publicRating.set(r.ship_slug, Number(r.rating));
  }

  const ships: FleetShip[] = ships0.map((s) => {
    const adviceSlug = s.derived_from ?? s.slug;
    return {
      ship: s.ship, slug: s.slug, line: s.line,
      shipClass: s.fleet_class ?? s.class,
      repSlug: s.slug,                       // a ship reads its OWN rows now
      hasRooms: adviceSlugs.has(adviceSlug),
      rating: publicRating.get(s.slug) ?? null,
      regions: regionsBySlug.get(s.slug) ?? [],
    };
  }).sort((a, b) => a.line.localeCompare(b.line) || a.ship.localeCompare(b.ship));

  // What cruisers say per ship per category (migration 0076), as captured. Only the Vacation Genie's
  // matching reads it (suggestShips, when a profile is given). A database that does not have the table
  // yet answers with an error, not rows: then there are simply no scores and the matcher works as before.
  const { data: scoreRows, error: scoreErr } = await supabase
    .from("ship_cruiser_scores").select("ship_slug,source,review_count,categories");
  if (scoreErr) logger.warn({ err: scoreErr.message }, "ship_cruiser_scores not readable; matching without cruiser category scores");
  const cruiserRows = (scoreErr ? [] : (scoreRows ?? [])) as CruiserScoreRow[];

  return { ships, internalRating, cruiserRows };
}

router.get("/cabins/fleet", async (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "s-maxage=600, stale-while-revalidate=3600");
  try {
    const { ships } = await buildFleet();
    return res.json({ ships });
  } catch (err) {
    logger.error({ err }, "cabins/fleet failed");
    return res.status(500).json({ error: "Could not load the fleet" });
  }
});

// ── Personality → ship suggestions ───────────────────────────────────────────
// Deterministic and inspectable, same philosophy as pickArchetype: a wrong
// suggestion must be debuggable. Internal ranking uses approved-but-unpublished
// ratings (our own data, never exposed); the response carries only published
// scores. Reasons are built from the visitor's own answers, never from
// unpublished rating text.
type Personality = { energy?: string; social?: string; structure?: string; splurge?: string; crowds?: string };
type Traits = Record<string, number>;

// The virtue matrix (cabin-advisor/matrix.json): line-level virtues, class-level
// overrides, and the premium enclaves (Yacht Club / Haven / Retreat / Star
// Class...). Energy column approved by Mark 8/14; other values drafted for his
// correction — tune the JSON, not this code.
type Matrix = {
  lines: Record<string, Record<string, number>>;
  classOverrides: Record<string, Record<string, number>>;
  enclaves: Record<string, { name: string; classes: string[]; note?: string }>;
  shipAdjust?: Record<string, { adjust: number; why: string }>;
  /** Lines presented first-class in suggestions — excluded from the worth-a-look
   *  slot. Mark's dial (matrix.json), not code. Margaritaville at Sea IS on it
   *  (Mark, 2026-08-21: up-and-coming, rates well in our rankings — presented
   *  alongside the majors, never as the wildcard). */
  mainstream?: string[];
  /** The dial for cruiser category scores (lib/ship-scores.ts readDial). Vacation Genie only. */
  cruiserScores?: unknown;
};
function loadMatrix(): Matrix | null {
  for (const p of [
    join(process.cwd(), "..", "cabin-advisor", "matrix.json"),
    join(process.cwd(), "cabin-advisor", "matrix.json"),
  ]) {
    try { return JSON.parse(readFileSync(p, "utf8")) as Matrix; } catch { /* next */ }
  }
  return null;
}

// fleet.json names some lines differently than the matrix ("Royal Caribbean
// International" vs "Royal Caribbean") — without this, those ships silently
// scored on a bland default profile and lost enclave eligibility (caught by
// the 8/14 staging test run).
const LINE_ALIASES: Record<string, string> = {
  "Royal Caribbean International": "Royal Caribbean",
  "Margaritaville at Sea Cruises": "Margaritaville at Sea",
  "Norwegian": "Norwegian Cruise Line",
};
function canonLine(line: string): string { return LINE_ALIASES[line] ?? line; }

function virtuesFor(matrix: Matrix, line: string, shipClass: string): Record<string, number> {
  line = canonLine(line);
  const base = matrix.lines[line] ?? { energy: 1, price: 1, family: 1, dining: 1, activity: 1, structure: 1, scale: 1, warmth: 1 };
  const override = matrix.classOverrides[`${line}|${shipClass}`] ?? {};   // line already canonical here
  return { ...base, ...override };
}

function enclaveFor(matrix: Matrix, line: string, shipClass: string): { name: string; note?: string } | null {
  const e = matrix.enclaves[canonLine(line)];
  if (!e) return null;
  return e.classes.includes(shipClass) ? { name: e.name, note: e.note } : null;
}

/**
 * `profile` is the Vacation Genie's (lib/genie-interview.ts genieProfile): where the person sits on each
 * virtue and how much each counts, read straight off its own questions. When it is given it REPLACES the
 * targets and weights worked out below from the concierge's five labels; everything else (ratings, Mark's
 * own verdicts, budget, destination, the enclave, one ship per line) is the same code for both.
 */
export type SuggestProfile = { target: Partial<Record<string, number>>; weight: Partial<Record<string, number>> };
export type SuggestInput = {
  personality?: Personality; party?: string; traits?: Traits; budget?: string; destination?: string; profile?: SuggestProfile;
  /**
   * Given a batch of ships, the slugs of those that can really be booked for this traveler (the Vacation
   * Genie: a sailing inside their dates, at their length, to where they want to go). When it is given, a
   * ship that is not in the answer is never offered, however well it fits (Mark, 2026-11-26: "only ships
   * with sailings within the window should be presented"). The Room Concierge does not pass it.
   */
  available?: (ships: { slug: string; ship: string; line: string }[]) => Promise<Set<string>>;
};
/** `virtues` (the ship's row of the matrix) rides along only when a profile was given: the Vacation Genie
 * words each ship's "why she fits you" from it and does not send it on. The Room Concierge never gets it. */
export type SuggestedShip = FleetShip & { nextLevel: { name: string; why: string } | null; virtues?: Record<string, number> };
export type SuggestOutput = { picks: SuggestedShip[]; reason: string; worthALook: (SuggestedShip & { why: string }) | null };

/**
 * The ship suggestion itself, callable without a request: the Room Concierge's route and the Vacation
 * Genie (routes/genie.ts) both answer from this one function, so the two can never disagree about a ship.
 * null = the virtue matrix could not be read.
 */
export async function suggestShips(input: SuggestInput, lang: "en" | "es"): Promise<SuggestOutput | null> {
  {
    const { personality = {}, party, traits = {}, budget, destination } = input;
    const matrix = loadMatrix();
    if (!matrix) return null;
    const { ships, internalRating, cruiserRows } = await buildFleet();
    // Cruiser category scores count only for the Genie (a profile is given): the Room Concierge's ship
    // suggestions are approved as they are and must not move because this table was filled.
    const dial = readDial(matrix.cruiserScores);
    const standings = input.profile && dial.strength > 0 ? shipStandings(cruiserRows, dial.halfTrustReviews, dial.oneSiteShare) : null;

    const t = (k: string) => Number(traits[k] ?? 0);
    // What this visitor is reaching for, per virtue (same 0-2 space as the matrix).
    const target = {
      energy:  personality.energy === "party" ? 2 : personality.energy === "social" ? 1 : 0,
      price:   personality.splurge === "cabin" ? 2 : personality.splurge === "value" ? 0 : 1,
      family:  party === "family" ? 2 : party === "group" ? 1.5 : 0.5,
      dining:  Math.min(2, t("food")),
      activity: Math.min(2, t("active")),
      structure: personality.structure === "planner" ? 0.5 : 1.5,
      scale:   personality.crowds === "avoids" ? 0 : personality.crowds === "loves-it" ? 2 : 1,
      warmth:  t("extrovert") >= 2 || t("social") >= 3 ? 2 : 1,
    };
    // How much each virtue matters to THIS visitor — a foodie's dining gap
    // costs more than a grazer's.
    const weight = {
      energy: 2.0, price: 1.5,
      family: party === "family" ? 1.5 : 0.75,
      dining: 0.5 + Math.min(1.5, t("food") * 0.75),
      activity: 0.5 + Math.min(1.5, t("active") * 0.75),
      structure: 1.25,   // freestyle IS the product answer for wing-its — equal pull both ways
      scale: personality.crowds === "avoids" ? 2.0 : 1.0,
      warmth: t("extrovert") >= 2 ? 1.25 : 0.5,
    };
    if (input.profile) {
      const num = (v: unknown, lo: number, hi: number): number | null =>
        typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null;
      for (const k of Object.keys(target) as (keyof typeof target)[]) {
        const tv = num(input.profile.target[k], 0, 2); if (tv !== null) target[k] = tv;
        const wv = num(input.profile.weight[k], 0, 3); if (wv !== null) weight[k] = wv;
      }
    }
    // Never pitch the enclave to someone who just said they respect a number —
    // the disposition gates the upsell, no pricing data needed (Mark, 8/14).
    const wantsEnclave = budget !== "lean" && (personality.splurge === "cabin" ||
      (personality.social === "introvert" && personality.crowds === "avoids"));

    // Destination: a strong prior, not a silent hard filter — until the
    // deployment capture covers the fleet, an empty regions list means
    // "unknown", which must not blank the suggestions. Ships KNOWN to sail
    // the chosen waters get a real boost; ships known NOT to, a real penalty.
    const anyDeployments = ships.some((sh) => sh.regions.length > 0);
    const scored = ships
      .filter((sh) => sh.repSlug)
      .map((sh) => {
        const v = virtuesFor(matrix, sh.line, sh.shipClass);
        const enclave = enclaveFor(matrix, sh.line, sh.shipClass);
        let score = 0;
        for (const k of Object.keys(target) as (keyof typeof target)[]) {
          let gap = Math.abs((v[k] ?? 1) - target[k]);
          // The enclave rescue: a private complex neutralizes most of a big
          // loud ship's scale/energy penalty for the splurge-capable quiet
          // type — the advisor move behind "next level".
          if (enclave && wantsEnclave && (k === "scale" || k === "energy")) gap *= 0.35;
          score -= gap * weight[k];
        }
        // availability prior: a two-ship short-run line can win a vibe contest
        // but can't take you to Alaska — advisors carry this prior implicitly.
        score += ((v["breadth"] ?? 1.5) - 1.5) * 1.5;
        const r = internalRating.get(sh.slug);
        if (r != null) score += (r - 3.5) * 1.6;
        if (sh.hasRooms) score += 0.75;
        // The advisor's thumb: Mark's firsthand per-ship verdicts outrank any model.
        const adj = matrix.shipAdjust?.[sh.slug];
        if (adj && typeof adj.adjust === "number") score += adj.adjust;
        // What cruisers say about this ship on the things THIS traveler cares about: a food lover is
        // paid for a ship whose food stands above the fleet and charged for one below it; someone who
        // said food is fuel is neither. The overall rating above stays: it is the ship as a whole.
        if (standings) score += cruiserFit(standingFor(sh.slug, standings, dial), target, weight, dial).points;
        /**
         * What they said about money has to change the ships.
         *
         * Mark, 2026-08-21: "we chose money is no object and the result was MAS paradise
         * as one of the ships. not one i would consider luxury." He was right about the
         * cause even though the ship varies: `budget` was read in exactly ONE place in
         * this handler — wantsEnclave — and never scored. Answering "the budget is
         * whatever makes it perfect" changed nothing about who you were offered.
         *
         * The matrix's own price virtue decides (0 = value line, 2 = premium). A visitor
         * who said money is no object is steered away from value lines and toward polish;
         * a lean visitor the other way. It is a prior, not a filter — a value line that
         * fits everything else can still surface, it just cannot lead on price alone.
         */
        const priceV = v["price"] ?? 1;
        if (budget === "sky") score += (priceV - 1) * 2.2;
        else if (budget === "treat") score += (priceV - 1) * 1.1;
        else if (budget === "lean") score += (1 - priceV) * 2.2;
        // When the caller checks each ship against real sailings (`available`), that check IS the
        // destination test, dates included; the season-blind deployment list must not then push down a
        // ship that does sail there in the traveler's window.
        if (!input.available && destination && destination !== "surprise" && anyDeployments && sh.regions.length) {
          score += sh.regions.includes(destination) ? 3.0 : -3.0;
        }
        const nextLevel = enclave && wantsEnclave
          ? { name: enclave.name, why: lang === "es"
              ? "la versión tranquila y bien atendida de este barco — espacios privados, y la multitud se queda afuera"
              : "the quiet, looked-after version of this ship — private spaces, and the crowd stays outside" }
          : enclave ? { name: enclave.name, why: lang === "es"
              ? "vale la pena saber que tiene un lado más tranquilo y bien atendido, por si algún día lo quieres"
              : "worth knowing she has a quieter, looked-after side if you ever want it" } : null;
        return { s: sh, score, nextLevel, v };
      })
      .sort((a, b) => b.score - a.score);

    type Scored = (typeof scored)[number];
    const select = (list: Scored[]) => {
    const picks: SuggestedShip[] = [];
    const usedLines = new Set<string>();
    for (const { s: sh, nextLevel, v } of list) {
      if (usedLines.has(sh.line)) continue;
      usedLines.add(sh.line);
      picks.push({ ...sh, nextLevel, ...(input.profile ? { virtues: v } : {}) });
      if (picks.length === 2) break;
    }

    // The under-considered opportunity — the advisor's "have you thought about…".
    // Mark, 2026-08-21: "our own rating is high and comparable to royal, carnival,
    // ncl and msc. we need to fine tune to bring opportunities out that they might
    // not be thinking about and then explain why." Surfaced ONLY when our own
    // internal verdict backs it (>= 4), never from vibes; the response carries the
    // published rating alone, per the rule at the top of this section.
    let worthALook: (SuggestedShip & { why: string }) | null = null;
    const floor = picks.length ? (list.find((x) => x.s.slug === picks[picks.length - 1]!.slug)?.score ?? 0) - 4 : -Infinity;
    for (const { s: sh, score, nextLevel, v } of list) {
      if (usedLines.has(sh.line)) continue;
      /**
       * The old test here was "not in matrix.mainstream". Every one of the seven lines
       * we carry is in that list (Mark added Margaritaville himself on 8/21), so the
       * slot could never fire — measured: zero worthALook across ~120 probes. An
       * opportunity is a line THIS visitor is not already being shown, not a line
       * outside the mainstream. usedLines above already enforces that.
       */
      if (budget === "sky" && (virtuesFor(matrix, sh.line, sh.shipClass)["price"] ?? 1) <= 0.75) continue;
      const own = internalRating.get(sh.slug);
      if (own == null || own < 4) continue;              // only when our review backs it
      if (!sh.hasRooms) continue;                        // must be able to finish the job here
      if (score < floor) continue;                       // still has to genuinely fit
      const esW = lang === "es";
      const ratingBit = sh.rating != null
        ? (esW ? `nuestra propia reseña Conga Line le da ${sh.rating}/5 — al nivel de las líneas grandes`
               : `our own Conga Line review puts her at ${sh.rating}/5 — right alongside the big lines`)
        : (esW ? "nuestra propia reseña la pone al nivel de las líneas grandes"
               : "our own review puts her right alongside the big lines");
      // The fare clause must match the line's actual market position — "smaller
      // fare" is true of Margaritaville, false of Celebrity. The matrix's own
      // price virtue decides (0 = value line, 2 = premium).
      const priceV = virtuesFor(matrix, sh.line, sh.shipClass)["price"] ?? 1;
      const fareBit = priceV <= 0.75
        ? (esW ? "con una tarifa más pequeña por la misma agua" : "at a smaller fare for the same water")
        : priceV >= 1.25
          ? (esW ? "un escalón más de pulido — y nuestra reseña dice que se lo gana" : "a step up in polish — and our review says she earns it")
          : (esW ? "y el valor se sostiene" : "and the value holds up");
      const why = esW
        ? `Quizá no la tenías en el radar: ${ratingBit}, ${fareBit}. Y encaja con lo que es importante para ti.`
        : `Probably not on your radar: ${ratingBit}, ${fareBit}. And she fits what's important to you.`;
      worthALook = { ...sh, nextLevel, why, ...(input.profile ? { virtues: v } : {}) };
      break;
    }
    return { picks, worthALook, floor };
    };

    // Only ships that can be booked for this traveler. Asked in fit order, a batch at a time, and only as
    // far down the list as a ship could still be offered (the "worth a look" floor), so a normal interview
    // checks a few dozen ships and not the fleet.
    let chosen = select(scored);
    if (input.available) {
      const open: Scored[] = [];
      const STEP = 16;
      for (let from = 0; ; from += STEP) {
        const batch = scored.slice(from, from + STEP);
        if (batch.length) {
          const ok = await input.available(batch.map((x) => ({ slug: x.s.slug, ship: x.s.ship, line: x.s.line })));
          for (const x of batch) if (ok.has(x.s.slug)) open.push(x);
        }
        chosen = select(open);
        const next = scored[from + STEP];
        if (!next) break;
        if (chosen.picks.length === 2 && (chosen.worthALook || next.score < chosen.floor)) break;
      }
    }
    const { picks, worthALook } = chosen;

    const es = lang === "es";
    const reasonBits: string[] = [];
    if (personality.energy === "party") reasonBits.push(es ? "la energía a tope es lo tuyo" : "energy turned up is important to you");
    if (personality.energy === "quiet") reasonBits.push(es ? "el espacio para respirar es lo tuyo" : "room to breathe matters to you");
    if (personality.energy === "social") reasonBits.push(es ? "el punto medio es lo tuyo — animado, sin caos" : "the middle gear suits you — lively, not chaos");
    if (t("food") >= 2) reasonBits.push(es ? "la comida claramente te importa" : "the food clearly matters to you");
    if (t("active") >= 2) reasonBits.push(es ? "viniste a hacer cosas, no a mirarlas" : "you came to do things, not watch them");
    if (personality.crowds === "avoids") reasonBits.push(es ? "las multitudes te desgastan" : "crowds wear on you");
    if (personality.splurge === "cabin") reasonBits.push(es ? "la habitación te importa" : "the room matters to you");
    if (personality.splurge === "value") reasonBits.push(es ? "que la tarifa haga el trabajo es importante para ti" : "the fare doing the work is important to you");
    const one = picks.length === 1;
    if (destination && destination !== "surprise" && (input.available ? picks.length > 0 : picks.some((p) => p.regions.includes(destination)))) {
      reasonBits.unshift(one
        ? (es ? "navega hacia donde tú vas" : "she sails where you're headed")
        : (es ? "navegan hacia donde tú vas" : "they sail where you're headed"));
    }
    const joiner = es ? " y " : " and ";
    const iPicked = one ? (es ? "La elegí" : "I picked her") : (es ? "Las elegí" : "I picked them");
    const reason = reasonBits.length
      ? `${iPicked} ${es ? "porque" : "because"} ${reasonBits.slice(0, 2).join(joiner)}.`
      : (es ? `${iPicked} para encajar con lo que es importante para ti.` : `${iPicked} to fit what's important to you.`);

    return { picks, reason, worthALook };
  }
}

router.post("/cabins/suggest-ships", async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as SuggestInput & { lang?: string };
    const lang: "en" | "es" = body.lang === "es" || req.query["lang"] === "es" ? "es" : "en";
    const out = await suggestShips(body, lang);
    if (!out) return res.status(500).json({ error: "matrix unavailable" });
    return res.json(out);
  } catch (err) {
    logger.error({ err }, "cabins/suggest-ships failed");
    return res.status(500).json({ error: "Could not suggest ships" });
  }
});

// ── The recommendation ───────────────────────────────────────────────────────
router.post("/cabins/recommend", async (req: Request, res: Response) => {
  try {
    const { ship, lang: langRaw, ...raw } = (req.body ?? {}) as Record<string, unknown> & { ship?: string; lang?: string };
    if (!ship) return res.status(400).json({ error: "ship is required" });
    const lang: "en" | "es" = langRaw === "es" || req.query["lang"] === "es" ? "es" : "en";
    // ONE place decides what the answers mean. See lib/cabin-match.ts — the field
    // that broke this twice in two days is normalised here and nowhere else.
    const answers: Answers = normalizeAnswers(raw);

    const supabase = getSupabase();

    // Which ship's rows do we read? The ship's OWN. Before 2026-08-17 this was a
    // class-NAME lookup performed per request, and because class names are not
    // unique across lines ("Spirit" is both Carnival and Norwegian) five Carnival
    // ships were served Norwegian Spirit's cabins — zero of which exist on them.
    // Now every ship in the fleet owns its rows; `derived_from` says where the
    // reasoning came from, as data.
    const { data: shipRowData } = await supabase
      .from("cabin_ships")
      .select("slug,ship,line,class,category_counts,derived_from,numbering_verified,line_types")
      .eq("slug", ship).maybeSingle();
    const shipRow = shipRowData as {
      slug: string; ship: string; line: string; class: string;
      category_counts: Record<string, number> | null;
      derived_from: string | null; numbering_verified: boolean;
      line_types: string[] | null;
    } | null;
    if (!shipRow) return res.status(404).json({ error: "Unknown ship" });

    // Advice is class-level reasoning, reached by an explicit column — never by
    // matching a name at request time.
    const adviceSlug = shipRow.derived_from ?? shipRow.slug;
    type AdviceRow = { archetype_id: string; label: string; recommendations: unknown; steer_clear: unknown;
      label_es?: string | null; recommendations_es?: unknown; steer_clear_es?: unknown };
    const { data, error } = await supabase
      .from("cabin_advice")
      .select("archetype_id,label,recommendations,steer_clear,label_es,recommendations_es,steer_clear_es")
      .eq("ship_slug", adviceSlug);
    if (error) throw new Error(error.message);
    let rows = (data ?? []) as AdviceRow[];
    if (lang === "es") {
      rows = rows.map((r) => ({
        ...r,
        label: r.label_es || r.label,
        recommendations: rowsInHouseSpanish(r.recommendations_es) ?? r.recommendations,
        steer_clear: rowsInHouseSpanish(r.steer_clear_es) ?? r.steer_clear,
      }));
    }

    // One cached, paged read of this ship's grid serves everything below: the
    // facts on each pick, the authority on which cabin numbers are real, and the
    // steer-clear candidates. Reading it per-request (or unpaged) is what produced
    // the 1000-row truncation bugs found on 2026-08-17.
    const grid = await shipGrid(ship);
    const factByNum = new Map(grid.map((f) => [String(f.cabin_num), f]));
    const knownCabins = new Set(grid.map((f) => String(f.cabin_num)));

    // The obstruction research for this hull class — the moat layer. Absent until
    // cabin_context_zones is loaded, in which case the tool simply says less.
    const { data: zoneData } = await supabase
      .from("cabin_context_zones")
      .select("factor,decks,sections,sides,views,what,effect,what_es,effect_es,matters_to,severity,sign,confidence,source")
      .eq("rep_slug", adviceSlug);
    const zones = ((zoneData ?? []) as Record<string, unknown>[]).map((z) => ({
      factor: String(z["factor"]), decks: (z["decks"] as number[]) ?? [],
      sections: (z["sections"] as string[]) ?? [], sides: (z["sides"] as string[]) ?? [], views: (z["views"] as string[]) ?? [],
      what: (z["what"] as string) ?? null, effect: (z["effect"] as string) ?? null,
      whatEs: (z["what_es"] as string) ?? null, effectEs: (z["effect_es"] as string) ?? null,
      mattersTo: (z["matters_to"] as string) ?? null,
      // missing => "penalty", so an un-reviewed zone behaves exactly as it did before 0025.
      sign: (z["sign"] as "penalty" | "benefit" | "neutral") ?? "penalty",
      severity: z["severity"], confidence: z["confidence"], source: String(z["source"]),
    })) as Zone[];

    const chosen = pickArchetype(rows, answers);
    const advice = rows.find((r) => r.archetype_id === chosen) ?? rows[0] ?? null;

    // THE CANDIDATES ARE THE WHOLE SHIP.
    //
    // Until 2026-08-18 they were the union of the twelve archetypes' pre-written
    // picks — roughly 45 cabins out of 2,000. That made the stored corpus a
    // gate on what a visitor could ever be shown: Norwegian Aqua has 140 ocean-view
    // cabins and exactly 11 were reachable, and a room could be mislabelled for
    // months without the recommendations revealing it. Mark's call: "no preset
    // lists for the advisor — every cabin needs to be accurate, if nothing else
    // because the user can ask about it by entering the room number."
    //
    // So every room on the hull competes, ranked on the obstruction research
    // (selectCabins), and the pre-written reasoning is attached where it happens
    // to exist — as wording and a tie-break, never as eligibility. Wording for
    // everything else comes from reasonLive, which already writes from cabin
    // facts rather than reciting a stored line.
    const storedByCabin = new Map<string, { archetypeId: string; rank: number | null; reason: string | null }>();
    for (const r of rows) {
      for (const rec of (r.recommendations ?? []) as { cabin: number | string; rank?: number; reason?: string }[]) {
        const num = String(rec.cabin);
        // The winner's own reasoning wins the slot; otherwise first writer keeps it.
        if (!storedByCabin.has(num) || r.archetype_id === chosen) {
          storedByCabin.set(num, { archetypeId: r.archetype_id, rank: rec.rank ?? null, reason: rec.reason ?? null });
        }
      }
    }
    const pool: PoolCabin[] = grid.map((f) => {
      const num = String(f.cabin_num);
      const stored = storedByCabin.get(num);
      return {
        cabin: num,
        archetypeId: stored?.archetypeId ?? null,
        rank: stored?.rank ?? null,
        reason: stored?.reason ?? null,
        category: f.category ?? null,
        deck: f.deck ?? null, section: f.section ?? null, side: f.side ?? null,
        aboveKind: f.above_kind ?? null, belowKind: f.below_kind ?? null,
        noiseNearby: f.noise_nearby ?? null,
        realOcean: f.real_ocean ?? null, obstruction: f.obstruction ?? null,
      };
    });

    /**
     * "Show me More Options" (Mark, 2026-08-21). The visitor gets the same
     * reasoning over the same pool, just a longer shortlist — this is not a
     * different algorithm, so a second screen can never contradict the first.
     * The diversity pass in rank() still applies, so a long list stays a list of
     * genuinely different rooms rather than one deck enumerated.
     */
    const more = raw["more"] === true || raw["more"] === "1" || req.query["more"] === "1";
    const selection = selectCabins({
      pool, chosenArchetypeId: chosen, answers, zones, knownCabins,
      limit: more ? 24 : 5,
      inventory: shipTypeInventory(shipRow.category_counts),
      // Only the line's own account of what it sells lets us speak for a ship in
      // the negative. Everywhere else an absence is ours, not the ship's — see
      // the outcome block in cabin-match.ts.
      lineTypes: (shipRow.line_types as CabinType[] | null) ?? null,
    });
    if (selection.dropped.length) {
      // The advice corpus is model-written, so it names cabins that do not exist
      // (19 of 9,211 fleet-wide). They are dropped, not shown — and logged, because
      // a rising count means the corpus needs regenerating.
      logger.warn({ ship, dropped: selection.dropped }, "cabin concierge: advice named cabins not on this ship");
    }

    let picks = selection.picks.map((p) => ({
      cabin: p.cabin, rank: p.rank ?? undefined, reason: p.reason ?? undefined,
      facts: factByNum.get(p.cabin) ?? null,
    }));

    // ── Steer-clear, REBUILT from facts (2026-08-17) ──────────────────────────
    // The stored corpus is deliberately NOT used. It was model-authored per
    // archetype with no positional data: 370 of 540 sets warned about a
    // different cabin type than they recommended, and 346 of 1,079 positional
    // claims contradicted the grid. Instead we read the cabins the research
    // actually flags, on the decks its zones touch, of the type this visitor
    // asked for — so every fact in the warning is one we hold a source for.
    let steerClear: {
      cabin?: string; area?: string; reason?: string;
      facts?: { deck: string | null; section: string | null; category: string | null; view: string | null };
    }[] = [];
    const decks = new Set(zoneDecks(zones));
    if (decks.size) {
      const candidates: SteerCandidate[] = grid
        .filter((c) => c.deck != null && decks.has(c.deck))
        .map((c) => ({
        cabin: String(c.cabin_num), archetypeId: "", rank: null, category: c.category,
        deck: c.deck, section: c.section, side: c.side,
      }));
      // Warn about the rooms actually on screen. When the requested type could not
      // be served (a ship with no balconies), the picks are substitutes and the
      // skip-list must describe THOSE, not the type that does not exist here.
      const servedType = selection.outcome === "exact"
        ? answers.room
        : classifyCategory(selection.picks[0]?.category ?? null);
      const entries = buildSteerClear({
        candidates, picked: selection.picks.map((p) => p.cabin), answers, zones, lang, servedType,
      });
      // The facts are fixed here; the model only supplies the wording, and only
      // if it clears the gate. severity/source stay internal (Mark, 8/16).
      const facts: SteerFacts[] = entries.map((e) => ({
        cabin: e.cabin, deck: e.deck, section: e.section, category: e.category,
        factor: e.factor, severity: e.severity, what: e.reason.replace(/^[^.]*\.\s*/, ""),
      }));
      const written = await writeSteerLines(shipRow.ship ?? ship, facts, answers, lang);
      // Mark, 2026-08-21: "on the rooms to skip you do not give the deck category or
      // view". A warning you cannot place on the ship is not actionable, so each skip
      // row now carries the same facts its pick counterpart does — read from the grid,
      // never inferred.
      steerClear = entries.map((e) => {
        const f = factByNum.get(e.cabin);
        return {
          cabin: e.cabin,
          // written.get always carries at least plainSteerLine's default and
          // e.reason is itself fact-derived, so this third link is belt-and-
          // braces — but a skip-list line is exactly the same "card with
          // nothing on it" failure mode as a pick's reason, so it gets the
          // same never-empty guarantee.
          reason: written.get(e.cabin) || e.reason || factsSentence(f ?? null, lang),
          facts: {
            deck: f?.deck != null ? String(f.deck) : e.deck != null ? String(e.deck) : null,
            section: lang === "es" ? esWord(ES_SECTION, f?.section ?? e.section) : (f?.section ?? e.section ?? null),
            category: f?.category ?? e.category ?? null,
            view: lang === "es" ? esWord(ES_VIEW, f?.view) : (f?.view ?? null),
          },
        };
      });
    }

    const live = picks.length
      ? await reasonLive(shipRow.ship ?? ship, answers, picks, steerClear, lang)
      : null;
    // The model does NOT touch the steer-clear list any more. Its reasons are
    // now composed from the grid's own position and the research zone's own
    // sourced wording, and letting the model restate them is exactly how the
    // old list came to contradict the grid on a third of its positional claims
    // (346 of 1,079, measured 2026-08-17). It writes the room cards; the
    // warnings are facts we can point at a source for.
    const { picks: withReasons, counts: reasonCounts } = resolvePickReasons(
      shipRow.ship ?? ship, picks, live, lang, { onlyShown: (req.body as Record<string, unknown> | undefined)?.["onlyShown"] === true },
    );
    picks = withReasons;
    // Mark's 2026-09-08 report ("no description for these rooms"): a pick can
    // reach here with no live text (timeout, argued against itself) AND no
    // stored archetype text (the candidate pool is the whole hull, not the
    // ~45 cabins the archetype corpus ever wrote about). This is the ONE line
    // that says how often that happened, so a rising `facts` count is visible
    // without anyone having to click through and find a blank card.
    logger.info({ ship: shipRow.ship ?? ship, ...reasonCounts }, "cabin concierge: reason sources for this request");

    // What sits outside the window, per cabin — Mark's two rules are enforced in
    // lib/cabin-match.ts: never blame the line, never render confidence.
    const withZones = picks.map((p) => {
      const f = p.facts;
      const hits = f ? zonesForCabin(
        { deck: f.deck, section: f.section, side: f.side, category: f.category, view: f.view ?? null }, zones) : [];
      return {
        ...p,
        heads_up: hits.slice(0, 2).map((z) => ({ what: z.what, effect: z.effect, severity: z.severity })),
      };
    });

    const { count: geomCount } = await supabase
      .from("cabins").select("cabin_num", { count: "exact", head: true })
      .eq("ship_slug", ship).not("x", "is", null);

    return res.json({
      ship: { ship: shipRow.ship, line: shipRow.line, class: shipRow.class, slug: ship },
      archetype: advice ? { id: advice.archetype_id, label: advice.label } : null,
      picks: withZones,
      steerClear,
      // Never a silent substitution: when we could not serve the type asked for,
      // the visitor is told why, in Mark's voice.
      note: selectionNote(selection, shipRow.ship ?? ship, lang),
      outcome: selection.outcome,
      // An honest flag for copy: this hull's numbering was inherited from a sister
      // and has not been confirmed. Never present a copy as verified.
      numberingVerified: shipRow.numbering_verified,
      reasonedLive: !!live,
      hasDeckMap: (geomCount ?? 0) > 0,
    });
  } catch (err) {
    logger.error({ err }, "cabins/recommend failed");
    return res.status(500).json({ error: "Could not build a recommendation" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CAPTURE — what the visitor actually chose.
//
// Mark, 2026-08-18: "we should be capturing what the users are choosing and
// learning from that to make better recommendations."
//
// This is step 1 of that and ONLY step 1. It records; it does not learn. No
// selection code reads this table, no ranking changes because of it, and a
// visitor sees nothing different. The point is that the signal stops being
// thrown away while the question of what to do with it is still open.
//
// WHY IT IS FIRE-AND-FORGET: capture is worth strictly less than the tool
// working. This handler must never be able to slow, break or block a search, so
// it validates hard, writes small, swallows its own errors, and answers 204 to
// everything a caller can do wrong. The page sends beacons and ignores the
// reply. Nothing downstream waits on it.
//
// PATCH SEMANTICS: one visit writes several times (rooms shown, picks changed,
// full list opened, picks sent). Fields present overwrite; fields absent are
// left as they are; `more_opened` and `sent` are monotonic and can only ever go
// false -> true, so a late or out-of-order beacon can never un-convert a
// session.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Writes per IP per hour.
 *
 * Sized for SHARED addresses, not for one person. A visit is 5-8 beacons, so 120
 * (the first value here) allowed only ~15-20 visits an hour from a single IP —
 * fine for a home connection, but a mobile carrier's CGNAT, a hotel or a cruise
 * line's own office all present many real visitors as one address, and clipping
 * them would silently lose exactly the traffic this table exists to record. The
 * load being defended against is trivial either way: one small upsert, already
 * behind a valid-uuid check.
 */
const SESSION_RL_MAX = 600;
const SESSION_RL_WINDOW_MS = 60 * 60 * 1000;
/** Bound the map instead of leaking one counter per IP forever (contact.ts does). */
const SESSION_RL_KEYS_MAX = 5000;
const sessionRateLimit = new Map<string, { count: number; resetAt: number }>();

function sessionRateLimited(ip: string): boolean {
  const now = Date.now();
  if (sessionRateLimit.size > SESSION_RL_KEYS_MAX) sessionRateLimit.clear();
  const entry = sessionRateLimit.get(ip);
  if (!entry || now > entry.resetAt) {
    sessionRateLimit.set(ip, { count: 1, resetAt: now + SESSION_RL_WINDOW_MS });
    return false;
  }
  if (entry.count >= SESSION_RL_MAX) return true;
  entry.count++;
  return false;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CABIN_RE = /^[A-Za-z0-9]{1,8}$/;
const SLUG_RE = /^[a-z0-9-]{1,60}$/;

/**
 * The only answer fields that may be stored, named one by one.
 *
 * A whitelist and not a filter: the raw body never reaches the database, so a
 * field nobody here anticipated cannot arrive in it. That is what keeps this an
 * anonymous preference log rather than somewhere personal data can turn up by
 * accident later.
 */
const ANSWER_KEYS = ["party", "room", "priority", "budget", "destination", "motion"] as const;

/**
 * Keep the value's own type. The first end-to-end run stored trait scores as
 * "3.5" and a boolean as "yes", which reads fine and sorts and sums like
 * nonsense — and this table exists to be analysed later, by someone who will
 * not know to cast it back.
 */
function cleanScalar(v: unknown): string | number | boolean | null {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, 40);
  return s.length ? s : null;
}

/** Cabin numbers and slugs must still be text, whatever arrived. */
function cleanText(v: unknown): string | null {
  const c = cleanScalar(v);
  return c === null ? null : String(c).slice(0, 40);
}

/** A bounded map of short keys to short values — personality axes and trait scores. */
function cleanMap(v: unknown): Record<string, string | number | boolean> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (Object.keys(out).length >= 24) break;
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(k)) continue;
    const s = cleanScalar(val);
    if (s !== null) out[k] = s;
  }
  return Object.keys(out).length ? out : null;
}

function cleanAnswers(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const src = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ANSWER_KEYS) {
    const s = cleanScalar(src[k]);
    if (s !== null) out[k] = s;
  }
  const personality = cleanMap(src["personality"]);
  if (personality) out["personality"] = personality;
  const traits = cleanMap(src["traits"]);
  if (traits) out["traits"] = traits;
  return Object.keys(out).length ? out : null;
}

/** Cabin numbers only, de-duplicated, capped at the most the API can ever show. */
function cleanCabins(v: unknown, cap: number): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const c of v) {
    if (out.length >= cap) break;
    const s = typeof c === "string" ? c.trim() : typeof c === "number" ? String(c) : "";
    if (CABIN_RE.test(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * The choice set, as displayed. Rank is kept deliberately: "picked the first
 * one" and "picked the ninth" say different things about our ordering, and
 * without the set a pick cannot be read at all — you never learn what it beat.
 */
function cleanShown(v: unknown): Array<Record<string, unknown>> | null {
  if (!Array.isArray(v)) return null;
  const out: Array<Record<string, unknown>> = [];
  for (const item of v) {
    if (out.length >= 40) break;
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const cabin = typeof o["cabin"] === "string" ? o["cabin"].trim() : String(o["cabin"] ?? "");
    if (!CABIN_RE.test(cabin)) continue;
    const deck = typeof o["deck"] === "number" && Number.isFinite(o["deck"]) ? o["deck"] : null;
    out.push({
      cabin,
      deck,
      category: cleanText(o["category"]),
      view: cleanText(o["view"]),
      rank: out.length + 1,
    });
  }
  return out;
}

router.post("/cabins/session", async (req: Request, res: Response) => {
  // Answered before anything else and regardless of outcome. A caller learns
  // nothing from the reply — not whether the id existed, not whether the write
  // landed — because there is nothing here worth probing for.
  res.status(204).end();
  try {
    const ip = clientIp(req);
    if (sessionRateLimited(ip)) return;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const sessionId = typeof body["sessionId"] === "string" ? body["sessionId"] : "";
    if (!UUID_RE.test(sessionId)) return;

    // Only what is present in THIS beacon is written; everything else keeps the
    // value the earlier beacons of this visit left behind.
    // Collected first, then handed to the merge function as parameters.
    const patch: Record<string, unknown> = {};
    const lang = body["lang"];
    if (lang === "en" || lang === "es") patch["lang"] = lang;
    // 'ship' and 'discover' are the landing screen's two forks, spelled exactly
    // as the page spells them. Anything else is dropped rather than stored — the
    // column's CHECK constraint allows only these two, and a value that fails it
    // would take the whole beacon down with it.
    const path = body["path"];
    if (path === "ship" || path === "discover") patch["path"] = path;

    const answers = cleanAnswers(body["answers"]);
    if (answers) patch["answers"] = answers;

    const suggested = body["suggestedShips"];
    if (Array.isArray(suggested)) {
      patch["suggested_ships"] = suggested
        .filter((s): s is string => typeof s === "string" && SLUG_RE.test(s))
        .slice(0, 6);
    }
    const ship = body["ship"];
    if (typeof ship === "string" && SLUG_RE.test(ship)) patch["ship_slug"] = ship;

    const shown = cleanShown(body["shown"]);
    if (shown) patch["shown"] = shown;
    const picked = cleanCabins(body["picked"], 24);
    if (picked) patch["picked"] = picked;

    // ONE atomic statement, in the database, deliberately — see the note above
    // concierge_capture in migration 0027. These beacons race (the handler
    // answers before it writes, and the page never awaits), so merging here in
    // JavaScript loses: the first end-to-end run produced a row with `path`
    // null and a converted session recorded as sent=false, because each handler
    // read a row the others had not written yet. ON CONFLICT settles it under a
    // row lock instead, so absent fields are left alone and the two flags can
    // only ever go false -> true.
    const supabase = getSupabase();
    // Same reason as the cast in conga-line.ts: the generated types are not
    // wired up, so an untyped rpc() sees its own arguments as `undefined`.
    const rpc = supabase.rpc.bind(supabase) as unknown as (
      fn: string, args: Record<string, unknown>,
    ) => Promise<{ error: { message: string } | null }>;
    const { error } = await rpc("concierge_capture", {
      p_session: sessionId,
      p_lang: (patch["lang"] as string) ?? null,
      p_path: (patch["path"] as string) ?? null,
      p_answers: patch["answers"] ?? null,
      p_suggested: patch["suggested_ships"] ?? null,
      p_ship: (patch["ship_slug"] as string) ?? null,
      p_shown: patch["shown"] ?? null,
      p_picked: patch["picked"] ?? null,
      // The client's own beacon counter, so an out-of-order write cannot
      // resurrect a stale pick list. Absent or junk counts as 0.
      p_seq: typeof body["seq"] === "number" && Number.isFinite(body["seq"])
        ? Math.max(0, Math.min(100000, Math.trunc(body["seq"]))) : 0,
      p_more: body["moreOpened"] === true,
      p_sent: body["sent"] === true,
    });
    if (error) throw new Error(error.message);
  } catch (err) {
    // Capture failing is not the visitor's problem and must never look like one.
    logger.warn({ err }, "cabins/session capture failed");
  }
});

export default router;
