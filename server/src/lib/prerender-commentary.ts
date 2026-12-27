import { mkdir, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "./logger";
import { PATHS, readJson } from "./persistence";
import { resolvePublicDir } from "./public-dir";
import { authorRef, publisherRef, PERSON_NAME } from "./site-identity";
import { tagsFor } from "./commentary-tags";

// ─────────────────────────────────────────────────────────────────────────────
// COMMENTARY pre-renderer (site audit, 2026-12-26).
//
// Until now every commentary lived at ONE address, /commentary-post.html?id=<uuid>:
// an empty shell that fetched the piece after it loaded. A search engine or an AI
// assistant reading that address got the title "Commentary | Still Afloat", no text,
// no author and no date — for all 21 pieces alike — and none of them was in a
// sitemap (first found 2026-11-06, when Mark asked why commentary brought no traffic).
//
// This module writes each published piece as a real page, the way guides and news
// stories already are:
//
//   /commentary/<slug>.html, /es/commentary/<slug>.html   the piece, text in the HTML
//   /commentary-sitemap.xml                               every one of those addresses
//
// The slug is built from the English title and is the same in both languages (as for
// guides and news). The old address keeps working: the shell looks the piece up and
// forwards to its page (server/public/commentary-post.html).
//
// Runs on boot + hourly (server/src/index.ts) and right after every publish, edit
// or removal (routes/commentary.ts), so a new piece has its page within seconds.
// ─────────────────────────────────────────────────────────────────────────────

const SITE = "https://stillafloatcruising.com";
const LOGO = `${SITE}/assets/images/still_afloat_logo.png`;

export interface CommentaryPiece {
  id: string;
  title: string;
  title_es?: string;
  body_en: string;
  body_es?: string;
  tags?: string[];
  tags_es?: string[];
  status?: string;
  published_at: string;
  updated_at?: string;
  videoUrl?: string;
  imageUrl?: string;
  /** The page address, frozen at publish (or at the first title edit of an older piece). */
  slug?: string;
}

type Lang = "en" | "es";

function escapeHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ── the address ──────────────────────────────────────────────────────────────

const SLUG_MAX = 80;

/** "Book a Cruise Far Out and Keep a Spare Plan" → "book-a-cruise-far-out-and-keep-a-spare-plan". */
export function slugFromTitle(title: string): string {
  const s = String(title || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’‘"“”]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!s) return "commentary";
  if (s.length <= SLUG_MAX) return s;
  // cut at a word boundary, never mid-word
  const cut = s.slice(0, SLUG_MAX + 1);
  return cut.slice(0, cut.lastIndexOf("-") > 20 ? cut.lastIndexOf("-") : SLUG_MAX).replace(/-+$/, "");
}

function cleanStoredSlug(slug: unknown): string {
  return String(slug || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, SLUG_MAX + 8);
}

export function isPublished(p: CommentaryPiece): boolean {
  return Boolean(p && p.id && p.status === "published" && String(p.title || "").trim() && String(p.body_en || "").trim());
}

/**
 * The address of every published piece: id → slug. A stored slug always wins (it was
 * frozen so the address never moves when a title is edited). Pieces without one take
 * theirs from the title, oldest first, and a second piece with the same title words
 * gets "-2" — never the same address twice.
 */
export function slugsOf(posts: CommentaryPiece[]): Map<string, string> {
  const live = posts.filter(isPublished);
  const taken = new Set<string>();
  const out = new Map<string, string>();
  for (const p of live) {
    const s = cleanStoredSlug(p.slug);
    if (s && !taken.has(s)) { taken.add(s); out.set(p.id, s); }
  }
  const rest = live
    .filter((p) => !out.has(p.id))
    .sort((a, b) => String(a.published_at).localeCompare(String(b.published_at)) || a.id.localeCompare(b.id));
  for (const p of rest) {
    const base = slugFromTitle(p.title);
    let s = base;
    for (let n = 2; taken.has(s); n++) s = `${base}-${n}`;
    taken.add(s);
    out.set(p.id, s);
  }
  return out;
}

/** The slug a piece about to be published will get, given what is already published. */
export function slugForNew(posts: CommentaryPiece[], piece: CommentaryPiece): string {
  return slugsOf([...posts.filter((p) => p.id !== piece.id), { ...piece, status: "published" }]).get(piece.id) || slugFromTitle(piece.title);
}

export function piecePath(slug: string, lang: Lang): string {
  return `${lang === "es" ? "/es" : ""}/commentary/${slug}.html`;
}

/** A piece has a Spanish page when it has its own Spanish title and Spanish text. */
export function hasSpanish(p: CommentaryPiece): boolean {
  return Boolean(String(p.title_es || "").trim() && String(p.body_es || "").trim());
}

// ── the page ─────────────────────────────────────────────────────────────────

function stripTags(html: string): string {
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&mdash;/g, "—")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Where the piece starts to read: its first paragraph that is a sentence. "The Ladder Nobody Climbs" opens
 * with two short lines of Mark's credentials ("MBA · M.S. Organizational Management · …"); a description
 * that began there told a search result nothing about the piece.
 */
function openingText(bodyHtml: string): string {
  const paras = [...String(bodyHtml || "").matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => stripTags(m[1]!));
  const first = paras.findIndex((t) => t.length >= 60 && /[.!?…"”’)]$/.test(t));
  return first > 0 ? paras.slice(first).join(" ") : stripTags(bodyHtml);
}

/** The search-result description: the opening of the piece, cut at a word, about 155 characters. */
export function descriptionOf(bodyHtml: string, max = 155): string {
  const text = openingText(bodyHtml);
  if (text.length <= max) return text;
  return `${text.slice(0, max).replace(/\s+\S*$/, "").replace(/[,;:—-]+$/, "")}…`;
}

/** Same rule as the old shell: authored HTML is used as written; plain text becomes paragraphs. */
export function bodyToHtml(text: string): string {
  if (!text) return "";
  if (/<[a-z][^>]*>/i.test(text)) return text;
  return text
    .split(/\n\n+/)
    .map((para) => {
      const line = escapeHtml(para).replace(/\n/g, "<br>").trim();
      return line ? `<p>${line}</p>` : "";
    })
    .filter(Boolean)
    .join("");
}

export function youTubeId(url: string | undefined): string | null {
  const m = /(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(String(url || ""));
  return m ? m[1]! : null;
}

// Mark writes from the US East Coast: a piece published at 9 PM his time is dated that day, not the next.
const DATE_ZONE = "America/New_York";
export function dateLabel(iso: string, lang: Lang): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(lang === "es" ? "es-419" : "en-US", { year: "numeric", month: "long", day: "numeric", timeZone: DATE_ZONE });
}

const T = {
  en: {
    htmlLang: "en",
    eyebrow: "Commentary",
    back: "All Posts",
    backBottom: "Back to Commentary",
    index: "/commentary.html",
    by: "By",
    authorHref: "/work-with-mark.html",
    otherLang: "Leer en español →",
    watch: "Watch the Vlog",
    transcript: "Transcript",
    aboutKicker: "About the author",
    // the site's one wording for who Mark is (home page "Meet Mark", Work With Mark): never a second version
    bio: "I'm Mark Millham — U.S. veteran, retired senior IT manager, former liveaboard sailor, and independent cruise advisor with 20+ years on the water (Cornerstone Collective).",
    opinion: "Commentary is my own opinion, written from my own time at sea.",
    cta: "Work with Mark →",
  },
  es: {
    htmlLang: "es-419",
    eyebrow: "Comentario",
    back: "Todos los comentarios",
    backBottom: "Volver a comentarios",
    index: "/es/commentary.html",
    by: "Por",
    authorHref: "/es/work-with-mark.html",
    otherLang: "Read in English →",
    watch: "Ver el Vlog",
    transcript: "Transcripción",
    aboutKicker: "Sobre el autor",
    bio: "Soy Mark Millham — veterano de EE. UU., gerente de TI retirado, exmarinero de a bordo y asesor de cruceros independiente con más de 20 años en el agua (Cornerstone Collective).",
    opinion: "Los comentarios son mi opinión personal, escrita desde mis propios años en el mar.",
    cta: "Trabaja con Mark →",
  },
} as const;

/** Mark's own photo, the one the home page's "Meet Mark" block uses. */
const AUTHOR_PHOTO = "/assets/images/mark-bio.JPG";

// The look of the page is the look the shell had (server/public/commentary-post.html), plus the byline.
const PAGE_CSS = `*{margin:0;padding:0;box-sizing:border-box}
:root{--gold:#ffca4f;--blue:#4fc3ff;--seafoam:#5dff9a;--navy:#07183f}
body{font-family:'Baloo 2',sans-serif;min-height:100vh;overflow-x:hidden;color:#fff;background:#060f1e}
.post-hero{position:relative;min-height:280px;display:flex;align-items:flex-end;overflow:hidden;border-bottom:3px solid rgba(93,255,154,.18)}
.post-hero-bg{position:absolute;inset:0;background:linear-gradient(to right,rgba(4,10,22,1) 0%,rgba(4,10,22,.95) 40%,rgba(4,10,22,.65) 65%,rgba(4,10,22,.22) 100%),url('/assets/images/Tropical beach with palm trees and ship.png') right center/cover no-repeat;background-color:#060f1e}
.post-hero-content{position:relative;z-index:2;max-width:820px;width:100%;padding:60px 40px 44px}
.eyebrow{font-size:.7rem;letter-spacing:.3em;text-transform:uppercase;color:var(--gold);font-weight:800;opacity:.85;margin-bottom:8px}
.back-link{display:inline-flex;align-items:center;gap:6px;color:#4fc3ff;font-size:.78rem;font-weight:800;text-decoration:none;letter-spacing:.08em;text-transform:uppercase;opacity:.85;transition:opacity .2s;margin-bottom:16px}
.back-link:hover{opacity:1}
.post-title{font-family:Pacifico,cursive;font-size:clamp(2rem,5vw,3.2rem);line-height:1.18;background:linear-gradient(90deg,#ffca4f,#4fc3ff);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;margin-bottom:14px}
.post-meta{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.post-date{font-size:.75rem;letter-spacing:.12em;color:rgba(255,202,79,.85);text-transform:uppercase;font-weight:700}
.post-tags{display:flex;gap:6px;flex-wrap:wrap}
.tag{display:inline-block;padding:2px 10px;border-radius:30px;background:rgba(93,255,154,.12);border:1px solid rgba(93,255,154,.28);color:#5dff9a;font-size:.7rem;font-weight:800;letter-spacing:.06em;text-transform:uppercase}
.post-image-wrap{width:100%;max-height:420px;overflow:hidden;display:flex;align-items:center;justify-content:center}
.post-image{width:100%;max-height:420px;object-fit:cover;object-position:center;display:block}
.video-wrap{max-width:720px;margin:0 auto;padding:36px 28px 0}
.video-container{position:relative;padding-bottom:56.25%;height:0;overflow:hidden;border-radius:18px;background:#000;box-shadow:0 24px 60px rgba(0,0,0,.50);border:1px solid rgba(255,255,255,.12)}
.video-container iframe{position:absolute;top:0;left:0;width:100%;height:100%;border:0;border-radius:18px}
.video-label{text-align:center;margin-top:12px;font-size:.72rem;letter-spacing:.15em;text-transform:uppercase;color:rgba(255,255,255,.38);font-weight:700}
.article-shell{max-width:720px;margin:auto;padding:36px 28px 72px}
.article-body p{font-size:1.05rem;line-height:1.80;color:rgba(255,255,255,.88);margin-bottom:22px}
.article-body p:last-child{margin-bottom:0}
.article-body em{color:rgba(255,255,255,.70);font-style:italic}
hr.section-divider{border:none;border-top:1px solid rgba(255,255,255,.13);margin:36px auto;width:60%;display:block}
h3.section-heading{font-family:'Baloo 2',sans-serif;font-size:1.22rem;font-weight:800;color:#ffca4f;margin:36px 0 14px;letter-spacing:.01em}
.article-body ul.stats-list{list-style:none;padding:0;margin:0 0 24px}
.article-body ul.stats-list li{background:rgba(0,119,182,.14);border:1px solid rgba(0,119,182,.25);border-radius:14px;padding:16px 20px;margin-bottom:12px;font-size:1rem;line-height:1.7;color:rgba(255,255,255,.88)}
.stat-source{display:block;margin-top:6px;font-size:.8rem;color:rgba(255,202,79,.65);font-style:italic}
.article-body ol.tips-list{padding-left:0;margin:0 0 24px;list-style:none;counter-reset:tips}
.article-body ol.tips-list li{counter-increment:tips;display:flex;gap:14px;margin-bottom:18px;font-size:1rem;line-height:1.75;color:rgba(255,255,255,.85)}
.article-body ol.tips-list li::before{content:counter(tips);min-width:32px;height:32px;border-radius:50%;background:linear-gradient(135deg,#0077b6,#023e6e);color:#5dff9a;font-weight:900;font-size:.88rem;display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-top:2px}
.article-body ol.tips-list li strong{color:white}
blockquote.pull-quote{margin:36px 0;padding:24px 32px;border-left:4px solid #5dff9a;background:rgba(93,255,154,.07);border-radius:0 16px 16px 0;font-size:1.22rem;line-height:1.65;color:#5dff9a;font-style:italic;font-weight:600}
.cta-box{background:linear-gradient(135deg,rgba(0,119,182,.22),rgba(7,24,63,.45));border:1px solid rgba(0,119,182,.35);border-radius:18px;padding:22px 26px;margin:32px 0;font-size:1rem;line-height:1.7;color:rgba(255,255,255,.85)}
.cta-box a{color:#5dff9a;font-weight:800;text-decoration:none}
.cta-box a:hover{text-decoration:underline}
.author-bio{margin:36px 0 0;padding:22px 26px;border-top:1px solid rgba(255,255,255,.10);font-size:.92rem;line-height:1.75;color:rgba(255,255,255,.65)}
.author-bio strong{color:rgba(255,255,255,.88)}
.sources-list{margin:28px 0 0;padding:20px 26px;background:rgba(255,255,255,.04);border-radius:14px;font-size:.82rem;color:rgba(255,255,255,.45)}
.sources-list strong{display:block;color:rgba(255,255,255,.6);margin-bottom:10px;font-size:.78rem;letter-spacing:.08em;text-transform:uppercase}
.sources-list ul{list-style:disc;padding-left:20px;margin:0}
.sources-list ul li{margin-bottom:6px}
.sources-list a{color:rgba(109,207,255,.72);text-decoration:none}
.sources-list a:hover{text-decoration:underline}
.transcript-divider{display:flex;align-items:center;gap:12px;margin-bottom:24px;color:rgba(255,255,255,.35);font-size:.72rem;letter-spacing:.2em;text-transform:uppercase;font-weight:700}
.transcript-divider::before,.transcript-divider::after{content:'';flex:1;height:1px;background:rgba(255,255,255,.12)}
.bottom-nav{border-top:1px solid rgba(255,255,255,.10);padding-top:28px;margin-top:16px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px}
.bottom-link{display:inline-flex;align-items:center;gap:6px;color:#4fc3ff;font-size:.82rem;font-weight:800;text-decoration:none;letter-spacing:.08em;text-transform:uppercase;opacity:.85;transition:opacity .2s}
.bottom-link:hover{opacity:1}
.bottom-share{display:flex;align-items:center;gap:8px;color:rgba(255,255,255,.45);font-size:.78rem}
.state-box{text-align:center;padding:80px 20px;color:rgba(255,255,255,.45)}
.state-box i{font-size:48px;margin-bottom:16px;display:block;color:rgba(93,255,154,.35)}
footer{text-align:center;padding:28px 20px;color:rgba(255,255,255,.38);font-size:.78rem;border-top:1px solid rgba(255,255,255,.07)}
@media(max-width:600px){.post-hero-content{padding:28px 18px 24px}.video-wrap{padding:24px 16px 0}.article-shell{padding:28px 16px 52px}}
.post-byline{font-size:.86rem;letter-spacing:.04em;color:rgba(255,255,255,.86);font-weight:700}
.post-byline a{color:#5dff9a;text-decoration:none;font-weight:800}
.post-byline a:hover{text-decoration:underline}
.post-byline .sep{opacity:.5;margin:0 8px}
.post-byline time{color:rgba(255,202,79,.9)}
.post-lang{display:inline-block;margin:0 0 12px 16px;color:#4fc3ff;font-size:.78rem;font-weight:800;text-decoration:none;letter-spacing:.08em;text-transform:uppercase;opacity:.85}
.post-lang:hover{opacity:1}
.post-face{position:relative;display:inline-block;width:46px;height:46px;border-radius:50%;overflow:hidden;flex:none;border:2px solid rgba(93,255,154,.55);vertical-align:middle;margin-right:12px;background:#0b2a4a}
.post-face img,.author-face img{position:absolute;width:230%;left:-88%;top:-36%;max-width:none}
.author-card{display:flex;gap:22px;align-items:center;margin:44px 0 8px;padding:24px 26px;border-radius:20px;background:linear-gradient(135deg,rgba(9,72,117,.55),rgba(4,33,66,.75));border:1px solid rgba(123,214,255,.28)}
.author-face{position:relative;width:128px;height:128px;border-radius:50%;overflow:hidden;flex:none;border:3px solid rgba(93,255,154,.55);background:#0b2a4a}
.author-card p.author-kicker{font-size:.72rem;letter-spacing:.26em;text-transform:uppercase;color:var(--gold);font-weight:800;margin-bottom:4px}
.author-card p.author-name{font-size:1.5rem;font-weight:800;color:#fff;line-height:1.15;margin-bottom:8px}
.author-card p{font-size:1.02rem;line-height:1.55;color:rgba(255,255,255,.92);margin:0 0 8px}
.author-card p.author-opinion{color:rgba(255,255,255,.8);font-size:.96rem}
.author-cta{display:inline-block;margin-top:6px;background:#0077b6;color:#5dff9a;padding:10px 18px;border-radius:14px;font-weight:800;font-size:1rem;text-decoration:none;border:1px solid rgba(93,255,154,.3)}
.author-cta:hover{background:#0a8fd6}
@media (max-width:640px){.author-card{flex-direction:column;text-align:center;padding:22px 18px}}`;

function titleOf(p: CommentaryPiece, lang: Lang): string {
  return String((lang === "es" && p.title_es) || p.title || "").trim();
}
function bodyOf(p: CommentaryPiece, lang: Lang): string {
  return String((lang === "es" && p.body_es) || p.body_en || "");
}

export function pieceJsonLd(p: CommentaryPiece, slug: string, lang: Lang): string {
  const yt = youTubeId(p.videoUrl);
  const image = yt ? `https://img.youtube.com/vi/${yt}/hqdefault.jpg` : p.imageUrl ? new URL(p.imageUrl, SITE).toString() : "";
  const tags = tagsFor(p, lang);
  const data: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: titleOf(p, lang),
    description: descriptionOf(bodyOf(p, lang)),
    inLanguage: lang === "es" ? "es-419" : "en-US",
    mainEntityOfPage: `${SITE}${piecePath(slug, lang)}`,
    author: [authorRef()],
    publisher: publisherRef(),
    datePublished: p.published_at,
    dateModified: p.updated_at || p.published_at,
  };
  if (image) data["image"] = [image];
  if (tags.length) data["keywords"] = tags.join(", ");
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

export function piecePageHtml(p: CommentaryPiece, slug: string, lang: Lang): string {
  const t = T[lang];
  const self = `${SITE}${piecePath(slug, lang)}`;
  const both = hasSpanish(p);
  const title = escapeHtml(titleOf(p, lang));
  const desc = escapeHtml(descriptionOf(bodyOf(p, lang)));
  const yt = youTubeId(p.videoUrl);
  const ogImage = yt ? `https://img.youtube.com/vi/${yt}/hqdefault.jpg` : p.imageUrl ? new URL(p.imageUrl, SITE).toString() : LOGO;
  const tagsHtml = tagsFor(p, lang).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join("");
  const other: Lang = lang === "es" ? "en" : "es";
  const twin = both
    ? `<a class="post-lang" href="${piecePath(slug, other)}" hreflang="${other}" lang="${other}">${t.otherLang}</a>`
    : "";
  const links = [`<link rel="canonical" href="${self}">`];
  if (both) {
    links.push(
      `<link rel="alternate" hreflang="en" href="${SITE}${piecePath(slug, "en")}">`,
      `<link rel="alternate" hreflang="es-419" href="${SITE}${piecePath(slug, "es")}">`,
      `<link rel="alternate" hreflang="x-default" href="${SITE}${piecePath(slug, "en")}">`,
    );
  }
  const image = p.imageUrl
    ? `<div class="post-image-wrap"><img class="post-image" src="${escapeHtml(p.imageUrl)}" alt="${title}"></div>`
    : "";
  const video = yt
    ? `<div class="video-wrap"><div class="video-container"><iframe src="https://www.youtube.com/embed/${yt}?rel=0&amp;modestbranding=1" title="${title}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen loading="lazy"></iframe></div><p class="video-label"><i class="fa-brands fa-youtube" style="color:#ff4e4e;margin-right:5px"></i> ${t.watch}</p></div>`
    : "";

  return `<!DOCTYPE html>
<html lang="${t.htmlLang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title} | Still Afloat</title>
<meta name="description" content="${desc}">
<meta name="author" content="${PERSON_NAME}">
${links.join("\n")}
<meta property="og:type" content="article">
<meta property="og:site_name" content="Still Afloat Cruising">
<meta property="og:url" content="${self}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="${escapeHtml(ogImage)}">
<meta property="article:published_time" content="${escapeHtml(p.published_at)}">
<meta property="article:author" content="${PERSON_NAME}">
<meta name="twitter:card" content="summary_large_image">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Pacifico&family=Baloo+2:wght@400;600;700;800&display=swap" rel="stylesheet">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css">
<script type="application/ld+json">${pieceJsonLd(p, slug, lang)}</script>
<style>${PAGE_CSS}</style>
</head>
<body>
<section class="post-hero" id="top">
<div class="post-hero-bg"></div>
<div id="navbar-container"></div>
<div class="post-hero-content">
<p class="eyebrow"><i class="fa-solid fa-microphone"></i> ${t.eyebrow}</p>
<a class="back-link" href="${t.index}"><i class="fa-solid fa-arrow-left"></i> ${t.back}</a>${twin}
<h1 class="post-title">${title}</h1>
<div class="post-meta">
<span class="post-byline"><span class="post-face"><img src="${AUTHOR_PHOTO}" alt="" loading="lazy"></span>${t.by} <a href="${t.authorHref}" rel="author">${PERSON_NAME}</a><span class="sep">·</span><time datetime="${escapeHtml(p.published_at)}">${escapeHtml(dateLabel(p.published_at, lang))}</time></span>
${tagsHtml ? `<div class="post-tags">${tagsHtml}</div>` : ""}
</div>
</div>
</section>
${image}
${video}
<main class="article-shell">
${yt ? `<div class="transcript-divider">${t.transcript}</div>` : ""}
<article class="article-body">${bodyToHtml(bodyOf(p, lang))}</article>
<aside class="author-card" aria-label="${t.aboutKicker}">
<div class="author-face"><img src="${AUTHOR_PHOTO}" alt="${PERSON_NAME}" loading="lazy"></div>
<div>
<p class="author-kicker">${t.aboutKicker}</p>
<p class="author-name">${PERSON_NAME}</p>
<p>${escapeHtml(t.bio)}</p>
<p class="author-opinion">${escapeHtml(t.opinion)}</p>
<a class="author-cta" href="${t.authorHref}">${t.cta}</a>
</div>
</aside>
<div class="bottom-nav">
<a class="bottom-link" href="${t.index}"><i class="fa-solid fa-arrow-left"></i> ${t.backBottom}</a>
<span class="bottom-share"><i class="fa-solid fa-share-nodes"></i> Still Afloat Cruising</span>
</div>
</main>
<footer><p>© 2026 Still Afloat LLC — Cruise smarter. Laugh more. <img src="/assets/images/stay-afloat-text.png" alt="Stay Afloat" style="height:20px;vertical-align:middle;opacity:.7"></p></footer>
<script src="/components/navbar.js?v=20261228-commentary"></script>
</body>
</html>`;
}

// ── what the data should produce ─────────────────────────────────────────────

export interface PiecePages { id: string; slug: string; en: string; es: string | null; lastmod: string }

/** Every page the published pieces should have, newest first. The one list the writer, the sitemap and the status read. */
export function expectedPages(posts: CommentaryPiece[]): PiecePages[] {
  const slugs = slugsOf(posts);
  return posts
    .filter(isPublished)
    .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)))
    .map((p) => {
      const slug = slugs.get(p.id)!;
      const d = new Date(p.updated_at || p.published_at);
      return {
        id: p.id,
        slug,
        en: piecePath(slug, "en"),
        es: hasSpanish(p) ? piecePath(slug, "es") : null,
        lastmod: (Number.isNaN(d.getTime()) ? new Date(p.published_at) : d).toISOString().slice(0, 10),
      };
    });
}

export function commentarySitemapXml(posts: CommentaryPiece[]): string {
  const entries: string[] = [];
  for (const pg of expectedPages(posts)) {
    entries.push(`<url><loc>${SITE}${pg.en}</loc><lastmod>${pg.lastmod}</lastmod></url>`);
    if (pg.es) entries.push(`<url><loc>${SITE}${pg.es}</loc><lastmod>${pg.lastmod}</lastmod></url>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>\n`;
}

// ── writing ──────────────────────────────────────────────────────────────────

async function writeWhole(file: string, content: string): Promise<void> {
  // written beside itself, then moved into place: a visitor never reads half a page
  const tmp = `${file}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, file);
}

async function pageFiles(dir: string): Promise<string[]> {
  try { return (await readdir(dir)).filter((f) => f.endsWith(".html")); } catch { return []; }
}

export interface CommentaryPagesStatus {
  expected: { en: number; es: number };
  rendered: { en: number; es: number };
  missing: { en: string[]; es: string[] };
  orphans: string[];
}

/** What the data says should be on disk against what is — read by GET /api/commentary/pages and the release gate. */
export async function commentaryPagesStatus(): Promise<CommentaryPagesStatus> {
  const store = await readJson<{ posts?: CommentaryPiece[] }>(PATHS.commentary, { posts: [] });
  const pages = expectedPages(store.posts ?? []);
  const publicDir = resolvePublicDir();
  const onDisk = {
    en: new Set(await pageFiles(path.join(publicDir, "commentary"))),
    es: new Set(await pageFiles(path.join(publicDir, "es", "commentary"))),
  };
  const want = { en: new Set(pages.map((p) => `${p.slug}.html`)), es: new Set(pages.filter((p) => p.es).map((p) => `${p.slug}.html`)) };
  return {
    expected: { en: want.en.size, es: want.es.size },
    rendered: { en: onDisk.en.size, es: onDisk.es.size },
    missing: {
      en: [...want.en].filter((f) => !onDisk.en.has(f)).map((f) => `/commentary/${f}`),
      es: [...want.es].filter((f) => !onDisk.es.has(f)).map((f) => `/es/commentary/${f}`),
    },
    orphans: [
      ...[...onDisk.en].filter((f) => !want.en.has(f)).map((f) => `/commentary/${f}`),
      ...[...onDisk.es].filter((f) => !want.es.has(f)).map((f) => `/es/commentary/${f}`),
    ],
  };
}

let running: Promise<unknown> = Promise.resolve();

/** Write every published piece's pages and the sitemap; remove pages no published piece produces any more. One run at a time. */
export function runCommentaryPrerender(): Promise<{ posts: number; pages: number; removed: number }> {
  const run = running.then(async () => {
    const store = await readJson<{ posts?: CommentaryPiece[] }>(PATHS.commentary, { posts: [] });
    const posts = store.posts ?? [];
    const byId = new Map(posts.map((p) => [p.id, p]));
    const pages = expectedPages(posts);

    const publicDir = resolvePublicDir();
    const enDir = path.join(publicDir, "commentary");
    const esDir = path.join(publicDir, "es", "commentary");
    await mkdir(enDir, { recursive: true });
    await mkdir(esDir, { recursive: true });

    let written = 0;
    for (const pg of pages) {
      const p = byId.get(pg.id)!;
      await writeWhole(path.join(enDir, `${pg.slug}.html`), piecePageHtml(p, pg.slug, "en"));
      written += 1;
      if (pg.es) {
        await writeWhole(path.join(esDir, `${pg.slug}.html`), piecePageHtml(p, pg.slug, "es"));
        written += 1;
      }
    }

    // A page whose piece was taken down or renamed must stop being served: it is a second copy
    // a search engine can still index (the guides' 2026-10-08 lesson, lib/prerender-guides.ts).
    let removed = 0;
    for (const [dir, keep] of [
      [enDir, new Set(pages.map((p) => `${p.slug}.html`))],
      [esDir, new Set(pages.filter((p) => p.es).map((p) => `${p.slug}.html`))],
    ] as const) {
      for (const f of await pageFiles(dir)) {
        if (keep.has(f)) continue;
        try {
          await unlink(path.join(dir, f));
          removed += 1;
          logger.warn({ file: path.join(dir, f) }, "Commentary prerender: removed a page no published piece produces");
        } catch (err) {
          logger.warn({ err, file: f }, "Commentary prerender: could not remove a stale page");
        }
      }
    }

    await writeWhole(path.join(publicDir, "commentary-sitemap.xml"), commentarySitemapXml(posts));
    logger.info({ posts: pages.length, pages: written, removed }, "Commentary prerender complete");
    return { posts: pages.length, pages: written, removed };
  });
  running = run.catch(() => undefined);
  return run;
}

/** After a publish, an edit or a removal: rebuild now, never make the caller wait or fail on it. */
export function refreshCommentaryPages(): void {
  runCommentaryPrerender().catch((err) => logger.error({ err }, "Commentary prerender after a change failed — the hourly run will retry"));
}
