// wms-display.ts — what the PUBLIC tracker page is allowed to say about a ship.
//
// Pure functions, no I/O (like dead-reckoning.ts), so each rule is tested on the
// real strings and times that went wrong. Mark's rule for all of them: show
// nothing rather than something wrong. Star of the Seas, 2026-12-18, showed three
// wrong rows at once — the port she had left as her destination, an arrival time
// from two months ago, and the minute a satellite fix was processed as the
// minute she sailed.
import { declaredLeg } from "./ports";

/** The planned itinerary as the position route knows it: ports in order, slug null where unresolved. */
export interface PlannedPortsLike {
  ports: ReadonlyArray<{ slug?: string | null }>;
}

/**
 * Does the declared destination fit the ship's PLANNED itinerary?
 *
 * True (trust the declared text) when there is nothing to contradict it: no
 * destination, no plan on file, or a plan with a port we could not resolve to a
 * slug (that port might be the one she typed, so nothing can be ruled out).
 * False only when the plan is fully readable and the declared port is not on it.
 */
export function destinationOnPlan(destSlug: string | null, planned: PlannedPortsLike | null | undefined): boolean {
  if (!destSlug) return true;
  if (!planned || !planned.ports.length) return true;
  const slugs = planned.ports.map((p) => (typeof p.slug === "string" ? p.slug.trim() : ""));
  if (slugs.some((s) => !s)) return true;
  return slugs.includes(destSlug);
}

export interface ShownDestination {
  /** the port to show and to draw toward; null = show none */
  slug: string | null;
  /** the crew's own text for the leg she is headed on, shown only when no port could be read from it */
  raw: string | null;
  /** the declared port is not on her planned itinerary, so nothing about it is shown */
  contradicted: boolean;
}

/**
 * The destination the page shows: the port read from the text AFTER the last
 * arrow, checked against her planned itinerary. A declared port that is not on a
 * fully readable plan is dropped entirely (port, text and — in the route — the
 * arrival time that belonged to it): nothing, rather than a wrong port.
 */
export function shownDestination(
  raw: string | null | undefined, slug: string | null | undefined, planned: PlannedPortsLike | null | undefined,
): ShownDestination {
  if (slug && !destinationOnPlan(slug, planned)) return { slug: null, raw: null, contradicted: true };
  return { slug: slug ?? null, raw: declaredLeg(raw), contradicted: false };
}

/** The farthest ahead a crew ETA may be and still read as the next arrival. */
export const CREW_ETA_MAX_AHEAD_DAYS = 30;

/**
 * The arrival time the page shows: the crew's own ETA, only while it is still
 * ahead of us. A crew-entered ETA that is already past, or earlier than the
 * latest position report (so it was typed before the ship was last heard from),
 * is a leftover from an earlier leg and is never shown — the page shows a dash.
 * Star of the Seas, 2026-12-18: an ETA of 19 October was shown as "Est. arrival
 * Mon Oct 19 7:30 AM" two months later, and made the page call her "arriving today".
 */
export function crewEtaForDisplay(
  etaUtc: string | null | undefined, lastReportedAt: string | null | undefined, now: Date,
): string | null {
  if (!etaUtc) return null;
  const eta = Date.parse(etaUtc);
  if (!Number.isFinite(eta)) return null;
  if (eta <= now.getTime()) return null;
  // The free AIS feed sends the ETA as month/day/hour with no year, and etaToIso rolls any date more than a
  // week gone into NEXT year: a leftover ETA of 19 October read on 18 December comes out as October 2027.
  // No cruise leg is a month long, so an ETA that far ahead is that leftover, not an arrival.
  if (eta - now.getTime() > CREW_ETA_MAX_AHEAD_DAYS * 86_400_000) return null;
  const reported = lastReportedAt ? Date.parse(lastReportedAt) : NaN;
  if (Number.isFinite(reported) && eta <= reported) return null;
  return etaUtc;
}

/**
 * How long before the fix that showed her gone she may last have been seen
 * alongside for the departure time to still be a time she SAILED. Shore
 * receivers hear a ship at the pier every few minutes, so the bracket is a few
 * minutes; a satellite fix can be a day from the one before it.
 */
export const DEPARTURE_BRACKET_MAX_MIN = 30;

/**
 * The time the page may show as "Departed <port>": the time of the fix that showed
 * her gone, accepted only when the last fix that had her alongside is within
 * DEPARTURE_BRACKET_MAX_MIN of it. Anything wider means we do not know when she
 * sailed — null, and the page shows a dash. Never the clock at the moment we
 * processed the fix: Star of the Seas, 2026-12-18, showed "Departed CocoCay · Fri
 * 12:33 PM", the time a satellite fix was processed, for a fix reported at 02:26.
 */
export function departureObservedAt(
  lastInPortFixAt: string | null | undefined, firstOutFixAt: string | null | undefined,
): string | null {
  const inPort = Date.parse(lastInPortFixAt ?? "");
  const out = Date.parse(firstOutFixAt ?? "");
  if (!Number.isFinite(inPort) || !Number.isFinite(out) || out < inPort) return null;
  if ((out - inPort) / 60_000 > DEPARTURE_BRACKET_MAX_MIN) return null;
  return new Date(out).toISOString();
}
