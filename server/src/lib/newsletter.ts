import { llmJson } from "./llm";
import { KEEP_NAMES_RULE, KEEP_NAMES_RULE_ES } from "./spanish-names";

/**
 * The weekly letter runs from a cron and nobody waits on it, so it may take the
 * AI box its time (about 4,000 tokens at box speed). The default 90s local limit
 * would time every letter out and send it to Claude.
 */
export const NEWSLETTER_LLM_TIMEOUT_MS = 300_000;
import { logger } from "./logger";
import { sendMail, fetchBounces } from "./mailer";
import { notifyMark, reviewUrl } from "./notify";
import {
  newDelivery,
  runDeliveryRound,
  deliveryIsDue,
  deliveryNotice,
  deliveryCounts,
  type NewsletterDelivery,
} from "./newsletter-delivery";
import { readJson, writeJson, PATHS, getSupabase } from "./persistence";
import { buildUtm, fetchChannelVideos, type Lang } from "./social-agent";
import { fetchVideoLanguages, inLanguage, titleIn } from "./youtube-api";
import { storySlug } from "./prerender-news";
import { selectFreshStories, issueHasStories, EMPTY_ISSUE_MESSAGE } from "./newsletter-freshness";
import { planWeeklySend, SPANISH_NEEDS_ENGLISH, type EditionState, type WeeklySendPlan } from "./newsletter-editions";
import { unsubscribeUrl } from "../routes/subscribe";
import { commentaryText } from "./newsletter-commentary";
import { oneHitPerStory, linkHitsInOrder, type QuickHit } from "./newsletter-quick-hits";

// ─────────────────────────────────────────────────────────────────────────────
// Newsletter agent — assembles the weekly "Still Afloat Weekly" email:
// curated approved stories + Mark's latest commentary + a featured video + one
// affiliate pick + a "Laugh More" corner (verified fun fact + licensed Pexels
// photo) + a soft travel-agency P.S., in the brand voice ("Cruise smarter,
// laugh more"), value-never-hype. Produces a draft for approval; every field
// of the draft is editable on the review page before sending (Mark, 2026-07-09).
// Sending is a separate, explicit step (approve-first).
// ─────────────────────────────────────────────────────────────────────────────

const SITE = "https://stillafloatcruising.com";
const draftKey = (lang: Lang): string => (lang === "es" ? "newsletter-draft-es" : "newsletter-draft");

// Per-language UI strings for the rendered email.
const L = {
  en: {
    kicker: "Still Afloat Weekly",
    tagline: "Your curated cruise & travel intelligence",
    hi: (n: string) => `Hey ${n},`,
    readMore: "Read More →",
    watch: "▶ Watch this week",
    gear: "Gear worth packing",
    gearCta: "Check it out →",
    affNote: "Affiliate link — supports Still Afloat at no cost to you.",
    seeAll: "See All Cruise News →",
    ps: "P.S.",
    psCta: "Get in touch →",
    footTag: "Cruise smarter. Laugh more. Stay Afloat.",
    unsub: "Unsubscribe",
    marksTake: "🗣 Mark's Take",
    readTake: "Read the full take →",
    laughMore: "😄 Laugh More",
    funFactLabel: "Fun fact of the week",
    photoBy: "Photo",
    fromMark: "From Mark's desk",
    fullTake: "my full take is on the site →",
    signoff: "— Mark",
    worthBooking: "Worth a look this week",
    bookingCta: "Have Mark check your dates →",
    quickHitsLabel: "Cruise report",
    quickHitsTitle: "What's happening out there",
    sunnyLabel: "Laugh more",
    sunnyTitle: "The Sunny Side",
    pps: "P.P.S.",
    tagline2: "Cruise smarter. Laugh more. Stay Afloat.",
  },
  es: {
    kicker: "Still Afloat Semanal",
    tagline: "Tu resumen de cruceros y viajes",
    hi: (n: string) => `Hola ${n},`,
    readMore: "Leer más →",
    watch: "▶ Para ver esta semana",
    gear: "Equipo que vale la pena",
    gearCta: "Míralo →",
    affNote: "Enlace de afiliado — apoya a Still Afloat sin costo para ti.",
    seeAll: "Ver más noticias de cruceros →",
    ps: "P.D.",
    psCta: "Escríbeme →",
    footTag: "Navega más inteligente. Ríe más.",
    unsub: "Cancelar suscripción",
    marksTake: "🗣 La opinión de Mark",
    readTake: "Leer la opinión completa →",
    laughMore: "😄 Ríe más",
    funFactLabel: "Dato curioso de la semana",
    photoBy: "Foto",
    fromMark: "Desde el escritorio de Mark",
    fullTake: "mi opinión completa está en el sitio →",
    signoff: "— Mark",
    worthBooking: "Vale la pena mirar esta semana",
    bookingCta: "Que Mark revise tus fechas →",
    quickHitsLabel: "Reporte crucero",
    quickHitsTitle: "Qué está pasando allá afuera",
    sunnyLabel: "Ríe más",
    sunnyTitle: "El Lado Soleado",
    pps: "P.P.D.",
    tagline2: "Navega más inteligente. Ríe más.",
  },
} as const;

export interface Story {
  id: string;
  title: string;
  summary: string;
  link: string;
  impact: string;
}

// Redesigned 2026-07-09 after Mark's hard reject of the news-digest format:
// the newsletter is a personal, branded letter that drives BOOKINGS, not story
// clicks. Mark's letter opens (distilled from his commentary when one exists),
// "Worth booking this week" is the centerpiece with the only big CTA, the
// week's news is demoted to 2–4 link-free one-liners, and the Laugh More
// corner keeps it fun. Every field is editable on the review page.
export interface NewsletterDraft {
  subject: string;
  intro: string; // legacy field, superseded by `letter`
  // Mark's opening letter. letterTitle is a punchy headline in HIS register
  // (his own example: "And the winner of the Darwin Award for Cruisers is……");
  // the letter paraphrases his commentary TRUE TO ITS INTENT — never softened.
  letterTitle?: string;
  letter?: string;
  quickHits?: Array<{ text: string; url?: string }>; // one-liners; headline links to the site's story page
  booking?: { headline: string; body: string }; // the booking CTA centerpiece
  storyIds: string[];
  // Snapshot of the stories the AI worked from (grounding/reference; the new
  // template renders quickHits, not story cards).
  stories?: Story[];
  commentary?: { id: string; title: string; excerpt: string; url: string; blurb: string };
  // "Laugh more" is a STYLE, not a joke repository (Mark, 2026-07-09): the
  // Sunny Side is a warm passage about enjoying cruise life; any humor rides
  // inside the writing. A groaner survives only as an optional playful P.P.S.
  sunnySide?: string;
  pps?: string;
  photoCaption?: string;
  photo?: { url: string; alt: string; photographer: string; photographerUrl: string };
  video?: { id: string; title: string; blurb: string; url: string; thumbnail: string };
  affiliate?: { id: string; title: string; blurb: string; imageUrl: string; link: string };
  agencyPs: string;
  lang: Lang;
  generatedAt: string;
  /** Spanish edition only: the generatedAt of the English issue it was built from. */
  builtFrom?: string;
  // "sending" = the paced send is under way (or parked for its one retry): no edits, no re-roll.
  status: "pending" | "sending" | "sent";
  sentAt?: string;
  delivery?: NewsletterDelivery; // who got it, who bounced — lib/newsletter-delivery.ts
}

function stripHtmlTags(str: string): string {
  return String(str).replace(/<[^>]*>/g, "");
}

function utm(base: string, content: string): string {
  return buildUtm(base, { source: "newsletter", medium: "email", campaign: "weekly", content });
}

// Only offer stories fresh enough to still be news at send time (Mark,
// 2026-08-29: "it's useless to send a storm story if the storm has already
// dissipated" — the pool held 119 approved stories, 3 of them under 48h).
// The moment that counts is the LATER of written and approved (2026-10-15: the
// week's stories were written 49 h before the draft but approved 33 h before it;
// publishedAt-only left both editions with zero stories). Rules + tests live in
// lib/newsletter-freshness.ts.
const STORY_MAX_AGE_HOURS = Number(process.env["NEWSLETTER_STORY_MAX_AGE_HOURS"] ?? "48");

async function gatherApprovedStories(lang: Lang = "en"): Promise<Story[]> {
  const data = await readJson<{ stories?: Record<string, unknown>[] }>(PATHS.approved, { stories: [] });
  return selectFreshStories(data.stories ?? [], Date.now(), STORY_MAX_AGE_HOURS).map((s) => ({
    id: String(s.id ?? ""),
    // ES uses the Spanish cliffnote/title when present, else falls back to EN.
    title: String((lang === "es" && s["title_es"]) || s.title || ""),
    summary: String(
      (lang === "es" && (s["summary_es"] ?? s["cliffnote_es"])) || s.summary || s.synopsis || "",
    ),
    link: String(s.link ?? s.originalLink ?? ""),
    impact: String((lang === "es" && s["impactLevel_es"]) || s.impactLevel || s.travelerImpact || ""),
  })).filter((s) => s.id && s.title);
}

/** The English issue's stories, in its order, in the edition's language — no freshness window: the
 *  Spanish edition mirrors exactly what the English one carries, whenever it is built. */
async function approvedStoriesById(ids: string[], lang: Lang): Promise<Story[]> {
  const data = await readJson<{ stories?: Record<string, unknown>[] }>(PATHS.approved, { stories: [] });
  const byId = new Map((data.stories ?? []).map((s) => [String(s["id"] ?? ""), s]));
  return ids.map((id) => byId.get(id)).filter((s): s is Record<string, unknown> => Boolean(s)).map((s) => ({
    id: String(s["id"] ?? ""),
    title: String((lang === "es" && s["title_es"]) || s["title"] || ""),
    summary: String((lang === "es" && (s["summary_es"] ?? s["cliffnote_es"])) || s["summary"] || s["synopsis"] || ""),
    link: String(s["link"] ?? s["originalLink"] ?? ""),
    impact: String((lang === "es" && s["impactLevel_es"]) || s["impactLevel"] || s["travelerImpact"] || ""),
  })).filter((s) => s.id && s.title);
}

async function gatherFeaturedVideo(lang: Lang): Promise<{ id: string; title: string; thumbnail: string } | null> {
  // Prefer the manually featured video; else the latest upload IN THIS
  // EDITION'S LANGUAGE (the 2026-07-09 EN issue featured the Spanish site-tour
  // video because "latest upload" was language-blind). The language is the one
  // YouTube has on record (lib/youtube-api.ts), never read from the title — an
  // accent-free Spanish title used to pass as English (2026-10-20).
  const ch = await readJson<{ featuredId?: string; videos?: Array<Record<string, unknown>> }>(
    "youtube-channel",
    {},
  );
  type Pick = { id: string; title: string; thumbnail: string; lang?: unknown; titleEs?: string };
  // One video, two languages (2026-11-02): an English long-form carrying our Spanish title leads the Spanish edition under it.
  const strip = (v: Pick): { id: string; title: string; thumbnail: string } => ({ id: v.id, title: titleIn(v, lang), thumbnail: v.thumbnail });
  const stored: Pick[] = (ch.videos ?? []).map((v) => ({
    id: String(v["id"] ?? ""),
    title: String(v["title"] ?? ""),
    thumbnail: String(v["thumbnail"] ?? ""),
    lang: v["lang"],
    ...(typeof v["titleEs"] === "string" ? { titleEs: v["titleEs"] as string } : {}),
  }));
  // Mark's pin wins only in the edition whose language it matches (2026-10-08: a pinned video
  // used to feature in BOTH editions, so a Spanish pin led the English letter and vice versa).
  if (ch.featuredId) {
    const v = stored.find((x) => x.id === ch.featuredId);
    if (v && inLanguage(v, lang)) return strip(v);
  }
  // A video with no recorded language is never featured: the wrong language is worse than none.
  const pickFrom = (list: Pick[]) => {
    const v = list.find((x) => x.id && inLanguage(x, lang));
    return v ? strip(v) : null;
  };
  const fromStore = pickFrom(stored);
  if (fromStore) return fromStore;
  try {
    const apiKey = process.env["YOUTUBE_API_KEY"];
    if (!apiKey) return null;
    const latest = await fetchChannelVideos(5);
    const langs = await fetchVideoLanguages(latest.map((v) => v.id), apiKey);
    return pickFrom(latest.map((v) => ({ id: v.id, title: v.title, thumbnail: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`, lang: langs.get(v.id) })));
  } catch (err) {
    logger.warn({ err }, "newsletter: channel video fetch failed");
  }
  return null;
}

async function gatherFeaturedAffiliate(): Promise<{ id: string; title: string; description: string; imageUrl: string; affiliateLink: string; hasClickableLink: boolean } | null> {
  const store = await readJson<{ items?: Array<Record<string, unknown>> }>(PATHS.affiliateItems, { items: [] });
  const items = store.items ?? [];
  if (items.length === 0) return null;
  const pick = items.find((i) => Boolean(i["featured"])) ?? items[0];
  if (!pick) return null;
  const smartStrip = String(pick["smartStrip"] ?? "");
  const affiliateLink = String(pick["affiliateLink"] ?? "");
  // Route through /api/go/<id> whenever the item actually resolves to a real
  // Amazon URL (smartStrip a plain link, or affiliateLink set) — that's the
  // click we want counted. A widget-only item with neither falls back to the
  // generic gear page so the newsletter never mails a dead link.
  const hasClickableLink = /^https?:\/\//i.test(smartStrip) || Boolean(affiliateLink);
  return {
    id: String(pick["id"] ?? ""),
    title: String(pick["title"] ?? ""),
    description: String(pick["description"] ?? ""),
    imageUrl: String(pick["imageUrl"] ?? ""),
    affiliateLink: affiliateLink || `${SITE}/affiliate.html`,
    hasClickableLink,
  };
}

// Latest published commentary post (Mark's weekly op-ed) — the brand's voice,
// so the newsletter carries it whenever a reasonably fresh one exists.
const COMMENTARY_MAX_AGE_DAYS = 30;
async function gatherLatestCommentary(
  lang: Lang,
): Promise<{ id: string; title: string; excerpt: string; url: string; body: string; fullText: string } | null> {
  const store = await readJson<{ posts?: Array<Record<string, unknown>> }>(PATHS.commentary, { posts: [] });
  const published = (store.posts ?? [])
    .filter((p) => String(p["status"]) === "published")
    .sort((a, b) => String(b["published_at"] ?? "").localeCompare(String(a["published_at"] ?? "")));
  const post = published[0];
  if (!post) return null;
  const publishedAt = Date.parse(String(post["published_at"] ?? ""));
  if (Number.isFinite(publishedAt) && Date.now() - publishedAt > COMMENTARY_MAX_AGE_DAYS * 86_400_000) {
    return null; // nothing fresh — skip the section rather than resurface an old take
  }
  const body = stripHtmlTags(String((lang === "es" && post["body_es"]) || post["body_en"] || "")).trim();
  const excerpt = body.length > 220 ? `${body.slice(0, 220).replace(/\s+\S*$/, "")}…` : body;
  const esPrefix = lang === "es" ? "/es" : "";
  return {
    id: String(post["id"] ?? ""),
    title: String(post["title"] ?? ""),
    excerpt,
    body: body.slice(0, 1500),
    // Mark 2026-11-05: the approved commentary IS the issue's story — its own words, never a rewrite.
    fullText: commentaryText(String((lang === "es" && post["body_es"]) || post["body_en"] || "")),
    url: `${SITE}${esPrefix}/commentary-post.html?id=${encodeURIComponent(String(post["id"] ?? ""))}`,
  };
}

/** The commentary post the English issue carries, in Spanish (title_es/body_es are its translations). */
async function commentaryById(id: string): Promise<{ id: string; title: string; excerpt: string; url: string; fullText: string } | null> {
  const store = await readJson<{ posts?: Array<Record<string, unknown>> }>(PATHS.commentary, { posts: [] });
  const post = (store.posts ?? []).find((p) => String(p["id"] ?? "") === id);
  if (!post) return null;
  const body = stripHtmlTags(String(post["body_es"] || post["body_en"] || "")).trim();
  const excerpt = body.length > 220 ? `${body.slice(0, 220).replace(/\s+\S*$/, "")}…` : body;
  return {
    id,
    title: String(post["title_es"] || post["title"] || ""),
    excerpt,
    url: `${SITE}/es/commentary-post.html?id=${encodeURIComponent(id)}`,
    fullText: commentaryText(String(post["body_es"] || post["body_en"] || "")),
  };
}

// One licensed cruise photo for the "Laugh More" corner, via Pexels (free
// commercial license; we credit the photographer anyway). NEVER hotlink random
// web images into an email — licensing. No key / no results → section renders
// without a photo.
const PHOTO_QUERIES = [
  "cruise ship ocean",
  "cruise ship deck",
  "caribbean beach turquoise",
  "cruise ship sunset",
  "tropical island harbor",
];
async function fetchCruisePhoto(): Promise<NewsletterDraft["photo"] | null> {
  const key = process.env["PEXELS_API_KEY"] || "";
  if (!key) return null;
  const query = PHOTO_QUERIES[Math.floor(Math.random() * PHOTO_QUERIES.length)]!;
  try {
    const res = await fetch(
      `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=15&orientation=landscape`,
      { headers: { authorization: key }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) {
      logger.warn({ status: res.status }, "newsletter: pexels search failed");
      return null;
    }
    const data = (await res.json()) as { photos?: Array<Record<string, unknown>> };
    const photos = data.photos ?? [];
    if (photos.length === 0) return null;
    const pick = photos[Math.floor(Math.random() * photos.length)]!;
    const src = (pick["src"] ?? {}) as Record<string, unknown>;
    const url = String(src["large"] ?? src["medium"] ?? "");
    if (!url) return null;
    return {
      url,
      alt: String(pick["alt"] ?? "") || "Cruise photo of the week",
      photographer: String(pick["photographer"] ?? ""),
      photographerUrl: String(pick["photographer_url"] ?? ""),
    };
  } catch (err) {
    logger.warn({ err }, "newsletter: pexels fetch failed");
    return null;
  }
}

const SYSTEM_PROMPT = `You write "Still Afloat Weekly" AS Mark Millham — this email is a letter from Mark to friends, never a corporate newsletter.

WHO MARK IS: retired senior IT manager, veteran, lived aboard his own sailboat for about 12 years, 20+ years of cruising, now a travel advisor who books cruises for people. Tagline: "Cruise smarter. Laugh more. Stay Afloat."

VOICE — the experienced friend on the next barstool: first person singular ("I", never "we"), contractions, plainspoken, warm, wry. Humor is seasoning; useful information is the meal. Reads like Mark talking, not a brand campaign.

BANNED (instant rewrite if you catch yourself): "navigating", "dive into/diving into", "explore the world of", "journey" as filler, "elevate", "unlock", "thrilling", "exciting", "well-informed", "stay tuned", "in the world of cruising", "adventure awaits", "stark reminder", "remain vigilant", "raises serious concerns", "shocking and sobering", "safety should always be a priority", subject lines shaped like "Verb-ing the X and Y of Z", empty superlatives, clickbait, exclamation-point enthusiasm, ALL CAPS.
THE MARKETING TEST: if a sentence could appear in a cruise line's promo email, rewrite it. This email IS marketing, but it must never FEEL like marketing — it feels like a letter from a friend who happens to book cruises.
NEVER invent personal anecdotes, trips, or experiences for Mark. If his commentary is provided, his words are the raw material; keep his phrases where you can.
LANGUAGE: everything you write is in English. If a provided story or video title is in Spanish, translate the substance or skip it — never let Spanish text leak into the issue.
TIME AWARENESS: you are given today's date. Never pitch a deal, sale, or event whose date has passed or is about to (a "July 4th sale" is dead on July 9). If you can't tell whether a promo is still live, pick a different angle.

THE POINT OF THIS EMAIL: the reader should finish it feeling like cruising is fun and smart people book through Mark. It exists to drive BOOKINGS (replies and clicks to his booking page) — NOT to drive clicks to news stories.

TONE ON NEWS: the reader gets doom headlines everywhere else. Pick what a traveler can USE (deals, changes that affect planning, good news). At most ONE cautionary item, and only if travelers truly need it — deliver it in one calm line, never as a scare.

You will receive this week's stories, possibly Mark's latest commentary, a featured video, one affiliate product, and a description of this week's photo. Produce:
- subject: <= 60 chars, sounds like a text from a friend — specific, human, a little fun. (Good shape: "A 50% sale, a $26 water bottle, and my two cents".)
- letter_title: HARVEST the headline from the commentary itself — find its sharpest line or funniest image and escalate it into the marquee. Worked example: the commentary lands the line "some folks seem bound and determined to prove Darwin was right" → Mark's title: "And the winner of the Darwin Award for Cruisers is……" (his own punchline, promoted to an award ceremony — a callback that assumes the reader is in on the joke). Never a summary, never a fresh joke unrelated to the piece, never a scary line.
- letter: Mark's opening letter, 3–5 sentences, paraphrasing his commentary TRUE TO ITS INTENT. PARAPHRASE MEANS RE-TELL: write fresh, compressed sentences in his voice — never stitch sentences copied from the commentary. At most ONE short phrase may survive verbatim, and it must be one of his vivid, funny, or personal lines (a first-person aside beats an advisory sentence every time) — never generic filler. ORDER: open with his TAKE — the lesson, the point, the wry observation — and touch the triggering news in one light clause; NEVER open with incident detail. Graphic or criminal specifics are banned from the letter entirely: point at the story ("the ugly story out of Alaska"), don't describe it. STANCE GUARD: the letter must NEVER contradict a position the commentary takes — if he argues for lifetime bans, the letter is for lifetime bans; when compressing, drop an argument rather than reverse it. STAY IN YOUR LANE: no deals, sales, or booking angles inside the letter — the booking section handles those. Do NOT begin with a greeting — the email inserts "Hey <first name>," automatically. Do NOT write a news-roundup frame. End with one easy, low-key sentence that turns the reader toward planning. No commentary provided → write about the season, warm and wry, without inventing personal stories. EMOTIONAL CONCLUSION: identify the note the commentary lands on (reassure, mock, celebrate, warn) and make the letter land on the SAME note — compression tends to keep the warnings and kill the mood; protect the mood. The reader should leave feeling what the commentary's reader feels, not just knowing what they know. Final test: read it aloud — if it doesn't sound like Mark summarizing his own piece to a friend, rewrite it.
- quick_hits: one item per provided story, at most 4 (with more than 4 stories, the 4 most useful) — NEVER two items about the same story: one story means one item. Each { "text": one-liner <= 22 words, plain and useful, no hype, "story_id": the id of the story it came from }. The text becomes a link to that story on Mark's site, so it must match its story. If NO stories are provided (a quiet news week), return an empty array — NEVER invent news or reach for anything not in the provided stories.
- booking_headline: <= 8 words naming this week's most bookable angle from the stories (a sale, a season, a destination) — or, if nothing qualifies, an evergreen angle (e.g. off-season pricing). Plain and specific, sentence case, no exclamation marks.
- booking_body: 2–3 sentences the way a friend passes along a tip over a beer — why it's worth a look, no sales-speak, no exclamation points — ending with the low-key offer: Mark can check it against the reader's dates (reply or hit the button).
- sunny_side: 2–4 sentences for "The Sunny Side" — the LAUGH MORE spirit: life, fun, the small pleasures of cruising. Anchor it in the most enjoyable thing in this week's material (a feel-good story, a season, the simple joy of a sea day). Written warm and a little playful — the humor lives IN the writing, never as a stand-alone joke. You may fold in ONE real, widely documented fun fact if it fits naturally (never invent numbers or records). No invented Mark anecdotes.
- photo_caption: one wry line captioning this week's photo (its description is provided) — observational, not salesy.
- pps: OPTIONAL one-line playful sign-off for a P.P.S. — a light pun or wink is fine here (this is the only place a joke may stand alone). Empty string if nothing lands.
- video_blurb: one inviting, honest sentence about the featured video.
- affiliate_blurb: one candid sentence on why the product earns its place in a suitcase.
- agency_ps: one soft, personal P.S. offering booking help.

Respond ONLY with JSON: { "subject", "letter_title", "letter", "quick_hits":[{"text","story_id"}], "booking_headline", "booking_body", "sunny_side", "photo_caption", "pps", "video_blurb", "affiliate_blurb", "agency_ps" }.`;

const SYSTEM_PROMPT_ES = `Escribes "Still Afloat Semanal" COMO Mark Millham — este correo es una carta de Mark a sus amigos, nunca un boletín corporativo. Español latinoamericano neutro (es-419).

QUIÉN ES MARK: gerente senior de TI retirado, veterano, vivió unos 12 años a bordo de su propio velero, 20+ años tomando cruceros, hoy asesor de viajes que reserva cruceros para la gente. Lema: "Navega más inteligente. Ríe más."

VOZ — el amigo con experiencia en la barra de al lado: primera persona singular ("yo", nunca "nosotros"), cercano, directo, cálido, con humor seco. El humor es el condimento; la información útil es el plato. Mantén nombres propios en su idioma original (líneas, barcos, puertos, "Amazon").

PROHIBIDO (reescribe si te descubres): "navegando por", "sumérgete", "explora el mundo de", "eleva", "emocionante", "no te lo pierdas", "mantente informado", asuntos con forma "Verbo-ando lo X y lo Y de Z", superlativos vacíos, clickbait, entusiasmo con signos de exclamación, MAYÚSCULAS.
LA PRUEBA DE MARKETING: si una frase podría aparecer en el correo promocional de una naviera, reescríbela. Este correo ES marketing, pero nunca debe SENTIRSE como marketing — se siente como la carta de un amigo que además reserva cruceros.
NUNCA inventes anécdotas, viajes ni experiencias personales de Mark. Si se provee su commentary, sus palabras son la materia prima.
CONCIENCIA DEL TIEMPO: recibirás la fecha de hoy. Nunca promociones una oferta o evento cuya fecha ya pasó o está por pasar. Si no sabes si una promo sigue viva, elige otro ángulo.

EL OBJETIVO DEL CORREO: que el lector termine sintiendo que crucerear es divertido y que la gente lista reserva con Mark. Existe para generar RESERVAS (respuestas y clics a su página de reservas) — NO para llevar tráfico a noticias.

TONO CON LAS NOTICIAS: el lector ya recibe titulares negativos en todas partes. Elige lo que un viajero puede USAR (ofertas, cambios que afectan la planificación, buenas noticias). Máximo UNA nota de precaución, solo si es realmente necesaria, en una línea tranquila.

Recibirás las noticias de la semana, posiblemente el commentary más reciente de Mark, un video destacado, un producto de afiliado y la descripción de la foto de la semana. Produce, TODO en español:
- subject: <= 60 caracteres, suena a mensaje de un amigo — específico, humano, con gracia.
- letter_title: COSECHA el titular del propio commentary — encuentra su línea más aguda o su imagen más graciosa y escálala a marquesina. Ejemplo real: el commentary remata con "algunas personas parecen decididas a demostrar que Darwin tenía razón" → el título de Mark: "Y el ganador del Premio Darwin de los cruceristas es……" (su propio remate, ascendido a ceremonia de premios). Nunca un resumen, nunca un chiste ajeno a la pieza, nunca una línea que asuste.
- letter: la carta de apertura de Mark, 3–5 frases, parafraseando su commentary FIEL A SU INTENCIÓN. PARAFRASEAR ES RECONTAR: frases nuevas y comprimidas en su voz — nunca coser frases copiadas del commentary. Como máximo UNA frase corta puede sobrevivir textual, y debe ser una de sus líneas vívidas, graciosas o personales — nunca relleno de advertencia. ORDEN: abre con SU CONCLUSIÓN — la lección, el punto, la observación irónica — y toca la noticia en una cláusula ligera; NUNCA abras con el detalle del incidente. Los detalles gráficos o criminales quedan prohibidos en la carta: señala la historia, no la describas. GUARDIA DE POSTURA: la carta NUNCA contradice una posición que el commentary toma — si él defiende los baneos de por vida, la carta también; al comprimir, elimina un argumento antes que invertirlo. EN TU CARRIL: nada de ofertas ni ángulos de reserva dentro de la carta — la sección de reservas se encarga. NO empieces con un saludo. NO hagas un resumen noticioso. Cierra con una frase fácil que lleve al lector hacia planear. Sin commentary → escribe de la temporada, cálido e irónico, sin inventar historias personales. CONCLUSIÓN EMOCIONAL: identifica la nota en la que aterriza el commentary (tranquilizar, burlarse, celebrar, advertir) y haz que la carta aterrice en la MISMA nota — la compresión suele conservar las advertencias y matar el ánimo; protege el ánimo. Prueba final: léela en voz alta — si no suena a Mark resumiéndole su propia pieza a un amigo, reescríbela.
- quick_hits: un item por cada noticia provista, máximo 4 (con más de 4 noticias, las 4 más útiles) — NUNCA dos items sobre la misma noticia: una noticia significa un item. Cada uno { "text": una línea <= 22 palabras, útil y sin exageración, "story_id": el id de la noticia }. El texto será un enlace a esa historia en el sitio de Mark, así que debe corresponderle.
- booking_headline: <= 8 palabras con el ángulo más reservable de la semana (una oferta, una temporada, un destino) — o un ángulo permanente si nada califica. Directo y específico, sin signos de exclamación.
- booking_body: 2–3 frases como un amigo que pasa un dato tomando algo — por qué vale la pena, sin lenguaje de ventas, sin exclamaciones — cerrando con la oferta tranquila: Mark puede revisarlo contra tus fechas (responde o toca el botón).
- sunny_side: 2–4 frases para "El Lado Soleado" — el espíritu de RÍE MÁS: la vida, la diversión, los pequeños placeres de crucerear. Ánclalo en lo más disfrutable del material de la semana (una historia amable, una temporada, el gusto simple de un día de mar). Cálido y juguetón — el humor vive DENTRO de la escritura, nunca como chiste suelto. Puedes integrar UN dato curioso real y ampliamente documentado si cabe con naturalidad (nunca inventes cifras). Sin anécdotas inventadas de Mark.
- photo_caption: una línea irónica/observacional para la foto de la semana (se provee su descripción) — nada de ventas.
- pps: OPCIONAL una línea juguetona para una P.P.D. — aquí sí puede vivir un juego de palabras solo. Cadena vacía si nada funciona.
- video_blurb: una frase honesta e invitadora sobre el video.
- affiliate_blurb: una frase sincera de por qué el producto se gana su lugar en la maleta.
- agency_ps: una posdata breve y personal ofreciendo ayuda para reservar.

NOMBRES: ${KEEP_NAMES_RULE_ES}

Responde SOLO con JSON: { "subject", "letter_title", "letter", "quick_hits":[{"text","story_id"}], "booking_headline", "booking_body", "sunny_side", "photo_caption", "pps", "video_blurb", "affiliate_blurb", "agency_ps" }.`;

// Every field the letter is assembled from. Previously the last line of the
// prompt asked for this shape and a JSON.parse hoped for it; now the API
// guarantees it, which matters here because the letter is long-form HTML-ish
// prose — exactly the content that used to break naive prose-JSON parsing.
const NEWSLETTER_SCHEMA = {
  type: "object",
  properties: {
    subject: { type: "string" },
    letter_title: { type: "string" },
    letter: { type: "string" },
    quick_hits: {
      type: "array",
      items: {
        type: "object",
        properties: { text: { type: "string" }, story_id: { type: "string" } },
        required: ["text", "story_id"],
      },
    },
    booking_headline: { type: "string" },
    booking_body: { type: "string" },
    sunny_side: { type: "string" },
    photo_caption: { type: "string" },
    pps: { type: "string" },
    video_blurb: { type: "string" },
    affiliate_blurb: { type: "string" },
    agency_ps: { type: "string" },
  },
  required: [
    "subject",
    "letter_title",
    "letter",
    "quick_hits",
    "booking_headline",
    "booking_body",
    "sunny_side",
    "photo_caption",
    "video_blurb",
    "affiliate_blurb",
    "agency_ps",
  ],
} as const;

export async function draftNewsletter(edition: Lang = "en"): Promise<NewsletterDraft> {
  if (edition === "es") {
    // Mark 2026-10-16: the Spanish edition is a BUILD of the English issue, never its own draft.
    const en = await loadDraft("en");
    if (!en) throw new Error(SPANISH_NEEDS_ENGLISH);
    return buildSpanishEdition(en);
  }
  // Only the English issue is written below. (`as Lang`, not the narrowed "en": the body keeps
  // its language-aware branches for the day the Spanish build is replaced by a native draft.)
  const lang = edition as Lang;
  const [stories, video, affiliate, commentary, photo] = await Promise.all([
    gatherApprovedStories(lang),
    gatherFeaturedVideo(lang),
    gatherFeaturedAffiliate(),
    gatherLatestCommentary(lang),
    fetchCruisePhoto(),
  ]);
  // A quiet news week is not a blocker: the letter, commentary, video, and gear
  // sections still make a full issue — quick hits simply drop out. Padding the
  // email with stale stories is worse than a shorter email (Mark, 2026-08-29).

  const userContent = JSON.stringify(
    {
      today: new Date().toDateString(),
      stories: stories.map((s) => ({ id: s.id, title: s.title, summary: s.summary, impact: s.impact })),
      commentary_post: commentary ? { title: commentary.title, body: commentary.body } : null,
      featured_video: video ? { title: video.title } : null,
      affiliate_product: affiliate ? { title: affiliate.title, description: affiliate.description } : null,
      this_weeks_photo: photo ? { description: photo.alt } : null,
    },
    null,
    2,
  );

  // The whole weekly letter in Mark's voice — full model, not the cheap one.
  const parsed = await llmJson<{
    subject?: string;
    letter_title?: string;
    letter?: string;
    quick_hits?: Array<{ text?: string; story_id?: string } | string>;
    booking_headline?: string;
    booking_body?: string;
    sunny_side?: string;
    photo_caption?: string;
    pps?: string;
    video_blurb?: string;
    affiliate_blurb?: string;
    agency_ps?: string;
  }>({
    job: "newsletter.write",
    system: lang === "es" ? SYSTEM_PROMPT_ES : SYSTEM_PROMPT,
    user: `Build this week's newsletter from:\n\n${userContent}`,
    schema: NEWSLETTER_SCHEMA as unknown as Record<string, unknown>,
    maxTokens: 4000,
    timeoutMs: NEWSLETTER_LLM_TIMEOUT_MS,
  });

  // Each hit links to the story's pre-rendered page on the site (Mark: a
  // related headline should hyperlink to the story). Unknown ids → no link.
  const esNewsPrefix = lang === "es" ? "/es/news/" : "/news/";
  const storyById = new Map(stories.map((s) => [s.id, s]));
  const writtenHits = (Array.isArray(parsed.quick_hits) ? parsed.quick_hits : [])
    .map((h) => {
      if (typeof h === "string") return { text: h.trim() };
      const text = String(h.text ?? "").trim();
      const id = String(h.story_id ?? "").trim();
      const hit: QuickHit = { text };
      if (id && storyById.has(id)) hit.url = `${SITE}${esNewsPrefix}${storySlug({ id })}.html`;
      return hit;
    })
    .filter((h) => h.text);
  // One quick hit per story (2026-12-17: one story in the window, two hits about it, both linking the
  // same page). A quiet week gives a shorter list, never a padded one — lib/newsletter-quick-hits.ts.
  const onePerStory = oneHitPerStory(writtenHits);
  if (onePerStory.length < writtenHits.length) {
    logger.warn({ lang, written: writtenHits.length, kept: onePerStory.length }, "newsletter: the model wrote more than one quick hit about the same story — the first for each story was kept");
  }
  const quickHits = onePerStory.slice(0, 4);
  // The model sometimes answers with no quick hits, or with hits whose story_id matches nothing
  // (the 2026-10-08 Spanish draft: 3 stories in, 0 hits out). A letter with stories and no story
  // links fails the release gate (audience.newsletter-email, flows.newsletter-links) and leaves the
  // reader nothing to tap, so the stories themselves stand in: headline → story page.
  // `stories` already carry the edition's title (title_es for the Spanish issue — see gatherStories)
  const headline = (st: { title?: string }) => String(st.title || "").trim();
  if (quickHits.length === 0 && stories.length > 0) {
    for (const st of stories.slice(0, 4)) {
      const text = headline(st);
      if (text) quickHits.push({ text, url: `${SITE}${esNewsPrefix}${storySlug({ id: st.id })}.html` });
    }
    logger.warn({ lang, stories: stories.length }, "newsletter: the model returned no quick hits — story headlines used instead");
  } else if (quickHits.length > 0 && !quickHits.some((h) => h.url)) {
    // Hit 1 gets story 1's page, hit 2 story 2's, and so on. A hit left over once the stories run out is
    // dropped: it would be a second blurb about a story that already has one (lib/newsletter-quick-hits.ts).
    const written = quickHits.length;
    const linked = linkHitsInOrder(quickHits, stories.map((st) => `${SITE}${esNewsPrefix}${storySlug({ id: st.id })}.html`));
    quickHits.splice(0, quickHits.length, ...linked);
    logger.warn({ lang, written, kept: quickHits.length }, "newsletter: no quick hit named a story id — hits linked to the stories in order");
  }

  // The approved commentary is the story: when one is fresh, its title and its own text ARE the
  // letter and the subject (Mark 2026-11-05) — the model's rewrite is used only when there is none.
  const draft: NewsletterDraft = {
    subject: (commentary?.title || parsed.subject || (lang === "es" ? "Still Afloat Semanal" : "Still Afloat Weekly")).trim(),
    intro: "",
    letterTitle: commentary ? commentary.title : (parsed.letter_title ?? "").trim(),
    // Belt & suspenders: the template adds "Hey <name>," itself, so strip any
    // greeting line the model opens with despite the prompt.
    letter: commentary?.fullText || (parsed.letter ?? "").trim().replace(/^(hey|hi|hello|ahoy|hola|saludos)[^\n.!?]{0,40}[,!—–-]\s*\n*/i, ""),
    quickHits,
    booking: {
      headline: (parsed.booking_headline ?? (lang === "es" ? "¿Listo para tu próximo crucero?" : "Ready for your next cruise?")).trim(),
      body: (parsed.booking_body ?? (lang === "es"
        ? "Cuéntame tus fechas y tu presupuesto y yo busco la mejor opción — responde a este correo o toca el botón."
        : "Tell me your dates and budget and I'll hunt down the best option — reply to this email or hit the button.")).trim(),
    },
    storyIds: stories.map((s) => s.id),
    // Grounding snapshot (what the AI worked from) — kept for reference.
    stories,
    agencyPs: (parsed.agency_ps ?? (lang === "es"
      ? "¿Planeando un crucero? Ahora los reservo profesionalmente — solo responde a este correo."
      : "Planning a cruise? I book them professionally now — just reply to this email.")).trim(),
    lang,
    generatedAt: new Date().toISOString(),
    status: "pending",
  };
  if (video) {
    draft.video = {
      id: video.id,
      title: video.title,
      blurb: (parsed.video_blurb ?? "").trim(),
      url: utm(`https://www.youtube.com/watch?v=${video.id}`, "video"),
      thumbnail: video.thumbnail,
    };
  }
  if (affiliate) {
    // First-party click tracking (Mark, 2026-09-09): route through our own
    // /api/go/<id> redirect so the click is logged, then 302s to the exact
    // tagged Amazon URL — commission unchanged, no third-party script.
    const clickThrough = affiliate.id && affiliate.hasClickableLink
      ? `${SITE}/api/go/${affiliate.id}?p=newsletter&l=${lang}`
      : affiliate.affiliateLink;
    draft.affiliate = {
      id: affiliate.id,
      title: affiliate.title,
      blurb: (parsed.affiliate_blurb ?? "").trim(),
      imageUrl: affiliate.imageUrl,
      link: utm(clickThrough, "affiliate"),
    };
  }
  if (commentary) {
    // The letter distills the commentary; the post link rides under it.
    draft.commentary = {
      id: commentary.id,
      title: commentary.title,
      excerpt: commentary.excerpt,
      url: utm(commentary.url, "commentary"),
      blurb: "",
    };
  }
  const sunnySide = (parsed.sunny_side ?? "").trim();
  if (sunnySide) draft.sunnySide = sunnySide;
  const pps = (parsed.pps ?? "").trim();
  if (pps) draft.pps = pps;
  if (photo) {
    draft.photo = photo;
    const caption = (parsed.photo_caption ?? "").trim();
    if (caption) draft.photoCaption = caption;
  }

  logger.info(
    {
      quickHits: draft.quickHits?.length ?? 0,
      hasLetter: !!draft.letter,
      hasBooking: !!draft.booking,
      hasVideo: !!draft.video,
      hasAffiliate: !!draft.affiliate,
      hasCommentary: !!draft.commentary,
      hasSunnySide: !!draft.sunnySide,
      hasPhoto: !!draft.photo,
    },
    "Drafted newsletter",
  );
  return draft;
}

export async function saveDraft(draft: NewsletterDraft): Promise<void> {
  await writeJson(draftKey(draft.lang ?? "en"), draft);
}
export async function loadDraft(lang: Lang = "en"): Promise<NewsletterDraft | null> {
  const d = await readJson<NewsletterDraft | null>(draftKey(lang), null);
  return d && d.subject ? d : null;
}

// ── Enriched email renderer ──────────────────────────────────────────────────
export function renderEnrichedNewsletter(
  draft: NewsletterDraft,
  stories: Story[],
  recipientName: string,
  recipientEmail: string,
  baseUrl: string,
): string {
  const lang: Lang = draft.lang ?? "en";
  const t = L[lang];
  const esPrefix = lang === "es" ? "/es" : "";
  const unsub = unsubscribeUrl(recipientEmail, baseUrl);
  const firstName = (recipientName || (lang === "es" ? "hola" : "there")).split(" ")[0] || "there";

  // ── Site style tokens (mirrors stillafloatcruising.com) ──
  const FONT_BODY = "'Baloo 2','Trebuchet MS',Verdana,sans-serif";
  const FONT_HEAD = "'Bree Serif',Georgia,serif";
  const pill = (text: string, fg: string, bg: string): string =>
    `<span style="display:inline-block;background:${bg};color:${fg};border-radius:999px;padding:4px 14px;font-family:${FONT_BODY};font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.10em;">${text}</span>`;
  const BEACH_BG = `${SITE}/assets/images/Tropical%20beach%20with%20palm%20trees%20and%20ship.png`;
  const TROPICAL_BG = `${SITE}/assets/images/news-tropical-bg.png`;
  const CRAB = `${SITE}/assets/images/crab-mascot.png`;

  // ── Band 1 — hero: Mark's letter as a frosted panel on the beach photo,
  //    headlined in HIS register (site's hero → frosted-panel pattern) ──
  const letterText = (draft.letter ?? draft.intro ?? "").trim();
  const letterPara = (s: string): string => `<p style="margin:0 0 10px;color:#1e3a5f;font-family:${FONT_BODY};font-size:16px;line-height:1.75;">${s}</p>`;
  const letterBlock = letterText
    ? `
    <div style="background:#9cc8de url('${BEACH_BG}') center/cover no-repeat;padding:24px 20px;">
      <div style="background:rgba(255,253,248,.93);border-radius:16px;padding:22px 26px;">
        <p style="margin:0 0 12px;">${pill(t.fromMark, "#5dff9a", "rgba(7,24,63,.88)")}</p>
        ${draft.letterTitle ? `<h2 style="margin:0 0 12px;font-family:${FONT_HEAD};font-size:23px;color:#0c2035;line-height:1.3;font-weight:400;">${draft.letterTitle}</h2>` : ""}
        ${letterPara(t.hi(firstName))}
        ${letterText.split(/\n+/).map(letterPara).join("")}
        <p style="margin:0 0 4px;color:#1e3a5f;font-family:${FONT_HEAD};font-size:17px;">${t.signoff}</p>
        ${draft.commentary ? `<p style="margin:0;font-family:${FONT_BODY};font-size:13px;color:#64748b;font-style:italic;">(<a href="${draft.commentary.url}" style="color:#0077b6;">${t.fullTake}</a>)</p>` : ""}
      </div>
    </div>`
    : "";

  // ── Band 2 — deep-water navy (site's midsection): booking tip + cruise
  //    report share one band, green/gold accents on navy ──
  const bookingUrl = utm(`${baseUrl}${esPrefix}/work-with-mark.html#contact`, "booking");
  const bookingPart = draft.booking
    ? `
      <p style="margin:0 0 10px;">${pill(t.worthBooking, "#07183f", "#ffd21f")}</p>
      <h3 style="margin:0 0 8px;font-family:${FONT_HEAD};font-size:21px;color:#ffffff;line-height:1.35;font-weight:400;">${draft.booking.headline}</h3>
      <p style="margin:0 0 16px;color:#cfe3ee;font-family:${FONT_BODY};font-size:15px;line-height:1.7;">${draft.booking.body}</p>
      <a href="${bookingUrl}" style="display:inline-block;background:#5dff9a;color:#07183f;padding:12px 24px;border-radius:999px;text-decoration:none;font-family:${FONT_BODY};font-size:14px;font-weight:800;">${t.bookingCta}</a>`
    : "";
  const hits = (draft.quickHits ?? []).filter((h) => h && h.text);
  const hitsPart = hits.length
    ? `
      <div style="border-top:1px solid rgba(255,255,255,.18);margin:24px 0 0;padding:22px 0 0;">
        <p style="margin:0 0 8px;">${pill(t.quickHitsLabel, "#0077b6", "#ddeeff")}</p>
        <h3 style="margin:0 0 12px;font-family:${FONT_HEAD};font-size:19px;color:#ffffff;font-weight:400;">${t.quickHitsTitle}</h3>
        ${hits.map((h) => `<p style="margin:0 0 10px;color:#cfe3ee;font-family:${FONT_BODY};font-size:14px;line-height:1.65;">•&nbsp; ${h.url ? `<a href="${utm(h.url, "story")}" style="color:#8fd8ff;text-decoration:underline;">${h.text}</a>` : h.text}</p>`).join("")}
      </div>`
    : "";
  const navyBand = bookingPart || hitsPart
    ? `
    <div style="background:#0a2a5e;background:linear-gradient(180deg,#0d3a74 0%,#04112e 100%);padding:26px 26px 28px;">
      ${bookingPart}
      ${hitsPart}
    </div>`
    : "";

  // ── Band 4 — light band: video + gear + P.S., calm close ──
  const videoPart = draft.video
    ? `
    <div style="background:#ffffff;border:1px solid #e8e2d4;border-radius:16px;overflow:hidden;margin:0 0 16px;">
      <a href="${draft.video.url}" style="text-decoration:none;">
        ${draft.video.thumbnail ? `<img src="${draft.video.thumbnail}" alt="" style="display:block;width:100%;max-width:600px;"/>` : ""}
        <div style="padding:14px 22px 16px;">
          <p style="margin:0 0 8px;">${pill(t.watch, "#ffffff", "#0077b6")}</p>
          <h3 style="margin:0 0 6px;font-family:${FONT_HEAD};font-size:17px;color:#0c2035;font-weight:400;">${draft.video.title}</h3>
          ${draft.video.blurb ? `<p style="margin:0;color:#374151;font-family:${FONT_BODY};font-size:14px;line-height:1.6;">${draft.video.blurb}</p>` : ""}
        </div>
      </a>
    </div>`
    : "";

  const affiliatePart = draft.affiliate
    ? `
    <div style="background:#ffffff;border:1px solid #e8e2d4;border-radius:16px;padding:16px 22px;margin:0 0 16px;">
      <p style="margin:0 0 8px;">${pill(t.gear, "#0e7490", "#d9f2f7")}</p>
      <h3 style="margin:0 0 6px;font-family:${FONT_HEAD};font-size:17px;color:#0c2035;font-weight:400;">${draft.affiliate.title}</h3>
      ${draft.affiliate.blurb ? `<p style="margin:0 0 12px;color:#374151;font-family:${FONT_BODY};font-size:14px;line-height:1.6;">${draft.affiliate.blurb}</p>` : ""}
      <a href="${draft.affiliate.link}" style="display:inline-block;background:#0e7490;color:#fff;padding:9px 20px;border-radius:999px;text-decoration:none;font-family:${FONT_BODY};font-size:13px;font-weight:700;">${t.gearCta}</a>
      <p style="margin:8px 0 0;color:#9ca3af;font-family:${FONT_BODY};font-size:11px;">${t.affNote}</p>
    </div>`
    : "";

  // ── Band 3 — The Sunny Side: bright band, the week's photo, warm writing.
  //    No pill here (Mark: the pill made no sense) — the crab and the title
  //    carry the playfulness. ──
  const laughBlock = draft.sunnySide || draft.photo
    ? `
    <div style="background:#bfe4f7 url('${TROPICAL_BG}') center/cover no-repeat;padding:24px 20px;">
      <div style="background:rgba(255,255,255,.94);border-radius:16px;overflow:hidden;">
        ${draft.photo ? `<img src="${draft.photo.url}" alt="${escapeAttr(draft.photo.alt)}" style="display:block;width:100%;max-width:600px;"/>` : ""}
        <div style="padding:16px 26px 20px;">
          <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 6px;"><tr>
            <td style="vertical-align:middle;"><h3 style="margin:0;font-family:${FONT_HEAD};font-size:21px;color:#0c2035;font-weight:400;">☀️ ${t.sunnyTitle}</h3></td>
            <td style="vertical-align:middle;text-align:right;"><img src="${CRAB}" alt="" width="40" style="display:inline-block;width:40px;height:auto;"/></td>
          </tr></table>
          ${draft.photoCaption ? `<p style="margin:0 0 12px;color:#64748b;font-family:${FONT_BODY};font-size:13px;line-height:1.6;font-style:italic;">${draft.photoCaption}</p>` : ""}
          ${draft.sunnySide ? `<p style="margin:0;color:#374151;font-family:${FONT_BODY};font-size:15px;line-height:1.75;">${draft.sunnySide}</p>` : ""}
          ${draft.photo && draft.photo.photographer ? `<p style="margin:12px 0 0;color:#b8ad93;font-family:${FONT_BODY};font-size:11px;">${t.photoBy}: <a href="${draft.photo.photographerUrl || "https://www.pexels.com"}" style="color:#b8ad93;">${draft.photo.photographer}</a> / Pexels</p>` : ""}
        </div>
      </div>
    </div>`
    : "";

  const agencyUrl = utm(`${baseUrl}${esPrefix}/work-with-mark.html#contact`, "agency");

  return `
<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<link href="https://fonts.googleapis.com/css2?family=Bree+Serif&family=Baloo+2:wght@400;600;700;800&display=swap" rel="stylesheet">
</head>
<body style="font-family:${FONT_BODY};background:#04112e;padding:0;margin:0;">
  <div style="max-width:600px;margin:0 auto;background:#04112e;">
    <img src="${SITE}/assets/images/Youtube%20banner%20cropped.png" alt="Still Afloat — ${t.tagline2}" style="display:block;width:100%;height:auto;"/>
    <div style="height:5px;background:linear-gradient(90deg,#0077b6,#5bc8f5,#ffd21f,#0077b6);"></div>
    ${letterBlock}
    ${navyBand}
    ${laughBlock}
    <div style="background:#fffdf8;padding:22px 20px 8px;">
      ${videoPart}
      ${affiliatePart}
      ${draft.agencyPs || draft.pps ? `<div style="padding:2px 4px 16px;">
        ${draft.agencyPs ? `<p style="margin:0;color:#475569;font-family:${FONT_BODY};font-size:14px;line-height:1.7;"><strong>${t.ps}</strong> ${draft.agencyPs} <a href="${agencyUrl}" style="color:#0077b6;">${t.psCta}</a></p>` : ""}
        ${draft.pps ? `<p style="margin:${draft.agencyPs ? "10px" : "0"} 0 0;color:#64748b;font-family:${FONT_BODY};font-size:13px;line-height:1.6;font-style:italic;"><strong>${t.pps}</strong> ${draft.pps}</p>` : ""}
      </div>` : ""}
    </div>
    <div style="background:#07183f;padding:20px 32px;text-align:center;">
      <p style="margin:0;color:#9fb3c8;font-family:${FONT_BODY};font-size:12px;line-height:1.8;">
        Still Afloat · <em style="color:#5dff9a;">${t.footTag}</em><br>
        <a href="${unsub}" style="color:#9fb3c8;font-size:11px;">${t.unsub}</a>
      </p>
    </div>
  </div>
</body>
</html>`;
}

// Newsletter goes out via the ops-manager Gmail sender (same path as
// transactional mail since the 2026-07-01 Resend key compromise). Gmail is fine
// at the current list size; past the cap below, deliverability and the ~500/day
// Gmail ceiling both say: move to a real ESP before sending.
const GMAIL_LIST_CAP = 200;

// How many confirmed subscribers an edition has — the weekly scheduler drafts
// an edition only when someone will actually receive it (ES self-activates on
// its first confirmed subscriber; Mark 2026-08-29: ES is first-class).
export async function confirmedSubscriberCount(lang: Lang): Promise<number> {
  const supabase = getSupabase();
  const { count, error } = await supabase
    .from("subscribers")
    .select("email", { count: "exact", head: true })
    .eq("status", "confirmed")
    .eq("lang", lang);
  if (error) throw new Error("Failed to count subscribers");
  return count ?? 0;
}

// ── Send (explicit, approve-first) ───────────────────────────────────────────
// Paced, bounce-checked and restart-safe — the why is at the top of newsletter-delivery.ts.
const SITE_BASE = "https://stillafloatcruising.com";
const PACE_MS = Number(process.env["NEWSLETTER_PACE_MS"] ?? "45000"); // one email every 45s
const SETTLE_MS = Number(process.env["NEWSLETTER_BOUNCE_SETTLE_MS"] ?? "120000");
const RETRY_DELAY_MS = Number(process.env["NEWSLETTER_RETRY_DELAY_MS"] ?? "3600000");

// One email stream for the whole process: EN and ES queue behind each other, never interleave
// (two editions at once would halve the pacing the relay sees).
let deliveryChain: Promise<void> = Promise.resolve();
const deliveryActive = new Set<Lang>();

function enqueueDelivery(lang: Lang): void {
  if (deliveryActive.has(lang)) return;
  deliveryActive.add(lang);
  deliveryChain = deliveryChain
    .then(() => runDelivery(lang))
    .catch((err) => logger.error({ err, lang }, "Newsletter delivery worker failed"))
    .finally(() => { deliveryActive.delete(lang); });
}

async function runDelivery(lang: Lang): Promise<void> {
  const draft = await loadDraft(lang);
  if (!draft?.delivery || !deliveryIsDue(draft.delivery, Date.now())) return;
  const stories = await gatherApprovedStories(lang);
  const outcome = await runDeliveryRound(draft.delivery, {
    send: (r) =>
      sendMail({
        to: r.email,
        subject: draft.subject,
        html: renderEnrichedNewsletter(draft, stories, r.name, r.email, SITE_BASE),
        fromName: "Still Afloat",
      }),
    bounces: fetchBounces,
    save: async (d) => { draft.delivery = d; await saveDraft(draft); },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    paceMs: PACE_MS,
    settleMs: SETTLE_MS,
    retryDelayMs: RETRY_DELAY_MS,
  });
  if (outcome === "not-due") return;

  draft.status = "sent";
  draft.sentAt ??= new Date().toISOString();
  await saveDraft(draft);
  const c = deliveryCounts(draft.delivery);
  logger.info(
    { subject: draft.subject, lang, outcome, total: c.total, delivered: c.delivered, retrying: c.retrying.length, undeliverable: c.undeliverable.length },
    "Newsletter delivery round complete",
  );
  void notifyMark({
    kind: "waiting",
    source: "newsletter",
    ...deliveryNotice(draft.delivery, lang, draft.subject, process.env["TIMEZONE"] || "America/New_York"),
    url: reviewUrl(`/api/newsletter/review?lang=${lang}`),
    tag: "newsletter-review",
  });
}

/** Start sending a pending draft. Returns at once; the emails go out in the background and Mark
 *  gets a push with the true delivered count once the bounce check has run. */
export async function startNewsletterSend(
  draft: NewsletterDraft,
  opts: { auto?: boolean } = {},
): Promise<{ total: number; minutes: number }> {
  const lang: Lang = draft.lang ?? "en";
  if (draft.status === "sending") throw new Error("This issue is going out right now.");
  if (draft.status === "sent") throw new Error("This issue was already sent — generate a new one first.");
  // 2026-10-15: both drafts were saved with no stories and nothing stood between them and the
  // Friday auto-send. An empty issue never leaves here, whichever path asked.
  if (!issueHasStories(draft)) throw new Error(EMPTY_ISSUE_MESSAGE);
  const supabase = getSupabase();
  const { data: subscribers, error } = await supabase
    .from("subscribers")
    .select("email, name")
    .eq("status", "confirmed")
    .eq("lang", lang); // only this edition's language
  if (error) throw new Error("Failed to load subscribers");
  const list = (subscribers ?? []) as Array<{ email: string; name: string }>;
  if (list.length > GMAIL_LIST_CAP) {
    throw new Error(
      `Subscriber list (${list.length}) exceeds the Gmail send cap (${GMAIL_LIST_CAP}) — migrate newsletter sending to a real ESP first.`,
    );
  }
  if (list.length === 0) {
    draft.status = "sent";
    draft.sentAt = new Date().toISOString();
    await saveDraft(draft);
    return { total: 0, minutes: 0 };
  }

  draft.delivery = newDelivery(list, Date.now());
  if (opts.auto) draft.delivery.auto = true;
  draft.status = "sending";
  await saveDraft(draft);
  enqueueDelivery(lang);
  return { total: list.length, minutes: Math.ceil(((list.length - 1) * PACE_MS + SETTLE_MS) / 60_000) };
}

/** Scheduler hook (boot + every few minutes): carry on a send a restart interrupted, and run
 *  the one retry when its time comes. */
export async function resumeNewsletterDeliveries(): Promise<void> {
  for (const lang of ["en", "es"] as const) {
    const draft = await loadDraft(lang);
    if (deliveryIsDue(draft?.delivery, Date.now())) enqueueDelivery(lang);
  }
}

/** True while a draft's ledger is still open — regenerating now would erase who is owed a retry. */
export function deliveryOpen(draft: NewsletterDraft | null): boolean {
  return Boolean(draft?.delivery && !draft.delivery.finishedAt);
}

function escapeAttr(s: string): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function previewStories(draft: NewsletterDraft, stories: Story[]): Story[] {
  if (draft.stories && draft.stories.length) return draft.stories;
  const byId = new Map(stories.map((s) => [s.id, s]));
  return draft.storyIds.map((id) => byId.get(id)).filter((s): s is Story => Boolean(s));
}

function editionState(d: NewsletterDraft | null): EditionState | null {
  return d ? { status: d.status, hasStories: issueHasStories(d), generatedAt: d.generatedAt } : null;
}

export interface WeeklyIssueResult {
  plan: WeeklySendPlan;
  en: { total: number; minutes: number } | null;
  es: { total: number; minutes: number; drafted: boolean } | null;
}

/**
 * Send this week's issue as ONE thing: English first, the Spanish edition right behind it — drafted
 * on the spot when it is missing or empty. Spanish is never sent alone (Mark's rule, 2026-10-08;
 * the 2026-10-16 early Spanish send is why this exists). Both the review page's Approve & Send and
 * the Friday fallback come through here. The rule itself lives, tested, in lib/newsletter-editions.ts.
 */
export async function sendWeeklyIssue(opts: { auto?: boolean } = {}): Promise<WeeklyIssueResult> {
  const [en, es] = await Promise.all([loadDraft("en"), loadDraft("es")]);
  const esHasSubscribers = (await confirmedSubscriberCount("es")) > 0;
  const plan = planWeeklySend(editionState(en), editionState(es), Date.now(), esHasSubscribers);
  const result: WeeklyIssueResult = { plan, en: null, es: null };
  if (plan.englishProblem) return result;
  if (plan.sendEn && en) result.en = await startNewsletterSend(en, opts);
  if (plan.es === "skip") return result;
  try {
    // Built from the English issue AS IT IS NOW — Mark's edits included — then sent right behind it.
    const esDraft = await buildSpanishEdition(en!);
    await saveDraft(esDraft);
    if (issueHasStories(esDraft)) {
      result.es = { ...(await startNewsletterSend(esDraft, opts)), drafted: true };
    } else {
      logger.warn({ builtFrom: esDraft.builtFrom }, "Spanish edition not sent: the build carried no stories");
    }
  } catch (err) {
    // English is already on its way; a Spanish failure is logged and reported, never a 500 to Mark.
    logger.error({ err }, "Spanish edition failed to draft or send behind the English issue");
  }
  return result;
}

// ── The Spanish edition: a build of the English issue ───────────────────────
// Mark 2026-10-16: "the ES site is a mirror of the EN site so it should be an identical ES
// newsletter. The ES commentary is a translation of the EN commentary, so the ES newsletter is
// built from ES versions of commentary and news stories that already exist and it is just a build."
// Structure is copied one-to-one from the English draft (same stories, same commentary post, same
// gear pick, same photo, the Spanish featured video); the only model call is a translation of the
// text Mark wrote or edited (subject, letter, quick hits, booking pitch, sunny side, P.S.). No new
// editorial choices are made here.
const TRANSLATE_SYSTEM = `You translate Still Afloat's weekly newsletter from English into Latin American Spanish (es-419) for its Spanish-speaking readers.
Rules: same facts, same length, same dry warmth as the English — this is Mark's letter, translated, not rewritten. Never add, drop, soften or explain anything. Keep numbers, prices, dates, ship names, cruise-line names and "Still Afloat" exactly. Keep each quick hit a one-liner and keep their count and order. An empty field stays empty. Never use the word "realmente". ${KEEP_NAMES_RULE} Respond ONLY with the JSON object requested.`;

const TRANSLATE_SCHEMA = {
  type: "object",
  properties: {
    subject: { type: "string" },
    letterTitle: { type: "string" },
    letter: { type: "string" },
    quickHits: { type: "array", items: { type: "string" } },
    bookingHeadline: { type: "string" },
    bookingBody: { type: "string" },
    sunnySide: { type: "string" },
    pps: { type: "string" },
    agencyPs: { type: "string" },
    photoCaption: { type: "string" },
    videoTitle: { type: "string" },
    videoBlurb: { type: "string" },
    affiliateBlurb: { type: "string" },
  },
  required: ["subject", "letterTitle", "letter", "quickHits", "bookingHeadline", "bookingBody", "sunnySide", "pps", "agencyPs", "photoCaption", "videoTitle", "videoBlurb", "affiliateBlurb"],
} as const;

interface Translated {
  subject: string; letterTitle: string; letter: string; quickHits: string[]; bookingHeadline: string; bookingBody: string;
  sunnySide: string; pps: string; agencyPs: string; photoCaption: string; videoTitle: string; videoBlurb: string; affiliateBlurb: string;
}

/** The English quick hit's story link, moved to the Spanish site (same slug under /es/news/). */
function spanishStoryUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return url.replace(`${SITE}/news/`, `${SITE}/es/news/`);
}

export async function buildSpanishEdition(en: NewsletterDraft): Promise<NewsletterDraft> {
  const [stories, video, commentary] = await Promise.all([
    approvedStoriesById(en.storyIds ?? [], "es"),
    gatherFeaturedVideo("es"),
    en.commentary ? commentaryById(en.commentary.id) : Promise.resolve(null),
  ]);
  const hits = (en.quickHits ?? []).map((h) => (typeof h === "string" ? { text: h, url: undefined } : h));
  const source = {
    subject: en.subject ?? "", letterTitle: en.letterTitle ?? "", letter: en.letter ?? en.intro ?? "",
    quickHits: hits.map((h) => h.text), bookingHeadline: en.booking?.headline ?? "", bookingBody: en.booking?.body ?? "",
    sunnySide: en.sunnySide ?? "", pps: en.pps ?? "", agencyPs: en.agencyPs ?? "", photoCaption: en.photoCaption ?? "",
    videoTitle: en.video?.title ?? "", videoBlurb: en.video?.blurb ?? "", affiliateBlurb: en.affiliate?.blurb ?? "",
  };
  const tr = await llmJson<Translated>({
    job: "newsletter.write",
    system: TRANSLATE_SYSTEM,
    user: `Translate every field of this English issue into Latin American Spanish:\n\n${JSON.stringify(source, null, 2)}`,
    schema: TRANSLATE_SCHEMA as unknown as Record<string, unknown>,
    cheap: true,
    maxTokens: 3000,
    timeoutMs: NEWSLETTER_LLM_TIMEOUT_MS,
  });
  const t = (v: unknown, fallback: string): string => (typeof v === "string" && v.trim() ? v.trim() : fallback);
  const trHits = Array.isArray(tr.quickHits) ? tr.quickHits : [];
  const draft: NewsletterDraft = {
    subject: commentary?.fullText ? commentary.title : t(tr.subject, en.subject),
    intro: "",
    // The Spanish commentary post is the Spanish letter (its title_es/body_es), not a translation of English edits.
    letterTitle: commentary?.fullText ? commentary.title : t(tr.letterTitle, en.letterTitle ?? ""),
    letter: commentary?.fullText ? commentary.fullText : t(tr.letter, en.letter ?? ""),
    quickHits: hits.map((h, i) => ({ text: t(trHits[i], h.text), url: spanishStoryUrl(h.url) })).filter((h) => h.text),
    storyIds: [...(en.storyIds ?? [])],
    stories,
    agencyPs: t(tr.agencyPs, en.agencyPs),
    lang: "es",
    generatedAt: new Date().toISOString(),
    builtFrom: en.generatedAt,
    status: "pending",
  };
  if (en.booking) draft.booking = { headline: t(tr.bookingHeadline, en.booking.headline), body: t(tr.bookingBody, en.booking.body) };
  if (en.sunnySide) draft.sunnySide = t(tr.sunnySide, en.sunnySide);
  if (en.pps) draft.pps = t(tr.pps, en.pps);
  if (en.photo) { draft.photo = en.photo; if (en.photoCaption) draft.photoCaption = t(tr.photoCaption, en.photoCaption); }
  if (en.video) {
    // The Spanish channel's own featured video when there is one; else the English one, blurb translated.
    draft.video = video
      ? { id: video.id, title: video.title, blurb: t(tr.videoBlurb, en.video.blurb), url: utm(`https://www.youtube.com/watch?v=${video.id}`, "video"), thumbnail: video.thumbnail }
      : { ...en.video, title: t(tr.videoTitle, en.video.title), blurb: t(tr.videoBlurb, en.video.blurb) };
  }
  if (en.affiliate) {
    draft.affiliate = { ...en.affiliate, blurb: t(tr.affiliateBlurb, en.affiliate.blurb), link: en.affiliate.link.replace("&l=en", "&l=es").replace("?l=en", "?l=es") };
  }
  if (en.commentary) {
    const c = commentary ?? { id: en.commentary.id, title: en.commentary.title, excerpt: en.commentary.excerpt, url: `${SITE}/es/commentary-post.html?id=${encodeURIComponent(en.commentary.id)}` };
    draft.commentary = { id: c.id, title: c.title, excerpt: c.excerpt, url: utm(c.url, "commentary"), blurb: "" };
  }
  logger.info({ builtFrom: en.generatedAt, stories: stories.length, quickHits: draft.quickHits?.length ?? 0, hasCommentary: !!draft.commentary }, "Built the Spanish edition from the English issue");
  return draft;
}

export { gatherApprovedStories };
