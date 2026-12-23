// e2e-gate.test.ts — the whole-site suite (e2e/) is held to its own rules INSIDE the unit
// suite, so a broken or hollow check can never merge (Mark, 2026-10-04: "empty is not a
// pass"). This file does not run the checks against a site; it proves the checks are fit to
// run: every check lints, every check can FAIL (vacuity: none passes against a dead, empty,
// hollow or 404 site), the coverage audit is clean (every page/route/job is covered, exempt
// with a reason, or an admitted gap under the ceiling), and known-failures.json names only
// real checks with a reason and a decision.
//
// The e2e modules are plain ESM (.mjs) and are imported at RUNTIME via pathToFileURL, never
// statically: esbuild would otherwise bundle run.mjs and its main() guard into this test.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function findE2E(): string {
  let d = process.cwd();
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(d, "e2e", "run.mjs"))) return path.join(d, "e2e");
    d = path.dirname(d);
  }
  throw new Error(`e2e/run.mjs not found above ${process.cwd()} — run the tests from server/ inside the monorepo`);
}
const e2eDir = findE2E();
const repoRoot = path.dirname(e2eDir);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = (rel: string): Promise<any> => import(pathToFileURL(path.join(e2eDir, rel)).href);

test("every e2e check file loads, exports an array, and every check passes lint", async () => {
  const { loadChecks } = await load("run.mjs");
  const { checks, problems } = await loadChecks(e2eDir);
  assert.deepEqual(problems, [], "lint problems in e2e/checks");
  assert.ok(checks.length >= 100, `expected the whole-site suite (100+ checks), found ${checks.length}`);
  for (const c of checks) {
    assert.ok(c.modes.includes("dev") || c.prodOnlyBecause, `${c.id} skips dev without saying why`);
  }
});

test("known-failures.json is well-formed and names only checks that still exist", async () => {
  const { loadChecks, loadKnownFailures } = await load("run.mjs");
  const { checks } = await loadChecks(e2eDir);
  const known = loadKnownFailures(e2eDir);
  assert.deepEqual(known.problems, [], "every entry needs id, since, reason and decision");
  const ids = new Set(checks.map((c: { id: string }) => c.id));
  for (const k of known.list) {
    assert.ok(ids.has(k.id), `known-failures.json lists "${k.id}", which is no longer a check — remove the entry`);
    assert.match(k.decision, /Mark/, `${k.id}: the decision must say who accepted it (Mark) and when`);
  }
});

test("coverage audit: every page, API route and job is covered, exempt with a reason, or an admitted gap under the ceiling", async () => {
  const { loadChecks } = await load("run.mjs");
  const { collectSurface, loadDeclared, auditCoverage } = await load("surface.mjs");
  const { checks } = await loadChecks(e2eDir);
  const audit = auditCoverage({ surface: collectSurface(repoRoot), declared: loadDeclared(e2eDir), checks });
  assert.deepEqual(audit.problems, [], "coverage problems");
  assert.ok(audit.total > 200, `surface looks truncated: ${audit.total} items`);
  assert.equal(typeof audit.ceiling, "number", "coverage/_ceiling.json must set max_gaps");
  assert.ok(audit.gaps <= audit.ceiling, `${audit.gaps} admitted gaps exceed the ceiling ${audit.ceiling}`);
});

test("vacuity: no check passes against a dead, empty, hollow or 404 site (dev and prod modes)", async () => {
  const { loadChecks } = await load("run.mjs");
  const { hollowChecks } = await load("lib/vacuity.mjs");
  const { checks } = await loadChecks(e2eDir);
  const bad = [...(await hollowChecks(checks, "dev")), ...(await hollowChecks(checks.filter((c: { modes: string[] }) => !c.modes.includes("dev")), "prod"))];
  assert.deepEqual(bad, [], "these checks PASS when the site returns nothing — they test nothing");
});

// Mark 2026-10-11: "im tired of having to wait an hour for every refresh". The hour-long cooldown between
// full sweeps existed because the gate's refusal probes shared one per-address rate-limit bucket (5 an hour).
// Each request now carries its own client address, so there is nothing left to cool down.
test("every request the gate makes is its own visitor to the site's per-address limits", async () => {
  const { Ctx, gateClientAddress } = await load("lib/harness.mjs");
  const seen: Record<string, string>[] = [];
  const fetchImpl = async (_url: string, init: { headers: Record<string, string> }) => {
    seen.push(init.headers);
    return new Response("{}", { status: 200 });
  };
  const t = new Ctx({ mode: "dev", bases: { site: "http://x.invalid" }, fetchImpl });
  for (let i = 0; i < 40; i++) await t.get("/a");
  await t.send("POST", "/b", { body: {} });
  await t.send("POST", "/c", { body: {}, headers: { "x-forwarded-for": "203.0.113.9" } });
  const own = seen.slice(0, 41).map((h) => h["x-forwarded-for"]);
  assert.equal(new Set(own).size, 41, "each request without an address of its own gets a different one");
  for (const a of own) assert.match(a, /^198\.(18|19)\.\d{1,3}\.\d{1,3}$/, `${a} is not in the benchmarking range 198.18.0.0/15`);
  assert.equal(seen[41]["x-forwarded-for"], "203.0.113.9", "a check that sets its own address keeps it");
  assert.match(gateClientAddress(() => 0), /^198\.18\.0\.1$/);
  assert.match(gateClientAddress(() => 0.999), /^198\.19\.255\.254$/);
});

// 2026-12-23 on prod: news.agent-reachable-through-site went red the morning after a quiet scan. The
// scan had run on time, found nothing new and kept the queue (the 12/15 news rules), so the queue was
// 40.2 hours old while its last scan was 16 hours old. The check read the queue's age alone. It now
// reads the last scan's own stamp (checkedAt), so "the scan ran and kept the queue" passes and "no scan
// ran" still fails. The fake site below plays the website routing /review and /api/editorial-queue to
// the news agent; only the two stamps change between cases.
test("news.agent-reachable-through-site: a quiet scan that kept the queue passes, a missed scan fails", async () => {
  const { loadChecks } = await load("run.mjs");
  const { runCheck } = await load("lib/harness.mjs");
  const { checks } = await loadChecks(e2eDir);
  const check = checks.find((c: { id: string }) => c.id === "news.agent-reachable-through-site");
  assert.ok(check, "the check news.agent-reachable-through-site no longer exists");

  const NOW = Date.parse("2026-12-23T05:12:00Z");
  const hoursAgo = (h: number | null) => (h === null ? null : new Date(NOW - h * 3_600_000).toISOString());
  const reviewPage = `<!doctype html><html><head><title>Editorial review</title><meta name="robots" content="noindex, nofollow"></head><body>${"<p>review</p>".repeat(60)}<script>fetch("/api/editorial-queue");fetch("/api/agent-action")</script></body></html>`;
  const answer = (status: number, body: string, type = "application/json") => new Response(body, { status, headers: { "content-type": type } });

  // queueAgeH: hours since the queue was last replaced; scanAgeH: hours since a scan last ran against it
  // (undefined = an agent that sends no checkedAt at all).
  const run = async (queueAgeH: number | null, scanAgeH?: number | null) => {
    const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
      const { pathname } = new URL(url);
      if (pathname === "/review") return answer(200, reviewPage, "text/html");
      if (pathname !== "/api/editorial-queue") return answer(404, JSON.stringify({ success: false, error: "not found" }));
      if (init.headers["x-affiliate-token"] !== "gate-test-token") return answer(401, JSON.stringify({ success: false, error: "Unauthorized" }));
      const queue: Record<string, unknown> = { success: true, generatedAt: hoursAgo(queueAgeH), degradedMode: false, count: 0, stories: [] };
      if (scanAgeH !== undefined) queue.checkedAt = hoursAgo(scanAgeH);
      return answer(200, JSON.stringify(queue));
    };
    return runCheck(check, {
      mode: "prod", token: "gate-test-token", fetchImpl, now: () => NOW,
      bases: { site: "http://site.invalid", news: "http://news.invalid", ops: "http://ops.invalid" },
    });
  };

  // the scan ran within the limit
  assert.equal((await run(16.2, 16.2)).status, "pass", "a scan that replaced the queue 16 hours ago");
  const quiet = await run(40.2, 16.2);
  assert.equal(quiet.status, "pass", `the morning after a quiet scan (queue 40.2 h old, last scan 16.2 h ago): ${quiet.failures.join("; ")}`);
  assert.equal((await run(64.2, 16.2)).status, "pass", "two quiet scans in a row (queue 64.2 h old, last scan 16.2 h ago)");
  assert.equal((await run(100, 35.9)).status, "pass", "a last scan just inside the 36-hour limit");

  // no scan ran within the limit
  const missed = await run(40.2, 40.2);
  assert.equal(missed.status, "fail", "a missed scan (queue and last scan both 40.2 h old) must fail");
  assert.match(missed.failures.join(" "), /last scan.*stale: 40\.2 hours old, limit 36 hours/, "the failure names the last scan and its age");
  assert.equal((await run(64.2, 40.2)).status, "fail", "a missed scan the day after a quiet one (last scan 40.2 h ago) must fail");
  assert.equal((await run(100, 36.1)).status, "fail", "a last scan just outside the 36-hour limit must fail");

  // an agent that says nothing about its last scan is judged on the queue's own age, never waved through
  assert.equal((await run(16.2)).status, "pass", "no checkedAt, queue 16.2 h old");
  assert.equal((await run(40.2)).status, "fail", "no checkedAt, queue 40.2 h old must fail");
  assert.equal((await run(null, null)).status, "fail", "a queue with no stamps at all must fail");
  assert.equal((await run(16.2, null)).status, "pass", "checkedAt null falls back to the queue's own age (16.2 h)");
  assert.equal((await run(40.2, null)).status, "fail", "checkedAt null and a 40.2-hour-old queue must fail");
});
