// wms.ts — "Where's My Ship?" API.
//
// Funnel (Mark, 2026-07-12): the live position view is PUBLIC — a one-time
// peek is the hook. The sale is the ongoing watch service (itinerary changes,
// weather, cruise-line news by email), which requires a confirmed subscriber
// (free during the launch window; subscribers.tier is the future paywall
// flag). Positions come from the in-process AIS tracker (lib/ship-tracker.ts);
// watches are swept by lib/wms-alerts.ts.

import { tokenOk } from "../lib/http-auth";
import { liveAisUnreachable, warmLiveAisLedger } from "../lib/live-ais";
import { Router, type IRouter, type Request, type Response } from "express";
import { getSupabase } from "../lib/persistence";
import { logger } from "../lib/logger";
import { sendMail } from "../lib/mailer";
import {
  getPosition, allPositions, trackerEnabled, trackerHealthy,
  requestShip, isSubscribed, inRegistry, subscribedNames, capacity, refreshStalePosition } from "../lib/ship-tracker";
import { trackingEmail, verifyWatchSig, watchStopUrl } from "../lib/ship-watch";
import { portBySlug } from "../lib/ports";
import { estimatePosition, routeLine, nearbyShips, NEARBY_RADIUS_NM } from "../lib/dead-reckoning";
import { plannedRouteFor } from "../lib/planned-route-service";
import { shownDestination, crewEtaForDisplay } from "../lib/wms-display";
import { staleForInquiry } from "../lib/position-provider";
import { gapPaths, seaRoute } from "../lib/sea-route";
import { clientIp } from "../lib/client-ip";
import { isBotUA } from "../lib/affiliate-clicks";

const router: IRouter = Router();

// ── Search-engine crawlers never spend a paid position ──────────────────────
// Each Live-AIS position costs a credit. In the two weeks to 2026-11-18, 100 of
// the 175 positions bought for "request" on prod were bought for crawlers
// (Baidu 82, Apple 10, Google 6, ByteDance 2) rendering ship pages, against 72
// for people. A crawler still gets the full answer from the position on file;
// it just never triggers a purchase.
function crawlerAsking(req: Request, ship: string): boolean {
  if (!isBotUA(req.get("user-agent"))) return false;
  logger.info({ ship }, "wms: crawler inquiry, no paid position lookup");
  return true;
}

// ── Rate limiting (same in-memory pattern as subscribe.ts) ───────────────────
const rateMap = new Map<string, { count: number; resetAt: number }>();
function rateLimited(ip: string, max = 30): boolean {
  const now = Date.now();
  const entry = rateMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateMap.set(ip, { count: 1, resetAt: now + 60 * 60 * 1000 });
    return false;
  }
  if (entry.count >= max) return true;
  entry.count++;
  return false;
}
// ── Subscriber verification (10-min cache so polling doesn't hammer the DB) ──
interface SubInfo { id: string; name: string; lang: string; tier: string }
const subCache = new Map<string, { sub: SubInfo | null; expiresAt: number }>();

async function confirmedSubscriber(email: string): Promise<SubInfo | null> {
  const key = email.toLowerCase().trim();
  if (!key) return null;
  const cached = subCache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.sub;
  const supabase = getSupabase();
  const { data } = await supabase
    .from("subscribers")
    .select("id, name, lang, tier, status")
    .eq("email", key)
    .eq("status", "confirmed")
    .maybeSingle();
  const sub = data
    ? { id: String(data.id), name: String(data.name), lang: String(data.lang ?? "en"), tier: String((data as { tier?: string }).tier ?? "free") }
    : null;
  subCache.set(key, { sub, expiresAt: Date.now() + 10 * 60 * 1000 });
  return sub;
}

// ── GET /api/wms/ships — the full searchable registry (public) ───────────────
// Every registry ship is searchable; `live` marks the ones in the current AIS
// subscription (everything else wakes on request). Short cache: liveness moves.
router.get("/wms/ships", async (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=3600");
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from("ships")
      .select("name, cruise_line, mmsi")
      .eq("active", true)
      .order("cruise_line")
      .order("name");
    if (error) throw new Error(error.message);
    const live = subscribedNames();
    await warmLiveAisLedger();
    const ships = ((data ?? []) as { name: string; cruise_line: string; mmsi: string | null }[])
      .map((s) => ({
        name: s.name,
        cruiseLine: s.cruise_line,
        // "tracked" = we can follow her: an MMSI on file that the position provider knows. A ship the
        // provider 404'd in the last 24 h is not offered (matches the storm pages' Track-this-ship rule).
        tracked: Boolean(s.mmsi) && !liveAisUnreachable(s.mmsi),
        live: live.has(s.name.toLowerCase()),
      }));
    res.json({ ok: true, trackerOnline: trackerEnabled() && trackerHealthy(), capacity: capacity(), ships });
  } catch (err) {
    logger.error({ err }, "wms: ships list failed");
    res.status(500).json({ ok: false, error: "Could not load ships" });
  }
});

// ── POST /api/wms/request — wake tracking for a registry ship (public) ───────
// Stamps last_requested_at (retention) and pulls the ship into the active
// subscription immediately. Rate-limited: it's a public write-ish action.
router.post("/wms/request", async (req: Request, res: Response) => {
  if (rateLimited(clientIp(req), 20)) return res.status(429).json({ ok: false, error: "Too many requests" });
  const ship = String((req.body as Record<string, string>)?.ship ?? "").trim();
  if (!ship) return res.status(400).json({ ok: false, error: "ship required" });
  try {
    if (!inRegistry(ship)) return res.status(404).json({ ok: false, error: "Unknown ship" });
    const state = await requestShip(ship);
    if (state === "unknown") return res.status(404).json({ ok: false, error: "Unknown ship" });
    // A ship outside the terrestrial subscription can sit silent for MONTHS —
    // MSC Meraviglia showed a 13 July position on 22 September while a paid
    // provider had a fix from three minutes earlier. Subscribing her does not
    // fix that on its own: she has to come within range of a shore receiver.
    // So when someone actually asks for a stale ship, buy one position. Every
    // guard (freshness, per-ship window, monthly cap) is inside the adapter.
    const refreshed = crawlerAsking(req, ship) ? false
      : await refreshStalePosition(ship, "request").catch(() => false);
    return res.json({ ok: true, state: refreshed ? "live" : state, refreshed });
  } catch (err) {
    logger.error({ err }, "wms: request failed");
    return res.status(500).json({ ok: false, error: "Request failed" });
  }
});

// ── GET /api/wms/position?ship= — the live view (public: the hook) ───────────
router.get("/wms/position", async (req: Request, res: Response) => {
  try {
    const shipName = String(req.query["ship"] ?? "").trim();
    if (!shipName) return res.status(400).json({ ok: false, error: "ship required" });

    if (!trackerEnabled()) {
      return res.json({ ok: true, tracking: false, reason: "tracker_offline" });
    }
    // Mark's design (2026-09-24): an inquiry answers from terrestrial AIS; when
    // that is stale — or there is no fix at all — buy ONE Live-AIS position and
    // project from it. Every guard (freshness bar, per-ship window, monthly cap,
    // allowlist) lives in the adapter, so asking twice is one call.
    if (inRegistry(shipName) && staleForInquiry(getPosition(shipName)?.lastPosAt ?? null)
        && !crawlerAsking(req, shipName)) {
      await refreshStalePosition(shipName, "request").catch(() => false);
    }
    const pos = getPosition(shipName);
    if (!pos || pos.lat === null || pos.lon === null || !pos.lastPosAt) {
      // Distinguish "subscribed, just hasn't reported" from "not yet in the
      // active set" so the page can show the wake-up message vs the coverage one.
      const reason = !inRegistry(shipName) ? "unknown_ship"
        : isSubscribed(shipName) ? "no_signal" : "waking";
      // No fix yet, but the operator's plan is still a map: draw the route she
      // is scheduled to be on (Mark, 2026-09-11: "the route should already be plotted").
      const planned = reason === "unknown_ship" ? null : await plannedRouteFor(shipName).catch(() => null);
      return res.json({ ok: true, tracking: false, reason, planned });
    }

    const now = new Date();
    const ageMin = Math.round((now.getTime() - Date.parse(pos.lastPosAt)) / 60000);
    // The destination is the port in the text after the LAST arrow of her AIS
    // destination, checked against her planned itinerary: a port the plan does not
    // contain is dropped (nothing shown, nothing drawn toward it), never guessed.
    const planned = await plannedRouteFor(pos.name, now).catch(() => null);
    const shown = shownDestination(pos.destinationRaw, pos.destinationSlug, planned);
    const destination = shown.slug ? portBySlug(shown.slug) : null;
    const lastPort = pos.lastPortSlug ? portBySlug(pos.lastPortSlug) : null;
    // Between AIS fixes (terrestrial coverage fades a few dozen miles offshore)
    // the page shows an ESTIMATED position, the route as a thin line, and any
    // other tracked ship within 10 nm — see lib/dead-reckoning.ts.
    const fix = { lat: pos.lat, lon: pos.lon, courseDeg: pos.cogDeg, speedKn: pos.sogKn, at: pos.lastPosAt };
    const destPort = destination ? { slug: destination.slug, name: destination.name, lat: destination.lat, lon: destination.lon } : null;
    const fromPort = lastPort ? { slug: lastPort.slug, name: lastPort.name, lat: lastPort.lat, lon: lastPort.lon } : null;
    // Every line and every estimate rides a WATER path from the lane network
    // (lib/sea-route.ts); a great circle crosses land. No path → no line.
    const toDest = destPort ? await seaRoute({ lat: pos.lat, lon: pos.lon }, destPort) : null;
    const estimate = estimatePosition(fix, now, destPort, pos.etaUtc, toDest?.points ?? null);
    const here = estimate && estimate.basis !== "hold" && estimate.basis !== "stale" ? { lat: estimate.lat, lon: estimate.lon } : { lat: pos.lat, lon: pos.lon };
    const track = pos.track ?? [];
    const behind = track.length < 2 && fromPort ? await seaRoute(fromPort, { lat: pos.lat, lon: pos.lon }) : null;
    const ahead = destPort && estimate?.basis !== "arrived" && estimate?.basis !== "stale" ? await seaRoute(here, destPort) : null;
    // Where she went out of range, the line follows a water path or breaks: never straight across land.
    const gaps = track.length >= 2 ? await gapPaths(track) : [];
    const route = routeLine(fix, estimate, fromPort, destPort, {
      track, gapPaths: gaps, behindPath: behind?.points ?? null, toDestPath: toDest?.points ?? null, aheadPath: ahead?.points ?? null,
    });
    const centre = estimate ?? { lat: pos.lat, lon: pos.lon };
    const nearby = nearbyShips(allPositions(), centre, pos.name, now);
    return res.json({
      ok: true,
      tracking: true,
      ship: pos.name,
      cruiseLine: pos.cruiseLine,
      position: { lat: pos.lat, lon: pos.lon },
      courseDeg: pos.cogDeg,
      headingDeg: pos.headingDeg,
      speedKn: pos.sogKn,
      destination: destination
        ? { slug: destination.slug, name: destination.name, lat: destination.lat, lon: destination.lon }
        : null,
      destinationRaw: shown.raw,
      // Only a crew ETA that is still ahead of us, and only for a destination we show. The dead-reckoning
      // above still reads pos.etaUtc: what the marker does is not what this row says.
      etaUtc: shown.contradicted ? null : crewEtaForDisplay(pos.etaUtc, pos.lastPosAt, now),
      // Only a departure time we actually observed (see departureObservedAt), never the clock at the
      // moment a fix was processed. Unknown = null = a dash on the page.
      departed: lastPort && pos.departedObservedAt
        ? { port: lastPort.name, at: pos.departedObservedAt }
        : null,
      lastReportedAt: pos.lastPosAt,
      lastReportedMinAgo: ageMin,
      stale: ageMin > 90, // out of terrestrial AIS coverage — page shows the caveat
      source: pos.lastSource ?? "ais",
      estimate,          // null while the fix is fresh
      route,             // { travelled: [[[lat,lon]...]...] heard runs, between: [[[lat,lon]...]...] water paths where not heard, ahead: [[lat,lon]...] }
      nearby,            // other tracked ships within NEARBY_RADIUS_NM with a recent fix
      nearbyRadiusNm: NEARBY_RADIUS_NM,
      planned,           // the operator's itinerary under way + its stored water route (null when none on file)
    });
  } catch (err) {
    logger.error({ err }, "wms: position failed");
    return res.status(500).json({ ok: false, error: "Position lookup failed" });
  }
});

// ── POST /api/wms/watch — save a sailing + enroll in email updates ───────────
router.post("/wms/watch", async (req: Request, res: Response) => {
  try {
    if (rateLimited(clientIp(req), 10)) return res.status(429).json({ ok: false, error: "Too many attempts" });
    const { email, ship, sailingStart, sailingEnd } = req.body as Record<string, string>;
    const cleanEmail = String(email ?? "").trim().toLowerCase();
    const shipName = String(ship ?? "").trim();
    if (!cleanEmail || !shipName || !sailingStart || !sailingEnd) {
      return res.status(400).json({ ok: false, error: "email, ship, sailingStart, sailingEnd required" });
    }
    const start = Date.parse(sailingStart);
    const end = Date.parse(sailingEnd);
    const today = new Date(new Date().toISOString().slice(0, 10)).getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
      return res.status(400).json({ ok: false, error: "Invalid sailing dates" });
    }
    if (end < today) return res.status(400).json({ ok: false, error: "That sailing has already ended" });
    if (end - start > 40 * 86_400_000) return res.status(400).json({ ok: false, error: "Sailing window too long (40-day max)" });

    const sub = await confirmedSubscriber(cleanEmail);
    if (!sub) return res.status(403).json({ ok: false, error: "subscriber_required" });

    const supabase = getSupabase();
    // Ship must be one we curate (and ideally track).
    const { data: shipRow } = await supabase
      .from("ships").select("name, mmsi").eq("active", true).ilike("name", shipName).maybeSingle();
    if (!shipRow) return res.status(404).json({ ok: false, error: "Unknown ship" });

    // One active watch per subscriber+ship+start date.
    const { data: dupe } = await supabase
      .from("ship_watches")
      .select("id")
      .eq("subscriber_id", sub.id)
      .eq("ship_name", String(shipRow.name))
      .eq("sailing_start", sailingStart)
      .eq("status", "active")
      .maybeSingle();
    if (dupe) return res.json({ ok: true, already: true, watchId: String(dupe.id) });

    const { data: inserted, error: insErr } = await (supabase.from("ship_watches") as ReturnType<typeof supabase.from>)
      .insert({
        subscriber_id: sub.id,
        ship_name: String(shipRow.name),
        sailing_start: sailingStart,
        sailing_end: sailingEnd,
      })
      .select("id")
      .single();
    if (insErr || !inserted) {
      logger.error({ err: insErr }, "wms: watch insert failed");
      return res.status(500).json({ ok: false, error: "Could not save your watch" });
    }

    const watchId = String((inserted as { id: string }).id);
    // Mark's design (2026-09-24): a track request calls Live-AIS once and the
    // ship then stays active for the watch's window. The slot policy already
    // holds a watched ship live; this is the call that starts her off current.
    void refreshStalePosition(String((shipRow as { name: string }).name), "watch").catch(() => false);
    const mail = trackingEmail({
      shipName: String(shipRow.name),
      sailingStart,
      sailingEnd,
      subscriberName: sub.name,
      lang: sub.lang,
      stopUrl: watchStopUrl(watchId),
    });
    await sendMail({ to: cleanEmail, subject: mail.subject, fromName: "Still Afloat Ship Watch", html: mail.html });

    logger.info({ ship: shipRow.name, watchId }, "wms: watch saved");
    return res.json({ ok: true, watchId, tracked: Boolean(shipRow.mmsi) });
  } catch (err) {
    logger.error({ err }, "wms: watch save failed");
    return res.status(500).json({ ok: false, error: "An unexpected error occurred" });
  }
});

// ── GET /api/wms/watch/stop?id=&sig= — one-click stop from any email ─────────
router.get("/wms/watch/stop", async (req: Request, res: Response) => {
  const { id, sig } = req.query as Record<string, string>;
  if (!id || !verifyWatchSig(id, "stop", sig)) {
    return res.redirect("/wheres-my-ship.html?watch=invalid");
  }
  try {
    const supabase = getSupabase();
    await (supabase.from("ship_watches") as ReturnType<typeof supabase.from>)
      .update({ status: "stopped", updated_at: new Date().toISOString() })
      .eq("id", id);
    return res.redirect("/wheres-my-ship.html?watch=stopped");
  } catch (err) {
    logger.error({ err }, "wms: watch stop failed");
    return res.redirect("/wheres-my-ship.html?watch=error");
  }
});

// Debug/ops: current cache freshness across all tracked ships (no positions).
// With the dashboard token the list also carries the held fix itself (lat/lon/speed), so the release
// gate can recompute what the webcams page should say from the SAME positions the page reads — no
// new pull, nothing bought (2026-10-09: positions are only pulled on a tracking request or a storm
// track, by design, so "is a ship in frame" is not a property of the site; "do the cams agree with
// the tracker" is). The public shape is unchanged.
router.get("/wms/health", (req: Request, res: Response) => {
  const withFix = tokenOk(req);
  const ships = allPositions().map((p) => ({
    name: p.name,
    hasFix: p.lat !== null,
    lastPosAt: p.lastPosAt,
    destination: p.destinationSlug,
    unreachable: liveAisUnreachable(p.mmsi),
    ...(withFix ? { lat: p.lat, lon: p.lon, sogKn: p.sogKn, cruiseLine: p.cruiseLine } : {}),
  }));
  res.json({ ok: true, enabled: trackerEnabled(), healthy: trackerHealthy(), ships });
});

export default router;
