import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "./logger";
import { PATHS, readJson, writeJson } from "./persistence";
import { resolvePublicDir } from "./public-dir";
import { authorRef, publisherRef } from "./site-identity";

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
    feedH1: "Cruise News & Travel Pulse",
    feedIntro:
      "Real-time cruise operations, weather impacts, destination changes, passenger disruptions and curated travel intelligence.",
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
  },
  es: {
    impactLabel: "💡 Lo que esto significa para ti",
    editorialLabel: "🎙️ Por qué importa",
    readOriginal: "Leer el artículo original (en inglés)",
    backToFeed: "Volver a noticias",
    related: "Más noticias de cruceros",
    note: "Still Afloat cura y resume novedades de la industria de cruceros, interrupciones de viaje, impactos del clima e inteligencia de destinos, siempre acreditando y enlazando directamente a los editores originales.",
    feedTitle: "Noticias de Cruceros Hoy: Retrasos, Cambios de Puerto y Alertas de Clima | Still Afloat",
    feedH1: "Noticias de Cruceros y Viajes",
    feedIntro:
      "Operaciones de cruceros en tiempo real, impactos del clima, cambios de destino, interrupciones para pasajeros e inteligencia de viajes curada.",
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
  },
} as const;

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
</section>
${relatedHtml}
</div>
<footer>© 2026 Still Afloat LLC — Cruise smarter. Laugh more. <img src="/assets/images/stay-afloat-text.png" alt="Stay Afloat" class="brand-img-sm"></footer>
<script src="/components/navbar.js?v=20260915-trackship"></script>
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

const FEED_CSS = `body{background:radial-gradient(circle at top right, rgba(0,119,182,0.24), transparent 28%),radial-gradient(circle at left center, rgba(93,255,154,0.10), transparent 30%),linear-gradient(to bottom,#06111f 0%,#0b2238 35%,#102f4d 100%);min-height:100vh;color:white}.news-page-header{position:relative;height:110px;width:100%}.news-wrap{max-width:1100px;margin:auto;padding:24px 22px 70px}.news-panel{margin-bottom:26px;padding:22px 24px;border-radius:26px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.10);backdrop-filter:blur(16px);box-shadow:0 18px 44px rgba(0,0,0,.24)}.news-panel h1{margin:0 0 12px;font-size:44px;line-height:1}.news-panel p{margin:0;color:rgba(255,255,255,.72);line-height:1.6}article.story{margin-bottom:18px;padding:20px 22px;border-radius:22px;background:rgba(210,230,255,0.10);backdrop-filter:blur(14px);border:1px solid rgba(255,255,255,.08);box-shadow:0 8px 22px rgba(0,0,0,.16);transition:all .22s ease}article.story:hover{transform:translateY(-4px);box-shadow:0 18px 38px rgba(0,0,0,.24);border-color:rgba(93,255,154,.24)}article.story h2{font-size:22px;line-height:1.28;margin:0 0 10px}article.story h2 a{color:white;text-decoration:none}article.story h2 a:hover{color:#5dff9a}article.story p{line-height:1.55;color:rgba(255,255,255,.76);margin:0 0 14px;font-size:15px}article.story .more{color:#7de3ff;font-weight:800;text-decoration:none;font-size:14px}.story-top{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px}.pill{padding:4px 10px;border-radius:999px;font-size:11px;font-weight:800;letter-spacing:.03em}.src{font-size:11px;font-weight:800;color:rgba(255,255,255,.62);text-transform:uppercase;letter-spacing:.05em}.when{font-size:11px;color:rgba(255,255,255,.52);font-weight:700}.js article.story.is-later{display:none}.load-more-wrap{display:none;justify-content:center;margin-top:28px}.js .load-more-wrap{display:flex}.load-more{display:inline-flex;align-items:center;gap:10px;background:linear-gradient(180deg,rgba(9,72,117,.96),rgba(4,33,66,.96));color:#fff;border:none;border-radius:20px;padding:16px 28px;font-size:15px;font-weight:800;cursor:pointer;box-shadow:0 12px 28px rgba(0,0,0,.28);font-family:inherit}.load-more:hover{filter:brightness(1.12)}footer{padding:30px 20px 50px;text-align:center;color:rgba(255,255,255,.52)}.news-cols{display:grid;grid-template-columns:minmax(0,1fr) 236px;gap:26px;align-items:start}.news-col-main{min-width:0}.hub-rail{position:sticky;top:18px;padding:18px 20px 14px;border-radius:20px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.10);backdrop-filter:blur(14px);box-shadow:0 10px 26px rgba(0,0,0,.18)}.hub-rail h2{margin:0 0 8px;font-size:12px;font-weight:800;letter-spacing:.07em;text-transform:uppercase;color:rgba(255,255,255,.60)}.hub-rail a{display:block;padding:8px 0;color:#bdfdd3;text-decoration:none;font-weight:700;font-size:15px;line-height:1.35;border-bottom:1px solid rgba(255,255,255,.07)}.hub-rail a:last-child{border-bottom:0}.hub-rail a:hover{color:#5dff9a}.hub-rail a[aria-current="page"]{color:#fff}@media(max-width:900px){.news-cols{display:flex;flex-direction:column}.hub-rail{order:-1;position:static;margin:0 0 18px;padding:14px 18px 10px}.hub-rail h2{margin:0 0 4px}.hub-rail a{display:inline-block;border-bottom:0;padding:5px 0;margin-right:16px}}@media(max-width:768px){.news-page-header{height:70px}.news-wrap{padding:16px 14px 50px}.news-panel{padding:18px 16px;border-radius:18px}.news-panel h1{font-size:26px}.news-panel p{font-size:15px}}`;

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
  return `<article class="story${later ? " is-later" : ""}">
<div class="story-top"><div><span class="pill" style="${b.style}">${b.label}</span></div>${date ? `<span class="when">${date}</span>` : ""}</div>
<h2><a href="${href}">${escapeHtml(pick(story, "title", lang))}</a></h2>
<p>${desc}</p>
<a class="more" href="${href}">${t.openDetail}</a>
</article>`;
}

/** The advisor CTA that every news surface carries — the point of the traffic. */
function ctaHtml(lang: Lang): string {
  const t = L[lang];
  return `<section class="story-cta" style="max-width:1100px;width:100%;margin:30px auto 0;padding:28px 30px;border-radius:26px;background:linear-gradient(135deg,rgba(93,255,154,.10),rgba(0,119,182,.12));border:1px solid rgba(93,255,154,.24);text-align:center;box-shadow:0 12px 32px rgba(0,0,0,.24)">
<h2 style="margin:0 0 8px;font-size:24px;font-weight:900;color:#fff">${t.ctaTitle}</h2>
<p style="margin:0 auto 18px;max-width:560px;color:rgba(255,255,255,.84);line-height:1.65">${t.ctaBody}</p>
<a href="${t.ctaHref}" style="display:inline-block;padding:14px 30px;border-radius:16px;background:linear-gradient(135deg,#0077b6,#023e6e);color:#5dff9a;font-weight:800;text-decoration:none;box-shadow:0 10px 28px rgba(0,0,0,.30)">${t.ctaButton}</a>
</section>`;
}

/**
 * Links to the per-line hubs, as a plain list down the right-hand rail.
 * It rides beside the stories rather than above them: a reader scanning the
 * feed should not have to scroll past a block of navigation to reach the news,
 * and a crawler still finds every hub from the feed and from every hub page.
 */
const HUB_RAIL_MAX = 14; // 36 lines are defined; the rail shows the best-covered ones

/** The lines with enough coverage to have a page, best-covered first. */
export function railHubs(stories: NewsStory[], hubAssignments: HubAssignments = {}): NewsHub[] {
  return NEWS_HUBS
    .map((h) => ({ hub: h, n: storiesByAssignment(stories, h, hubAssignments).length }))
    .filter((x) => x.n >= MIN_HUB_STORIES)
    .sort((a, b) => b.n - a.n || a.hub.line.localeCompare(b.hub.line))
    .slice(0, HUB_RAIL_MAX)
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
export function hubPageHtml(
  hub: NewsHub,
  stories: NewsStory[],
  lang: Lang,
  /** Pre-rendered rail of sibling lines — built from the FULL feed, not this hub's slice. */
  rail = "",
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
<nav aria-label="Breadcrumb" style="margin:0 0 14px;font-size:15px;font-weight:700"><a href="${feedHref}" style="color:#7de3ff;text-decoration:none">← ${escapeHtml(c.back)}</a></nav>
<div class="news-panel">
<h1>${escapeHtml(c.h1)}</h1>
<p style="font-size:18px">${escapeHtml(c.intro)}</p>
</div>
<div class="news-cols">
<div class="news-col-main">
<h2 style="margin:0 0 14px;font-size:20px">${escapeHtml(c.latest)}</h2>
${cards}
${loadMore}
${ctaHtml(lang)}
</div>
${rail}
</div>
</main>
<footer>© 2026 Still Afloat LLC — Cruise smarter. Laugh more. <img src="/assets/images/stay-afloat-text.png" alt="Stay Afloat" class="brand-img-sm"></footer>
<script src="/components/navbar.js?v=20260915-trackship"></script>
</body>
</html>`;
}

export function feedPageHtml(stories: NewsStory[], lang: Lang, hubAssignments: HubAssignments = {}): string {
  const t = L[lang];
  const self = `${SITE}${t.feedPath}`;
  const other = lang === "es" ? `${SITE}${L.en.feedPath}` : `${SITE}${L.es.feedPath}`;
  const cards = cardListHtml(stories, lang);
  const loadMore = loadMoreHtml(stories.length, lang);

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
</div>
<div class="news-cols">
<div class="news-col-main">
${cards}
${loadMore}
</div>
${hubRailHtml(stories, lang, hubAssignments)}
</div>
</main>
<footer>© 2026 Still Afloat LLC — Cruise smarter. Laugh more. <img src="/assets/images/stay-afloat-text.png" alt="Stay Afloat" class="brand-img-sm"></footer>
<script src="/components/navbar.js?v=20260915-trackship"></script>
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
export async function runNewsPrerender(): Promise<{ stories: number; pages: number }> {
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

  await writeFile(path.join(publicDir, "news.html"), feedPageHtml(stories, "en", hubAssignmentsForPages));
  await writeFile(path.join(publicDir, "es", "news.html"), feedPageHtml(stories, "es", hubAssignmentsForPages));
  await writeFile(path.join(publicDir, "news-sitemap.xml"), sitemapXml(stories, seoOverrides, hubAssignmentsForPages));
  pages += 3;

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
    await writeFile(path.join(enDir, `${hub.slug}.html`), hubPageHtml(hub, hubStories, "en", railEn));
    await writeFile(path.join(esDir, `${hub.slug}.html`), hubPageHtml(hub, hubStories, "es", railEs));
    pages += 2;
  }

  logger.info({ stories: stories.length, pages, hubs: hubCounts }, "News prerender complete");
  return { stories: stories.length, pages };
}
