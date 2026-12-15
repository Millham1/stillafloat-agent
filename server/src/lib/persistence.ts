import { createClient } from "@supabase/supabase-js";
import { logger } from "./logger";

const VERIFIED_SUPABASE_URL = "https://gbjfrnrkkjnutmogdzln.supabase.co";
const configuredSupabaseUrl = process.env["SUPABASE_URL"];
const supabaseUrl =
  configuredSupabaseUrl && !configuredSupabaseUrl.includes("aBcDe")
    ? configuredSupabaseUrl
    : VERIFIED_SUPABASE_URL;

// Prefer the service-role/secret key so the trusted backend bypasses RLS.
// Falls back to the anon key if no service key is configured (backward compatible).
const supabaseKey =
  process.env["SUPABASE_SERVICE_KEY"] ||
  process.env["SUPABASE_SERVICE_ROLE_KEY"] ||
  process.env["SUPABASE_ANON_KEY"] ||
  process.env["NEXT_PUBLIC_SUPABASE_ANON_KEY"];

let supabase: ReturnType<typeof createClient> | null = null;

export function getSupabase() {
  if (!supabase) {
    if (!supabaseKey) {
      throw new Error("No Supabase key: set SUPABASE_SERVICE_KEY (preferred) or SUPABASE_ANON_KEY");
    }
    const ws = require('ws');
supabase = createClient(supabaseUrl, supabaseKey, { realtime: { transport: ws } });
  }
  return supabase;
}

export const PATHS = {
  candidates: "candidate-stories",
  approved: "approved-stories",
  archive: "archive-stories",
  homepage: "homepage-feed",
  newsIndex: "news-index",
  storyDetails: "story-details",
  // Spanish (es-419) streams — stored separately, never overwrite English
  candidatesEs: "candidate-stories-es",
  homepageEs: "homepage-feed-es",
  newsIndexEs: "news-index-es",
  storyDetailsEs: "story-details-es",
  // Affiliate product links (Amazon Smart Strip + metadata)
  affiliateItems: "affiliate-items",
  // Curated favorites (YouTube channels + cruise websites)
  favorites: "favorites",
  // Mark's personal commentary posts (vlog transcripts)
  commentary: "commentary-posts",
  // Mark's own published YouTube videos — read by the commentary picker so it
  // does not argue a topic he has already made a video about.
  youtubeChannel: "youtube-channel",
  // AI-learned editorial preferences (built from approve/reject history)
  learnedPrefs: "editorial-learned-prefs",
  // Per-story SEO title/description overrides for the news prerenderer, keyed by
  // story id. Lets us tune search snippets without changing the on-page headline.
  seoOverrides: "seo-overrides",
  // Live-AIS credit ledger (`used` counts CREDITS, not calls) — lib/live-ais.ts
  liveAisLedger: "live-ais-ledger",
  // Live-AIS running balance (purchased minus consumed) + low-credit latch — lib/live-ais.ts
  liveAisCredits: "live-ais-credits",
  // Which cruise line(s) each story belongs to, decided once per story — lib/news-hub-classifier.ts
  newsHubAssignments: "news-hub-assignments",
  // Dated written sections for a cruise line's news hub ("MSC private islands", a line's
  // current summary), keyed by hub slug, EN + ES. Words Mark approves; empty = hubs render
  // exactly as before. Read by lib/prerender-news.ts.
  newsHubNotes: "news-hub-notes",
  // RapidAPI Cruise API: monthly call ledger, cached ship codes, refresh cursor — lib/cruise-api.ts, planned-sailings-refresh.ts
  cruiseApiLedger: "cruise-api-ledger",
  cruiseApiShips: "cruise-api-ships",
  plannedRefresh: "planned-sailings-refresh",
  // Evergreen "Cruising Guides" — curated long-form advisory articles (Track A/B).
  // Prerendered to static /guides/<slug>.html pages, EN + ES.
  guides: "guides",
  // AI-visibility program (2026-09-29): AI-assistant lookups, crawlers, praise,
  // forum questions and prompt tests (filled by a separate job), plus the agent's
  // activity log (appended by routes/ai-visibility.ts) — lib/ai-visibility.ts.
  aiVisibility: "ai-visibility",
  // Written by the ops-manager's search worker (saf-ops-manager agent/seo_worker.py):
  // scorecard history, the plain synopsis and the last run. Read-only here.
  seoWorker: "seo-worker",
  // Which weather feeds answered the hourly storm scan, and when — lib/storm-feed-health.ts
  stormScanHealth: "storm-scan-health",
};

export async function writeJson(key: string, payload: unknown): Promise<boolean> {
  const client = getSupabase();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (client.from("platform_state") as any)
    .upsert({ id: key, payload, updated_at: new Date().toISOString() });

  if (error) {
    logger.error({ err: error, key }, "Supabase write error");
    throw error;
  }
  return true;
}

export async function readJson<T = Record<string, unknown>>(
  key: string,
  fallback: T
): Promise<T> {
  const client = getSupabase();
  // maybeSingle: a genuinely-absent row is data=null with NO error, so the
  // fallback below only ever stands in for "this collection was never created".
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (client.from("platform_state") as any)
    .select("payload")
    .eq("id", key)
    .maybeSingle();

  if (error) {
    // A FAILED read must throw, never return the fallback: read-modify-write
    // callers would rebuild the collection from the empty default and persist
    // it, silently erasing the stored history (archive-stories, 2026-08-27).
    logger.error({ err: error, key }, "Supabase read error");
    throw error;
  }
  if (!data) return fallback;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((data as any).payload as T) || fallback;
}
