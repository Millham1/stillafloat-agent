// storm-grounds.ts — cruising-ground geography + ship matching for storm alerts.
//
// Maps an NHC system (by position and/or basin) to the cruising "grounds" it
// could affect, and resolves which curated ships sail those grounds. The region
// keys here match the `ships.regions` column and `storm_alerts.affected_grounds`.

import { getSupabase } from "./persistence";

export type RegionKey =
  | "e_caribbean" | "w_caribbean" | "bahamas" | "gulf" | "bermuda"
  | "us_east_coast" | "mexican_riviera" | "hawaii"
  | "canada_new_england" | "alaska";

export const REGION_LABELS: Record<RegionKey, string> = {
  e_caribbean: "Eastern Caribbean",
  w_caribbean: "Western Caribbean",
  bahamas: "Bahamas",
  gulf: "Gulf of Mexico",
  bermuda: "Bermuda",
  us_east_coast: "U.S. East Coast",
  mexican_riviera: "Mexican Riviera",
  hawaii: "Hawaii",
  // Added 2026-09-26 with the NWS marine-warning source (nor'easters, Gulf of
  // Alaska storms). `alaska` is the tag ship_deployments already used.
  canada_new_england: "Canada & New England",
  alaska: "Alaska & Pacific Northwest",
};

// Rough bounding boxes [minLat, maxLat, minLon, maxLon] (lon negative = west).
// Deliberately generous — a system anywhere near these waters is worth surfacing.
// Alerts are approval-gated, so over-inclusion is safe (Mark filters each one).
const REGION_BOXES: Record<RegionKey, [number, number, number, number]> = {
  e_caribbean:     [10, 20, -68, -58],
  w_caribbean:     [12, 22, -89, -78],
  bahamas:         [20, 27, -80, -71],
  gulf:            [18, 31, -98, -80],
  bermuda:         [30, 34, -66, -63],
  us_east_coast:   [25, 41, -82, -69],
  mexican_riviera: [15, 27, -115, -104],
  // Central Pacific storms reach the islands from the south and south-east;
  // the old [17, 23] box was the archipelago itself, so Nolo at 15.5N — 240 mi
  // south of South Point with the Big Island under a watch — fell outside it
  // and through to the basin fallback (2026-09-25).
  hawaii:          [12, 26, -166, -150],
  // Boston/Portland/Bar Harbor to Halifax, Sydney NS, Charlottetown, Saguenay,
  // Quebec — the Canada/New England run that a nor'easter crosses (Sept–Oct).
  canada_new_england: [41, 51, -72, -52],
  // Seattle/Vancouver/Victoria up the Inside Passage to Juneau, Skagway,
  // Glacier Bay, Hubbard Glacier, Seward and Whittier (May–Sept).
  alaska:          [46, 62, -152, -121],
};

// Basin → candidate regions, used when we only know the basin (e.g. a Tropical
// Weather Outlook disturbance with no precise coordinates yet).
const BASIN_REGIONS: Record<string, RegionKey[]> = {
  atlantic:        ["e_caribbean", "w_caribbean", "bahamas", "gulf", "bermuda", "us_east_coast", "canada_new_england"],
  eastern_pacific: ["mexican_riviera"],
  central_pacific: ["hawaii"],
};

/**
 * How far outside a region box a POSITIONED system still counts, in degrees
 * (~600 nautical miles, two to three days of travel at storm speeds). This is
 * the "know before you go" reach: Hurricane Odalys 8° west of the Mexican
 * Riviera box is that region's business; Tropical Storm Gonzalo 35° east of the
 * Caribbean, off Cabo Verde, is nobody's — yet on 2026-09-25 it inherited every
 * Atlantic region through the basin fallback and pinned 59 ships.
 */
export const NAMED_STORM_MARGIN_DEG = 10;

/** Regions whose bounding box, widened by `marginDeg` on every side, contains the point. */
export function groundsForPoint(lat: number, lon: number, marginDeg = 0): RegionKey[] {
  const hits: RegionKey[] = [];
  for (const key of Object.keys(REGION_BOXES) as RegionKey[]) {
    const [minLat, maxLat, minLon, maxLon] = REGION_BOXES[key];
    if (lat >= minLat - marginDeg && lat <= maxLat + marginDeg &&
        lon >= minLon - marginDeg && lon <= maxLon + marginDeg) hits.push(key);
  }
  return hits;
}

/** Fallback grounds when only the basin is known (no coordinates). */
/**
 * Cruising seasons (Mark, 2026-09-26: "Alaska Sailing season is a set period
 * of time, not all year"). A ground with no entry is sailed year-round. Dates
 * are month/day, inclusive, UTC. Alaska: the first ships arrive in late April
 * and the last leave in early October; Gulf of Alaska lows blow all winter and
 * must reach nobody then.
 */
export const GROUND_SEASONS: Partial<Record<RegionKey, { from: [number, number]; to: [number, number] }>> = {
  alaska: { from: [4, 25], to: [10, 10] },
  // Canada & New England (2026-12-15): in the published itineraries the mainstream lines' first
  // call is April 18 (Boston) and the last is November 8 (Boston), with none in between from
  // December to March. A week is kept on each side for a late or early sailing. Winter
  // nor'easters off New York and the Carolinas still count: those waters are us_east_coast.
  canada_new_england: { from: [4, 11], to: [11, 15] },
};

export function groundActive(region: string, at: Date = new Date()): boolean {
  const season = GROUND_SEASONS[region as RegionKey];
  if (!season) return true;
  const md = (at.getUTCMonth() + 1) * 100 + at.getUTCDate();
  const from = season.from[0] * 100 + season.from[1];
  const to = season.to[0] * 100 + season.to[1];
  return from <= to ? md >= from && md <= to : md >= from || md <= to;
}

/** The grounds in season on `at`, order kept. */
export function activeGrounds<T extends string>(grounds: readonly T[], at: Date = new Date()): T[] {
  return grounds.filter((g) => groundActive(g, at));
}

export function groundsForBasin(basin: string): RegionKey[] {
  return BASIN_REGIONS[basin] ?? [];
}

export function labelGrounds(grounds: string[]): string {
  return grounds
    .map((g) => REGION_LABELS[g as RegionKey] ?? g)
    .join(", ");
}

export interface Ship { name: string; cruise_line: string; regions: string[]; }

/** Curated ships that sail any of the given grounds. Empty grounds → no ships. */
export async function shipsForGrounds(grounds: string[]): Promise<Ship[]> {
  if (!grounds.length) return [];
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("ships")
    .select("name, cruise_line, regions")
    .eq("active", true)
    .overlaps("regions", grounds);
  if (error) throw new Error(`shipsForGrounds: ${error.message}`);
  return ((data ?? []) as unknown as Ship[]).sort(
    (a, b) => a.cruise_line.localeCompare(b.cruise_line) || a.name.localeCompare(b.name),
  );
}
