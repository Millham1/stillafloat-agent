// Is a storm alert that has not been refreshed lately a fault of the SITE, or is the weather server down?
//
// The scan refreshes an alert its feed still lists, and ends it after three scans that the feed answered
// without listing it. A scan the feed did not answer proves nothing either way, so it must not count here
// either (2026-12-15: NOAA timed out for eight hours and this gate failed a healthy site). What is judged is
// therefore the number of ANSWERED scans since the last refresh, from the scan's own record
// (server/src/lib/storm-feed-health.ts, `scan` in GET /api/storm-alerts).
//
// What still fails: a scan that stopped running, a storm the scan should have ended, a storm it never counted,
// and a feed that has not answered once in two days (no outage lasts that long: the address has moved, and
// that IS the site's to fix).
const HOUR = 3_600_000;
export const FRESH_HOURS = 2.5;      // two hourly scans + 30 minutes
export const SCANS_TO_END = 3;       // MISSING_SCANS_TO_END in server/src/lib/storm-lifecycle.ts
export const DEAD_FEED_HOURS = 48;

/** Which feed carries this alert (storm-lifecycle.ts feedHealthyFor). */
export function feedKey(nhcId) {
  if (/^TWO-/i.test(nhcId)) return nhcId;
  if (/^NWS-/i.test(nhcId)) return "nws";
  return "named";
}

/**
 * @returns {{ ok: boolean, waiting: boolean, why: string }} `waiting` = not refreshed lately, and the reason is
 * the feed, not the site.
 */
export function judgeRefresh(alert, scan, now) {
  const since = Date.parse(alert.last_updated);
  const h = (now - since) / HOUR;
  if (!Number.isFinite(h)) return { ok: false, waiting: false, why: "it carries no readable refresh time" };
  if (h <= FRESH_HOURS) return { ok: true, waiting: false, why: "fresh" };

  const missing = Number(alert.missing_scans) || 0;
  const ending = missing >= 1 && missing < SCANS_TO_END;
  if (ending && h <= 4.5) return { ok: true, waiting: false, why: "on its way to being ended" };

  const feed = scan?.feeds?.[feedKey(alert.nhc_id)];
  const ran = (now - Date.parse(scan?.finishedAt ?? "")) / HOUR;
  if (!feed || !Number.isFinite(ran)) return { ok: false, waiting: false, why: `missing scans: ${missing}; the scan has left no record of its feeds` };
  if (ran > FRESH_HOURS) return { ok: false, waiting: false, why: `the storm scan itself last finished ${ran.toFixed(1)} hours ago` };
  const failing = feed.failingSince ? (now - Date.parse(feed.failingSince)) / HOUR : 0;
  if (failing > DEAD_FEED_HOURS) return { ok: false, waiting: false, why: `its weather feed has not answered once in ${failing.toFixed(0)} hours: that is no outage, the address has probably moved` };

  const answered = (feed.answered ?? []).filter((x) => Date.parse(x) > since).length;
  if (answered >= SCANS_TO_END) return { ok: false, waiting: false, why: `its weather feed answered ${answered} scans since then (missing scans: ${missing}), so it should have been refreshed or ended` };
  if (answered >= 1 && missing === 0) return { ok: false, waiting: false, why: `its weather feed answered ${answered} scan(s) since then, yet the alert was neither refreshed nor counted as missing` };
  return { ok: true, waiting: true, why: `its weather feed has answered only ${answered} scan(s) since then; the site is rightly waiting` };
}
