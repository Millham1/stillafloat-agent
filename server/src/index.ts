import "./env"; // must be first — populates process.env from the shared .env
import app from "./app";
import { logger } from "./lib/logger";
import { checkLiveAisCredits, liveAisEnabled } from "./lib/live-ais";
import { scheduleItineraryRefresh } from "./lib/itinerary-refresh";
import { runDuePosts, feedSinkQueue } from "./lib/social-schedule";
import { runAndDeliverBrief, assembleBrief } from "./lib/brief";
import { pushWaiting } from "./lib/waiting";
import { parseBriefHours, dueBriefHour, slotKey } from "./lib/brief-schedule";
import { runStormScan } from "./lib/storm-agent";
import { scanAndQueue } from "./lib/social-agent";
import { draftNewsletter, saveDraft, loadDraft, sendWeeklyIssue, resumeNewsletterDeliveries, deliveryOpen, confirmedSubscriberCount } from "./lib/newsletter";
import { EMPTY_ISSUE_MESSAGE } from "./lib/newsletter-freshness";
import { notifyMark, reviewUrl, setWaitingHandler } from "./lib/notify";
import { runNewsPrerender } from "./lib/prerender-news";
import { feedDevNewsPool } from "./lib/dev-news-feeder";
import { setSeaRouteLogger } from "./lib/sea-route";
import { runGuidesPrerender } from "./lib/prerender-guides";
import { runCommentaryPrerender } from "./lib/prerender-commentary";
import { writeLlmsTxt } from "./lib/llms-txt";
import { stageWeeklyCommentary, loadCommentaryDraft } from "./lib/commentary-agent";
import { startShipTracker } from "./lib/ship-tracker";
import { runWatchSweep } from "./lib/wms-alerts";
import { sendPendingReminders, archiveStaleUnconfirmed, purgeBounced } from "./lib/subscriber-hygiene";
import { checkPushHealth } from "./lib/push-health";
import { backupDue, runBackup, sealSettingsIfMissing, warnOfProblems } from "./lib/backup";
import { registerJob, runJob, loadJobHealth } from "./lib/job-health";
import { tick as groupJourneyTick } from "./lib/group-journey-run";
import { journeyDeps } from "./lib/group-journey-wire";
import { bookingPaymentTick } from "./lib/booking-store";
import { localToday } from "./lib/group-journey-facts";
import { refreshVisaRequirements, supabaseVisaStore, visaAlerts } from "./lib/visa-requirements";
import { visaCodesOf } from "./lib/visa-fill";
import { getSupabase as visaDb } from "./lib/persistence";
import { createAction } from "./lib/actions";
import { primeWeatherOnBoot, warmWeatherTiles } from "./lib/weather-tiles";

const rawPort = process.env["PORT"] ?? "8080";
const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// The weather tiles and forecasts keep a saved copy of their last good answers (lib/weather-tiles.ts,
// lib/weather-forecast.ts); start reading it now so it is in memory before the first request is answered
// (a request that arrives sooner waits for it, at most a couple of seconds). Never throws, never blocks boot.
void primeWeatherOnBoot().catch((err: unknown) => logger.warn({ err }, "weather: could not prime from the saved copy"));

app.listen(port, "0.0.0.0", () => {
  logger.info({ port }, "Server listening on 0.0.0.0");
  // Build the homepage weather tiles once, a few seconds after boot and off the request path, so the first
  // visitor — and the release gate's settle window after a deploy — finds a fresh payload instead of starting
  // the 24 Open-Meteo calls itself. Not a scheduled job: it runs once, and a failure only means the first
  // visitor's request does it. (index.ts is not loaded by the tests, so tests never start it.)
  setTimeout(() => {
    warmWeatherTiles()
      .then((what) => logger.info({ what }, "weather: boot warm-up done"))
      .catch((err: unknown) => logger.warn({ err }, "weather: boot warm-up failed"));
  }, 3_000).unref();
  // Job-health ledger (lib/job-health.ts): every schedule…() below registers its cadence and
  // runs its tick through runJob(), so GET /api/healthz/jobs can say what last ran and when.
  // Jobs switched off on this box register as disabled with the flag that did it.
  const off = (flag: string) => (process.env[flag] === "1" ? `${flag}=1 on this box` : undefined);
  registerJob("scheduleYouTubeScan", { every: "on boot + every 6h", everyMs: 6 * 3_600_000, disabled: Boolean(off("DISABLE_YOUTUBE_SCAN")), disabledWhy: off("DISABLE_YOUTUBE_SCAN") });
  registerJob("scheduleSocialPoster", { every: "every 10 min", everyMs: 10 * 60_000, disabled: Boolean(off("DISABLE_SOCIAL_POSTER")), disabledWhy: off("DISABLE_SOCIAL_POSTER") });
  registerJob("scheduleDailyBrief", { every: "daily at DAILY_BRIEF_HOURS (polled every 5 min)", everyMs: 24 * 3_600_000, disabled: Boolean(off("DISABLE_DAILY_BRIEF")), disabledWhy: off("DISABLE_DAILY_BRIEF") });
  registerJob("scheduleStormScan", { every: "on boot + hourly", everyMs: 3_600_000, disabled: Boolean(off("DISABLE_STORM_SCAN")), disabledWhy: off("DISABLE_STORM_SCAN") });
  registerJob("scheduleWeeklyMarketing", { every: "daily at WEEKLY_MARKETING_HOUR (polled every 5 min; Tue/Thu/Fri do the weekly work)", everyMs: 24 * 3_600_000, disabled: Boolean(off("DISABLE_WEEKLY_MARKETING")), disabledWhy: off("DISABLE_WEEKLY_MARKETING") });
  registerJob("scheduleNewsletterDelivery", { every: "every 5 min", everyMs: 5 * 60_000 });
  registerJob("schedulePushHealth", { every: "on boot + every 6h", everyMs: 6 * 3_600_000, disabled: Boolean(off("DISABLE_PUSH_HEALTH")), disabledWhy: off("DISABLE_PUSH_HEALTH") });
  registerJob("scheduleNewsPrerender", { every: "on boot + hourly", everyMs: 3_600_000 });
  registerJob("scheduleGuidesPrerender", { every: "on boot + hourly", everyMs: 3_600_000 });
  registerJob("scheduleCommentaryPrerender", { every: "on boot + hourly (and right after a publish or an edit)", everyMs: 3_600_000 });
  registerJob("scheduleWmsAlerts", { every: "hourly (first run 15 min after boot)", everyMs: 3_600_000, disabled: Boolean(off("DISABLE_WMS_ALERTS")), disabledWhy: off("DISABLE_WMS_ALERTS") });
  registerJob("scheduleLiveAisCredits", { every: "on boot + every 4h", everyMs: 4 * 3_600_000, disabled: !liveAisEnabled(), disabledWhy: liveAisEnabled() ? undefined : "no LIVEAIS_API_KEY on this box" });
  registerJob("scheduleSubscriberHygiene", { every: "daily at SUBSCRIBER_HYGIENE_HOUR (polled every 5 min)", everyMs: 24 * 3_600_000, disabled: Boolean(off("DISABLE_SUBSCRIBER_HYGIENE")), disabledWhy: off("DISABLE_SUBSCRIBER_HYGIENE") });
  registerJob("scheduleGroupJourney", { every: "daily at GROUP_JOURNEY_HOUR (polled every 5 min)", everyMs: 24 * 3_600_000, disabled: Boolean(off("DISABLE_GROUP_JOURNEY")), disabledWhy: off("DISABLE_GROUP_JOURNEY") });
  registerJob("scheduleNightlyBackup", { every: "daily at 2:30 AM in TIMEZONE (polled every 5 min)", everyMs: 24 * 3_600_000, disabled: Boolean(off("DISABLE_BACKUP")), disabledWhy: off("DISABLE_BACKUP") });
  registerJob("scheduleVisaRequirements", { every: "on boot + daily (the visa table is reviewed every 90 days)", everyMs: 24 * 3_600_000 });
  void loadJobHealth();
  // Editorial/news is owned entirely by the standalone news agent
  // (:3003, stillafloat-newsagent). The monorepo no longer contains or runs any
  // editorial scan — it only serves the website + dashboard and reads the
  // news agent's published data via the feeds routes.
  // Homepage YouTube section. Independent of the editorial digest (it emails
  // nothing), so it keeps running on prod even after the editorial scan is
  // retired. Disabled on the dev mirror via DISABLE_YOUTUBE_SCAN=1.
  if (process.env["DISABLE_YOUTUBE_SCAN"] === "1") {
    logger.info("YouTube scan scheduler DISABLED (DISABLE_YOUTUBE_SCAN=1)");
  } else {
    scheduleYouTubeScan();
  }
  // Social poster — drips approved/scheduled posts out at their slot times.
  // Disabled on the dev mirror so dev never posts publicly.
  if (process.env["DISABLE_SOCIAL_POSTER"] === "1") {
    logger.info("Social poster DISABLED (DISABLE_SOCIAL_POSTER=1)");
  } else {
    scheduleSocialPoster();
  }
  // Daily brief — assemble + push + email once each morning. Disabled on the dev
  // mirror so the brief isn't sent twice (same pattern as the poster).
  // The "Waiting on you" list is assembled from the brief's sources, which sit above
  // lib/notify.ts; registering the handler here (not importing it there) avoids a cycle.
  // Registered whether or not the scheduled brief is on: an agent's "something new is
  // waiting" must work on every box.
  setWaitingHandler(async (reason) => {
    const brief = await assembleBrief();
    return pushWaiting({ items: brief.sections.waiting, events: brief.counts.events, reason });
  });
  // Refresh the stored brief shortly after boot so the page (and the release gate) see the
  // running build's sections without waiting for the next scheduled slot.
  setTimeout(() => { assembleBrief().catch((err: unknown) => logger.warn({ err }, "startup brief assembly failed")); }, 15_000);
  if (process.env["DISABLE_DAILY_BRIEF"] === "1") {
    logger.info("Daily brief DISABLED (DISABLE_DAILY_BRIEF=1)");
  } else {
    scheduleDailyBrief();
  }
  // Storm-alert scan — pull NHC, draft alerts, nudge Mark to review. Never sends
  // to subscribers on its own (approval-gated). Disabled on the dev mirror so dev
  // never pushes/emails; enable on prod only.
  if (process.env["DISABLE_STORM_SCAN"] === "1") {
    logger.info("Storm-alert scan DISABLED (DISABLE_STORM_SCAN=1)");
  } else {
    scheduleStormScan();
  }
  // Weekly marketing cadence — Monday: scan recent uploads into grounded social
  // drafts; Thursday: assemble the newsletter draft. Both land in the review
  // queue with a push nudge; Mark's approval stays the only human gate.
  // Disabled on the dev mirror so nudges/drafts aren't produced twice.
  if (process.env["DISABLE_WEEKLY_MARKETING"] === "1") {
    logger.info("Weekly marketing cadence DISABLED (DISABLE_WEEKLY_MARKETING=1)");
  } else {
    scheduleWeeklyMarketing();
  }
  // Always on, dev mirror included: a hand-started Approve & Send needs its restart-resume and
  // its one retry wherever it runs. With no open delivery ledger this is two small reads.
  scheduleNewsletterDelivery();
  // Push-channel health. Prod only: the dev mirror shares Mark's inbox, and a
  // dev box with no subscribers is normal, not a fault.
  if (process.env["DISABLE_PUSH_HEALTH"] === "1") {
    logger.info("Push-health check DISABLED (DISABLE_PUSH_HEALTH=1)");
  } else {
    schedulePushHealth();
  }
  // News pre-renderer — writes static, crawlable news pages (SEO). Local file
  // writes only, so it runs on BOTH boxes (dev gets testable pages).
  scheduleNewsPrerender();
  scheduleGuidesPrerender();
  scheduleCommentaryPrerender();
  // Where's-My-Ship AIS tracker — reads the free aisstream.io feed into an
  // in-memory position cache. No-ops without AISSTREAM_API_KEY. Runs on BOTH
  // boxes (each writes only to its own Supabase; dev makes the page testable).
  void startShipTracker();
  // WMS watch alerts — hourly sweep that emails subscribers who saved a
  // sailing. Disabled on the dev mirror so watchers are never emailed twice.
  if (process.env["DISABLE_WMS_ALERTS"] === "1") {
    logger.info("WMS watch alerts DISABLED (DISABLE_WMS_ALERTS=1)");
  } else {
    scheduleWmsAlerts();
  }
  // Subscriber hygiene — daily: reminds never-confirmed subscribers once
  // (3 days after signup), then archives them (21 days, kept for future
  // re-permission marketing, not deleted). Disabled on the dev mirror so
  // subscribers are never reminded/archived twice.
  // Live-AIS credit balance — the paid position lookups run down a prepaid
  // balance that has no expiry and no auto-refill, so running dry is silent:
  // ship positions simply stop refreshing. Watch it and say so in advance.
  scheduleLiveAisCredits();

  // Published itineraries from CruiseMapper. The storm detector judges a
  // "destination change" against the ship's plan, so an empty planned_sailings
  // is what made it guess from AIS port history and file 25 false diversions.
  scheduleItineraryRefresh();
  if (process.env["DISABLE_SUBSCRIBER_HYGIENE"] === "1") {
    logger.info("Subscriber hygiene DISABLED (DISABLE_SUBSCRIBER_HYGIENE=1)");
  } else {
    scheduleSubscriberHygiene();
  }
  if (process.env["DISABLE_GROUP_JOURNEY"] === "1") {
    logger.info("Group journey emails DISABLED (DISABLE_GROUP_JOURNEY=1)");
  } else {
    scheduleGroupJourney();
  }
  // Mark 2026-10-31: the visa requirements table, loaded from the Passport Index dataset and reviewed every 90 days. Runs on
  // every box (it emails nothing and reads one public file).
  scheduleVisaRequirements();
  if (process.env["DISABLE_BACKUP"] === "1") {
    logger.info("Nightly backup DISABLED (DISABLE_BACKUP=1)");
  } else {
    scheduleNightlyBackup();
  }
});

// ── Nightly backup (Mark 2026-12-29: "Yes, build it") ─────────────────────────
// An unpaid Supabase invoice paused both databases that morning and the only copies of the data lived
// inside Supabase. lib/backup.ts copies the database and every stored file to this server each night;
// the AI box at home collects its own copy from here (infra/backup/). The tick also tells Mark when a
// copy is old, missing or out of room: a box that is failing quietly is the thing this must never be.
function scheduleNightlyBackup() {
  const tick = async () => {
    if (await backupDue()) {
      await runJob("scheduleNightlyBackup", async () => {
        const s = await runBackup();
        return { id: s.id, databaseBytes: s.dumpBytes, tables: Object.keys(s.counts).length, files: s.files.count, fileBytes: s.files.bytes };
      }, { logFail: "Nightly backup failed" });
    }
    // a copy taken before the sealing key was set up gets its sealed settings now, not tomorrow night
    if (await sealSettingsIfMissing()) logger.info("Backup: sealed the server's settings beside the newest copy");
    await warnOfProblems();
  };
  const safe = () => { tick().catch((err: unknown) => logger.error({ err }, "Backup tick failed")); };
  // right after a start (a deploy that first brings the sealing key, say), so the report is whole at once
  setTimeout(() => { sealSettingsIfMissing().catch((err: unknown) => logger.error({ err }, "Backup: sealing the settings failed")); }, 5_000);
  setTimeout(safe, 2 * 60_000);
  setInterval(safe, 5 * 60_000);
  logger.info("Nightly backup scheduler active — 2:30 AM, checked every 5 minutes");
}

// ── Visa requirements table (Mark 2026-10-31: "load a table in the DB and set a job to review every 3 months") ──
// lib/visa-requirements.ts: what a U.S. passport needs at every destination, from the Passport Index dataset on GitHub. The
// job runs 20 seconds after boot and then daily; the table is read again only when its rows are due (90 days) or missing, so
// the review is quarterly, and the ledger's result says how many destinations changed. The passport checklist reads the table.
function scheduleVisaRequirements() {
  // the destinations the open groups' itineraries need, beside the standing territory list (lib/visa-requirements.ts)
  const wanted = async (): Promise<string[]> => {
    const g = await visaDb().from("groups").select("id, embark_port, itinerary").not("status", "in", "(cancelled,closed,sailed)");
    const codes = new Set<string>();
    for (const grp of (g.data ?? []) as Array<Record<string, any>>) for (const c of visaCodesOf(grp)) codes.add(c);
    return [...codes];
  };
  const tick = () => runJob("scheduleVisaRequirements", async () => {
    const r = await refreshVisaRequirements(supabaseVisaStore(), fetch, new Date(), "US", { oriznKey: process.env["ORIZN_API_KEY"] || undefined, wanted });
    // Mark 2026-10-31: "Waiting on you" at 180 Orizn destinations, on requirements that moved (Europe), and on a review paused by the quota
    for (const a of visaAlerts(r)) await createAction(a).catch((err: unknown) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, "visa table: the alert row could not be made"));
    const second = { oriznFetched: r.orizn.fetched, oriznRows: r.oriznRows, stillMissing: r.orizn.missing.length, changes: r.changes.length, ...(r.orizn.note ? { oriznNote: r.orizn.note } : {}), ...(r.orizn.remaining !== null ? { oriznQuotaLeft: r.orizn.remaining } : {}) };
    return r.due ? { reviewed: true, destinations: r.rows, changed: r.changed, nextReview: r.next_check_at, ...second } : { reviewed: false, destinations: r.rows, nextReview: r.next_check_at, ...second };
  }, { logFail: "Visa requirements review failed" });
  setTimeout(() => { tick().catch(() => {}); }, 20_000);
  setInterval(() => { tick().catch(() => {}); }, 24 * 3_600_000);
  logger.info("Visa requirements scheduler active — 20 s after boot, then daily; the table is reviewed every 90 days");
}

// ── WMS watch-alert scheduler ─────────────────────────────────────────────────
// Hourly sweep of active ship watches: itinerary changes, weather threats, and
// cruise-line news, emailed via the ops-manager Gmail sender with per-event
// dedup. First tick waits 15 minutes so the AIS cache has positions to check.
function scheduleWmsAlerts() {
  const tick = () => runJob("scheduleWmsAlerts", () => runWatchSweep(), { logFail: "WMS watch sweep failed" });
  setTimeout(() => { tick().catch(() => {}); }, 15 * 60 * 1000);
  setInterval(() => { tick().catch(() => {}); }, 60 * 60 * 1000);
  logger.info("WMS watch-alert scheduler active — hourly");
}

// ── Subscriber hygiene scheduler ──────────────────────────────────────────────
// Fires once per local day at SUBSCRIBER_HYGIENE_HOUR (default 10am, in TIMEZONE).
// Same timezone-gated polling pattern as the daily brief. Order matters: reminders
// run before archiving each tick, so a subscriber always gets the reminder before
// they're ever eligible to be archived (3-day vs 21-day thresholds already keep
// them well apart, this is just belt-and-suspenders).
function scheduleSubscriberHygiene() {
  const TZ = process.env["TIMEZONE"] || "America/New_York";
  const runHour = Number(process.env["SUBSCRIBER_HYGIENE_HOUR"] ?? "10");
  let lastRunDate: string | null = null;

  const localHourDate = (): { hour: number; date: string } => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: TZ, hour12: false, hour: "2-digit",
      year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return { hour: Number(get("hour")) % 24, date: `${get("year")}-${get("month")}-${get("day")}` };
  };

  const tick = async () => {
    const { hour, date } = localHourDate();
    if (hour !== runHour || lastRunDate === date) return;
    lastRunDate = date;
    await runJob("scheduleSubscriberHygiene", async () => {
      const { reminded, failed } = await sendPendingReminders();
      const { archived } = await archiveStaleUnconfirmed();
      // Bounced rows are addresses that do not exist. Nothing cleared them until
      // 2026-08-26, so they accumulated in the table indefinitely.
      const { purged } = await purgeBounced();
      logger.info({ reminded, failed, archived, purged }, "Subscriber hygiene tick complete");
      return { reminded, failed, archived, purged };
    }, { logFail: "Subscriber hygiene tick failed" });
  };

  setInterval(() => { tick().catch(() => {}); }, 5 * 60 * 1000);
  logger.info({ runHour, tz: TZ }, "Subscriber hygiene scheduler active — daily reminder + archive + purge sweep");
}

// ── Group journey scheduler ───────────────────────────────────────────────────
// The emails after the paperwork (migration 0053, lib/group-journey*.ts): the booking confirmation, the 120 / 90 / 45 / 20 / 10 / 5 / 2-day
// messages, payment notices and the nudge for missing details. Once per local day at GROUP_JOURNEY_HOUR (default 9am, in TIMEZONE), and
// again on the same day if the server was down at that hour (hour >= the run hour and today not yet done). The run is safe to repeat: a
// message is claimed by its dedupe key before it is sent, so nothing goes out twice. Only APPROVED templates are sent (Mark 2026-10-02);
// the dev box emails only its test addresses (GROUP_FORMS_MAIL_ALLOW). Off with DISABLE_GROUP_JOURNEY=1.
function scheduleGroupJourney() {
  const TZ = process.env["TIMEZONE"] || "America/New_York";
  const runHour = Number(process.env["GROUP_JOURNEY_HOUR"] ?? "9");
  let lastRunDate: string | null = null;
  let running = false;

  const hourNow = (): number => Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour12: false, hour: "2-digit" }).format(new Date())) % 24;

  const tick = async () => {
    const date = localToday(new Date(), TZ);
    if (running || lastRunDate === date) return;
    const hour = hourNow();
    if (hour < runHour || hour >= 20) return;   // not before the run hour, and a late restart does not mail people at night
    running = true;
    lastRunDate = date;
    try {
      await runJob("scheduleGroupJourney", async () => {
        // Mark's own payment reminders for individual bookings (lib/booking-store.ts); a fault there never holds up the clients' emails
        const pay = await bookingPaymentTick(date).catch((err: unknown) => { logger.error({ err: err instanceof Error ? err.message : String(err) }, "Booking payment reminders failed"); return null; });
        const r = await groupJourneyTick(journeyDeps());
        logger.info({ groups: r.groups, sent: r.sent, failed: r.failed, held: r.held, waiting: r.waiting.length }, "Group journey tick complete");
        if (!pay) r.errors.push("the payment reminders for individual bookings could not be made");
        if (r.errors.length) throw new Error(r.errors.join("; ").slice(0, 400));
        return { groups: r.groups, paymentReminders: pay?.added ?? 0, sent: r.sent, failed: r.failed, held: r.held, waitingOnApproval: r.waiting.length };
      }, { logFail: "Group journey tick failed" });
    } finally {
      running = false;
    }
  };

  setInterval(() => { tick().catch(() => {}); }, 5 * 60 * 1000);
  logger.info({ runHour, tz: TZ }, "Group journey scheduler active — daily, checks every 5m");
}

// ── News pre-render scheduler ─────────────────────────────────────────────────
// Regenerates the static news listing + story pages from platform_state on boot
// (deploys reset the tracked listing pages) and hourly (the newsagent updates
// once a day, so hourly is generous).
setSeaRouteLogger((meta, msg) => logger.warn(meta, msg));

function scheduleNewsPrerender() {
  const tick = () => runJob("scheduleNewsPrerender", async () => {
    // On the dev mirror DEV_NEWS_FEEDER=1 keeps the approved-story pool supplied — when fewer than three
    // approved stories are inside the newsletter's window it approves candidates through the news agent,
    // right before the pages are written, so Thursday's draft always has stories (lib/dev-news-feeder.ts).
    await feedDevNewsPool().catch((err) => logger.warn({ err }, "dev news feeder: could not feed the story pool"));
    return runNewsPrerender();
  }, { logFail: "News prerender tick failed" });
  setTimeout(() => { tick().catch(() => {}); }, 40_000);
  setInterval(() => { tick().catch(() => {}); }, 60 * 60 * 1000);
  logger.info("News prerender scheduler active — on boot + hourly");
}

// ── Commentary prerender scheduler ────────────────────────────────────────────
// Every published commentary as its own page (/commentary/<slug>.html, both languages) and the
// commentary sitemap, rebuilt on boot + hourly. A publish or an edit rebuilds at once
// (routes/commentary.ts); this tick is what puts the pages back after a deploy and what
// catches a rebuild that failed.
function scheduleCommentaryPrerender() {
  const tick = () => runJob("scheduleCommentaryPrerender", () => runCommentaryPrerender(), { logFail: "Commentary prerender tick failed" });
  setTimeout(() => { tick().catch(() => {}); }, 45_000);
  setInterval(() => { tick().catch(() => {}); }, 60 * 60 * 1000);
  logger.info("Commentary prerender scheduler active — on boot + hourly");
}

// ── Cruising Guides prerender scheduler ───────────────────────────────────────
// Evergreen guide pages regenerated from the `guides` data on boot + hourly, the
// same cadence and error-isolation as the news prerender.
function scheduleGuidesPrerender() {
  // /llms.txt lists every guide and news hub, so it is rebuilt right after each
  // guides tick — and once immediately on boot, because it is untracked and a
  // fresh checkout has none until this runs (lib/llms-txt.ts).
  const llms = async () => {
    try {
      const r = await writeLlmsTxt();
      logger.info(r, "llms.txt written");
    } catch (err) {
      logger.error({ err }, "llms.txt write failed");
    }
  };
  const tick = async () => {
    await runJob("scheduleGuidesPrerender", async () => {
      const r = await runGuidesPrerender();
      // Report the SLUG COUNT, not just "complete". A guide written to
      // platform_state is a 404 until this runs, and for the hour in between
      // nothing said which state the site was in — the log line read
      // "guides:5 pages:10" whether or not a sixth guide was waiting.
      logger.info(r, "Guides prerender tick");
      return r;
    }, { logFail: "Guides prerender tick failed" });
    // Isolated from the prerender's outcome: a failed guides tick still leaves
    // the news hubs and the static sections worth refreshing.
    await llms();
  };
  void llms();
  setTimeout(() => { tick().catch(() => {}); }, 50_000);
  setInterval(() => { tick().catch(() => {}); }, 60 * 60 * 1000);
  logger.info("Guides prerender scheduler active — on boot + hourly (llms.txt after each tick)");
}

// ── Live-AIS credit listener ──────────────────────────────────────────────────
// Mark, 2026-09-21: "we need a listener to alert me when credits drop below 50."
//
// Reads the REAL balance from the provider (free, no credits) and pushes ONE alert
// per crossing (see creditAlarm: a latch stops it repeating every tick, and a
// top-up clears the latch so the next crossing speaks again). No-ops without
// LIVEAIS_API_KEY. If the balance cannot be read it says so; it never works one out.
function scheduleLiveAisCredits() {
  if (!liveAisEnabled()) {
    logger.info("Live-AIS credit listener idle — no LIVEAIS_API_KEY");
    return;
  }
  const tick = () => runJob("scheduleLiveAisCredits", async () => {
      const status = await checkLiveAisCredits();
      if (status) logger.info({ creditsRemaining: status.remaining, alertBelow: status.threshold }, "Live-AIS credit check");
      return status ? { creditsRemaining: status.remaining } : null;
  }, { logFail: "Live-AIS credit check failed" });
  setTimeout(() => { tick().catch(() => {}); }, 70_000);
  setInterval(() => { tick().catch(() => {}); }, 4 * 60 * 60 * 1000);
  logger.info("Live-AIS credit listener active — on boot + every 4h");
}

// ── Social poster scheduler ───────────────────────────────────────────────────
// Every 10 minutes, post any scheduled social items whose time has arrived, and resolve any post
// left without an outcome in a batch already marked posted (lib/social-schedule.ts). No-op
// (and harmless) until the Make webhooks are configured — unconfigured posts stay
// scheduled and go out once the env vars land. On the dev mirror SOCIAL_POSTER_SINK=1 sends
// to a test sink instead of Make and keeps its calendar supplied (lib/social-sink.ts).
function scheduleSocialPoster() {
  const tick = () => runJob("scheduleSocialPoster", async () => {
    await feedSinkQueue().catch((err) => logger.warn({ err }, "social poster (dev sink): could not feed the queue"));
    return runDuePosts();
  }, { logFail: "Social poster tick failed" });
  setTimeout(() => { tick().catch(() => {}); }, 20_000);
  setInterval(() => { tick().catch(() => {}); }, 10 * 60 * 1000);
  logger.info("Social poster active — every 10m");
}

// ── YouTube channel scan scheduler ────────────────────────────────────────────
// Keeps the homepage YouTube section current. The scan endpoint refreshes the
// cached video list (newest-first); /api/youtube-featured then surfaces the
// latest upload. Nothing was triggering this after the front/back split, so the
// homepage went stale — run it on boot and every 6 hours.

function scheduleYouTubeScan() {
  const runScan = () => runJob("scheduleYouTubeScan", async () => {
    const res = await fetch(`http://localhost:${port}/api/youtube-scan`);
    const body = await res.json() as { success?: boolean; videos?: unknown[]; error?: string };
    if (!res.ok || body.success === false) throw new Error(`youtube-scan answered ${res.status}: ${body.error ?? ""}`);
    logger.info({ success: body.success, videos: body.videos?.length ?? 0 }, "Scheduled YouTube scan complete");
    return { videos: body.videos?.length ?? 0 };
  }, { logFail: "Scheduled YouTube scan failed" });

  // Initial scan shortly after boot (let the listener settle), then every 6 hours.
  setTimeout(() => { runScan().catch(() => {}); }, 10_000);
  setInterval(() => { runScan().catch(() => {}); }, 6 * 60 * 60 * 1000);
  logger.info("YouTube scan scheduler active — on boot + every 6h");
}

// ── Daily brief scheduler ─────────────────────────────────────────────────────
// Fires at each hour in DAILY_BRIEF_HOURS (default 7am, noon, 4pm, in TIMEZONE;
// Mark, 2026-09-28: "3 times during the work day"). The first slot is the
// morning brief, later ones push as an update. We poll every 5 minutes and gate
// on local hour + date so it's timezone-correct without a scheduling dependency
// — the same approach the Python ops-manager uses.
function scheduleDailyBrief() {
  const TZ = process.env["TIMEZONE"] || "America/New_York";
  const briefHours = parseBriefHours(process.env["DAILY_BRIEF_HOURS"]);
  const sent = new Set<string>();

  const localHourDate = (): { hour: number; date: string } => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: TZ, hour12: false, hour: "2-digit",
      year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return { hour: Number(get("hour")) % 24, date: `${get("year")}-${get("month")}-${get("day")}` };
  };

  const tick = async () => {
    const { hour, date } = localHourDate();
    const slot = dueBriefHour(hour, date, briefHours, sent);
    if (slot === null) return;
    sent.add(slotKey(date, slot));
    await runJob("scheduleDailyBrief", () => runAndDeliverBrief({ update: slot !== briefHours[0] }), { logFail: "Daily brief tick failed" });
  };

  setInterval(() => { tick().catch(() => {}); }, 5 * 60 * 1000);
  logger.info({ briefHours, tz: TZ }, "Daily brief scheduler active — checks every 5m");
}

// ── Weekly marketing scheduler ────────────────────────────────────────────────
// The campaign's standing cadence (goal: $2k/mo, bookings are the KPI):
//   • Monday 09:00 local — social scan: queue grounded draft batches for recent
//     channel uploads (de-duped by videoId+track) + ONE push review nudge.
//   • Tuesday 09:00 local — commentary written from the week's highest-traction story +
//     push nudge asking for Mark's take (weave → publish is his call).
//   • Thursday 09:00 local — newsletter draft (EN; ES once that list exists) +
//     push nudge. Mark can review/edit/send from the review page all Thursday.
//   • Friday 09:00 local — if the draft is still pending, AUTO-SEND it as saved
//     (Mark's 2026-08-29 delegation; NEWSLETTER_AUTOSEND=0 disables).
// Same timezone-gated polling pattern as the daily brief.
function scheduleWeeklyMarketing() {
  const TZ = process.env["TIMEZONE"] || "America/New_York";
  const runHour = Number(process.env["WEEKLY_MARKETING_HOUR"] ?? "9");
  let lastRunDate: string | null = null;

  const localNow = (): { weekday: string; hour: number; date: string } => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: TZ, hour12: false, hour: "2-digit", weekday: "short",
      year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return {
      weekday: get("weekday"),
      hour: Number(get("hour")) % 24,
      date: `${get("year")}-${get("month")}-${get("day")}`,
    };
  };

  let lastNudgeDate: string | null = null;
  let lastScanDate: string | null = null;
  // One retry of a FAILED weekly-work day (Tue commentary / Thu newsletter / Fri auto-send).
  // 2026-10-13: Tuesday's commentary hit max_tokens at 9:04 and lastRunDate was already set, so
  // nothing retried, Mark was not told, and the job sat "overdue" until Wednesday's quiet run.
  let retryDate: string | null = null;
  let retriedDate: string | null = null;

  const tick = async () => {
    const { weekday, hour, date } = localNow();
    // A quiet day's run is only a ledger entry, so it is also recorded from the hour after the run hour:
    // a restart on a Sunday afternoon must not leave the job-health ledger saying "overdue" until Monday.
    if (hour > runHour && lastRunDate !== date && weekday !== "Tue" && weekday !== "Thu" && weekday !== "Fri") {
      lastRunDate = date;
      await runJob("scheduleWeeklyMarketing", async () => ({ weekday, work: "none today" }), { logFail: "Weekly marketing tick failed" });
      return;
    }
    const retryDue = retryDate === date && hour > runHour;
    if ((hour !== runHour && !retryDue) || lastRunDate === date) return;
    // Stale-draft re-nudge, ANY day at the run hour: a commentary draft still waiting
    // on Mark gets one reminder per day until he acts. Born 8/11→8/16: the staging
    // nudge fired while the VAPID keys were empty and the draft sat unseen for five
    // days. One lost notification must never orphan a week's commentary.
    if (lastNudgeDate !== date) {
      lastNudgeDate = date;
      try {
        const stale = await loadCommentaryDraft();
        const ageH = stale ? (Date.now() - Date.parse(stale.generatedAt)) / 3600e3 : 0;
        // COMMENTARY_AUTOPILOT_HOURS > 0: the piece is already written and waiting,
        // so autopilot just publishes it unchanged after that many hours — his 8/16
        // delegation, off by default. Never re-writes here: the draft on screen is
        // the draft that goes out, including any rewrite Mark asked for.
        const autopilotH = Number(process.env["COMMENTARY_AUTOPILOT_HOURS"] ?? "0");
        // A sensitive subject never publishes unread, whatever the autopilot setting:
        // traction is exactly the signal that surfaces crimes-against-children and
        // fatality stories, and a humour-forward brand must not ship one unseen.
        if (stale && stale.status === "drafted" && stale.sensitive && autopilotH > 0 && ageH > autopilotH) {
          void notifyMark({
            kind: "waiting",
            source: "commentary",
            title: "🛑 Commentary held — sensitive subject needs your eyes",
            body: `${stale.suggestedTitle || stale.stories[0]?.title || ""}\nAutopilot will not publish this one.`,
            url: reviewUrl("/api/commentary/review"),
            tag: "commentary-review",
          });
        } else if (stale && stale.status === "drafted" && autopilotH > 0 && ageH > autopilotH) {
          const drafted = stale;
          // publish via the route (self-call) so the ES auto-translate + CMS write
          // stay in exactly one place
          const r = await fetch(`http://127.0.0.1:${port}/api/commentary/publish-draft`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-affiliate-token": process.env["AGENT_APPROVAL_TOKEN"] ?? "",
            },
          });
          void notifyMark({
            kind: r.ok ? "activity" : "fault",
            source: "commentary",
            title: r.ok
              ? "🗣️ Commentary published (no response in time)"
              : "⚠️ Commentary publish FAILED",
            body: drafted.suggestedTitle || "This week's commentary",
            url: r.ok ? "/commentary.html" : reviewUrl("/api/commentary/review"),
            tag: "commentary-review",
          });
        } else if (stale && (stale.status === "awaiting_take" || stale.status === "drafted")
            && ageH > 20) {
          void notifyMark({
            kind: "waiting",
            source: "commentary",
            title: "⏳ Commentary waiting — approve, add your thoughts, or reject",
            body: stale.stories[0]?.title ?? "Staged draft pending",
            url: reviewUrl("/api/commentary/review"),
            tag: "commentary-review",
          });
        }
      } catch { /* reminder is best-effort; the weekly tick below must still run */ }
    }
    // Social scan runs DAILY (Mark 2026-08-16 — the Monday-only scan left a big
    // publish day invisible on Facebook for up to a week, ES worst of all).
    // Cheap: dedups by videoId+track, so quiet days create nothing.
    if (lastScanDate !== date) {
      lastScanDate = date;
      try {
        const created = await scanAndQueue(4);
        if (created.length > 0) {
          logger.info({ created: created.length }, "Daily social scan complete");
          void notifyMark({
            kind: "waiting",
            source: "social",
            title: `📱 ${created.length} new social draft(s) ready (daily scan)`,
            body: created.map((b) => `Track ${b.track}: ${b.title}`).join("\n"),
            url: reviewUrl("/api/social/review"),
            tag: "social-review",
          });
        }
      } catch (err) {
        logger.error({ err }, "Daily social scan failed");
      }
    }
    if (weekday !== "Tue" && weekday !== "Thu" && weekday !== "Fri") {
      // No weekly work today, but the job still RAN: record it, so the job-health ledger (registered as a
      // daily job) is not read as overdue every Sunday-to-Tuesday (found 2026-10-11: vitals.jobs-ran-on-time
      // went red on both boxes because the last recorded run was Friday's).
      lastRunDate = date;
      await runJob("scheduleWeeklyMarketing", async () => ({ weekday, work: "none today" }), { logFail: "Weekly marketing tick failed" });
      return;
    }
    lastRunDate = date;
    const work = weekday === "Tue" ? "the weekly commentary" : weekday === "Thu" ? "the newsletter draft" : "the newsletter auto-send";
    const done = await runJob("scheduleWeeklyMarketing", async () => {
      if (weekday === "Tue") {
        const draft = await stageWeeklyCommentary(); // picks the topic, writes it, nudges
        logger.info(
          { subject: draft.stories[0]?.title, title: draft.suggestedTitle },
          "Weekly commentary written — awaiting Mark's approve / thoughts / reject",
        );
      } else if (weekday === "Fri") {
        // Auto-send (Mark, 2026-08-29): Thursday drafts + nudges; if the draft is
        // still pending by Friday's run hour, send it AS SAVED — including any
        // edits Mark made on the review page (never regenerate here: the
        // cron-clobbers-edits hazard). Already sent → no-op. Disable with
        // NEWSLETTER_AUTOSEND=0.
        if (process.env["NEWSLETTER_AUTOSEND"] !== "0") {
          // One issue, two editions (2026-10-16): English first, Spanish right behind it, never alone.
          // The decision table is lib/newsletter-editions.ts; an empty English issue sends nothing.
          const issue = await sendWeeklyIssue({ auto: true });
          if (issue.plan.englishProblem === "empty") {
            logger.warn({ reason: issue.plan.reason }, "Weekly newsletter NOT auto-sent: the issue has no stories");
            void notifyMark({
              kind: "fault",
              source: "newsletter",
              title: "📨 Newsletter NOT sent: no stories in this week's issue",
              body: EMPTY_ISSUE_MESSAGE,
              url: reviewUrl("/api/newsletter/review?lang=en"),
              tag: "newsletter-review",
            });
          } else {
            logger.info({ plan: issue.plan.reason, en: issue.en, es: issue.es }, "Weekly newsletter Friday fallback");
          }
        }
      } else {
        // Draft each edition someone will actually receive. EN always (the
        // founding list); ES self-activates on its first confirmed subscriber.
        for (const lang of ["en", "es"] as const) {
          if (lang === "es" && (await confirmedSubscriberCount("es")) === 0) continue;
          if (deliveryOpen(await loadDraft(lang))) continue; // last issue still owes someone a retry
          const draft = await draftNewsletter(lang);
          await saveDraft(draft);
          logger.info({ subject: draft.subject, lang }, "Weekly newsletter draft complete");
          // No nudge: the approved commentary IS this issue's story (Mark 2026-11-05), so there is no
          // second approval to ask for. The Friday job sends it; the review page stays reachable.
        }
      }
      return { weekday };
    }, { logFail: "Weekly marketing tick failed" });
    if (done !== undefined) { retryDate = null; return; }
    if (retriedDate !== date) {
      // First failure today: try once more on the next 5-minute tick, even past the run hour.
      retriedDate = date;
      retryDate = date;
      lastRunDate = null;
      logger.warn({ weekday, work }, "Weekly marketing failed — one retry on the next tick");
      return;
    }
    retryDate = null;
    void notifyMark({
      kind: "fault",
      source: "marketing",
      title: `⚠️ ${work[0]!.toUpperCase()}${work.slice(1)} failed twice today`,
      body: "It did not run. The error is on the dashboard's job health; tell Claude to look at it.",
      url: "/brief.html",
      tag: "weekly-marketing-failed",
    });
  };

  setInterval(() => { tick().catch(() => {}); }, 5 * 60 * 1000);
  logger.info({ runHour, tz: TZ }, "Weekly marketing scheduler active — Mon social scan / Tue commentary / Thu newsletter");
}

// ── Newsletter delivery resume ───────────────────────────────────────────────
// A newsletter now goes out one email every 45s, so a send outlives deploy restarts and its one
// retry comes an hour later. The ledger on the draft is the truth; this just keeps it moving.
function scheduleNewsletterDelivery() {
  const tick = () => runJob("scheduleNewsletterDelivery", () => resumeNewsletterDeliveries(), { logFail: "Newsletter delivery resume tick failed" });
  setTimeout(() => { tick().catch(() => {}); }, 90_000);
  setInterval(() => { tick().catch(() => {}); }, 5 * 60 * 1000);
  logger.info("Newsletter delivery scheduler active — resumes interrupted sends, runs the one retry");
}

// ── Storm-alert scan scheduler ────────────────────────────────────────────────
// Pull NHC (active systems + Tropical Weather Outlook) on boot and hourly, draft
// alerts for anything threatening cruising grounds, and nudge Mark to review.
// Approval-gated: this never emails subscribers on its own.
// Push-channel health — the notification channel is the one component whose
// failure hides every other failure, so it gets checked rather than assumed.
// Boot + every 6h. Raises a deduped high-priority action (which reaches email)
// when no device can receive a push.
function schedulePushHealth() {
  const tick = () => runJob("schedulePushHealth", () => checkPushHealth(), { logFail: "Push health tick failed" });
  setTimeout(() => { tick().catch(() => {}); }, 60_000);
  setInterval(() => { tick().catch(() => {}); }, 6 * 60 * 60 * 1000);
  logger.info("Push-health scheduler active — on boot + every 6h");
}

function scheduleStormScan() {
  const tick = () => runJob("scheduleStormScan", async () => {
    const r = await runStormScan();
    if (r.drafted || r.updated) logger.info(r, "Storm scan produced drafts");
    return r;
  }, { logFail: "Storm scan tick failed" });
  setTimeout(() => { tick().catch(() => {}); }, 30_000);
  setInterval(() => { tick().catch(() => {}); }, 60 * 60 * 1000);
  logger.info("Storm-alert scan scheduler active — on boot + hourly");
}
