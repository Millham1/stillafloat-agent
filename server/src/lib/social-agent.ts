import crypto from "node:crypto";
import { llmJson } from "./llm";
import { KEEP_NAMES_RULE } from "./spanish-names";
import { logger } from "./logger";
import { readJson, writeJson } from "./persistence";
import { normalizeHashtags } from "./hashtags";
import { fetchVideoLanguages } from "./youtube-api";

// ─────────────────────────────────────────────────────────────────────────────
// Still Afloat social content engine.
//
// Turns one published video into a platform-native post batch following the
// two-track strategy:
//   Track A — Reach (Spanish): comedy-forward Shorts seeded via the Latino
//             network + algorithm. Goal = subscribers/awareness.
//   Track B — Value & convert (English): value-led posts for Mark's affluent
//             base on personal FB + newsletter + long-form. Goal = newsletter →
//             affiliate → travel-agency.
//
// Brand voice: "Cruise smarter, laugh more" / "Navega más inteligente. Ríe más."
// The LLM writes the copy; links + UTM tags are attached server-side so URLs are
// never hallucinated.
// ─────────────────────────────────────────────────────────────────────────────

export type Track = "A" | "B";
export type Platform = "facebook" | "instagram" | "youtube";
export type Lang = "en" | "es";
export type CtaType = "subscribe" | "newsletter" | "affiliate" | "agency";

export interface SocialVideo {
  id: string;
  title: string;
  lang: Lang;
  format?: "short" | "long";
}

interface Slot {
  platform: Platform;
  surface: string;
  ctaType: CtaType;
  linkInBio: boolean; // Instagram captions can't carry clickable links
}

export interface SocialPost extends Slot {
  track: Track;
  lang: Lang;
  caption: string;
  gloss?: string; // faithful English gloss of a Spanish caption (for review)
  hashtags: string[];
  link: string;
  videoId: string;
  videoUrl: string;
  // Scheduling (set on approve; driven by the social poster cron):
  scheduledFor?: string; // ISO instant this post should go out
  postedAt?: string; // ISO instant it actually posted
  postState?: "scheduled" | "posted" | "failed" | "skipped";
  postError?: string; // reason if postState === "failed"
}

export interface SocialBatch {
  videoId: string;
  title: string;
  track: Track;
  lang: Lang;
  generatedAt: string;
  transcriptChars: number; // >0 = hooks were grounded in the video transcript
  posts: SocialPost[];
}

const SITE = "https://stillafloatcruising.com";

function ctaDestination(cta: CtaType, lang: Lang): string {
  switch (cta) {
    case "subscribe":
    case "newsletter":
      return lang === "es" ? `${SITE}/es/` : `${SITE}/`;
    case "affiliate":
      return `${SITE}/affiliate.html`;
    case "agency":
      // The lead-capture contact form lives on the "Work with Mark" page (EN + ES),
      // not the homepage. It posts to /api/contact (confirms the prospect + alerts Mark).
      return lang === "es"
        ? `${SITE}/es/work-with-mark.html#contact`
        : `${SITE}/work-with-mark.html#contact`;
    default:
      return `${SITE}/`;
  }
}

function slugify(s: string): string {
  // ASCII-only campaign slug; non-ascii (accents, emoji) collapse to dashes.
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 40);
}

export function buildUtm(
  base: string,
  p: { source: string; medium: string; campaign: string; content: string },
): string {
  // Preserve any existing hash (e.g. #contact) while adding query params.
  const hashIdx = base.indexOf("#");
  const hash = hashIdx >= 0 ? base.slice(hashIdx) : "";
  const noHash = hashIdx >= 0 ? base.slice(0, hashIdx) : base;
  const sep = noHash.includes("?") ? "&" : "?";
  const qs = new URLSearchParams({
    utm_source: p.source,
    utm_medium: p.medium,
    utm_campaign: p.campaign,
    utm_content: p.content,
  }).toString();
  return `${noHash}${sep}${qs}${hash}`;
}

// The fixed post plan per track. The LLM fills caption/hashtags for each slot.
function planSlots(track: Track): Slot[] {
  if (track === "A") {
    return [
      { platform: "youtube", surface: "YouTube Short", ctaType: "subscribe", linkInBio: false },
      { platform: "instagram", surface: "Instagram Reel", ctaType: "subscribe", linkInBio: true },
      { platform: "facebook", surface: "Facebook Page", ctaType: "subscribe", linkInBio: false },
    ];
  }
  // Track B
  return [
    { platform: "facebook", surface: "Personal Facebook", ctaType: "newsletter", linkInBio: false },
    { platform: "facebook", surface: "Personal Facebook", ctaType: "agency", linkInBio: false },
    { platform: "instagram", surface: "Instagram", ctaType: "affiliate", linkInBio: true },
  ];
}

function mediumFor(platform: Platform, surface: string): string {
  if (platform === "instagram") return surface.toLowerCase().includes("reel") ? "reel" : "ig";
  if (platform === "youtube") return "short";
  return "fb";
}

const SYSTEM_PROMPT = `You are the social media copywriter for "Still Afloat," a cruise & travel brand.

Brand premise / north star: "Cruise smarter, laugh more." Humor is core to the brand, not a garnish — content is light-hearted and relatable, NOT cautionary "learn from my mistakes" warnings. The host has 40 years of cruising experience (credibility) and a warm, funny, real voice.

GROUND HOOKS IN THE ACTUAL VIDEO: when a transcript is provided, base every hook on what the video genuinely contains — pull the real, specific moments/tips from it. If the TITLE overstates what the video delivers (e.g., titled "Full Tour & Review" but it's really just a room walkthrough), describe the ACTUAL content — never promise more than the video shows. The transcript is the source of truth, the title is not.

CORE RULE — VALUE, NEVER HYPE:
- Every post must tie to REALISTIC, concrete value: a specific tip, an honest take, a real tradeoff, a genuine moment. The host's 40 years of credibility (and a travel agency) depend on it.
- NEVER use hype, empty superlatives, or clickbait fluff. Banned vibes: "escape to luxury," "you won't believe," "ultimate," "amazing," "life-changing," "must-see," vague excitement. Be specific instead (numbers, the actual perk, the real catch).
- "Shock" (a surprising/funny/scroll-stopping hook) is a SHORTS tool only, and even then it must be grounded in something real — never fabricated drama. Track B never uses shock or hype.

Two audiences / tracks:
- Track A (Spanish, "Navega más inteligente. Ríe más."): the Latino audience, reached via Shorts + a warm Facebook network. Goal = grow subscribers. The Short's hook can be surprising/funny/shocking to stop the scroll — but real, not hype. Write in natural Latin American Spanish (es-419). Keep cruise line / ship / port names in their original language.
- Track B (English): the host's own base — middle-aged, affluent cruisers who respond to VALUE and credibility, not gags and not hype. Lead with a specific, useful, honest insight ("cruise smarter") — e.g. "the 3 Haven perks worth the upcharge, and the one that isn't" — seasoned lightly with humor. These are the buyers (premium gear + travel-agency clients); talk to them like a trusted expert, never a marketer.

Caption rules:
- Each caption: 1–3 short sentences, native to its platform, with tasteful emoji.
- A strong 1-line hook first (especially for Shorts/Reels).
- End with a natural call-to-action that matches the provided cta_type:
  - subscribe → invite to follow/subscribe for more
  - newsletter → invite to join the free weekly cruise email
  - affiliate → mention the gear is worth it (the link is provided separately)
  - agency → soft, personal ("I book cruises professionally now — planning one? reply/DM")
- For Instagram (link_in_bio = true), do NOT put a URL in the caption — say "link in bio" (or "enlace en la bio" for Spanish).
- For Facebook/YouTube, do NOT write the URL yourself; the system appends it. Just write the CTA sentence.
- hashtags: 3–6 relevant tags, each written WITH its leading "#" (e.g. "#crucero"), lowercase, no spaces (Spanish hashtags for Track A). Empty array for Personal Facebook posts.

In a Spanish caption: ${KEEP_NAMES_RULE}

When the caption is in Spanish, ALSO include "en_gloss": a faithful, natural English translation of that caption (so a non-Spanish speaker can review exactly what it says). For English captions, omit en_gloss.

Respond ONLY with a JSON object: { "posts": [ { "idx": <int>, "caption": "<string>", "hashtags": ["..."], "en_gloss": "<English translation, only if caption is Spanish>" } ] } with one element per requested slot, idx matching the input.`;

interface LlmPost {
  idx: number;
  caption: string;
  hashtags?: string[];
  en_gloss?: string;
}

// The shape the copy call must return. Previously this lived only as a sentence
// at the end of SYSTEM_PROMPT and was enforced by nothing; now the API enforces
// it, and a malformed batch is impossible rather than merely unlikely.
const POSTS_SCHEMA = {
  type: "object",
  properties: {
    posts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          idx: { type: "integer" },
          caption: { type: "string" },
          hashtags: { type: "array", items: { type: "string" } },
          en_gloss: {
            type: "string",
            description: "Faithful English translation. Spanish captions only; omit for English.",
          },
        },
        required: ["idx", "caption", "hashtags"],
      },
    },
  },
  required: ["posts"],
} as const;

const TRANSLATIONS_SCHEMA = {
  type: "object",
  properties: { translations: { type: "array", items: { type: "string" } } },
  required: ["translations"],
} as const;

// Best-effort fetch of a video's transcript (captions) so hooks are grounded in
// the actual content, not just the title. Returns "" on any failure (then hooks
// fall back to the title). A caller may also pass a transcript directly.
export async function fetchTranscript(videoId: string): Promise<string> {
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
      headers: {
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "accept-language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return "";
    const html = await res.text();
    const m = html.match(/"captionTracks":(\[.*?\}\])/);
    if (!m || !m[1]) return "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tracks = JSON.parse(m[1]) as Array<{ baseUrl?: string; languageCode?: string }>;
    const track = tracks.find((t) => /^en/i.test(t.languageCode ?? "")) ?? tracks[0];
    if (!track?.baseUrl) return "";
    const capRes = await fetch(track.baseUrl, { signal: AbortSignal.timeout(15_000) });
    if (!capRes.ok) return "";
    const xml = await capRes.text();
    const text = xml
      .replace(/<[^>]+>/g, " ")
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#34;/g, '"')
      .replace(/\s+/g, " ")
      .trim();
    return text.slice(0, 4000);
  } catch {
    return "";
  }
}

export async function generateSocialBatch(
  video: SocialVideo,
  track: Track,
  providedTranscript?: string,
): Promise<SocialBatch> {
  const transcript = (providedTranscript ?? "").trim() || (await fetchTranscript(video.id));
  const lang: Lang = track === "A" ? "es" : "en";
  const slots = planSlots(track);
  const campaign = `${track === "A" ? "reach" : "value"}-${slugify(video.title)}`;
  const videoUrl = `https://youtu.be/${video.id}`;

  const slotPrompt = slots.map((s, i) => ({
    idx: i,
    surface: s.surface,
    platform: s.platform,
    cta_type: s.ctaType,
    link_in_bio: s.linkInBio,
  }));

  const userContent =
    `Video: "${video.title}" (${video.format ?? "video"}, language ${video.lang}).\n` +
    `Track ${track} (${lang === "es" ? "Spanish reach" : "English value/convert"}).\n` +
    (transcript
      ? `\nVIDEO TRANSCRIPT (the source of truth for what the video actually contains — base the hooks on this, not the title):\n"""${transcript}"""\n`
      : `\n(No transcript available — write conservative hooks from the title and do not promise specifics the video may not contain.)\n`) +
    `\nWrite one post per slot below. Return JSON {"posts":[{idx,caption,hashtags}]}.\n\n` +
    JSON.stringify(slotPrompt, null, 2);

  // Brand-voice copy Mark reviews by hand — this one keeps the full model, not
  // the cheap one. It is also the exact call that produced nothing for four days
  // while the OpenAI key was being rejected.
  const parsed = await llmJson<{ posts?: LlmPost[] }>({
    job: "social.posts",
    system: SYSTEM_PROMPT,
    user: userContent,
    schema: POSTS_SCHEMA as unknown as Record<string, unknown>,
    maxTokens: 2000,
  });
  const llmPosts = Array.isArray(parsed.posts) ? parsed.posts : [];

  const posts: SocialPost[] = slots.map((slot, i) => {
    const gen = llmPosts.find((p) => p.idx === i);
    const dest = ctaDestination(slot.ctaType, lang);
    const link = buildUtm(dest, {
      source: slot.platform,
      medium: mediumFor(slot.platform, slot.surface),
      campaign,
      content: slot.ctaType,
    });
    // Canonical "#tag" shape regardless of what the model returned — stored
    // batches carried both shapes for months and the bare ones posted as words.
    const hashtags = normalizeHashtags(gen?.hashtags).slice(0, 6);
    const glossText = lang === "es" ? (gen?.en_gloss?.trim() ?? "") : "";
    return {
      ...slot,
      track,
      lang,
      caption: gen?.caption?.trim() ?? "",
      ...(glossText ? { gloss: glossText } : {}),
      hashtags,
      link,
      videoId: video.id,
      videoUrl,
    };
  });

  // Guarantee a faithful English gloss for EVERY Spanish caption so a
  // non-Spanish speaker can review exactly what each post says. The combined
  // generation call returns en_gloss only inconsistently, so backfill any
  // missing gloss with a dedicated, reliable translation pass.
  if (lang === "es") {
    const need = posts
      .map((p, i) => ({ i, caption: p.caption }))
      .filter((x) => x.caption && !posts[x.i]?.gloss);
    if (need.length > 0) {
      const glosses = await translateCaptions(need.map((x) => x.caption));
      need.forEach((x, k) => {
        const g = glosses[k]?.trim();
        if (g) posts[x.i]!.gloss = g;
      });
    }
  }

  logger.info(
    { videoId: video.id, track, count: posts.length, transcriptChars: transcript.length },
    "Generated social batch",
  );

  return {
    videoId: video.id,
    title: video.title,
    track,
    lang,
    generatedAt: new Date().toISOString(),
    transcriptChars: transcript.length,
    posts,
  };
}

// Translate Spanish captions to natural English (for the review gloss). One call
// for the whole set; returns an array aligned to the input order. Graceful: on
// any failure returns []. Kept separate from generation so gloss coverage is
// reliable regardless of how the copy model formats its JSON.
async function translateCaptions(captions: string[]): Promise<string[]> {
  if (captions.length === 0) return [];
  try {
    const parsed = await llmJson<{ translations?: string[] }>({
      job: "social.gloss",
      system:
        'Translate each Spanish social-media caption into natural, faithful English (keep the meaning, tone, and emoji). Respond ONLY with JSON: {"translations":["...", ...]} in the same order as the input.',
      user: JSON.stringify({ captions }),
      schema: TRANSLATIONS_SCHEMA as unknown as Record<string, unknown>,
      cheap: true, // mechanical translation for a review gloss — thin judgement
      maxTokens: 1500,
      timeoutMs: 60_000,
    });
    return Array.isArray(parsed.translations) ? parsed.translations : [];
  } catch (err) {
    logger.warn({ err }, "translateCaptions failed");
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Review queue — generated batches wait here for Mark's approval before posting.
// NOTHING is published from here; approval only flips status. Posting (Make/IG)
// is wired separately and gated.
// ─────────────────────────────────────────────────────────────────────────────

export type BatchStatus = "pending" | "approved" | "scheduled" | "rejected" | "posted";

export interface QueuedBatch extends SocialBatch {
  id: string;
  status: BatchStatus;
  createdAt: string;
  decidedAt?: string;
}

interface SocialQueue {
  batches: QueuedBatch[];
}

const QUEUE_KEY = "social-queue";
const CHANNEL_ID = "UC1sZkmM4CezcS5DPIPlrCtA";

export async function loadQueue(): Promise<SocialQueue> {
  return readJson<SocialQueue>(QUEUE_KEY, { batches: [] });
}

export async function saveQueue(queue: { batches: QueuedBatch[] }): Promise<void> {
  await writeJson(QUEUE_KEY, queue);
}

export async function enqueueBatch(batch: SocialBatch): Promise<QueuedBatch> {
  const queue = await loadQueue();
  const queued: QueuedBatch = {
    ...batch,
    id: crypto.randomUUID(),
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  queue.batches.unshift(queued);
  await writeJson(QUEUE_KEY, queue);
  return queued;
}

export async function setBatchStatus(
  id: string,
  status: BatchStatus,
): Promise<QueuedBatch | null> {
  const queue = await loadQueue();
  const batch = queue.batches.find((b) => b.id === id);
  if (!batch) return null;
  batch.status = status;
  batch.decidedAt = new Date().toISOString();
  await writeJson(QUEUE_KEY, queue);
  return batch;
}

// "Pull all the hooks back and regenerate them." Takes the current campaign
// (every distinct video×track already in the queue), regenerates fresh copy for
// each with the latest logic (transcript grounding, brand voice), and REPLACES
// the queue with the new pending batches. Prior approved/rejected status is
// cleared — everything comes back to pending for re-review. Returns the fresh set.
export async function regenerateQueue(): Promise<QueuedBatch[]> {
  const queue = await loadQueue();
  const seen = new Set<string>();
  const targets: { video: SocialVideo; track: Track }[] = [];
  for (const b of queue.batches) {
    const key = `${b.videoId}:${b.track}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const format: "short" | "long" = /#short/i.test(b.title) ? "short" : "long";
    targets.push({ video: { id: b.videoId, title: b.title, lang: b.lang, format }, track: b.track });
  }

  const fresh: QueuedBatch[] = [];
  for (const t of targets) {
    try {
      const batch = await generateSocialBatch(t.video, t.track);
      fresh.push({
        ...batch,
        id: crypto.randomUUID(),
        status: "pending",
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      logger.warn({ err, videoId: t.video.id, track: t.track }, "regenerateQueue: generation failed");
    }
  }

  await writeJson(QUEUE_KEY, { batches: fresh });
  logger.info({ count: fresh.length }, "Regenerated social queue");
  return fresh;
}

// A channel upload before its language is attached (see scanAndQueue).
export type ChannelVideo = Omit<SocialVideo, "lang">;

// Pull recent uploads from the public channel RSS (no API key needed).
export async function fetchChannelVideos(limit = 15): Promise<ChannelVideo[]> {
  const res = await fetch(
    `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`,
    { signal: AbortSignal.timeout(15_000) },
  );
  if (!res.ok) throw new Error(`Channel feed HTTP ${res.status}`);
  const xml = await res.text();

  const videos: ChannelVideo[] = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(xml)) && videos.length < limit) {
    const entry = m[1] ?? "";
    const id = /<yt:videoId>(.*?)<\/yt:videoId>/.exec(entry)?.[1] ?? "";
    const titleRaw = /<title>(.*?)<\/title>/.exec(entry)?.[1] ?? "";
    if (!id || !titleRaw) continue;
    const title = titleRaw
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
    const format: "short" | "long" = /#short/i.test(title) ? "short" : "long";
    videos.push({ id, title, format });
  }
  return videos;
}

// Generate + enqueue batches for recent uploads that aren't already queued
// (de-duped by videoId+track). Returns the newly created batches.
export async function scanAndQueue(maxNew = 4): Promise<QueuedBatch[]> {
  const [listed, queue] = await Promise.all([fetchChannelVideos(12), loadQueue()]);
  // The language is the one publish_youtube.py recorded on YouTube — never read from the title
  // (lib/youtube-api.ts). No key or no stamp → the video is left for the social-hooks skill.
  const apiKey = process.env["YOUTUBE_API_KEY"];
  if (!apiKey) {
    logger.warn("scanAndQueue: YOUTUBE_API_KEY not set — cannot read video languages, nothing queued");
    return [];
  }
  const langs = await fetchVideoLanguages(listed.map((v) => v.id), apiKey);
  const existing = new Set(queue.batches.map((b) => `${b.videoId}:${b.track}`));
  const created: QueuedBatch[] = [];

  for (const listedVideo of listed) {
    if (created.length >= maxNew) break;
    const lang = langs.get(listedVideo.id);
    if (!lang) {
      logger.warn({ videoId: listedVideo.id, title: listedVideo.title }, "scanAndQueue: no language recorded on YouTube, skipping");
      continue;
    }
    const video: SocialVideo = { ...listedVideo, lang };
    const track: Track = lang === "es" ? "A" : "B";
    if (existing.has(`${video.id}:${track}`)) continue;
    try {
      const batch = await generateSocialBatch(video, track);
      const queued = await enqueueBatch(batch);
      created.push(queued);
    } catch (err) {
      logger.warn({ err, videoId: video.id }, "scanAndQueue: generation failed, skipping");
    }
  }
  return created;
}
