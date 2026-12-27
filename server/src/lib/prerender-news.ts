import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "./logger";
import { PATHS, readJson, writeJson } from "./persistence";
import { resolvePublicDir } from "./public-dir";
import { authorRef, publisherRef } from "./site-identity";
import { cleanSlug, hasLang, publishedGuides, toolHrefFor, type Guide } from "./prerender-guides";

// ─────────────────────────────────────────────────────────────────────────────
// News PRE-RENDERER — replaces the JS-built news pages with real static HTML.
//
// The news index (news.html / es/news.html) and per-story detail pages were
// rendered entirely client-side (js/news.js + story.html?id=…), so Google saw
// empty shells and query-param URLs — none of the editorial content was
// indexable. This module renders the same content the JS pages showed, from
// the same platform_state data the newsagent maintains (story-details, with
// per-story *_es overlays), into static files under server/public that nginx
// serves directly:
//
//   /news/<slug>.html        one crawlable page per story (EN)
//   /es/news/<slug>.html     Spanish twin (same slug — hreflang pair)
//   /news.html, /es/news.html   the full listing, overwritten in place
//   /news-sitemap.xml        all story URLs (robots.txt points here)
//   /feed.xml, /es/feed.xml  RSS: the newest stories and every guide
//
// Runs on boot + hourly (the newsagent only updates once a day at 08:00 ET).
// Old story pages are deliberately never deleted — their search value accrues;
// the sitemap always reflects the current story set. Deploys `git reset --hard`
// over the tracked listing pages; the next tick regenerates them.
//
// ARCHIVE MERGE (task 669ea94b): the newsagent's daily sweep now moves stories
// older than 21 days out of story-details into `archive-stories`. The story
// pages are gitignored and regenerated purely from platform_state, so if the
// prerenderer only saw story-details, a redeploy would silently drop every
// archived page — 404ing URLs Google has indexed (GSC news sitemap). To keep
// that SEO asset intact, archived stories are merged back in here: their detail
// pages keep regenerating, they stay in the sitemap, and they remain reachable
// from the listing page, where every story is a card behind "Load More" (see
// ORIGINAL MAPPING below), so no story page loses its internal link.
//
// NOTE: storySlug() has a byte-for-byte twin in public/js/news.js (storySlug)
// so client-rendered cards link to the same static URLs. Change them together.
// ─────────────────────────────────────────────────────────────────────────────

const SITE = "https://stillafloatcruising.com";
const LOGO = `${SITE}/assets/images/still_afloat_logo.png`;

export interface NewsStory {
  id?: string;
  title?: string;
  title_es?: string;
  summary?: string;
  summary_es?: string;
  travelerImpact?: string;
  travelerImpact_es?: string;
  editorialReasoning?: string;
  editorialReasoning_es?: string;
  category?: string;
  impactLevel?: string;
  featured?: boolean;
  image?: string;
  link?: string;
  originalLink?: string;
  sources?: string[];
  sourceAttribution?: string[];
  approvedAt?: string;
  generatedAt?: string;
  /** Stamped by the newsagent's deepen-stories backfill when the body was rewritten. */
  contentUpdatedAt?: string;
  deepenedAt?: string;
}

type Lang = "en" | "es";

// ── slug (twin lives in public/js/news.js) ──────────────────────────────────
function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, "0").slice(-6);
}

// Slug is a pure function of the stable story id (NOT the title — the ES feeds
// overlay Spanish titles onto the same records, so a title-based slug would
// differ between languages). The newsagent's ids are already slug-shaped but
// often embed the source URL ("…-https-cruiserad"); strip that tail for clean
// URLs and disambiguate with a short hash of the full id.
export function storySlug(story: NewsStory): string {
  const raw = String(story.id || "story");
  const base = raw
    .toLowerCase()
    .replace(/-https?-.*$/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 70)
    .replace(/-+$/, "");
  return `${base || "story"}-${djb2(raw)}`;
}

// ── helpers ──────────────────────────────────────────────────────────────────
function escapeHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function pick(story: NewsStory, field: keyof NewsStory, lang: Lang): string {
  if (lang === "es") {
    const es = story[`${String(field)}_es` as keyof NewsStory];
    if (typeof es === "string" && es.trim()) return es;
  }
  const v = story[field];
  return typeof v === "string" ? v : "";
}

function sourceName(story: NewsStory): string {
  const s = story.sources ?? story.sourceAttribution;
  return (Array.isArray(s) && s[0]) || "Still Afloat AI";
}

function metaDescription(story: NewsStory, lang: Lang): string {
  const raw = (pick(story, "travelerImpact", lang) || pick(story, "summary", lang))
    .replace(/\s+/g, " ")
    .trim();
  return raw.length > 158 ? `${raw.slice(0, 155)}…` : raw;
}

// ── per-story SEO overrides ──────────────────────────────────────────────────
// Optional, keyed by story id (platform_state key `seo-overrides`). They tune the
// <title>/meta/OG snippet a page presents to search engines WITHOUT touching the
// visible <h1> headline or the story body. Living under their own key means the
// newsagent's daily story-details rewrite can never clobber them. Any field left
// unset falls back to the normal title/summary behavior.
export interface SeoOverride {
  title?: string; // EN search title (the " | Still Afloat" suffix is added by the template)
  desc?: string; // EN meta description
  title_es?: string; // ES search title
  desc_es?: string; // ES meta description
  bodyHtml?: string; // optional long-form HTML appended below the cliffnote (deep-dive stories)
  bodyHtml_es?: string;
  // Pin a story in or out of the index regardless of the impact rule below
  // (isNoindex). Set by the GSC loop / SEO executor; absent = rule decides.
  noindex?: boolean;
  // Stamped by applySeoOverride on every effective change. Feeds dateModified in
  // the NewsArticle JSON-LD and <lastmod> in the sitemap — before 2026-08-31 a
  // copy rewrite emitted ZERO freshness signal (the Juneau SERP task, 384740f1).
  updatedAt?: string;
}
export type SeoOverrideMap = Record<string, SeoOverride>;

function seoTitleFor(story: NewsStory, lang: Lang, ov?: SeoOverride): string {
  const v = ov && (lang === "es" ? ov.title_es : ov.title);
  if (typeof v === "string" && v.trim()) return v.trim();
  return pick(story, "title", lang);
}

function seoDescFor(story: NewsStory, lang: Lang, ov?: SeoOverride): string {
  const v = ov && (lang === "es" ? ov.desc_es : ov.desc);
  if (typeof v === "string" && v.trim()) return v.trim();
  return metaDescription(story, lang);
}

// ── index policy ─────────────────────────────────────────────────────────────
// 2026-09-09: Search Console showed the site-wide collapse (1,534 → 2 weekly
// impressions, July → September) tracked Google refusing story pages outright —
// "Crawled - currently not indexed" on everything published since mid-August. The
// refused and the indexed pages had the same shape; the grading changed. Low-impact
// stories are the thinnest of the set (press-release news with no traveller
// decision in it) and every refused page in the first sample was one. They stay on
// the feed and in the archive for readers and stop asking Google to grade them.
// An explicit seo-override `noindex` wins either way.
// The depth floor new stories must clear before they publish — the newsagent's
// grounding gate (grounding.ts thinSections: 35 words of what it means for you,
// 70 of Mark's take). A page under it is the shape Google refused in August.
export const DEPTH_FLOOR_IMPACT_WORDS = 35;
export const DEPTH_FLOOR_TAKE_WORDS = 70;
const wordCount = (text: string | undefined): number => String(text || "").trim().split(/\s+/).filter(Boolean).length;

/**
 * Below the floor on the ENGLISH sections, so both languages of a story get the
 * same answer. Measured on prod 2026-09-13: 148 of 314 submitted English story
 * pages were under it, 124 of them from May and June, which the September
 * backfill never reached. Stories the backfill still cannot deepen stay out of
 * the index rather than drag the site's quality down.
 */
export function belowDepthFloor(story: NewsStory): boolean {
  return wordCount(story.travelerImpact) < DEPTH_FLOOR_IMPACT_WORDS || wordCount(story.editorialReasoning) < DEPTH_FLOOR_TAKE_WORDS;
}

export function isNoindex(story: NewsStory, slug: string, lang: Lang, ov?: SeoOverride): boolean {
  // An override pins either way: a thin page still earning search traffic can be kept.
  if (typeof ov?.noindex === "boolean") return ov.noindex;
  if (String(story.impactLevel || "").trim().toLowerCase() === "low") return true;
  if (belowDepthFloor(story)) return true;
  // Zero-intent Carnival-outage ES article — it ranks pos ~36 for "is carnival
  // down", never converts, and only spends crawl budget. Task 2fa90ac7.
  return lang === "es" && slug.startsWith("carnival-s-website-is-down-for-18-hours");
}

/** The freshest "this page's body changed" signal for <lastmod> / dateModified. */
function modifiedAt(story: NewsStory, ov?: SeoOverride): string | undefined {
  const c = story.contentUpdatedAt ? Date.parse(story.contentUpdatedAt) : NaN;
  const o = ov?.updatedAt ? Date.parse(ov.updatedAt) : NaN;
  if (Number.isNaN(c) && Number.isNaN(o)) return undefined;
  if (Number.isNaN(o) || c >= o) return story.contentUpdatedAt;
  return ov?.updatedAt;
}

// The two original sections are paragraphs now (grounding.ts writes 3-4 and 5-7
// sentences; the backfill may carry a blank line between thoughts). Escaped first,
// then split — story text can never open a tag.
export function renderParagraphs(text: string): string {
  return escapeHtml(text)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${p.replace(/\n/g, " ")}</p>`)
    .join("");
}

function fmtDate(iso: string | undefined, lang: Lang): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(lang === "es" ? "es-419" : "en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

interface Badge {
  label: string;
  style: string;
}

// Mirrors badgeConfig() + tier derivation in js/news.js.
function badge(story: NewsStory, lang: Lang): Badge {
  const impact =
    Boolean(story.featured) || String(story.impactLevel || "").toLowerCase().includes("high");
  if (impact) {
    return {
      label: lang === "es" ? "✈️ Impacto en Viajes" : "✈️ Travel Impact",
      style: "background:rgba(255,77,109,.18);color:#ffd5dd;border:1px solid rgba(255,77,109,.34);",
    };
  }
  return {
    label: lang === "es" ? "🚢 Pulso de Cruceros" : "🚢 Cruise Pulse",
    style: "background:rgba(67,97,238,.18);color:#d8e2ff;border:1px solid rgba(67,97,238,.34);",
  };
}

function urls(slug: string): { en: string; es: string } {
  return { en: `${SITE}/news/${slug}.html`, es: `${SITE}/es/news/${slug}.html` };
}

function hreflangLinks(slug: string, lang: Lang): string {
  const u = urls(slug);
  return [
    `<link rel="canonical" href="${lang === "es" ? u.es : u.en}">`,
    `<link rel="alternate" hreflang="en" href="${u.en}">`,
    `<link rel="alternate" hreflang="es" href="${u.es}">`,
    `<link rel="alternate" hreflang="x-default" href="${u.en}">`,
  ].join("\n");
}

// ── story detail page ────────────────────────────────────────────────────────
// Chrome/styles lifted from the existing story.html so the static pages look
// identical to what the JS page rendered.
/**
 * Pick the stories to link from one story, by SUBJECT rather than by recency.
 *
 * Audit 2026-09-20 (task 6a9c9968): every Carnival story linked to the same three stories —
 * the three NEWEST in that hub — because the selection was `stories.filter(sameHub).slice(0, 3)`
 * and `stories` arrives newest-first. So 64 of 67 Carnival pages received no sibling link at all,
 * the link equity pooled on whichever three happened to be latest, and the links said nothing
 * about subject: a Venezia story about a Manhattan terminal pointed at two Galveston stories.
 *
 * Now candidates are scored on shared TITLE terms — ship names, ports, themes — after removing
 * words that carry no signal inside a cruise-news hub ("cruise", "carnival", "guests"...). A
 * story with nothing in common falls back to the most recent, so every page still gets links.
 */
const RELATED_STOPWORDS = new Set([
  "cruise", "cruises", "cruising", "ship", "ships", "guests", "guest", "passengers", "sailing",
  "sailings", "line", "lines", "news", "will", "with", "from", "that", "this", "after", "before",
  "into", "your", "what", "when", "have", "been", "more", "than", "over", "they", "them", "their",
  "about", "could", "would", "should", "carnival", "royal", "caribbean", "norwegian", "princess",
  "holland", "america", "celebrity", "virgin", "disney",
]);

export function relatedTerms(title: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const w of String(title ?? "").toLowerCase().match(/[a-z]{4,}/g) ?? []) {
    if (!RELATED_STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

export function pickRelated<T extends { id?: string; title?: string }>(
  story: T, candidates: readonly T[], limit = 3,
): T[] {
  const mine = relatedTerms(story.title);
  const scored = candidates
    .filter((c) => c.id !== story.id)
    .map((c, i) => {
      let overlap = 0;
      for (const w of relatedTerms(c.title)) if (mine.has(w)) overlap++;
      return { c, overlap, i };
    });
  // subject first; among equals keep the newest (candidates arrive newest-first)
  scored.sort((a, b) => b.overlap - a.overlap || a.i - b.i);
  return scored.slice(0, limit).map((s) => s.c);
}

const STORY_CSS = `:root{--bg:#07111f;--panel:rgba(9,18,34,.84);--border:rgba(255,255,255,.10)}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at top right, rgba(0,119,182,.18), transparent 24%),linear-gradient(to bottom,#040b16 0%,#071523 30%,#0c2035 100%);color:white;font-family:Poppins,sans-serif}.story-page-header{position:relative;height:184px;width:100%}.story-shell{max-width:1100px;margin:auto;padding:0 24px 80px}.hero{width:100%;aspect-ratio:1392/418;max-height:480px;border-radius:34px;overflow:hidden;margin:6px 0 0;background:url('/assets/images/cliffnotes-hero-art.png') center center/cover no-repeat;border:1px solid rgba(255,255,255,.08);box-shadow:0 28px 70px rgba(0,0,0,.42)}.story-card{position:relative;z-index:5;width:100%;margin:20px auto 0;border-radius:34px;background:var(--panel);backdrop-filter:blur(14px);border:1px solid var(--border);overflow:hidden;box-shadow:0 24px 64px rgba(0,0,0,.45)}.story-image{width:100%;max-height:460px;object-fit:cover;display:block}.story-content{padding:38px}.badge{display:inline-flex;align-items:center;gap:8px;padding:8px 16px;border-radius:999px;background:rgba(93,255,154,.12);border:1px solid rgba(93,255,154,.22);color:#bdfdd3;font-size:12px;font-weight:900;letter-spacing:.08em;text-transform:uppercase;margin-bottom:22px}.story-title{font-size:clamp(34px,5vw,64px);line-height:1.05;margin:0 0 18px;font-weight:900}.story-meta{color:rgba(255,255,255,.58);margin-bottom:28px;font-weight:700}.story-summary{font-size:20px;line-height:1.8;color:rgba(255,255,255,.88);margin-bottom:34px}.story-longform{margin-top:14px;font-size:17px;line-height:1.8;color:rgba(255,255,255,.9)}.story-longform h2{font-size:24px;font-weight:800;margin:30px 0 12px;color:#fff}.story-longform h3{font-size:20px;font-weight:800;margin:24px 0 10px;color:#fff}.story-longform p{margin:0 0 15px}.story-longform ul{margin:0 0 16px;padding-left:22px}.story-longform li{margin:0 0 8px}.story-longform strong{color:#fff}.story-longform table{width:100%;border-collapse:collapse;margin:8px 0 20px;font-size:15px;display:block;overflow-x:auto}.story-longform th,.story-longform td{text-align:left;padding:9px 11px;border-bottom:1px solid rgba(255,255,255,.14);vertical-align:top}.story-longform th{color:#bdfdd3;text-transform:uppercase;font-size:12px;letter-spacing:.04em}.traveler-impact-panel{margin-top:28px;padding:22px 26px;border-radius:22px;background:rgba(93,255,154,.07);border:1px solid rgba(93,255,154,.18)}.traveler-impact-panel p{margin:8px 0 0;font-size:17px;line-height:1.7;color:rgba(255,255,255,.88)}.tip-label{font-size:11px;font-weight:900;letter-spacing:.1em;text-transform:uppercase;color:#5dff9a}.editorial-panel{margin-top:18px;padding:24px;border-radius:24px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08)}.editorial-panel .tip-label{color:#7de3ff}.editorial-panel p{margin:8px 0 0;font-size:16px;line-height:1.75;color:rgba(255,255,255,.80);font-style:italic}.actions{display:flex;gap:14px;flex-wrap:wrap;margin-top:30px}.actions a{display:inline-flex;align-items:center;gap:10px;padding:16px 24px;border-radius:999px;text-decoration:none;color:white;font-weight:800;background:linear-gradient(180deg,#0e4672,#0a2748);border:1px solid rgba(102,215,255,.24)}.note{margin-top:30px;padding:18px 22px;border-radius:20px;background:rgba(255,255,255,.05);color:rgba(255,255,255,.70);line-height:1.7;font-size:14px}.related{width:100%;margin:34px auto 0}.related h2{font-size:20px;margin:0 0 14px}.related a{display:block;padding:12px 0;border-bottom:1px solid rgba(255,255,255,.10);color:white;text-decoration:none;font-weight:700;line-height:1.4}.related a:hover{color:#5dff9a}footer{text-align:center;padding:40px 20px 60px;color:rgba(255,255,255,.52)}@media(max-width:1200px){.story-page-header{height:150px}}@media(max-width:860px){.story-page-header{height:74px}.story-card{margin-top:-16px;width:96%}.story-content{padding:26px}}`;

const L = {
  en: {
    impactLabel: "💡 What This Means For You",
    editorialLabel: "📝 Mark's Take",
    readOriginal: "Read Full Article",
    backToFeed: "Return to Feed",
    related: "More cruise news",
    note: "Still Afloat curates and summarizes cruise industry developments, travel disruptions, weather impacts and destination intelligence while crediting and linking directly to original publishers.",
    // <title>/meta name what searchers type ("cruise news", "carnival cruise news",
    // port changes, weather) — the old "Travel Pulse" phrasing matched nothing
    // (GSC 28d: pos 49-96, 0.8% CTR). H1 keeps the brand line. Agent task 2026-09-06.
    feedTitle: "Cruise News Today: Ship Delays, Port Changes & Weather Alerts | Still Afloat",
    // H1 and intro name the search itself, "latest cruise news" (approved search
    // batch 2026-11-28, task 3c7d7d64): the page was shown for it and never clicked.
    feedH1: "Latest Cruise News",
    feedIntro:
      "Today's cruise news across every major line: delays, port changes, weather and new fees, each one with what it means for the sailing.",
    feedSignature: "💡 What This Means For You is on every story: the part about the sailing, not the headline.",
    feedUpdated: "Updated",
    feedByLine: "Latest by line:",
    feedDesc:
      "Cruise news for passengers, updated daily: ship delays, port changes, weather impacts and disruptions across Carnival, Royal Caribbean, Norwegian, Princess and more — curated by Still Afloat.",
    loadMore: "Load More Stories",
    openDetail: "Open Story Detail →",
    feedPath: "/news.html",
    ctaTitle: "Planning a cruise?",
    ctaBody:
      "Talk to Mark — a real cruise advisor who's sailed it himself, not a call center. Honest picks, no pressure, and no booking fees to you.",
    ctaButton: "Work with Mark →",
    ctaHref: "/work-with-mark.html",
    planTitle: "Planning & booking",
    planAllGuides: "All cruising guides →",
    planGuidesHref: "/guides.html",
    planBefore: "Before the sailing:",
    planWeather: "Port weather forecasts",
    planWeatherHref: "/weather.html",
    planWebcams: "Live port webcams",
    planWebcamsHref: "/webcams.html",
    otherLang: "Leer en español →",
    storyWebcams: "Cruise port webcams: see the port live →",
    rssTitle: "Still Afloat: cruise news and guides",
    rssDesc: "The newest cruise news from Still Afloat, each story with what it means for the sailing, plus the cruising guides.",
    rssPath: "/feed.xml",
  },
  es: {
    impactLabel: "💡 Lo que esto significa para ti",
    editorialLabel: "🎙️ Por qué importa",
    readOriginal: "Leer el artículo original (en inglés)",
    backToFeed: "Volver a noticias",
    related: "Más noticias de cruceros",
    note: "Still Afloat cura y resume novedades de la industria de cruceros, interrupciones de viaje, impactos del clima e inteligencia de destinos, siempre acreditando y enlazando directamente a los editores originales.",
    feedTitle: "Noticias de Cruceros Hoy: Retrasos, Cambios de Puerto y Alertas de Clima | Still Afloat",
    feedH1: "Últimas Noticias de Cruceros",
    feedIntro:
      "Las noticias de cruceros de hoy en todas las navieras principales: retrasos, cambios de puerto, clima y tarifas nuevas, cada una con lo que significa para el viaje.",
    feedSignature: "💡 Lo que esto significa para ti está en cada historia: la parte que habla del viaje, no del titular.",
    feedUpdated: "Actualizado",
    feedByLine: "Lo último por naviera:",
    feedDesc:
      "Noticias de cruceros para pasajeros, actualizadas a diario: retrasos de barcos, cambios de puerto, impactos del clima e interrupciones en Carnival, Royal Caribbean, Norwegian, Princess y más — curadas por Still Afloat.",
    loadMore: "Cargar más historias",
    openDetail: "Ver detalle →",
    feedPath: "/es/news.html",
    ctaTitle: "¿Estás planeando un crucero?",
    ctaBody:
      "Habla con Mark — un asesor de cruceros de verdad que los ha navegado, no un centro de llamadas. Recomendaciones honestas, sin presión y sin costo para ti.",
    ctaButton: "Trabaja con Mark →",
    ctaHref: "/es/work-with-mark.html",
    planTitle: "Planifica tu crucero con Mark",
    planAllGuides: "Todas las guías de crucero →",
    planGuidesHref: "/es/guides.html",
    planBefore: "Antes de zarpar:",
    planWeather: "Clima en los puertos",
    planWeatherHref: "/es/weather.html",
    planWebcams: "Cámaras de puertos en vivo",
    planWebcamsHref: "/es/webcams.html",
    otherLang: "Read in English →",
    storyWebcams: "Cámaras de puertos de cruceros: mira el puerto en vivo →",
    rssTitle: "Still Afloat: noticias y guías de cruceros",
    rssDesc: "Las noticias de cruceros más recientes de Still Afloat, cada una con lo que significa para el viaje, y las guías de crucero.",
    rssPath: "/es/feed.xml",
  },
} as const;

/** The feed's <link> tag, for every page head that should announce it. */
export function rssLinkTag(lang: Lang): string {
  const t = L[lang];
  return `<link rel="alternate" type="application/rss+xml" title="${escapeHtml(t.rssTitle)}" href="${SITE}${t.rssPath}">`;
}

// A story that mentions a port links to the live port cameras (approved search
// batch 2026-12-13, task 335c384d): /webcams.html sat at place 79 for its own
// name with no link from any story.
const MENTIONS_PORT = /\b(ports?|harbou?rs?|terminals?|piers?|puertos?)\b/i;
export function mentionsPort(story: NewsStory): boolean {
  return MENTIONS_PORT.test(`${story.title ?? ""} ${story.summary ?? ""} ${story.travelerImpact ?? ""}`);
}

// Contextual affiliate link (task be5a6de7, 2026-08-31): every story page
// carries ONE gear link into the affiliate sub-page matching its category --
// internal links from the news surface into the affiliate funnel. Quieter
// than the Work-with-Mark button by design: advisor voice, no second pitch.
function gearLinkFor(story: NewsStory, lang: Lang): { href: string; label: string } {
  const page = ((): string => {
    switch (story.category) {
      case "Aviation": return "air-travel";
      case "Health & Safety": return "health-at-sea";
      case "Weather & Disruption": return "cabin-essentials";
      case "Tourism": return "cruise-fun";
      default: return "great-ideas";
    }
  })();
  const labels: Record<string, { en: string; es: string }> = {
    "air-travel": { en: "Smarter air-travel gear for the flights either side →", es: "Equipo inteligente para los vuelos de ida y vuelta →" },
    "health-at-sea": { en: "The health-at-sea gear worth packing →", es: "El equipo de salud en el mar que vale la pena empacar →" },
    "cabin-essentials": { en: "Cabin essentials for when plans change at sea →", es: "Esenciales de camarote para cuando los planes cambian en el mar →" },
    "cruise-fun": { en: "Gear that makes port days better →", es: "Equipo que mejora los días en puerto →" },
    "great-ideas": { en: "Gear worth its suitcase space →", es: "Equipo que se gana su lugar en la maleta →" },
  };
  const l = labels[page] ?? labels["great-ideas"];
  const href = (lang === "es" ? "/es/affiliate/" : "/affiliate/") + page + ".html";
  return { href, label: lang === "es" ? l.es : l.en };
}

function jsonLd(story: NewsStory, slug: string, lang: Lang, ov?: SeoOverride): string {
  const u = urls(slug);
  const data: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "NewsArticle",
    // The override IS the search-facing headline. Before 2026-08-31 the
    // <title> carried the override while this headline kept the raw story
    // title, so Google read two disagreeing signals on rewritten pages.
    headline: seoTitleFor(story, lang, ov),
    description: seoDescFor(story, lang, ov),
    datePublished: story.approvedAt || story.generatedAt || undefined,
    ...(modifiedAt(story, ov) ? { dateModified: modifiedAt(story, ov) } : {}),
    inLanguage: lang === "es" ? "es-419" : "en-US",
    mainEntityOfPage: lang === "es" ? u.es : u.en,
    isBasedOn: story.originalLink || story.link || undefined,
    // Mark is the author and Still Afloat the publisher — the same @ids the
    // static pages declare in full (lib/site-identity.ts).
    author: [authorRef()],
    publisher: publisherRef(),
  };
  if (story.image) data["image"] = [story.image];
  // JSON-LD lives inside a <script> tag: escape "<" so story text can never
  // break out of it.
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

export function storyPageHtml(
  story: NewsStory,
  slug: string,
  lang: Lang,
  related: NewsStory[],
  ov?: SeoOverride,
  /** The per-line hubs this story belongs to — its way back up to the line. */
  hubs: readonly NewsHub[] = [],
): string {
  const t = L[lang];
  const u = urls(slug);
  const self = lang === "es" ? u.es : u.en;
  const noindex = isNoindex(story, slug, lang, ov);
  // A cliffnote is a dead end without a way up to its line: a reader who came for
  // a Carnival story wants the rest of the Carnival news, and the link is also how
  // a crawler finds the hub from 300 story pages rather than from the feed alone.
  const hubLinks = hubs
    .slice(0, 2)
    .map((h) => `<a href="${hubPath(h.slug, lang)}">${escapeHtml(h[lang].moreNews)}</a>`)
    .join("\n");
  const relatedHeading = hubs.length === 1 && hubs[0] ? hubs[0][lang].moreNews : t.related;
  // `title` is the on-page <h1> headline (unchanged); `seoTitle` is what search
  // engines see in <title>/OG — the two differ only when an SEO override is set.
  const title = escapeHtml(pick(story, "title", lang));
  const seoTitle = escapeHtml(seoTitleFor(story, lang, ov));
  const desc = escapeHtml(seoDescFor(story, lang, ov));
  const summary = escapeHtml(pick(story, "summary", lang));
  const impact = renderParagraphs(pick(story, "travelerImpact", lang));
  const editorial = renderParagraphs(pick(story, "editorialReasoning", lang));
  const longform = (ov && (lang === "es" ? ov.bodyHtml_es : ov.bodyHtml)) || ""; // trusted HTML — deep-dive body
  const original = escapeHtml(story.originalLink || story.link || "");
  const b = badge(story, lang);
  const date = fmtDate(story.approvedAt || story.generatedAt, lang);
  const gear = gearLinkFor(story, lang);
  const metaLine = [escapeHtml(sourceName(story)), date, escapeHtml(story.impactLevel || "")]
    .filter(Boolean)
    .join(" · ");

  const relatedHtml = related.length
    ? `<section class="related"><h2>${escapeHtml(relatedHeading)}</h2>${related
        .map((r) => {
          const rs = storySlug(r);
          const href = lang === "es" ? `/es/news/${rs}.html` : `/news/${rs}.html`;
          return `<a href="${href}">${escapeHtml(pick(r, "title", lang))}</a>`;
        })
        .join("")}</section>`
    : "";

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${seoTitle} | Still Afloat</title>
<meta name="description" content="${desc}">
${noindex ? '<meta name="robots" content="noindex">' : ""}
${hreflangLinks(slug, lang)}
<meta property="og:type" content="article">
<meta property="og:site_name" content="Still Afloat Cruising">
<meta property="og:url" content="${self}">
<meta property="og:title" content="${seoTitle}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${story.image ? escapeHtml(story.image) : LOGO}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${seoTitle}">
<meta name="twitter:description" content="${desc}">
${rssLinkTag(lang)}
<link rel="stylesheet" href="/css/styles.css">
<script type="application/ld+json">${jsonLd(story, slug, lang, ov)}</script>
<style>${STORY_CSS}</style>
</head>
<body>
<header class="story-page-header"><div id="navbar-container"></div></header>
<div class="story-shell">
<section class="hero"></section>
<article class="story-card">
${story.image ? `<img class="story-image" src="${escapeHtml(story.image)}" alt="${title}" loading="lazy">` : ""}
<div class="story-content">
<div class="badge" style="${b.style}">${b.label}</div>
<h1 class="story-title">${title}</h1>
<div class="story-meta">${metaLine}</div>
<div class="story-summary">${summary}</div>
${impact ? `<div class="traveler-impact-panel"><div class="tip-label">${t.impactLabel}</div>${impact}</div>` : ""}
${editorial ? `<div class="editorial-panel"><div class="tip-label">${t.editorialLabel}</div>${editorial}</div>` : ""}
${longform ? `<div class="story-longform">${longform}</div>` : ""}
<div class="actions">
${original ? `<a href="${original}" target="_blank" rel="noopener noreferrer">${t.readOriginal}</a>` : ""}
${hubLinks}
<a href="${t.feedPath}">${t.backToFeed}</a>
</div>
<div class="note">${t.note}</div>
</div>
</article>
<section class="story-cta" style="max-width:1100px;width:92%;margin:26px auto 0;padding:28px 30px;border-radius:26px;background:linear-gradient(135deg,rgba(93,255,154,.10),rgba(0,119,182,.12));border:1px solid rgba(93,255,154,.24);text-align:center;box-shadow:0 12px 32px rgba(0,0,0,.24)">
<h2 style="margin:0 0 8px;font-size:24px;font-weight:900;color:#fff">${t.ctaTitle}</h2>
<p style="margin:0 auto 18px;max-width:560px;color:rgba(255,255,255,.84);line-height:1.65">${t.ctaBody}</p>
<a href="${t.ctaHref}" style="display:inline-block;padding:14px 30px;border-radius:16px;background:linear-gradient(135deg,#0077b6,#023e6e);color:#5dff9a;font-weight:800;text-decoration:none;box-shadow:0 10px 28px rgba(0,0,0,.30)">${t.ctaButton}</a>
<p style="margin:16px 0 0;font-size:16px"><a href="${gear.href}" style="color:#7de3ff;font-weight:700;text-decoration:none">🧳 ${gear.label}</a></p>
${mentionsPort(story) ? `<p style="margin:10px 0 0;font-size:16px"><a href="${t.planWebcamsHref}" style="color:#7de3ff;font-weight:700;text-decoration:none">📹 ${t.storyWebcams}</a></p>` : ""}
</section>
${relatedHtml}
</div>
<footer>© 2026 Still Afloat LLC — Cruise smarter. Laugh more. <img src="/assets/images/stay-afloat-text.png" alt="Stay Afloat" class="brand-img-sm"></footer>
<script src="/components/navbar.js?v=20261228-commentary"></script>
</body>
</html>`;
}

// ── listing page (overwrites news.html / es/news.html in place) ──────────────
// ── Per-line hubs ────────────────────────────────────────────────────────────
// "carnival cruise news" is 22,200 US searches a month and "royal caribbean
// news" 18,100, and until now nothing on the site answered either: the stories
// existed but only ever appeared mixed together on /news.html. See news-hubs.ts.
import { NEWS_HUBS, storiesForHub, hubPath, MIN_HUB_STORIES, type NewsHub } from "./news-hubs";
import { classifyStories, storiesByAssignment, type HubAssignments } from "./news-hub-classifier";

const FEED_CSS = `body{background:radial-gradient(circle at top right, rgba(0,119,182,0.24), transparent 28%),radial-gradient(circle at left center, rgba(93,255,154,0.10), transparent 30%),linear-gradient(to bottom,#06111f 0%,#0b2238 35%,#102f4d 100%);min-height:100vh;color:white}.news-page-header{position:relative;height:110px;width:100%}.news-wrap{max-width:1100px;margin:auto;padding:24px 22px 70px}.news-panel{margin-bottom:26px;padding:22px 24px;border-radius:26px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.10);backdrop-filter:blur(16px);box-shadow:0 18px 44px rgba(0,0,0,.24)}.news-panel h1{margin:0 0 12px;font-size:44px;line-height:1}.news-panel p{margin:0;color:rgba(255,255,255,.72);line-height:1.6}article.story{margin-bottom:18px;padding:20px 22px;border-radius:22px;background:rgba(210,230,255,0.10);backdrop-filter:blur(14px);border:1px solid rgba(255,255,255,.08);box-shadow:0 8px 22px rgba(0,0,0,.16);transition:all .22s ease}article.story:hover{transform:translateY(-4px);box-shadow:0 18px 38px rgba(0,0,0,.24);border-color:rgba(93,255,154,.24)}article.story h2{font-size:22px;line-height:1.28;margin:0 0 10px}article.story h2 a{color:white;text-decoration:none}article.story h2 a:hover{color:#5dff9a}article.story p{line-height:1.55;color:rgba(255,255,255,.76);margin:0 0 14px;font-size:15px}article.story .more{color:#7de3ff;font-weight:800;text-decoration:none;font-size:14px}
article.story p.means-label{color:#ffd21f;font-weight:800;font-size:13px;letter-spacing:.06em;text-transform:uppercase;margin:0 0 4px}
.news-panel p.feed-signature{display:inline-block;margin:6px 0 4px;padding:8px 14px;border-radius:12px;background:rgba(255,210,31,.12);border:1px solid rgba(255,210,31,.35);color:#ffe58a;font-weight:700;font-size:15px}.story-top{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px}.pill{padding:4px 10px;border-radius:999px;font-size:11px;font-weight:800;letter-spacing:.03em}.src{font-size:11px;font-weight:800;color:rgba(255,255,255,.62);text-transform:uppercase;letter-spacing:.05em}.when{font-size:11px;color:rgba(255,255,255,.52);font-weight:700}.js article.story.is-later{display:none}.load-more-wrap{display:none;justify-content:center;margin-top:28px}.js .load-more-wrap{display:flex}.load-more{display:inline-flex;align-items:center;gap:10px;background:linear-gradient(180deg,rgba(9,72,117,.96),rgba(4,33,66,.96));color:#fff;border:none;border-radius:20px;padding:16px 28px;font-size:15px;font-weight:800;cursor:pointer;box-shadow:0 12px 28px rgba(0,0,0,.28);font-family:inherit}.load-more:hover{filter:brightness(1.12)}footer{padding:30px 20px 50px;text-align:center;color:rgba(255,255,255,.52)}.news-cols{display:grid;grid-template-columns:minmax(0,1fr) 236px;gap:26px;align-items:start}.news-col-main{min-width:0}.hub-rail{position:sticky;top:18px;padding:18px 20px 14px;border-radius:20px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.10);backdrop-filter:blur(14px);box-shadow:0 10px 26px rgba(0,0,0,.18)}.hub-rail h2{margin:0 0 8px;font-size:12px;font-weight:800;letter-spacing:.07em;text-transform:uppercase;color:rgba(255,255,255,.60)}.hub-rail a{display:block;padding:8px 0;color:#bdfdd3;text-decoration:none;font-weight:700;font-size:15px;line-height:1.35;border-bottom:1px solid rgba(255,255,255,.07)}.hub-rail a:last-child{border-bottom:0}.hub-rail a:hover{color:#5dff9a}.hub-rail a[aria-current="page"]{color:#fff}.hub-rail{max-height:calc(100vh - 36px);overflow-y:auto}.feed-updated{margin:12px 0 0!important;font-size:14px;font-weight:700;color:rgba(255,255,255,.62)!important}.feed-lines{margin:10px 0 0!important;font-size:15px;line-height:1.9!important}.feed-lines a{color:#bdfdd3;font-weight:700;text-decoration:none;white-space:nowrap}.feed-lines a:hover{color:#5dff9a}.feed-lines .sep{color:rgba(255,255,255,.35);margin:0 7px}.crumbs{display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap;margin:0 0 14px;font-size:15px;font-weight:700}.crumbs a{color:#7de3ff;text-decoration:none}.hub-note{box-sizing:border-box;margin:0 0 26px;padding:24px 26px;border-radius:22px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);box-shadow:0 8px 22px rgba(0,0,0,.16)}.hub-note h2{margin:0 0 6px;font-size:24px;line-height:1.25;color:#fff}.hub-note h3{margin:20px 0 8px;font-size:20px;color:#fff}.hub-note-date{margin:0 0 14px;font-size:15px;font-weight:700;color:rgba(255,255,255,.62)}.hub-note p,.hub-note li{font-size:18px;line-height:1.7;color:rgba(255,255,255,.88)}.hub-note p{margin:0 0 14px}.hub-note ul{margin:0 0 14px;padding-left:22px}.hub-note li{margin:0 0 8px}.hub-note p:last-child,.hub-note ul:last-child{margin-bottom:0}.hub-note a{color:#7de3ff;font-weight:700}.hub-note strong{color:#fff}.plan-block{box-sizing:border-box;max-width:1100px;width:100%;margin:30px auto 0;padding:28px 30px;border-radius:26px;background:linear-gradient(135deg,rgba(93,255,154,.10),rgba(0,119,182,.12));border:1px solid rgba(93,255,154,.24);box-shadow:0 12px 32px rgba(0,0,0,.24)}.plan-block h2{margin:0 0 8px;font-size:24px;font-weight:900;color:#fff;text-align:center}.plan-block .plan-lead{margin:0 auto 18px;max-width:560px;font-size:18px;color:rgba(255,255,255,.84);line-height:1.65;text-align:center}.plan-guides{list-style:none;margin:0 0 18px;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:10px}.plan-guides a{box-sizing:border-box;display:block;height:100%;padding:13px 16px;border-radius:14px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);color:#fff;font-weight:700;font-size:18px;line-height:1.35;text-decoration:none}.plan-guides a:hover{border-color:rgba(93,255,154,.40);color:#5dff9a}.plan-actions{display:flex;justify-content:center;align-items:center;gap:18px;flex-wrap:wrap}.plan-actions .btn{display:inline-block;padding:14px 30px;border-radius:16px;background:linear-gradient(135deg,#0077b6,#023e6e);color:#5dff9a;font-weight:800;text-decoration:none;box-shadow:0 10px 28px rgba(0,0,0,.30)}.plan-actions .all{color:#7de3ff;font-weight:800;text-decoration:none;font-size:16px}.plan-before{margin:18px 0 0;text-align:center;font-size:15px;color:rgba(255,255,255,.72)}.plan-before a{color:#7de3ff;font-weight:700;text-decoration:none;margin-left:10px;white-space:nowrap}@media(max-width:900px){.news-cols{display:flex;flex-direction:column}.hub-rail{order:-1;position:static;margin:0 0 18px;padding:14px 18px 10px}.hub-rail h2{margin:0 0 4px}.hub-rail a{display:inline-block;border-bottom:0;padding:5px 0;margin-right:16px}.hub-rail{max-height:none;overflow-y:visible}}@media(max-width:768px){.news-page-header{height:70px}.news-wrap{padding:16px 14px 50px}.news-panel{padding:18px 16px;border-radius:18px}.news-panel h1{font-size:26px}.news-panel p{font-size:15px}}`;

// ── ORIGINAL MAPPING (Mark, 2026-09-13) ─────────────────────────────────────
// news.html is the homepage's news compilation with every approved story in it,
// and "Open Story Detail" opens the cliffnote: Mark's paragraph of the gist, then
// what it means for you, his take, and the link to the source.
//
// On 2026-07-13 (f96a9de) the card was switched to the FULL gist paragraph, with
// "richer static text is better SEO" as the reason. That put the cliffnote on
// the feed and left the story page repeating it. It is reversed here, and it
// also serves the SEO goal better than it did: the pages Google refused in
// August were thin STORY pages, and the gist now lives only on its own page.
//
// The card carries the opening of `travelerImpact` — the field the original
// page used — cut on a sentence boundary. Every story is a card, ten at a time
// behind Load More as the original page did; all cards are in the HTML, so a
// crawler still reaches every story page from here.

/** How far a card's teaser may run. Tune here, never in the template. */
export const CARD_TEASER_CHARS = 260;
/** Cards shown at first, and revealed per "Load More" click — the original batch. */
export const FEED_BATCH = 10;
/** Stories named in a hub page's ItemList markup. */
const ITEMLIST_MAX = 20;

// A period after these is not the end of a sentence.
const ABBREVIATION_END = /\b(?:U\.S|U\.K|EE\.UU|St|Sta|Dr|Mr|Mrs|Ms|Sr|Sra|Srta|Jr|No|vs|approx|Inc|Ltd|Co|Corp|Ave|Mt|Ft|Capt|Gen|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|a\.m|p\.m)\.$/i;

/**
 * The opening of a paragraph, as whole sentences up to `max` characters. Only a
 * single sentence longer than `max` is ever cut, and then on a word, with "…".
 */
export function teaser(text: string, max: number = CARD_TEASER_CHARS): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const pieces = clean.split(/(?<=[.!?…])\s+(?=[\p{Lu}¿¡"“‘(\d])/u);
  const sentences: string[] = [];
  for (const piece of pieces) {
    const prev = sentences[sentences.length - 1];
    if (prev !== undefined && ABBREVIATION_END.test(prev)) sentences[sentences.length - 1] = `${prev} ${piece}`;
    else sentences.push(piece);
  }
  let out = "";
  for (const sentence of sentences) {
    const next = out ? `${out} ${sentence}` : sentence;
    if (out && next.length > max) break;
    out = next;
    if (out.length >= max) break;
  }
  if (out.length <= max) return out;
  const cut = out.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  const trimmed = space > max * 0.6 ? cut.slice(0, space) : cut;
  return `${trimmed.replace(/[\s,;:–—-]+$/, "")}…`;
}

/** The card paragraph: never the gist, which belongs to the story page. */
export function cardTeaser(story: NewsStory, lang: Lang): string {
  const source =
    pick(story, "travelerImpact", lang) ||
    pick(story, "editorialReasoning", lang) ||
    pick(story, "summary", lang); // last resort, so a card is never blank
  return teaser(source);
}

/** Every story as a card: the first FEED_BATCH visible, the rest behind Load More. */
function cardListHtml(stories: NewsStory[], lang: Lang): string {
  return stories
    .map((story, i) => storyCardHtml(story, lang, i >= FEED_BATCH))
    .join("\n");
}

function loadMoreHtml(total: number, lang: Lang): string {
  if (total <= FEED_BATCH) return "";
  const t = L[lang];
  return `<div class="load-more-wrap"><button type="button" class="load-more" id="load-more-news">${t.loadMore}</button></div>
<script>
(function () {
  var button = document.getElementById("load-more-news");
  if (!button) return;
  button.addEventListener("click", function () {
    var hidden = document.querySelectorAll("article.story.is-later");
    for (var i = 0; i < hidden.length && i < ${FEED_BATCH}; i++) hidden[i].classList.remove("is-later");
    if (hidden.length <= ${FEED_BATCH}) button.parentNode.removeChild(button);
  });
})();
</script>`;
}

// Set before the body parses, so later cards never flash open and then collapse.
// Without JavaScript the class is never set and every card simply shows.
const JS_FLAG = `<script>document.documentElement.classList.add("js")</script>`;

function storyHref(story: NewsStory, lang: Lang): string {
  const slug = storySlug(story);
  return lang === "es" ? `/es/news/${slug}.html` : `/news/${slug}.html`;
}

/** One story card. The FULL cliffnote, untruncated — Mark: the listing must
 *  carry the cliffnotes, not one-line teasers. Richer static text is also better
 *  SEO, so the goals align. Shared by the feed and the per-line hubs.
 *  No outlet name on the card (Mark 2026-11-23): the credit and the link to the
 *  original article live on the story page, not on the listing. */
function storyCardHtml(story: NewsStory, lang: Lang, later = false): string {
  const t = L[lang];
  const href = storyHref(story, lang);
  const b = badge(story, lang);
  const date = fmtDate(story.approvedAt || story.generatedAt, lang);
  const desc = escapeHtml(cardTeaser(story, lang));
  // Mark 2026-12-26 (site audit, "make the passenger impact your signature"): a card whose paragraph IS the
  // story's "what this means for you" says so, under the same label the story page uses. A card that had to
  // fall back to Mark's take or the gist carries no label: the label never sits on other text.
  const means = pick(story, "travelerImpact", lang).trim() ? `<p class="means-label">${t.impactLabel}</p>\n` : "";
  return `<article class="story${later ? " is-later" : ""}">
<div class="story-top"><div><span class="pill" style="${b.style}">${b.label}</span></div>${date ? `<span class="when">${date}</span>` : ""}</div>
<h2><a href="${href}">${escapeHtml(pick(story, "title", lang))}</a></h2>
${means}<p>${desc}</p>
<a class="more" href="${href}">${t.openDetail}</a>
</article>`;
}

/** The four guides that answer the booking questions, in the order a first-timer asks them. */
export const PLANNING_GUIDE_SLUGS = [
  "do-i-need-a-travel-agent-to-book-a-cruise",
  "is-it-less-expensive-to-book-a-cruise-through-a-travel-advisor",
  "how-to-choose-your-first-cruise",
  "cruise-protection-vs-travel-insurance",
] as const;

/** Those guides, as far as they are published in this language, in that order. */
export function planningGuides(guides: readonly Guide[], lang: Lang): Array<{ href: string; title: string }> {
  const out: Array<{ href: string; title: string }> = [];
  for (const slug of PLANNING_GUIDE_SLUGS) {
    const g = guides.find((x) => cleanSlug(x) === slug);
    if (!g || toolHrefFor(g, lang) || !hasLang(g, lang)) continue;
    const title = String((lang === "es" ? g.title_es : g.title) ?? "").trim();
    out.push({ href: `${lang === "es" ? "/es" : ""}/guides/${slug}.html`, title });
  }
  return out;
}

/**
 * "Planning & booking": the advisor CTA every news surface carries, with the
 * booking guides, the guides index and the two port tools beside it.
 *
 * The news feed is the page Google shows most, and until 2026-12-14 it linked no
 * guide, no Work with Mark and neither port tool, in either language (approved
 * search batches 2026-11-28 to 2026-12-05: tasks 63fc5d4f, 6818d14d, bfb5cbb2).
 * With no guides to list it is the plain CTA with the index link, never an empty box.
 */
export function planBlockHtml(
  lang: Lang,
  guides: readonly Guide[] = [],
  /** The feed names the block; a line hub keeps the question its CTA always asked. */
  heading: "feed" | "hub" = "feed",
): string {
  const t = L[lang];
  const title = heading === "hub" ? t.ctaTitle : t.planTitle;
  const links = planningGuides(guides, lang);
  const list = links.length
    ? `<ul class="plan-guides">${links.map((g) => `<li><a href="${g.href}">${escapeHtml(g.title)}</a></li>`).join("")}</ul>`
    : "";
  return `<section class="plan-block" aria-label="${escapeHtml(title)}">
<h2>${escapeHtml(title)}</h2>
<p class="plan-lead">${t.ctaBody}</p>
${list}
<div class="plan-actions"><a class="btn" href="${t.ctaHref}">${t.ctaButton}</a><a class="all" href="${t.planGuidesHref}">${t.planAllGuides}</a></div>
<p class="plan-before">${t.planBefore}<a href="${t.planWeatherHref}">${t.planWeather}</a><a href="${t.planWebcamsHref}">${t.planWebcams}</a></p>
</section>`;
}

/**
 * Links to the per-line hubs, as a plain list down the right-hand rail.
 * It rides beside the stories rather than above them: a reader scanning the
 * feed should not have to scroll past a block of navigation to reach the news,
 * and a crawler still finds every hub from the feed and from every hub page.
 */
/**
 * The lines with enough coverage to have a page, best-covered first.
 *
 * Every line that has a page is listed. Until 2026-12-14 the rail stopped at the
 * 14 best-covered, so which of the smaller lines had a link from the feed changed
 * with the week's stories: Marella had a page and a sitemap entry and no link at
 * all, and TUI and P&O came and went (approved search batch 2026-12-10, task
 * 6d7487eb). A hub page nothing links to is one Google has no reason to fetch.
 */
export function railHubs(stories: NewsStory[], hubAssignments: HubAssignments = {}): NewsHub[] {
  return NEWS_HUBS
    .map((h) => ({ hub: h, n: storiesByAssignment(stories, h, hubAssignments).length }))
    .filter((x) => x.n >= MIN_HUB_STORIES)
    .sort((a, b) => b.n - a.n || a.hub.line.localeCompare(b.hub.line))
    .map((x) => x.hub);
}

/**
 * The lines that have a hub page right now: enough stories to be a real page.
 * One answer for the hub pages, the links on story pages and the sitemap, so a
 * story never links to a hub that is not there (2026-12-06: Regent fell to two
 * stories; its old page stayed on disk, frozen, and llms.txt kept listing it).
 */
export function liveHubSlugs(stories: NewsStory[], hubAssignments: HubAssignments = {}): Set<string> {
  return new Set(
    NEWS_HUBS
      .filter((h) => storiesByAssignment(stories, h, hubAssignments).length >= MIN_HUB_STORIES)
      .map((h) => h.slug),
  );
}

export function hubRailHtml(
  stories: NewsStory[],
  lang: Lang,
  hubAssignments: HubAssignments = {},
  /** The hub being viewed, so the rail marks where the reader already is. */
  currentSlug?: string,
): string {
  const live = railHubs(stories, hubAssignments);
  if (!live.length) return "";
  const label = lang === "es" ? "Noticias por naviera" : "News by cruise line";
  const links = live
    .map((h) => {
      const current = h.slug === currentSlug ? ' aria-current="page"' : "";
      return `<a href="${hubPath(h.slug, lang)}"${current}>${escapeHtml(h[lang].name)}</a>`;
    })
    .join("\n");
  return `<aside class="hub-rail" aria-label="${label}">
<h2>${label}</h2>
${links}
</aside>`;
}

/**
 * A per-line hub: everything we have run about one cruise line, newest first.
 * Structurally the feed page, with the line's own title, intro, breadcrumb and
 * CollectionPage markup so the query it answers is unambiguous to a crawler.
 */
/**
 * A dated written section on a line's hub: the one place a hub says something of
 * its own instead of listing stories. Stored per hub in platform_state
 * `news-hub-notes` ({ notes: { <hub slug>: HubNote[] } }), written only with words
 * Mark has approved. `html` / `html_es` are TRUSTED attribute-light HTML, like a
 * guide body. A note shows in a language only when it has a heading and a body
 * there, so an untranslated note never puts English on a Spanish hub.
 */
export type HubNote = {
  heading?: string;
  heading_es?: string;
  html?: string;
  html_es?: string;
  /** ISO date the words were last checked; shown to the reader. */
  updatedAt?: string;
};
export type HubNoteMap = Record<string, HubNote[]>;

export function hubNotesFor(map: unknown, slug: string): HubNote[] {
  const notes = map && typeof map === "object" ? (map as { notes?: unknown }).notes : undefined;
  const list = notes && typeof notes === "object" ? (notes as Record<string, unknown>)[slug] : undefined;
  return Array.isArray(list) ? (list.filter((n) => n && typeof n === "object") as HubNote[]) : [];
}

export function hubNotesHtml(notes: readonly HubNote[], lang: Lang): string {
  const t = L[lang];
  return notes
    .map((n) => {
      const heading = String((lang === "es" ? n.heading_es : n.heading) || "").trim();
      const body = String((lang === "es" ? n.html_es : n.html) || "").trim();
      if (!heading || !body) return "";
      const date = fmtDate(n.updatedAt, lang);
      return `<section class="hub-note"><h2>${escapeHtml(heading)}</h2>${
        date ? `<p class="hub-note-date">${t.feedUpdated} ${date}</p>` : ""
      }${body}</section>`;
    })
    .join("");
}

export function hubPageHtml(
  hub: NewsHub,
  stories: NewsStory[],
  lang: Lang,
  /** Pre-rendered rail of sibling lines — built from the FULL feed, not this hub's slice. */
  rail = "",
  /** Published guides, for the planning block under the stories. */
  guides: readonly Guide[] = [],
  /** Dated written sections for this line (see HubNote); none = the hub as it always was. */
  notes: readonly HubNote[] = [],
): string {
  const c = hub[lang];
  const t = L[lang];
  const self = `${SITE}${hubPath(hub.slug, lang)}`;
  const other = `${SITE}${hubPath(hub.slug, lang === "es" ? "en" : "es")}`;
  const cards = cardListHtml(stories, lang);
  const loadMore = loadMoreHtml(stories.length, lang);
  const feedHref = lang === "es" ? L.es.feedPath : L.en.feedPath;
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "CollectionPage",
        "@id": self,
        url: self,
        name: c.h1,
        description: c.desc,
        inLanguage: lang,
        about: { "@type": "Organization", name: hub.line },
        isPartOf: { "@type": "WebSite", name: "Still Afloat Cruising", url: SITE },
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: t.feedH1, item: `${SITE}${feedHref}` },
          { "@type": "ListItem", position: 2, name: c.h1, item: self },
        ],
      },
      {
        "@type": "ItemList",
        itemListOrder: "https://schema.org/ItemListOrderDescending",
        numberOfItems: stories.length,
        itemListElement: stories.slice(0, ITEMLIST_MAX).map((s, i) => ({
          "@type": "ListItem",
          position: i + 1,
          url: `${SITE}${storyHref(s, lang)}`,
          name: pick(s, "title", lang),
        })),
      },
    ],
  });
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(c.title)}</title>
<meta name="description" content="${escapeHtml(c.desc)}">
<link rel="canonical" href="${self}">
<link rel="alternate" hreflang="${lang}" href="${self}">
<link rel="alternate" hreflang="${lang === "es" ? "en" : "es"}" href="${other}">
<link rel="alternate" hreflang="x-default" href="${SITE}${hubPath(hub.slug, "en")}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Still Afloat Cruising">
<meta property="og:url" content="${self}">
<meta property="og:title" content="${escapeHtml(c.title)}">
<meta property="og:description" content="${escapeHtml(c.desc)}">
<meta property="og:image" content="${LOGO}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(c.title)}">
<meta name="twitter:description" content="${escapeHtml(c.desc)}">
${rssLinkTag(lang)}
<link rel="stylesheet" href="/css/styles.css">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css">
<style>${FEED_CSS}</style>
${JS_FLAG}
<script type="application/ld+json">${jsonLd}</script>
</head>
<body>
<header class="news-page-header">
  <div id="navbar-container"></div>
</header>
<main class="news-wrap">
<nav aria-label="Breadcrumb" class="crumbs"><a href="${feedHref}">← ${escapeHtml(c.back)}</a><a href="${hubPath(hub.slug, lang === "es" ? "en" : "es")}" hreflang="${lang === "es" ? "en" : "es"}" lang="${lang === "es" ? "en" : "es"}">${t.otherLang}</a></nav>
<div class="news-panel">
<h1>${escapeHtml(c.h1)}</h1>
<p style="font-size:18px">${escapeHtml(c.intro)}</p>
</div>
<div class="news-cols">
<div class="news-col-main">
${hubNotesHtml(notes, lang)}<h2 style="margin:0 0 14px;font-size:20px">${escapeHtml(c.latest)}</h2>
${cards}
${loadMore}
${planBlockHtml(lang, guides, "hub")}
</div>
${rail}
</div>
</main>
<footer>© 2026 Still Afloat LLC — Cruise smarter. Laugh more. <img src="/assets/images/stay-afloat-text.png" alt="Stay Afloat" class="brand-img-sm"></footer>
<script src="/components/navbar.js?v=20261228-commentary"></script>
</body>
</html>`;
}

/** How many lines the feed's intro names; the rail beside the stories lists them all. */
const FEED_INTRO_LINES = 8;

export function feedPageHtml(
  stories: NewsStory[],
  lang: Lang,
  hubAssignments: HubAssignments = {},
  /** Published guides, for the planning block under the stories. */
  guides: readonly Guide[] = [],
): string {
  const t = L[lang];
  const self = `${SITE}${t.feedPath}`;
  const other = lang === "es" ? `${SITE}${L.en.feedPath}` : `${SITE}${L.es.feedPath}`;
  const cards = cardListHtml(stories, lang);
  const loadMore = loadMoreHtml(stories.length, lang);
  // The date under the intro is the newest story's, never the hour the page was
  // rebuilt: the page is rewritten every hour whether or not anything is new.
  const newest = fmtDate(stories[0]?.approvedAt || stories[0]?.generatedAt, lang);
  const lines = railHubs(stories, hubAssignments).slice(0, FEED_INTRO_LINES);
  const lineLinks = lines
    .map((h) => `<a href="${hubPath(h.slug, lang)}">${escapeHtml(h[lang].h1)}</a>`)
    .join('<span class="sep">·</span> '); // the space is the line-break opportunity: the names themselves never wrap

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${t.feedTitle}</title>
<meta name="description" content="${t.feedDesc}">
<link rel="canonical" href="${self}">
<link rel="alternate" hreflang="${lang}" href="${self}">
<link rel="alternate" hreflang="${lang === "es" ? "en" : "es"}" href="${other}">
<link rel="alternate" hreflang="x-default" href="${SITE}${L.en.feedPath}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Still Afloat Cruising">
<meta property="og:url" content="${self}">
<meta property="og:title" content="${t.feedTitle}">
<meta property="og:description" content="${t.feedDesc}">
<meta property="og:image" content="${LOGO}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${t.feedTitle}">
<meta name="twitter:description" content="${t.feedDesc}">
${rssLinkTag(lang)}
<link rel="stylesheet" href="/css/styles.css">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css">
<style>${FEED_CSS}</style>
${JS_FLAG}
</head>
<body>
<header class="news-page-header">
  <div id="navbar-container"></div>
</header>
<main class="news-wrap">
<div class="news-panel">
<h1>${t.feedH1}</h1>
<p>${t.feedIntro}</p>
<p class="feed-signature">${t.feedSignature}</p>
${newest ? `<p class="feed-updated">${t.feedUpdated} ${newest}</p>` : ""}
${lineLinks ? `<p class="feed-lines">${t.feedByLine} ${lineLinks}</p>` : ""}
</div>
<div class="news-cols">
<div class="news-col-main">
${cards}
${loadMore}
${planBlockHtml(lang, guides)}
</div>
${hubRailHtml(stories, lang, hubAssignments)}
</div>
</main>
<footer>© 2026 Still Afloat LLC — Cruise smarter. Laugh more. <img src="/assets/images/stay-afloat-text.png" alt="Stay Afloat" class="brand-img-sm"></footer>
<script src="/components/navbar.js?v=20261228-commentary"></script>
</body>
</html>`;
}

// ── sitemap ──────────────────────────────────────────────────────────────────
export function sitemapXml(stories: NewsStory[], seoOverrides: SeoOverrideMap = {}, hubAssignments: HubAssignments = {}): string {
  const entries: string[] = [];
  const day = (iso?: string): string => {
    const d = iso ? new Date(iso) : new Date();
    return (Number.isNaN(d.getTime()) ? new Date() : d).toISOString().slice(0, 10);
  };
  const newest = stories[0]?.approvedAt;
  entries.push(
    `<url><loc>${SITE}/news.html</loc><lastmod>${day(newest)}</lastmod><changefreq>daily</changefreq></url>`,
    `<url><loc>${SITE}/es/news.html</loc><lastmod>${day(newest)}</lastmod><changefreq>daily</changefreq></url>`,
  );
  // Per-line hubs, once the line has enough coverage to be a real page. Their
  // lastmod is the newest story ON THAT LINE, so a hub is only re-read when its
  // own line has moved.
  for (const hub of NEWS_HUBS) {
    const hubStories = storiesByAssignment(stories, hub, hubAssignments);
    if (hubStories.length < MIN_HUB_STORIES) continue;
    const hubMod = day(hubStories[0]?.approvedAt || hubStories[0]?.generatedAt);
    entries.push(
      `<url><loc>${SITE}${hubPath(hub.slug, "en")}</loc><lastmod>${hubMod}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>`,
      `<url><loc>${SITE}${hubPath(hub.slug, "es")}</loc><lastmod>${hubMod}</lastmod><changefreq>daily</changefreq><priority>0.7</priority></url>`,
    );
  }
  // Google News eligibility window: <news:news> only on articles published in
  // the last 48h (per the News sitemap spec — older entries stay plain URLs).
  // Before 2026-08-31 this file carried no news namespace at all, so the site
  // could not compete for Top Stories / News-carousel slots it may be losing
  // clicks to (the Juneau SERP task, 384740f1).
  const NEWS_WINDOW_MS = 48 * 60 * 60 * 1000;
  const xmlEsc = (t: string): string =>
    t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const newsBlock = (story: NewsStory, lang: Lang): string => {
    const pub = story.approvedAt || story.generatedAt;
    if (!pub || Date.now() - new Date(pub).getTime() > NEWS_WINDOW_MS) return "";
    const title = xmlEsc(pick(story, "title", lang));
    return (
      `<news:news><news:publication><news:name>Still Afloat Cruising</news:name>` +
      `<news:language>${lang}</news:language></news:publication>` +
      `<news:publication_date>${pub}</news:publication_date>` +
      `<news:title>${title}</news:title></news:news>`
    );
  };
  for (const story of stories) {
    const slug = storySlug(story);
    const u = urls(slug);
    const ov = story.id ? seoOverrides[story.id] : undefined;
    // A body rewrite or an SEO-override rewrite is a real modification — surface
    // it as freshness so the page is re-read.
    const lastmod = day(modifiedAt(story, ov) || story.approvedAt || story.generatedAt);
    // A noindex page listed in the sitemap is a contradiction Google reports as an
    // error ("Submitted URL marked noindex"); it is simply not submitted.
    if (!isNoindex(story, slug, "en", ov)) {
      entries.push(`<url><loc>${u.en}</loc><lastmod>${lastmod}</lastmod>${newsBlock(story, "en")}</url>`);
    }
    if (!isNoindex(story, slug, "es", ov)) {
      entries.push(`<url><loc>${u.es}</loc><lastmod>${lastmod}</lastmod>${newsBlock(story, "es")}</url>`);
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n${entries.join("\n")}\n</urlset>\n`;
}

// ── RSS feed ─────────────────────────────────────────────────────────────────
// A second way for a crawler (and a reader's feed app) to learn of a new story
// the hour it is published, beside the sitemap: the newest stories that are in
// the index, then every guide. Approved search batch 2026-12-04, task 1a91a048:
// Google had fetched none of the 24 newest story pages, and /feed.xml, /rss.xml
// and /atom.xml all answered 404.
export const FEED_XML_STORIES = 40;

function xmlText(text: unknown): string {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function rfc822(iso: string | undefined): string {
  const d = iso ? new Date(iso) : new Date(NaN);
  return Number.isNaN(d.getTime()) ? "" : d.toUTCString();
}

export function feedXml(
  stories: NewsStory[],
  guides: readonly Guide[],
  lang: Lang,
  seoOverrides: SeoOverrideMap = {},
): string {
  const t = L[lang];
  const self = `${SITE}${t.rssPath}`;
  const items: string[] = [];
  let newest = "";
  let listed = 0;
  for (const story of stories) {
    if (listed >= FEED_XML_STORIES) break;
    const slug = storySlug(story);
    const ov = story.id ? seoOverrides[story.id] : undefined;
    // A page kept out of the index is not announced to crawlers either.
    if (isNoindex(story, slug, lang, ov)) continue;
    const u = urls(slug);
    const link = lang === "es" ? u.es : u.en;
    const pub = rfc822(story.approvedAt || story.generatedAt);
    if (!newest && pub) newest = pub;
    items.push(
      `<item><title>${xmlText(pick(story, "title", lang))}</title><link>${link}</link><guid isPermaLink="true">${link}</guid>` +
        `${pub ? `<pubDate>${pub}</pubDate>` : ""}<category>${lang === "es" ? "Noticias" : "News"}</category>` +
        `<description>${xmlText(cardTeaser(story, lang))}</description></item>`,
    );
    listed += 1;
  }
  for (const guide of guides) {
    if (toolHrefFor(guide, lang) || !hasLang(guide, lang)) continue;
    const slug = cleanSlug(guide);
    const link = `${SITE}${lang === "es" ? "/es" : ""}/guides/${slug}.html`;
    const title = String((lang === "es" ? guide.title_es : guide.title) ?? "").trim();
    const hook = String((lang === "es" ? guide.hook_es || guide.seoDesc_es : guide.hook || guide.seoDesc) ?? "").trim();
    const pub = rfc822(guide.updatedAt);
    items.push(
      `<item><title>${xmlText(title)}</title><link>${link}</link><guid isPermaLink="true">${link}</guid>` +
        `${pub ? `<pubDate>${pub}</pubDate>` : ""}<category>${lang === "es" ? "Guías" : "Guides"}</category>` +
        `<description>${xmlText(hook)}</description></item>`,
    );
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>${xmlText(t.rssTitle)}</title>
<link>${SITE}${t.feedPath}</link>
<description>${xmlText(t.rssDesc)}</description>
<language>${lang === "es" ? "es-419" : "en-US"}</language>
<atom:link href="${self}" rel="self" type="application/rss+xml"/>
${newest ? `<lastBuildDate>${newest}</lastBuildDate>` : ""}
${items.join("\n")}
</channel>
</rss>
`;
}

// ── sitemap freshness check ──────────────────────────────────────────────────
// Run after every prerender, against the sitemap file as it was WRITTEN: each
// recent story that belongs in the index must be there, in both languages, with
// the day it was published or last rewritten, and the two listing pages must
// carry the newest story's day. Approved search batch 2026-12-07, task 0fd53dca:
// the sitemap date is the one "this changed" signal the site controls, and a
// wrong one is ignored for the whole site (the core sitemap's dates sat three
// months stale until 2026-09-20 and nothing said so).
export const FRESHNESS_WINDOW_DAYS = 14;

export interface SitemapFreshness {
  /** Recent story addresses that had to be in the sitemap. */
  checked: number;
  problems: string[];
}

export function sitemapFreshness(
  stories: NewsStory[],
  xml: string,
  seoOverrides: SeoOverrideMap = {},
  nowMs: number = Date.now(),
): SitemapFreshness {
  const day = (iso?: string): string => {
    const d = iso ? new Date(iso) : new Date(NaN);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
  };
  const lastmodOf = new Map<string, string>();
  for (const m of xml.matchAll(/<url><loc>([^<]+)<\/loc>(?:<lastmod>([^<]*)<\/lastmod>)?/g)) {
    lastmodOf.set(String(m[1]), String(m[2] ?? ""));
  }
  const problems: string[] = [];
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const cutoff = nowMs - FRESHNESS_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  let checked = 0;

  // sitemapXml dates the two listings from the newest story's approval.
  const newestDay = day(stories[0]?.approvedAt);
  for (const listing of [`${SITE}/news.html`, `${SITE}/es/news.html`]) {
    const got = lastmodOf.get(listing);
    if (got === undefined) problems.push(`${listing} is not in the news sitemap`);
    else if (newestDay && got !== newestDay) problems.push(`${listing} is dated ${got || "nothing"}, the newest story is ${newestDay}`);
  }

  for (const story of stories) {
    const published = Date.parse(String(story.approvedAt || story.generatedAt || ""));
    if (Number.isNaN(published) || published < cutoff) continue;
    const slug = storySlug(story);
    const ov = story.id ? seoOverrides[story.id] : undefined;
    const want = day(modifiedAt(story, ov) || story.approvedAt || story.generatedAt);
    const u = urls(slug);
    for (const [lang, loc] of [["en", u.en], ["es", u.es]] as const) {
      if (isNoindex(story, slug, lang, ov)) continue;
      checked += 1;
      const got = lastmodOf.get(loc);
      if (got === undefined) problems.push(`${loc} is missing from the news sitemap`);
      else if (got !== want) problems.push(`${loc} is dated ${got || "nothing"} in the news sitemap, the story says ${want}`);
      else if (got > today) problems.push(`${loc} is dated ${got}, a day that has not come yet`);
    }
  }
  return { checked, problems };
}

// ── archived-story normalization ─────────────────────────────────────────────
// archive-stories holds the RAW approved story objects (the newsagent's
// normalizeStory() shape): editorial reasoning lives in `reasoning` and there
// is no `originalLink`. Map onto the publishing NewsStory shape so archived
// pages render identically to when the story was live.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function archivedToNewsStory(raw: Record<string, any>): NewsStory {
  return {
    ...raw,
    editorialReasoning: raw["editorialReasoning"] || raw["reasoning"] || "",
    originalLink: raw["originalLink"] || raw["link"] || "",
  } as NewsStory;
}

// ── main entry ───────────────────────────────────────────────────────────────
export async function runNewsPrerender(): Promise<{ stories: number; pages: number; sitemapChecked?: number }> {
  const data = await readJson<{ generatedAt?: string; stories?: NewsStory[] }>(
    PATHS.storyDetails,
    { generatedAt: undefined, stories: [] },
  );
  // Archived stories (aged out of the live feed by the newsagent's 21-day
  // sweep) — merged back in so their pages + sitemap entries persist.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const archiveData = await readJson<{ stories?: Record<string, any>[] }>(
    PATHS.archive,
    { stories: [] },
  );
  // Per-story SEO title/description overrides (optional; keyed by story id).
  const seoOverrides = await readJson<SeoOverrideMap>(PATHS.seoOverrides, {});
  // The guides, for the planning block on the feed and the hubs and for the RSS
  // feed. A failed read leaves the news pages complete, with the plain CTA.
  const guides = publishedGuides((await readJson<{ guides?: Guide[] }>(PATHS.guides, { guides: [] })).guides);
  const hubNotes = await readJson<unknown>(PATHS.newsHubNotes, {});
  const seenSlugs = new Set<string>();
  // Live stories FIRST: when the same story exists in both collections (the
  // archive is also an approval-time copy ledger), the slug dedup below keeps
  // the live/publishing version. Array.sort is stable, so equal-date live
  // entries stay ahead of their archived twins.
  const combined: NewsStory[] = [
    ...(data.stories ?? []),
    ...(archiveData.stories ?? []).map(archivedToNewsStory),
  ];
  const stories = combined
    .filter((s) => s && s.id && s.title)
    .sort((a, b) =>
      String(b.approvedAt || b.generatedAt || "").localeCompare(
        String(a.approvedAt || a.generatedAt || ""),
      ),
    )
    // story-details occasionally carries duplicate records for the same id —
    // keep the newest so each page (and sitemap entry) appears exactly once.
    .filter((s) => {
      const slug = storySlug(s);
      if (seenSlugs.has(slug)) return false;
      seenSlugs.add(slug);
      return true;
    });
  if (stories.length === 0) {
    logger.info("News prerender: no stories in story-details — nothing generated");
    return { stories: 0, pages: 0 };
  }

  const publicDir = resolvePublicDir();
  const enDir = path.join(publicDir, "news");
  const esDir = path.join(publicDir, "es", "news");
  await mkdir(enDir, { recursive: true });
  await mkdir(esDir, { recursive: true });

  // Which line each story belongs to is the agent's call, not a pattern's
  // (Mark, 2026-09-11). Verdicts are stored per story id, so a story is reasoned
  // once and every later rebuild just reads the answer.
  const stored = await readJson<HubAssignments>(PATHS.newsHubAssignments, {});
  const classified = await classifyStories(stories, stored, {
    enabled: process.env["NEWS_HUB_CLASSIFIER"] !== "off",
  });
  if (Object.keys(classified.assignments).length) {
    try { await writeJson(PATHS.newsHubAssignments, classified.assignments); }
    catch (err) { logger.warn({ err }, "news hubs: could not persist assignments"); }
  }
  if (classified.llmCalls) {
    logger.info({ reasoned: classified.reasoned, llmCalls: classified.llmCalls, provider: classified.provider }, "news hubs: classified");
  }

  const hubAssignmentsForPages = classified.assignments;

  const liveHubs = liveHubSlugs(stories, hubAssignmentsForPages);

  let pages = 0;
  for (const story of stories) {
    const slug = storySlug(story);
    // Only hubs that have a page: a line below the story floor has none to link to.
    const myHubs = NEWS_HUBS.filter((h) => liveHubs.has(h.slug) && (hubAssignmentsForPages[String(story.id)] ?? []).includes(h.slug));
    // Same LINE first (a reader on a Carnival story wants another Carnival story),
    // then category, then anything — but WITHIN each pool pick by SUBJECT, not by
    // recency. slice(0,3) over a newest-first list gave all 67 Carnival stories the
    // same three links and left 64 of them with no sibling link at all.
    const linePool = myHubs.length
      ? stories.filter((r) => r.id !== story.id && myHubs.some((h) => (hubAssignmentsForPages[String(r.id)] ?? []).includes(h.slug)))
      : [];
    const categoryPool = stories.filter((r) => r.id !== story.id && r.category === story.category);
    const pool = linePool.length >= 2 ? linePool : categoryPool.length ? categoryPool : stories;
    const rel = pickRelated(story, pool, 3);
    const ov = story.id ? seoOverrides[story.id] : undefined;
    await writeFile(path.join(enDir, `${slug}.html`), storyPageHtml(story, slug, "en", rel, ov, myHubs));
    await writeFile(path.join(esDir, `${slug}.html`), storyPageHtml(story, slug, "es", rel, ov, myHubs));
    pages += 2;
  }

  await writeFile(path.join(publicDir, "news.html"), feedPageHtml(stories, "en", hubAssignmentsForPages, guides));
  await writeFile(path.join(publicDir, "es", "news.html"), feedPageHtml(stories, "es", hubAssignmentsForPages, guides));
  await writeFile(path.join(publicDir, "news-sitemap.xml"), sitemapXml(stories, seoOverrides, hubAssignmentsForPages));
  await writeFile(path.join(publicDir, "feed.xml"), feedXml(stories, guides, "en", seoOverrides));
  await writeFile(path.join(publicDir, "es", "feed.xml"), feedXml(stories, guides, "es", seoOverrides));
  pages += 5;

  // Per-line hubs, EN + ES. A hub with almost nothing on it is a thin page, so
  // it is only written (and only linked, and only in the sitemap) once the line
  // has real coverage.
  const hubCounts: Record<string, number> = {};
  for (const hub of NEWS_HUBS) {
    const hubStories = storiesByAssignment(stories, hub, hubAssignmentsForPages);
    hubCounts[hub.slug] = hubStories.length;
    if (!liveHubs.has(hub.slug)) {
      // The line fell below the floor: take its old page down, or it sits on disk
      // frozen at its last stories while the sitemap and the rail have dropped it.
      await rm(path.join(enDir, `${hub.slug}.html`), { force: true });
      await rm(path.join(esDir, `${hub.slug}.html`), { force: true });
      continue;
    }
    // The rail is built from the FULL feed so every hub lists its siblings, and
    // marks itself so the reader knows which line they are on.
    const railEn = hubRailHtml(stories, "en", hubAssignmentsForPages, hub.slug);
    const railEs = hubRailHtml(stories, "es", hubAssignmentsForPages, hub.slug);
    await writeFile(path.join(enDir, `${hub.slug}.html`), hubPageHtml(hub, hubStories, "en", railEn, guides, hubNotesFor(hubNotes, hub.slug)));
    await writeFile(path.join(esDir, `${hub.slug}.html`), hubPageHtml(hub, hubStories, "es", railEs, guides, hubNotesFor(hubNotes, hub.slug)));
    pages += 2;
  }

  // Last, with every page written: read the sitemap back from disk and hold it to
  // the stories. A wrong or missing date fails the job, so the job-health ledger
  // and the release gate say so, and the pages above are still in place.
  const fresh = sitemapFreshness(stories, await readFile(path.join(publicDir, "news-sitemap.xml"), "utf8"), seoOverrides);
  logger.info({ stories: stories.length, pages, hubs: hubCounts, sitemapChecked: fresh.checked }, "News prerender complete");
  if (fresh.problems.length) {
    logger.error({ problems: fresh.problems.slice(0, 10), count: fresh.problems.length }, "News sitemap freshness check failed");
    throw new Error(`news sitemap: ${fresh.problems.length} date problem(s), first: ${fresh.problems[0]}`);
  }
  return { stories: stories.length, pages, sitemapChecked: fresh.checked };
}
