// storm-feed-health.ts — the hourly storm scan's own record of which weather feeds answered.
//
// The scan never reads a silent feed as a dead storm: while a feed is down, judgeDeath() holds, so an
// alert is neither refreshed nor counted toward its end. That is right, but from outside it looks exactly
// like a scan that stopped working. On 2026-12-15 NOAA's server timed out for eight hours and the release
// gate failed a healthy site (jobs.storm-scan-refreshes-live-storms). This record is what tells the two
// apart: the gate counts scans the feed ANSWERED since an alert was last refreshed, not hours on a clock.
// Read back by GET /api/storm-alerts (`scan`); judged in e2e/lib/storm-feeds.mjs.

import { PATHS, readJson, writeJson } from "./persistence";
import { logger } from "./logger";
import type { SystemsSnapshot } from "./storm-source";

/** How many answered scans to remember per feed: enough to see the three that end a storm, with room. */
export const ANSWERED_KEPT = 6;

export interface FeedHealth {
  /** Did the feed answer in full on the newest scan? */
  ok: boolean;
  /** Since when it has been failing without a single full answer; null while it answers. */
  failingSince: string | null;
  /** START times of the newest scans it answered in full, newest first. The start, because the scan that
   *  refreshes an alert must not count as a scan run after that refresh. */
  answered: string[];
}

export interface StormScanHealth {
  /** When the newest scan finished, whatever the feeds did. */
  finishedAt: string | null;
  /** Keys: "named" (NHC storms), "nws" (marine storms), "TWO-<basin>" (outlook areas). */
  feeds: Record<string, FeedHealth>;
}

export const EMPTY_SCAN_HEALTH: StormScanHealth = { finishedAt: null, feeds: {} };

/** The record after one more scan. Pure. */
export function nextScanHealth(
  prev: StormScanHealth,
  snap: Pick<SystemsSnapshot, "currentStormsOk" | "outlookOkByBasin" | "nwsMarineOk">,
  startedAt: string,
  finishedAt: string,
): StormScanHealth {
  const now: Record<string, boolean> = { named: snap.currentStormsOk, nws: snap.nwsMarineOk };
  for (const [basin, ok] of Object.entries(snap.outlookOkByBasin)) now[`TWO-${basin}`] = ok;
  const feeds: Record<string, FeedHealth> = {};
  for (const [key, ok] of Object.entries(now)) {
    const was = prev.feeds?.[key];
    const answered = was?.answered ?? [];
    feeds[key] = {
      ok,
      failingSince: ok ? null : was?.failingSince ?? startedAt,
      answered: ok ? [startedAt, ...answered].slice(0, ANSWERED_KEPT) : answered,
    };
  }
  return { finishedAt, feeds };
}

/** Called at the end of every real scan. Best-effort: the record must never break the scan. */
export async function recordScanHealth(snap: SystemsSnapshot, startedAt: string): Promise<void> {
  try {
    const prev = await readJson<StormScanHealth>(PATHS.stormScanHealth, EMPTY_SCAN_HEALTH);
    await writeJson(PATHS.stormScanHealth, nextScanHealth(prev, snap, startedAt, new Date().toISOString()));
  } catch (err) {
    logger.error({ err }, "storm-feed-health: the scan's feed record was not saved");
  }
}

/** null when no scan has recorded anything yet, or the record is unreadable. */
export async function loadScanHealth(): Promise<StormScanHealth | null> {
  try {
    return await readJson<StormScanHealth | null>(PATHS.stormScanHealth, null);
  } catch {
    return null; // readJson logged it; the alert list itself must still load
  }
}
