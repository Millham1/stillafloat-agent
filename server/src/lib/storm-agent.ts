// storm-agent.ts — the storm-alert brain.
//
// Scan NHC → map each system to cruising grounds → dedup against storm_alerts →
// draft the "what this means for you" copy (Claude) → upsert as a review draft →
// nudge Mark (Web Push + email approve links). Nothing is sent to subscribers
// here — that only happens on explicit approval (see routes/storm.ts + storm-send).

import * as crypto from "crypto";
import { anthropicConfigured, llmJson } from "./llm";
import { getSupabase } from "./persistence";
import { logger } from "./logger";
import { createAction, resolveActionsForSource, retitleActionsForSource } from "./actions";
import { fetchSystemsSnapshot, fixtureSystem, basinGraphics, type RawSystem, type SystemsSnapshot } from "./storm-source";
import type { PriorMarineAlert } from "./nws-marine-source";
import { defaultWindow, shipsInPath } from "./storm-sailings";
import {
  planScanAction, type ExistingAlertState, scanHashKey, publicTextRefresh, PUBLIC_STATUSES,
  stormMarks, asLastSeen, strongerClass, shouldHold,
} from "./storm-escalation";
import { stormCardFacts, stormCardLine } from "./storm-card";
import { runStormLifecycle } from "./storm-lifecycle";
import { runStormIntel } from "./storm-intel";
import { recordScanHealth } from "./storm-feed-health";
import {
  groundsForPoint, groundsForBasin, activeGrounds, shipsForGrounds, labelGrounds, NAMED_STORM_MARGIN_DEG, type Ship,
} from "./storm-grounds";
import { relateToGrounds, relationLines, bottomLine, checkDraft, compassWord, headingFrom, intensityLine } from "./storm-facts";
import { translateStormText, declaredAlertEs } from "./storm-spanish";

export interface DraftContent {
  headline: string;
  body_md: string;
  /** Spanish twin (storm-spanish.ts); null when the translation failed — the pages fall back to English. */
  headline_es?: string | null;
  body_md_es?: string | null;
  /** Fact-check faults that survived the rewrite (empty = clean). */
  problems?: string[];
  /** The no-AI placeholder text, not a real draft. */
  fallback?: boolean;
}

/**
 * The cruising grounds one system can affect. A POSITIONED system — anything in
 * CurrentStorms.json: depression, storm, hurricane, potential cyclone — is judged
 * by where it is: inside a region box or within NAMED_STORM_MARGIN_DEG of one,
 * otherwise nowhere, and "nowhere" means no threat, no draft, no pins. It never
 * inherits a basin's whole list (Mark, 2026-09-26: Gonzalo, 35 mi off Cabo Verde,
 * had been given all six Atlantic regions and 59 pinned ships). Only an outlook
 * disturbance, which has no coordinates yet, falls back to its basin.
 * Exported for tests.
 */
export function groundsFor(sys: Pick<RawSystem, "lat" | "lon" | "basin" | "grounds" | "forecastPoints">, at: Date = new Date()): string[] {
  // An NWS marine event arrives with its grounds already decided by which
  // warning zones it touches (nws-marine-source.ts); re-deriving them from the
  // position with the tropical margin would hand a nor'easter Bermuda too.
  if (sys.grounds) return [...sys.grounds];
  if (sys.lat != null && sys.lon != null) {
    // Where it is AND where the forecast takes it (2026-09-26): Nolo sat
    // south of Hawaii's box for a day while its track ran straight at the
    // islands. Only grounds in season count — an Alaska ground in winter is
    // empty water (Mark: "Alaska sailing season is a set period of time").
    const pts = [{ lat: sys.lat, lon: sys.lon }, ...(sys.forecastPoints ?? [])];
    const hits = new Set<string>();
    for (const p of pts) for (const g of groundsForPoint(p.lat, p.lon, NAMED_STORM_MARGIN_DEG)) hits.add(g);
    return activeGrounds([...hits], at);
  }
  return activeGrounds(groundsForBasin(sys.basin), at);
}

function hashSystem(sys: RawSystem, grounds: string[]): string {
  const key = scanHashKey(sys, grounds);
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 32);
}

const SYSTEM_PROMPT = `You write short weather alerts for a cruise-travel brand ("Still Afloat"): tropical systems from the
National Hurricane Center, and non-tropical marine storms (nor'easters, Gulf of Alaska lows) from the NWS Ocean Prediction Center.
Voice: the experienced friend who tells the truth — calm, grounded, practical, never hype or fear-mongering.
You are given one weather system as a list of facts, and the cruising grounds it may affect. Write a subscriber alert.
For a non-tropical storm say what it is in plain words (a nor'easter is a strong coastal low, not a hurricane) and
what it usually means for cruisers: rough seas, delayed arrivals/departures, shortened or swapped port calls.
For a post-tropical cyclone or remnants say plainly that the storm is spent and winding down.
Return JSON: {"headline": string, "body_md": string}.
- headline: <= 80 chars, plain and specific (system name + what/where). No emoji spam. Never say a storm is "near" or
  "approaching" a place unless the Bottom line fact says it is close.
- body_md: 2-4 short paragraphs, markdown. MUST include a clearly-worded "**What this means for you**" that ties
  the system to the affected cruising grounds and sets expectations (itineraries can be rerouted/rescheduled; the
  cruise line decides; we'll keep you posted).
THE FACTS ARE THE WHOLE STORY — these rules outrank everything above:
- Direction, speed, distance, and whether the storm is moving toward or away from each cruising ground have been
  worked out for you in the Movement and Distance facts. Repeat them as given. The ONLY direction word you may use
  for the storm's motion is the one in the Movement fact. Never convert degrees yourself, never estimate a distance
  yourself, and never contradict a Distance fact.
- The "Bottom line" fact is the verdict. Build "What this means for you" on it, in your own warm words. Do not
  escalate it and do not soften it, and never mention rules, thresholds or how the verdict was reached.
- Do NOT forecast. Say nothing about strengthening, weakening, landfall, future track, rain, surf, gusts or timing
  unless the "Forecast / warning text" fact says it. With no such fact, say the forecast can change and that we are
  watching it — and nothing more about the future.
- Never promise an outcome. Do not say a storm "will not affect" or "is not expected to affect" anyone's cruise;
  when there is nothing to do, say exactly that: nothing to do right now, and we are watching it.
- Do NOT invent ship names, port names, dates, wind speeds or pressures beyond what you are given.
- If it's only a disturbance/low chance, say so plainly.`;

// Schema the alert copy must satisfy — was a sentence in SYSTEM_PROMPT
// ("Return JSON: {...}") enforced by nothing; now enforced by the API.
const DRAFT_SCHEMA = {
  type: "object",
  properties: {
    headline: { type: "string", description: "<= 80 chars, plain and specific" },
    body_md: { type: "string", description: "2-4 short markdown paragraphs" },
  },
  required: ["headline", "body_md"],
} as const;

/** The fact sheet the model writes from. Exported for tests and for offline comparisons. */
export function draftFacts(sys: RawSystem, grounds: string[]): string {
  const groundsLabel = labelGrounds(grounds) || "open water (no cruising grounds directly in the path yet)";
  // Distance, bearing, toward/away and the verdict for each ground — computed here so the
  // model never does geometry or weighs it (storm-facts.ts).
  const rels = sys.lat != null && sys.lon != null
    ? relateToGrounds(sys.lat, sys.lon, headingFrom(sys.movementDeg, sys.movement), grounds) : [];
  return [
    `Name/label: ${sys.name}`,
    `Classification: ${sys.classification}`,
    sys.intensity ? `Intensity: ${intensityLine(sys.intensity)}` : "",
    sys.movement ? `Movement: ${sys.movement}` : "",
    sys.formationChance != null ? `Formation chance: ${sys.formationChance}%` : "",
    sys.lat != null && sys.lon != null ? `Position: ${sys.lat}, ${sys.lon}` : "",
    `Basin: ${sys.basin}`,
    `Source: ${sys.source === "nws_marine" ? "NWS Ocean Prediction Center marine warnings (non-tropical)" : sys.source === "manual" ? "declared by hand on the dashboard" : "NOAA National Hurricane Center"}`,
    `Affected cruising grounds: ${groundsLabel}`,
    ...(rels.length ? [...relationLines(rels), bottomLine(rels, sys.source === "nws_marine")!.line] : []),
    sys.outlookText ? `Forecast / warning text: ${sys.outlookText}` : "",
  ].filter(Boolean).join("\n");
}

/** What checkDraft compares a finished draft against: the one motion word, and whether any forecast text was given. */
export function draftCheckFacts(sys: RawSystem): { motionWord: string | null; hasForecastText: boolean } {
  const heading = headingFrom(sys.movementDeg, sys.movement);
  return { motionWord: heading == null ? null : compassWord(heading), hasForecastText: Boolean(sys.outlookText) };
}

export const STORM_DRAFT_PROMPT = SYSTEM_PROMPT;

async function draft(sys: RawSystem, grounds: string[]): Promise<DraftContent> {
  const groundsLabel = labelGrounds(grounds) || "open water (no cruising grounds directly in the path yet)";
  const facts = draftFacts(sys, grounds);

  // Graceful fallback if no AI key is configured — a plain, honest draft.
  if (!anthropicConfigured()) {
    return {
      headline: `${sys.name}: watching ${labelGrounds(grounds) || sys.basin}`,
      body_md: `**${sys.name}** (${sys.classification}) is being monitored in the ${sys.basin.replace(/_/g, " ")} basin.\n\n` +
        `**What this means for you:** if you're sailing ${groundsLabel} in the coming days, itineraries could be ` +
        `adjusted or rerouted at the cruise line's discretion. Nothing to do right now — we'll keep you posted as the forecast firms up.`,
      ...declaredAlertEs({ name: sys.name, classification: sys.classification, grounds }),
      fallback: true,
    };
  }

  const write = async (user: string): Promise<DraftContent> => {
    const parsed = await llmJson<Partial<DraftContent>>({
      job: "storm.draft",
      system: SYSTEM_PROMPT,
      user,
      schema: DRAFT_SCHEMA as unknown as Record<string, unknown>,
      maxTokens: 1500,
      timeoutMs: 60_000,
    });
    return {
      headline: (parsed.headline ?? `${sys.name}: ${labelGrounds(grounds)}`).slice(0, 120),
      body_md: parsed.body_md ?? "",
    };
  };

  // Read the draft back against its own facts (wrong direction word, forecasts nobody
  // supplied). One rewrite naming the faults; if they survive it the draft still goes to
  // Mark's review — nothing here sends — but the log says exactly what to look for.
  const check = draftCheckFacts(sys);
  let out = await write(facts);
  let problems = checkDraft(out, check);
  if (problems.length) {
    out = await write(`${facts}\n\nYour last draft broke the rules:\n- ${problems.join("\n- ")}\nRewrite it from the facts above with those faults removed.`);
    problems = checkDraft(out, check);
    if (problems.length) logger.warn({ nhcId: sys.nhcId, problems }, "storm-agent: draft still fails its fact check after one rewrite — review carefully");
  }
  // The Spanish twin (a faithful translation of the text above, never a re-draft). A failed
  // translation stores null: the Spanish pages and emails fall back to English, visibly.
  const es = await translateStormText(out, { nhcId: sys.nhcId });
  return { ...out, headline_es: es?.headline_es ?? null, body_md_es: es?.body_md_es ?? null, problems };
}

interface ScanResult { scanned: number; drafted: number; updated: number; skipped: number; escalated: number; ended: number; held: number; }

/** NWS marine alerts from the last two days, so an OPC low with no id of its
 *  own keeps the same alert while it lives (nws-marine-source.matchPrior). */
async function loadPriorMarineAlerts(): Promise<PriorMarineAlert[]> {
  try {
    const since = new Date(Date.now() - 48 * 3_600_000).toISOString();
    const { data, error } = await getSupabase()
      .from("storm_alerts").select("nhc_id, status, last_updated, raw")
      .like("nhc_id", "NWS-%").gte("last_updated", since);
    if (error) throw error;
    return (data ?? []) as unknown as PriorMarineAlert[];
  } catch (err) {
    logger.warn({ err }, "storm-agent: prior NWS alerts unreadable — marine events may re-file under new ids");
    return [];
  }
}

/** One full scan cycle. `opts.test` injects a fixture system so the pipeline can
 *  be exercised off-season / for the demo without waiting on real weather. */
export async function runStormScan(opts: { test?: boolean } = {}): Promise<ScanResult> {
  const supabase = getSupabase();
  const startedAt = new Date().toISOString();
  const snapshot: SystemsSnapshot = opts.test
    ? { systems: [fixtureSystem()], currentStormsOk: true, outlookOkByBasin: {}, nwsMarineOk: true }
    : await fetchSystemsSnapshot({ priorMarine: await loadPriorMarineAlerts() });
  const systems = snapshot.systems;
  const result: ScanResult = { scanned: systems.length, drafted: 0, updated: 0, skipped: 0, escalated: 0, ended: 0, held: 0 };

  for (const sys of systems) {
    try {
      const grounds = groundsFor(sys);
      const isThreat = grounds.length > 0;
      const contentHash = hashSystem(sys, grounds);

      const { data: existingData, error: lookupErr } = await supabase
        .from("storm_alerts").select("id, status, content_hash, name, classification, raw")
        .eq("nhc_id", sys.nhcId).maybeSingle();
      if (lookupErr) {
        logger.error({ err: lookupErr, nhcId: sys.nhcId }, "storm-agent: alert lookup failed");
        continue;
      }
      const existing = existingData as ({ id: string; raw: unknown } & ExistingAlertState) | null;

      const marks = stormMarks(existing?.raw);
      const lastSeen = existing ? asLastSeen(existing, marks) : null;
      let action = planScanAction(lastSeen, { classification: sys.classification, name: sys.name, marine: sys.source === "nws_marine" }, contentHash);
      const win = defaultWindow();

      // No ships in the path → no draft and no nudge (storm-escalation.shouldHold). The test
      // storm is exempt: it exists to show the whole flow.
      const asksForReview = isThreat && !opts.test && action.kind !== "refresh" && (action.kind !== "touch" || existing?.status === "draft");
      const ships = asksForReview ? await shipsInPath({ affected_grounds: grounds, raw: sys.raw }, win.start, win.end) : null;
      const hold = ships !== null && shouldHold(action, existing?.status, ships);
      const raw = {
        ...(sys.raw as object),
        peak: hold ? lastSeen?.peak ?? null : strongerClass(lastSeen?.peak, sys.classification),
        ...(hold && lastSeen ? { held: { classification: lastSeen.classification, name: lastSeen.name } } : {}),
      };
      if (hold) {
        result.held++;
        logger.info({ nhcId: sys.nhcId, name: sys.name, grounds, would: action.kind, status: existing?.status ?? null }, "storm-agent: no ships in the path — nothing drafted, nobody told");
        // Never seen: leave no row. If a ship comes into its path, that scan files it as new.
        if (!existing) continue;
        if (existing.status === "draft") await resolveActionsForSource("storm_alert", existing.id, "dismissed");
        const live = (PUBLIC_STATUSES as readonly string[]).includes(existing.status ?? "");
        if (live && existing.content_hash !== contentHash) {
          action = { kind: "refresh" }; // the public page keeps following the storm
        } else {
          const { error } = await supabase.from("storm_alerts").update({
            last_updated: new Date().toISOString(), raw,
            ...(existing.status === "draft" ? { name: sys.name, classification: sys.classification, affected_grounds: grounds, window_start: win.start, window_end: win.end } : {}),
          } as never).eq("id", existing.id);
          if (error) logger.error({ err: error, nhcId: sys.nhcId }, "storm-agent: held alert update failed");
          continue;
        }
      }

      // Unchanged system we've already seen → touch last_updated, and refresh
      // `raw` so the forecast track rides along (2026-09-26: Odalys and Nolo
      // kept box-based pins for a whole scan because nothing but their raw
      // had changed and raw was not written).
      if (action.kind === "touch" && existing) {
        await supabase.from("storm_alerts").update({ last_updated: new Date().toISOString(), raw } as never)
          .eq("id", existing.id);
        result.skipped++;
        continue;
      }

      // Re-draft for new systems, live drafts with material changes, and — the
      // Bertha/Fausto fix — ANY status upgrade (invest → TS → hurricane), even
      // when the previous alert was already sent or dismissed. Escalations put
      // the row back in Mark's review queue; only a same-strength change on a
      // sent/dismissed row stays a silent data refresh.
      const reDraftable = action.kind !== "refresh";
      // A live (approved/sent) alert's public text follows the storm; see
      // publicTextRefresh. Dismissed rows are not public — no draft spent on them.
      const wantsPublicText = action.kind === "refresh" && isThreat &&
        (PUBLIC_STATUSES as readonly string[]).includes(existing?.status ?? "");
      const content = reDraftable || wantsPublicText ? await draft(sys, grounds) : null;
      const publicText = publicTextRefresh(action, existing?.status, wantsPublicText ? content : null);

      const gfx = basinGraphics(sys.basin);
      const row = {
        nhc_id: sys.nhcId,
        basin: sys.basin,
        name: sys.name,
        classification: sys.classification,
        is_threat: isThreat,
        affected_grounds: grounds,
        formation_chance: sys.formationChance,
        raw,
        content_hash: contentHash,
        window_start: win.start,
        window_end: win.end,
        cone_url: sys.coneUrl ?? gfx.outlook,
        satellite_url: sys.satelliteUrl ?? gfx.satellite,
        last_updated: new Date().toISOString(),
        ...(reDraftable && content ? { headline: content.headline, body_md: content.body_md, headline_es: content.headline_es ?? null, body_md_es: content.body_md_es ?? null, status: "draft" } : {}),
        ...(publicText ?? {}),
      };

      let alertId = existing?.id ?? "";
      if (existing) {
        const { error: updErr } = await supabase.from("storm_alerts").update(row).eq("id", alertId);
        if (updErr) {
          logger.error({ err: updErr, nhcId: sys.nhcId }, "storm-agent: alert update failed");
          continue;
        }
        if (action.kind === "escalate") result.escalated++;
        else result.updated++;
        if (publicText) logger.info({ nhcId: sys.nhcId, headline: publicText.headline }, "storm-agent: live alert's public text refreshed (no email)");
        else if (wantsPublicText) logger.warn({ nhcId: sys.nhcId, problems: content?.problems, fallback: content?.fallback }, "storm-agent: public text NOT refreshed — the new draft did not pass; the approved text stays");
      } else {
        const ins = await supabase.from("storm_alerts").insert(row).select("id").single();
        alertId = (ins.data as { id?: string } | null)?.id ?? "";
        if (ins.error || !alertId) {
          logger.error({ err: ins.error, nhcId: sys.nhcId }, "storm-agent: alert insert failed");
          continue;
        }
        result.drafted++;
      }

      // Nudge Mark to review — for fresh drafts, changed drafts, and upgrades.
      if (reDraftable && isThreat) {
        const shipCount = ships?.known ? ships.count : null;
        if (action.kind === "escalate") {
          // A stale pending nudge (old name/classification) would suppress the
          // upgrade notification via the actions dedup — supersede it first.
          await resolveActionsForSource("storm_alert", alertId, "dismissed");
          await notifyReview(sys, grounds, content?.headline ?? sys.name, alertId, shipCount, action);
        } else {
          await notifyReview(sys, grounds, content?.headline ?? sys.name, alertId, shipCount);
        }
      }
    } catch (err) {
      logger.error({ err, nhcId: sys.nhcId }, "storm-agent: system failed");
    }
  }

  // Lifecycle pass (Mark's design 2026-07-22): impacted-ship tracking +
  // diversion flags, death detection, gated all-clear drafting — then the
  // cruise-line/news intel sweep for live named storms. Both are best-effort;
  // a failure never breaks the core scan. Skipped in fixture/test mode.
  if (!opts.test) {
    try {
      const lifecycle = await runStormLifecycle(snapshot);
      result.ended = lifecycle.ended;
    } catch (err) {
      logger.error({ err }, "storm-agent: lifecycle pass failed");
    }
    // After the lifecycle pass, so an answered scan is on record only once its misses are counted.
    await recordScanHealth(snapshot, startedAt);
    try {
      await runStormIntel();
    } catch (err) {
      logger.error({ err }, "storm-agent: intel pass failed");
    }
  }

  // Public alerts written before 2026-10-08 (or whose translation failed) get their Spanish twin
  // here, from the English text Mark approved — no email, no change to the English. Best-effort.
  if (!opts.test) {
    try {
      await backfillSpanish();
    } catch (err) {
      logger.error({ err }, "storm-agent: Spanish backfill failed");
    }
  }

  logger.info(result, "storm-agent: scan complete");
  return result;
}

/** Translate the English text of live (approved/sent) alerts that have no Spanish twin yet. */
export async function backfillSpanish(limit = 5): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase.from("storm_alerts")
    .select("id, nhc_id, headline, body_md, headline_es, body_md_es")
    .in("status", [...PUBLIC_STATUSES]).eq("is_threat", true).is("headline_es", null)
    .order("last_updated", { ascending: false }).limit(limit);
  if (error) throw error;
  let done = 0;
  for (const a of (data ?? []) as Array<{ id: string; nhc_id: string; headline: string | null; body_md: string | null }>) {
    if (!a.headline || !a.body_md) continue;
    const es = await translateStormText({ headline: a.headline, body_md: a.body_md }, { nhcId: a.nhc_id });
    if (!es) continue;
    const { error: updErr } = await supabase.from("storm_alerts").update({ headline_es: es.headline_es, body_md_es: es.body_md_es } as never).eq("id", a.id);
    if (updErr) { logger.error({ err: updErr, nhcId: a.nhc_id }, "storm-agent: Spanish backfill update failed"); continue; }
    logger.info({ nhcId: a.nhc_id, headline_es: es.headline_es }, "storm-agent: live alert's Spanish text filled in (no email)");
    done++;
  }
  return done;
}

async function notifyReview(
  sys: RawSystem,
  grounds: string[],
  headline: string,
  alertId: string,
  ships: number | null,
  escalation?: { from: string; to: string },
): Promise<void> {
  // ONE pipeline: an action row in public.actions → exactly one notification →
  // Mark approves/dismisses inline in the brief (or the notification buttons).
  // No email. No ad-hoc push. (Mark's directive 2026-07-06.)
  try {
    // Where it is and when it was forecast: every nor'easter has the same name, so without
    // these the item cannot be told from last week's (Mark, 2026-12-15).
    const facts = stormCardFacts({ raw: sys.raw, affected_grounds: grounds });
    const where = facts.place ? `, ${facts.place}` : "";
    const item = {
      title: escalation
        ? `🌀⬆️ Storm upgraded: ${sys.name}${where}, is now a ${sys.classification}`
        : `🌀 Review storm alert: ${sys.name}${where}`,
      body: `${escalation ? `UPGRADED ${escalation.from} → ${escalation.to}` : sys.classification} · ${labelGrounds(grounds)}\n${stormCardLine(facts, ships)}\n${headline}\nApprove emails subscribers; nothing goes out until you act.`,
      buttons: [
        { label: "✅ Approve & send", method: "POST" as const, path: `/api/storm-alerts/${alertId}/approve` },
        { label: "✕ Dismiss", method: "POST" as const, path: `/api/storm-alerts/${alertId}/dismiss` },
      ],
    };
    // Still waiting on him from an earlier scan: bring that item up to date, no second ping.
    if (await retitleActionsForSource("storm_alert", alertId, item)) return;
    await createAction({
      type: "storm_alert",
      source_ref: alertId,
      ...item,
      tag: `storm-${sys.nhcId}`,
    });
  } catch (err) { logger.warn({ err }, "storm-agent: createAction failed"); }
}

/** Ships that sail the grounds an alert affects (for the review card + panel). */
export async function shipsForAlert(grounds: string[]): Promise<Ship[]> {
  return shipsForGrounds(grounds);
}
