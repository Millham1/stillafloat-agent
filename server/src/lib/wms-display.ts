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
