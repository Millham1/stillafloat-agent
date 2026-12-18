// e2e-newsletter-quick-hits.test.ts — replays 2026-12-17 against the two REAL gate checks.
//
// What happened: one approved story that week (a Celestyal offer) and the draft carried TWO quick
// hits about it, both linking the same /news/ page. audience.newsletter-email and
// flows.newsletter-links counted the email's story links with repeats removed (1) and held that
// against the number of quick hits (2), so both went red on prod although every link worked.
//
// The rule the checks now hold: the email links every story page its quick hits point to. Two hits
// on one story are one page. A hit whose page is not linked in the email, or does not open, still fails.
//
// The checks are run here exactly as the sweep runs them (runCheck), against a small fake site
// that answers only what the two checks ask for. Like e2e-gate.test.ts, the e2e modules are
// imported at runtime, never bundled.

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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = (rel: string): Promise<any> => import(pathToFileURL(path.join(e2eDir, rel)).href);

const SITE = "https://stillafloatcruising.com";
type Lang = "en" | "es";
type Hit = { text: string; url?: string };
const storyUrl = (lang: Lang, slug: string) => `${SITE}${lang === "es" ? "/es" : ""}/news/${slug}.html`;

const FILLER: Record<Lang, string> = {
  en: "A quiet week on the water, and that is no bad thing. The ships went where they said they would, the weather behaved, and the one offer worth a look is below. ",
  es: "Una semana tranquila en el agua, y eso no es nada malo. Los barcos fueron a donde dijeron que irían, el clima se portó bien y la única oferta que vale la pena está aquí abajo. ",
};
const page = (lang: Lang, title: string, body: string, head = "") =>
  `<!doctype html><html lang="${lang}"><head><title>${title}</title>${head}</head><body>${body}<p>${FILLER[lang].repeat(4)}</p></body></html>`;

/** A box whose saved issue carries `hits`. `emailLeavesOut`: story links the email drops; `notPublished`: story pages that 404. */
function fakeSite(hits: Record<Lang, Hit[]>, opts: { emailLeavesOut?: string[]; notPublished?: string[] } = {}) {
  const leftOut = new Set(opts.emailLeavesOut ?? []);
  const gone = new Set((opts.notPublished ?? []).map((u) => new URL(u).pathname));
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const html = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/html" } });
  const email = (lang: Lang) => {
    const es = lang === "es" ? "/es" : "";
    const hitLines = hits[lang]
      .map((h) => (h.url && !leftOut.has(h.url) ? `<p>• <a href="${h.url}?utm_source=newsletter&utm_content=story">${h.text}</a></p>` : `<p>• ${h.text}</p>`))
      .join("");
    return page(lang, "Still Afloat Weekly", `<p>${FILLER[lang].repeat(6)}</p>${hitLines}
      <a href="${SITE}${es}/work-with-mark.html?utm_source=newsletter#contact">Mark</a>
      <a href="${SITE}/api/unsubscribe?email=reader%40example.com&sig=0123456789abcdef01234567">unsubscribe</a>`);
  };
  return async (input: string | URL) => {
    const u = new URL(String(input));
    const lang: Lang = u.searchParams.get("lang") === "es" || u.pathname.startsWith("/es/") ? "es" : "en";
    if (u.pathname === "/api/subscribers") return json({ success: true, subscribers: [{ lang: "en" }, { lang: "es" }] });
    if (u.pathname === "/api/affiliate-items") return json({ success: true, items: [] });
    if (u.pathname === "/api/commentary") return json({ success: true, posts: [] });
    if (u.pathname === "/api/newsletter/draft") {
      return json({ success: true, draft: { subject: "Still Afloat Weekly", lang, status: "pending", generatedAt: new Date().toISOString(), quickHits: hits[lang], storyIds: ["celestyal-wave"] } });
    }
    if (u.pathname === "/api/newsletter/email") return html(email(lang));
    if (/^\/(es\/)?work-with-mark\.html$/.test(u.pathname)) return html(page(lang, "Work with Mark", `<h1>Work with Mark on your next cruise</h1><form id="contact"></form>`));
    if (/^\/(es\/)?news\/[a-z0-9-]+\.html$/.test(u.pathname) && !gone.has(u.pathname)) {
      return html(page(lang, "Celestyal 2027 Wave offer", `<h1>Celestyal opens its 2027 Wave offer</h1>`, `<link rel="canonical" href="${SITE}${u.pathname}">`));
    }
    return json({ success: false, error: "not found" }, 404);
  };
}

const CHECK_IDS = ["audience.newsletter-email", "flows.newsletter-links"];

async function sweep(fetchImpl: ReturnType<typeof fakeSite>, mode: "dev" | "prod" = "prod") {
  const { loadChecks } = await load("run.mjs");
  const { runCheck } = await load("lib/harness.mjs");
  const { checks } = await loadChecks(e2eDir);
  const out: Record<string, { status: string; failures: string[] }> = {};
  for (const id of CHECK_IDS) {
    const check = checks.find((c: { id: string }) => c.id === id);
    assert.ok(check, `${id} is no longer a check — this test replays it`);
    out[id] = await runCheck({ ...check, timeoutMs: 15_000 }, {
      mode, token: "unit-test-token", timeoutMs: 5_000, fetchImpl,
      bases: { site: "http://fake.invalid", news: "http://fake-news.invalid", ops: "http://fake-ops.invalid" },
    });
  }
  return out;
}

const both = (hits: (lang: Lang) => Hit[]): Record<Lang, Hit[]> => ({ en: hits("en"), es: hits("es") });

test("2026-12-17: two quick hits about ONE story, both linking its page, pass both newsletter checks (dev and prod)", async () => {
  const issue = both((lang) => [
    { text: "Celestyal's 2027 Wave offer is open", url: storyUrl(lang, "celestyal-wave-offer-1a2b3c") },
    { text: "What the Celestyal offer includes", url: storyUrl(lang, "celestyal-wave-offer-1a2b3c") },
  ]);
  for (const mode of ["dev", "prod"] as const) {
    const r = await sweep(fakeSite(issue), mode);
    for (const id of CHECK_IDS) assert.equal(r[id].status, "pass", `${id} (${mode}): ${r[id].failures.join(" | ")}`);
  }
});

test("an ordinary week — one quick hit per story, every page linked and live — passes both checks", async () => {
  const issue = both((lang) => [
    { text: "Celestyal's 2027 Wave offer is open", url: storyUrl(lang, "celestyal-wave-offer-1a2b3c") },
    { text: "Muster drills are changing", url: storyUrl(lang, "muster-drills-4d5e6f") },
  ]);
  const r = await sweep(fakeSite(issue));
  for (const id of CHECK_IDS) assert.equal(r[id].status, "pass", `${id}: ${r[id].failures.join(" | ")}`);
});

test("a quick hit whose story link is missing from the email still fails both checks", async () => {
  const issue = both((lang) => [
    { text: "Celestyal's 2027 Wave offer is open", url: storyUrl(lang, "celestyal-wave-offer-1a2b3c") },
    { text: "Muster drills are changing", url: storyUrl(lang, "muster-drills-4d5e6f") },
  ]);
  const r = await sweep(fakeSite(issue, { emailLeavesOut: [storyUrl("en", "muster-drills-4d5e6f"), storyUrl("es", "muster-drills-4d5e6f")] }));
  for (const id of CHECK_IDS) assert.equal(r[id].status, "fail", `${id} passed although a quick hit's story is not linked in the email`);
});

test("two hits on one story plus a hit whose link is missing: the repeat does not hide the missing one", async () => {
  const issue = both((lang) => [
    { text: "Celestyal's 2027 Wave offer is open", url: storyUrl(lang, "celestyal-wave-offer-1a2b3c") },
    { text: "What the Celestyal offer includes", url: storyUrl(lang, "celestyal-wave-offer-1a2b3c") },
    { text: "Muster drills are changing", url: storyUrl(lang, "muster-drills-4d5e6f") },
  ]);
  const r = await sweep(fakeSite(issue, { emailLeavesOut: [storyUrl("en", "muster-drills-4d5e6f"), storyUrl("es", "muster-drills-4d5e6f")] }));
  for (const id of CHECK_IDS) assert.equal(r[id].status, "fail", `${id} passed although a quick hit's story is not linked in the email`);
});

test("a quick hit that links a story page which does not open still fails both checks", async () => {
  const issue = both((lang) => [
    { text: "Celestyal's 2027 Wave offer is open", url: storyUrl(lang, "celestyal-wave-offer-1a2b3c") },
    { text: "What the Celestyal offer includes", url: storyUrl(lang, "celestyal-wave-offer-1a2b3c") },
  ]);
  const r = await sweep(fakeSite(issue, { notPublished: [storyUrl("en", "celestyal-wave-offer-1a2b3c"), storyUrl("es", "celestyal-wave-offer-1a2b3c")] }));
  for (const id of CHECK_IDS) assert.equal(r[id].status, "fail", `${id} passed although the linked story page is a 404`);
});
