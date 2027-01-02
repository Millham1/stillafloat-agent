// e2e-newsletter-es-video.test.ts — replays 2027-01-01 against the REAL gate checks for the two newsletter issues.
//
// What happened: the Spanish edition used to pick a video of its own, and editorial.newsletter-preview-es
// held it to that twice: the Spanish email's video had to be recorded as Spanish, and it had to differ from
// the English issue's. On 2027-01-01 the site changed (Mark: the Spanish edition showed the November drink
// package video over a translated description of the English one): the Spanish edition now carries the
// English issue's video. The check was not changed with it, and dev's whole-site test went to 194 of 195
// on a site that was doing what it should.
//
// The rule the check now holds: a Spanish edition that has not gone out, built from the English issue on
// file, carries that issue's video; the video's language is the English check's to compare. A Spanish
// issue that went out with a video of its own (before the rule) is not rewritten and is still held to Spanish.
//
// The checks are run here exactly as the sweep runs them (runCheck), against a small fake site that
// answers only what they ask for. Like e2e-gate.test.ts, the e2e modules are imported at runtime, never bundled.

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
type Video = { id: string; lang: Lang; title: string };

const MARGARITAVILLE: Video = { id: "jTKUi_3Fk2A", lang: "en", title: "Don't Book a Margaritaville Cruise Until You Watch This" };
const CUBA: Video = { id: "ItimylwFEwQ", lang: "en", title: "U.S. Strikes Cuba: What Happens to Your Cruise" };
const DRINKS_ES: Video = { id: "N3YGsjCaVkI", lang: "es", title: "Cuando el paquete de bebidas cuesta más que el crucero" };
const SHOKZ: Video = { id: "5HuW50Fh12s", lang: "en", title: "Shokz OpenFit: Lost the Charging Case" };

const FILLER: Record<Lang, string> = {
  en: "A quiet week on the water, and that is no bad thing. The ships went where they said they would, the weather behaved, and the one offer worth a look is below. ",
  es: "Una semana tranquila en el agua, y eso no es nada malo. Los barcos fueron a donde dijeron que irían, el clima se portó bien y la única oferta que vale la pena está aquí abajo. ",
};
const page = (lang: Lang, title: string, body: string) =>
  `<!doctype html><html lang="${lang}"><head><title>${title}</title></head><body>${body}<p>${FILLER[lang].repeat(4)}</p></body></html>`;

interface Box {
  /** the video each saved issue carries */
  video: Record<Lang, Video>;
  /** the English and Spanish top-ten lists the site answers (a video outside both has no recorded language to compare) */
  topTen: Record<Lang, Video[]>;
  /** both issues went out already (an issue from before the rule) */
  sent?: boolean;
}

function fakeSite(box: Box) {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const html = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/html" } });
  const image = () => new Response("png", { status: 200, headers: { "content-type": "image/png" } });
  const drafted = new Date().toISOString();
  const status = box.sent ? "sent" : "pending";
  const draft = (lang: Lang) => {
    const v = box.video[lang];
    return {
      subject: lang === "es" ? "Una semana tranquila para los que navegan" : "A quiet week on the water",
      lang, status, generatedAt: drafted, ...(lang === "es" ? { builtFrom: drafted } : {}),
      letter: FILLER[lang], quickHits: [],
      video: { id: v.id, title: v.title, blurb: "", url: `https://www.youtube.com/watch?v=${v.id}&utm_source=newsletter`, thumbnail: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg` },
      ...(box.sent ? { sentAt: drafted, delivery: { finishedAt: drafted, recipients: ["reader@example.com"] } } : {}),
    };
  };
  const email = (lang: Lang) => {
    const es = lang === "es" ? "/es" : "";
    const v = box.video[lang];
    return page(lang, "Still Afloat Weekly", `<p>${FILLER[lang].repeat(3)}</p>
      <img src="${SITE}/assets/images/crab-mascot.png">
      <a href="https://www.youtube.com/watch?v=${v.id}&amp;utm_source=newsletter"><img src="https://i.ytimg.com/vi/${v.id}/hqdefault.jpg"></a>
      <a href="${SITE}${es}/work-with-mark.html?utm_source=newsletter#contact">Mark</a>
      <a href="${SITE}/api/unsubscribe?email=reader%40example.com&amp;sig=0123456789abcdef01234567">unsubscribe</a>`);
  };
  const review = (lang: Lang) => page(lang, `Newsletter Review (${lang.toUpperCase()})`, `<h1>Newsletter Review (${lang.toUpperCase()})</h1>
      <a href="/api/newsletter/review?lang=en&token=x">EN</a> <a href="/api/newsletter/review?lang=es&token=x">ES</a>
      <span>0 quick hits</span> <span class="pill">${status}</span>
      <iframe src="/api/newsletter/email?lang=${lang}&token=x"></iframe>
      ${lang === "en"
        ? `${box.sent ? "" : `<div id="edit"></div>`}<button>Approve &amp; Send</button>`
        : `<p>This page is a preview. The Spanish edition is a build of the English issue and goes out right behind it.</p>`}`);
  return async (input: string | URL) => {
    const u = new URL(String(input));
    const lang: Lang = u.searchParams.get("lang") === "es" || u.pathname.startsWith("/es/") ? "es" : "en";
    if (u.hostname === "www.youtube.com" && u.pathname === "/oembed") {
      const id = new URL(u.searchParams.get("url") ?? "").searchParams.get("v");
      const v = [box.video.en, box.video.es].find((x) => x.id === id);
      return v ? json({ title: v.title }) : json({ error: "not found" }, 404);
    }
    if (u.hostname === "i.ytimg.com") return image();
    if (u.pathname === "/api/newsletter/draft") return json({ success: true, draft: draft(lang) });
    if (u.pathname === "/api/newsletter/email") return html(email(lang));
    if (u.pathname === "/api/newsletter/review") return html(review(lang));
    if (u.pathname === "/api/youtube-featured") return json({ videoId: lang === "es" ? DRINKS_ES.id : SHOKZ.id, lang, title: lang === "es" ? DRINKS_ES.title : SHOKZ.title });
    if (u.pathname === "/api/youtube-top") return json({ success: true, videos: box.topTen[lang] });
    if (u.pathname === "/assets/images/crab-mascot.png") return image();
    if (/^\/(es\/)?work-with-mark\.html$/.test(u.pathname)) return html(page(lang, "Work with Mark", `<h1>Work with Mark on your next cruise</h1><form id="contact"></form>`));
    return json({ success: false, error: "not found" }, 404);
  };
}

const EN_CHECK = "editorial.newsletter-preview-en";
const ES_CHECK = "editorial.newsletter-preview-es";

async function sweep(fetchImpl: ReturnType<typeof fakeSite>, mode: "dev" | "prod" = "prod") {
  const { loadChecks } = await load("run.mjs");
  const { runCheck } = await load("lib/harness.mjs");
  const { checks } = await loadChecks(e2eDir);
  const out: Record<string, { status: string; failures: string[] }> = {};
  for (const id of [EN_CHECK, ES_CHECK]) {
    const check = checks.find((c: { id: string }) => c.id === id);
    assert.ok(check, `${id} is no longer a check — this test replays it`);
    out[id] = await runCheck({ ...check, timeoutMs: 15_000 }, {
      mode, token: "unit-test-token", timeoutMs: 5_000, fetchImpl,
      bases: { site: "http://fake.invalid", news: "http://fake-news.invalid", ops: "http://fake-ops.invalid" },
    });
  }
  return out;
}

const said = (r: { failures: string[] }) => r.failures.join(" | ");

test("the week of 2027-01-07: both issues lead with the newest English video, which tops the English list, and both checks pass (dev and prod)", async () => {
  const box: Box = { video: { en: MARGARITAVILLE, es: MARGARITAVILLE }, topTen: { en: [MARGARITAVILLE, CUBA], es: [DRINKS_ES] } };
  for (const mode of ["dev", "prod"] as const) {
    const r = await sweep(fakeSite(box), mode);
    assert.equal(r[EN_CHECK].status, "pass", `${EN_CHECK} (${mode}): ${said(r[EN_CHECK])}`);
    assert.equal(r[ES_CHECK].status, "pass", `${ES_CHECK} (${mode}): ${said(r[ES_CHECK])}`);
  }
});

test("2027-01-01 on dev: both issues carry the video Mark accepted, which is outside the top ten, and both checks pass", async () => {
  const r = await sweep(fakeSite({ video: { en: CUBA, es: CUBA }, topTen: { en: [MARGARITAVILLE], es: [DRINKS_ES] } }), "dev");
  assert.equal(r[EN_CHECK].status, "pass", said(r[EN_CHECK]));
  assert.equal(r[ES_CHECK].status, "pass", said(r[ES_CHECK]));
});

test("a Spanish edition not yet sent that carries a video of its own fails the Spanish check, and the failure names both videos", async () => {
  const r = await sweep(fakeSite({ video: { en: MARGARITAVILLE, es: DRINKS_ES }, topTen: { en: [MARGARITAVILLE], es: [DRINKS_ES] } }));
  assert.equal(r[EN_CHECK].status, "pass", said(r[EN_CHECK]));
  assert.equal(r[ES_CHECK].status, "fail", "the Spanish check passed although the Spanish edition carries a different video from the English issue");
  assert.match(said(r[ES_CHECK]), new RegExp(`Spanish edition's video.*${MARGARITAVILLE.id}.*${DRINKS_ES.id}`));
});

test("an issue that went out before the rule, each language with its own video in its own language, still passes", async () => {
  const r = await sweep(fakeSite({ video: { en: SHOKZ, es: DRINKS_ES }, topTen: { en: [MARGARITAVILLE], es: [DRINKS_ES] }, sent: true }));
  assert.equal(r[EN_CHECK].status, "pass", said(r[EN_CHECK]));
  assert.equal(r[ES_CHECK].status, "pass", said(r[ES_CHECK]));
});

test("a Spanish issue with a video of its own that is recorded as English still fails (the 2026-07-09 rule, turned around)", async () => {
  const r = await sweep(fakeSite({ video: { en: SHOKZ, es: CUBA }, topTen: { en: [CUBA], es: [DRINKS_ES] }, sent: true }));
  assert.equal(r[ES_CHECK].status, "fail", "the Spanish check passed although the Spanish email's own video is recorded as English");
  assert.match(said(r[ES_CHECK]), /recorded language of the Spanish email's video/);
});

test("an English issue whose video is recorded as Spanish still fails the English check (2026-07-09)", async () => {
  const r = await sweep(fakeSite({ video: { en: DRINKS_ES, es: DRINKS_ES }, topTen: { en: [MARGARITAVILLE], es: [DRINKS_ES] } }));
  assert.equal(r[EN_CHECK].status, "fail", "the English check passed although its video is recorded as Spanish");
  assert.match(said(r[EN_CHECK]), /recorded language of the English email's video/);
});
