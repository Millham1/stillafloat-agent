// storm-card.ts — the facts that say whether a storm alert is current.
//
// Why (Mark, 2026-12-15): "i am still getting a nor'easter alert that I cannot tell if it
// is current." Every nor'easter nudge read "Review storm alert: Nor'easter", and the card
// showed no time, no position and no ship count until a list was opened. These lines are
// worked out once, here, for the dashboard card and the "Waiting on you" item alike.

import { compassWord, headingFrom, ktToMph, relateToGrounds } from "./storm-facts";

const TZ = process.env["TIMEZONE"] || "America/New_York";

export interface StormCardFacts {
  /** When the forecaster issued the bulletin behind the position, ISO; null when the source gives none. */
  issued_at: string | null;
  /** "53°N 58°W"; null for an outlook area or a hand-declared storm. */
  position: string | null;
  /** "250 miles east of New York, NY"; null without a position or a cruising ground. */
  place: string | null;
  /** "Moving east at 50 mph"; null when the source gives no motion. */
  movement: string | null;
  /** True while no ship is in the storm's path, so nothing was sent to Mark (storm-agent). */
  held: boolean;
}

type Raw = Record<string, unknown>;
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const iso = (v: unknown): string | null => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

function movementLine(raw: Raw): string | null {
  const text = typeof raw["movement"] === "string" ? raw["movement"] : null;
  if (text && /stationary/i.test(text)) return "Not moving";
  const nws = /^\s*[NSEW]{1,3} at (\d+) kt/i.exec(text ?? "");
  const heading = nws ? headingFrom(null, text) : num(raw["movementDir"]);
  const mph = nws ? ktToMph(Number(nws[1])) : num(raw["movementSpeed"]); // the NHC feed gives mph
  if (mph === 0) return "Not moving";
  return heading == null || mph == null ? null : `Moving ${compassWord(heading)} at ${Math.round(mph)} mph`;
}

/** Pure: the card facts in one storm_alerts row (NWS marine and NHC rows keep them under different names). */
export function stormCardFacts(a: { raw?: unknown; affected_grounds?: string[] | null }): StormCardFacts {
  const raw = (a.raw && typeof a.raw === "object" ? a.raw : {}) as Raw;
  const lat = num(raw["lat"]) ?? num(raw["latitudeNumeric"]);
  const lon = num(raw["lon"]) ?? num(raw["longitudeNumeric"]);
  const placed = lat != null && lon != null;
  const nearest = placed
    ? relateToGrounds(lat, lon, null, a.affected_grounds ?? []).sort((x, y) => x.miles - y.miles)[0] ?? null
    : null;
  const forecast = (raw["forecast"] ?? {}) as Raw;
  return {
    issued_at: iso(raw["issuedAt"]) ?? iso(forecast["issuedAt"]) ?? iso(raw["lastUpdate"]),
    position: placed
      ? `${Math.abs(Math.round(lat))}°${lat < 0 ? "S" : "N"} ${Math.abs(Math.round(lon))}°${lon < 0 ? "W" : "E"}` : null,
    place: nearest ? `${nearest.miles} miles ${nearest.stormIs} of ${nearest.port}` : null,
    movement: movementLine(raw),
    held: Boolean(raw["held"]),
  };
}

/** "Tue, Dec 15, 5:30 PM ET" */
export function easternTime(at: string | null): string | null {
  const t = Date.parse(at ?? "");
  if (!Number.isFinite(t)) return null;
  return `${new Date(t).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;
}

/** The same facts as one line of plain text, for the "Waiting on you" item. */
export function stormCardLine(f: StormCardFacts, ships: number | null): string {
  const issued = easternTime(f.issued_at);
  return [
    issued ? `Forecast issued ${issued}` : null,
    f.place ?? f.position,
    f.movement,
    ships == null ? null : `${ships} ${ships === 1 ? "ship" : "ships"} in its path`,
  ].filter(Boolean).join(" · ");
}
