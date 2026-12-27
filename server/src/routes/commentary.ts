import { Router, type IRouter, type Request, type Response, json as expressJson } from "express";
import crypto from "crypto";
import { anthropicConfigured, llmText } from "../lib/llm";
import { notifyMark } from "../lib/notify";
import { logger } from "../lib/logger";
import { transcribe } from "../lib/transcriber";
import { PATHS, readJson, writeJson } from "../lib/persistence";
import { KEEP_NAMES_RULE, HEADLINE_SYSTEM, headlineRequest, headlineFromReply, namesLostInSpanish } from "../lib/spanish-names";
import { publishedCopyOf } from "../lib/commentary-publish";
import { cleanTags, oneSpelling } from "../lib/commentary-tags";
import { commentaryPagesStatus, refreshCommentaryPages, slugForNew, slugsOf } from "../lib/prerender-commentary";
import {
  loadCommentaryDraft,
  saveCommentaryDraft,
  stageWeeklyCommentary,
  rejectAndRestage,
  startCommentaryRun,
  commentaryRunState,
  synthesizeCommentary,
} from "../lib/commentary-agent";

const router: IRouter = Router();

export interface CommentaryPost {
  id: string;
  title: string;
  title_es?: string;
  body_en: string;
  body_es: string;
  tags: string[];
  /** The same tags in Spanish, shown on the Spanish pages (2026-12-26: they showed the English ones). */
  tags_es?: string[];
  /** The piece's page address, /commentary/<slug>.html — frozen at publish so a title edit never moves it. */
  slug?: string;
  status: "published" | "unpublished";
  published_at: string;
  updated_at: string;
  videoUrl?: string;
  imageUrl?: string;
}

interface CommentaryStore {
  posts: CommentaryPost[];
}

async function getStore(): Promise<CommentaryStore> {
  return readJson<CommentaryStore>(PATHS.commentary, { posts: [] });
}

async function saveStore(store: CommentaryStore): Promise<void> {
  await writeJson(PATHS.commentary, store);
}

// ── One published copy per piece (2026-12-26) ──
// "Book a Cruise Far Out and Keep a Spare Plan in Your Pocket" went live twice on 2026-10-28, ten seconds
// apart: the Approve button stayed armed while the first press was still translating (~10 s), a second press
// found the draft still "drafted", and each press translated and stored its own copy. Two guards:
//   • addPublishedPost: every publish goes through one queue, and a piece whose title and English body are
//     already published is answered with the copy that exists instead of being stored again;
//   • publish-draft: a press that arrives while one is in flight waits for it and gets the same post back.
let publishQueue: Promise<unknown> = Promise.resolve();
async function addPublishedPost(post: CommentaryPost): Promise<{ post: CommentaryPost; duplicate: boolean }> {
  const run = publishQueue.then(async () => {
    const store = await getStore();
    const existing = publishedCopyOf(store.posts, post);
    if (existing) {
      logger.warn({ id: existing.id, title: existing.title }, "commentary: this piece is already published — the second copy was not stored");
      return { post: existing, duplicate: true };
    }
    // one spelling per tag across the site, and an address that is this piece's alone (lib/prerender-commentary.ts)
    post.tags = oneSpelling(post.tags, store.posts.map((p) => p.tags));
    if (post.tags_es) post.tags_es = oneSpelling(post.tags_es, store.posts.map((p) => p.tags_es));
    post.slug = slugForNew(store.posts, post);
    store.posts.unshift(post);
    await saveStore(store);
    refreshCommentaryPages();
    return { post, duplicate: false };
  });
  publishQueue = run.catch(() => undefined);
  return run;
}

/** A piece as the public reads it: with the address of its page (computed for pieces published before 2026-12-26). */
function withSlug(post: CommentaryPost, slugs: Map<string, string>): CommentaryPost {
  const slug = slugs.get(post.id);
  return slug ? { ...post, slug } : post;
}
let draftPublishInFlight: Promise<{ post: CommentaryPost; duplicate: boolean }> | null = null;

function checkToken(req: Request): boolean {
  const expected = process.env["AGENT_APPROVAL_TOKEN"];
  if (!expected) return false;
  const header = req.headers["x-affiliate-token"];
  const query = req.query["token"];
  const provided = (Array.isArray(header) ? header[0] : header) ?? String(query ?? "");
  return provided === expected;
}

function stripHtml(str: string): string {
  return String(str).replace(/<[^>]*>/g, "");
}

// GET /api/commentary
// Returns posts sorted newest-first.
// Unauthenticated callers only see published posts (default).
// Authenticated callers (valid token) can pass ?status=unpublished or see all via ?status=all.
// Optional: ?id=<uuid> for single post lookup.
router.get("/commentary", async (req: Request, res: Response) => {
  try {
    const store = await getStore();
    const authed = checkToken(req);

    if (req.query["id"]) {
      const post = store.posts.find((p) => p.id === String(req.query["id"]));
      if (!post) {
        res.status(404).json({ success: false, error: "Post not found" });
        return;
      }
      if (post.status === "unpublished" && !authed) {
        // A copy taken down because the same piece is published under another id (the 2026-10-28 double
        // publish): a link to it that is already out in the world opens the published copy, never "Post not found".
        const live = publishedCopyOf(store.posts, post);
        if (live) {
          res.json({ success: true, post: withSlug(live, slugsOf(store.posts)) });
          return;
        }
        res.status(404).json({ success: false, error: "Post not found" });
        return;
      }
      res.json({ success: true, post: withSlug(post, slugsOf(store.posts)) });
      return;
    }

    let posts = [...store.posts].sort(
      (a, b) => new Date(b.published_at).getTime() - new Date(a.published_at).getTime()
    );

    const statusFilter = String(req.query["status"] || "").toLowerCase();
    if (!authed) {
      // Public callers: always only published, ignore status param
      posts = posts.filter((p) => p.status === "published");
    } else if (statusFilter && statusFilter !== "all") {
      posts = posts.filter((p) => p.status === statusFilter);
    }

    const slugs = slugsOf(store.posts);
    res.json({ success: true, count: posts.length, posts: posts.map((p) => withSlug(p, slugs)) });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// GET /api/commentary/pages — the pages the published pieces should have against the pages on disk.
// Public: it names nothing the sitemap does not. Read by the release gate (commentary.pieces-have-pages).
router.get("/commentary/pages", async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, ...(await commentaryPagesStatus()) });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// Translation failures used to vanish: an empty string came back, body_es was stored
// empty, and nobody was told (2026-09-06: the loyalty follow-up published with no
// Spanish twin while the OpenAI key was dead). Now: one retry, an error log, and the
// publish paths tell Mark when the twin is missing.
async function autoTranslate(text: string, attempt = 0): Promise<string> {
  if (!anthropicConfigured() || !text.trim()) return "";
  try {
    return await llmText({
      job: "commentary.translate",
      system:
        "You are a professional translator. Translate the following English text to Latin American Spanish (es-419). Preserve ALL HTML tags exactly as-is — only translate the visible text content between tags. Preserve the tone, personality, paragraph structure, and formatting. Return only the translated HTML — no explanations, no preamble. " + KEEP_NAMES_RULE,
      user: text,
      cheap: true,
      // A commentary body is long-form HTML; it must not be clipped mid-tag.
      maxTokens: 8000,
    });
  } catch (err) {
    if (attempt === 0) return autoTranslate(text, 1);
    logger.error({ err }, "commentary: auto-translation failed twice — Spanish twin will be missing");
    return "";
  }
}

// A headline is translated WITH the opening of its article, never alone: alone, "Book a Cruise Far Out" came back
// as "un Crucero Extraordinario" (lib/spanish-names.ts). What comes back is checked for cruise line and product
// names that were turned into Spanish; one more try names them, and a headline that still loses one is logged.
async function translateTitle(title: string, bodyHtml: string, attempt = 0, mustKeep: string[] = []): Promise<string> {
  if (!anthropicConfigured() || !title.trim()) return "";
  try {
    const es = headlineFromReply(await llmText({
      job: "commentary.translate",
      system: HEADLINE_SYSTEM,
      user: headlineRequest(title, bodyHtml, mustKeep),
      cheap: true,
      maxTokens: 300,
    }));
    const lost = namesLostInSpanish(title, es);
    if (lost.length && attempt === 0) return translateTitle(title, bodyHtml, 1, lost);
    if (lost.length) logger.error({ title, es, lost }, "commentary: the Spanish headline still translates a name after a second try");
    return es;
  } catch (err) {
    if (attempt === 0) return translateTitle(title, bodyHtml, 1, mustKeep);
    logger.error({ err }, "commentary: headline translation failed twice — Spanish headline will be missing");
    return "";
  }
}

// The tags, in Spanish, for the Spanish pages. One short request; a failure leaves the piece without Spanish
// tags (the Spanish page then shows none) and never holds up the publish.
async function translateTags(tags: string[]): Promise<string[]> {
  const list = cleanTags(tags);
  if (!anthropicConfigured() || !list.length) return [];
  try {
    const reply = await llmText({
      job: "commentary.translate",
      system:
        "You translate short topic labels for a cruise advice site from English to Latin American Spanish (es-419). Answer with the labels only, one per line, in the same order, the same number of lines as you were given, capitalised like a Spanish headline label (first word and proper names). No numbering, no quotes, no notes. " +
        KEEP_NAMES_RULE,
      user: list.join("\n"),
      cheap: true,
      maxTokens: 300,
    });
    const out = cleanTags(reply.split("\n").map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").replace(/^["“”']+|["“”']+$/g, "")));
    if (out.length !== list.length) {
      logger.error({ tags: list, reply }, "commentary: the Spanish tags came back as a different number of labels — none stored");
      return [];
    }
    return out;
  } catch (err) {
    logger.error({ err }, "commentary: tag translation failed — the Spanish page will show no tags");
    return [];
  }
}

/** After a publish, shout if the Spanish twin is missing (ES is first-class, Mark). */
async function warnIfEsMissing(post: { id: string; title: string; body_en: string; body_es?: string; title_es?: string }): Promise<boolean> {
  const missing = Boolean(post.body_en?.trim()) && !(post.body_es || "").trim();
  if (!missing && post.title_es) return false;
  logger.error({ id: post.id, missingBody: missing, missingTitle: !post.title_es }, "commentary: published without a complete Spanish twin");
  void notifyMark({
    kind: "fault",
    source: "commentary",
    title: "Commentary published WITHOUT its Spanish twin",
    body: `"${post.title}" has ${missing ? "no Spanish body" : "a Spanish body"}${post.title_es ? "" : " and no Spanish title"}. Translate and PATCH body_es/title_es.`,
    url: `${process.env["PUBLIC_URL"] || "https://stillafloatcruising.com"}/commentary.html?id=${post.id}`,
    tag: "commentary-es-missing",
  }).catch(() => {});
  return true;
}

// POST /api/commentary — create and immediately publish a post
// If body_es is omitted or empty, it is auto-translated from body_en via Claude.
router.post("/commentary", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  try {
    const { title, body_en, body_es, tags, videoUrl, imageUrl } = req.body as {
      title?: string;
      body_en?: string;
      body_es?: string;
      tags?: string[];
      videoUrl?: string;
      imageUrl?: string;
    };
    if (!title || !body_en) {
      res.status(400).json({ success: false, error: "title and body_en are required" });
      return;
    }
    const resolvedBodyEs = (body_es || "").trim()
      ? String(body_es)
      : await autoTranslate(String(body_en));
    const resolvedTitleEs = stripHtml(await translateTitle(stripHtml(String(title)), String(body_en)));
    const tagsEs = await translateTags(cleanTags(tags));
    const now = new Date().toISOString();
    const post: CommentaryPost = {
      id: crypto.randomUUID(),
      title: stripHtml(String(title)),
      ...(resolvedTitleEs ? { title_es: resolvedTitleEs } : {}),
      body_en: String(body_en),
      body_es: resolvedBodyEs,
      tags: cleanTags(tags),
      ...(tagsEs.length ? { tags_es: tagsEs } : {}),
      status: "published",
      published_at: now,
      updated_at: now,
      ...(videoUrl ? { videoUrl: String(videoUrl) } : {}),
      ...(imageUrl ? { imageUrl: String(imageUrl) } : {}),
    };
    const added = await addPublishedPost(post);
    res.json({ success: true, post: added.post, ...(added.duplicate ? { duplicate: true } : {}) });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// PATCH /api/commentary/:id — update title, body, tags, status, videoUrl, imageUrl
router.patch("/commentary/:id", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  try {
    const store = await getStore();
    const idx = store.posts.findIndex((p) => p.id === req.params["id"]);
    if (idx === -1) {
      res.status(404).json({ success: false, error: "Post not found" });
      return;
    }
    const post = store.posts[idx]!;
    const { title, title_es, body_en, body_es, tags, tags_es, status, videoUrl, imageUrl } = req.body as Partial<CommentaryPost>;
    // The address of a piece never moves: the first time a published piece is edited (a new title, or taken
    // down to come back later), the address it has today is written down, and it keeps that one from then on.
    if (!post.slug && post.status === "published") {
      const today = slugsOf(store.posts).get(post.id);
      if (today) post.slug = today;
    }
    if (title !== undefined) post.title = stripHtml(String(title));
    // title_es was the one field PATCH could not set (found 2026-09-06 when the ES twin
    // had to be written by hand); the site routes Spanish readers by it, so it must be editable.
    if (title_es !== undefined) post.title_es = stripHtml(String(title_es));
    if (body_en !== undefined) post.body_en = String(body_en);
    if (body_es !== undefined) post.body_es = String(body_es);
    const others = store.posts.filter((p) => p.id !== post.id);
    if (tags !== undefined) post.tags = oneSpelling(tags, others.map((p) => p.tags));
    if (tags_es !== undefined) post.tags_es = oneSpelling(tags_es, others.map((p) => p.tags_es));
    if (status !== undefined) post.status = status as "published" | "unpublished";
    if (videoUrl !== undefined) post.videoUrl = videoUrl ? String(videoUrl) : undefined;
    if (imageUrl !== undefined) post.imageUrl = imageUrl ? String(imageUrl) : undefined;
    post.updated_at = new Date().toISOString();
    await saveStore(store);
    refreshCommentaryPages();
    res.json({ success: true, post: withSlug(post, slugsOf(store.posts)) });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// DELETE /api/commentary/:id
router.delete("/commentary/:id", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  try {
    const store = await getStore();
    const before = store.posts.length;
    store.posts = store.posts.filter((p) => p.id !== req.params["id"]);
    if (store.posts.length === before) {
      res.status(404).json({ success: false, error: "Post not found" });
      return;
    }
    await saveStore(store);
    refreshCommentaryPages();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// POST /api/translate-commentary — return Spanish translation without saving
router.post("/translate-commentary", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  try {
    const { text } = req.body as { text?: string };
    if (!text) {
      res.status(400).json({ success: false, error: "text is required" });
      return;
    }
    if (!anthropicConfigured()) {
      res.status(503).json({ success: false, error: "Anthropic not configured" });
      return;
    }
    let translation: string;
    try {
      translation = await llmText({
        job: "commentary.translate-text",
        system:
          "You are a professional translator. Translate the following English text to Latin American Spanish (es-419). Preserve the tone, personality, paragraph structure, and formatting. Return only the translated text — no explanations, no preamble. " + KEEP_NAMES_RULE,
        user: String(text),
        cheap: true,
        maxTokens: 8000,
      });
    } catch (err) {
      // Upstream model failure stays a 502, as it was — the caller retries.
      res.status(502).json({ success: false, error: `Anthropic error: ${(err as Error).message}` });
      return;
    }
    res.json({ success: true, translation });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// POST /api/transcribe — speech-to-text for the dashboard's "record your take"
// button (dashboard/src/pages/commentary.tsx → transcribeAudio()). Mark records
// a voice note of his opinion and it lands in the commentary editor as text.
//
// Whisper runs on OUR box, not a vendor's: this route is a thin proxy to the
// ops-manager's POST /transcribe (saf-ops-manager, agent/transcribe.py), the
// same one-hop pattern lib/mailer.ts uses for transactional mail. That replaces
// the OpenAI Whisper API dropped on 2026-09-09, which had left this button
// answering 501 — and, because the key had been rejected since 09-05, broken for
// days before that.
//
// The contract is unchanged on both sides: {audioBase64} in, {transcript} out.
// Errors come back as one plain sentence in `error`, which the dashboard renders
// straight into a toast — so they are written for Mark, not for a log.
//
// Body (JSON): { audioBase64: string, fileName?: string, mimeType?: string, lang?: string }
// 25 MB body limit to accommodate base64-encoded audio (base64 is 4/3 of the
// bytes it carries, so this is ~18 MB of actual recording).
router.post("/transcribe", expressJson({ limit: "25mb" }), async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  const body = req.body as
    | { audioBase64?: unknown; mimeType?: unknown; mime?: unknown; lang?: unknown }
    | undefined;
  const audioBase64 = typeof body?.audioBase64 === "string" ? body.audioBase64 : "";
  const mime =
    typeof body?.mimeType === "string"
      ? body.mimeType
      : typeof body?.mime === "string"
        ? body.mime
        : undefined;
  const lang = typeof body?.lang === "string" ? body.lang : undefined;

  const result = await transcribe({ audioBase64, mime, lang });
  if (!result.ok) {
    res.status(result.status).json({ success: false, error: result.error });
    return;
  }
  logger.info(
    { durationS: result.durationS, wallS: result.wallS, model: result.model, language: result.language },
    "transcribe: voice note transcribed",
  );
  res.json({
    success: true,
    transcript: result.transcript,
    language: result.language,
    durationS: result.durationS,
    model: result.model,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// COMMENTARY AGENT surface — Mark's-opinion-first pipeline: stage the story
// cluster + questions → Mark gives his take → synthesize (his stance as the
// spine, woven for impact, backed by archive research) → Mark publishes.
// Approve-first: the cron only stages and nudges; nothing publishes without
// Mark's button press.
// ─────────────────────────────────────────────────────────────────────────────

// POST /api/commentary/draft — stage this week's ask (one subject story + questions).
// `subjectId` restages on a story Mark picked himself from the runners-up.
router.post("/commentary/draft", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  const body = req.body as { notify?: boolean; subjectId?: string } | undefined;
  const notify = body?.notify !== false;
  const subjectId = body?.subjectId ? String(body.subjectId) : undefined;
  // Starts the run and returns at once — the work outlives this request (see
  // startCommentaryRun). The page polls GET /api/commentary/draft.
  const started = startCommentaryRun("stage", () =>
    stageWeeklyCommentary({ notify, subjectId }),
  );
  if (!started) {
    res.status(409).json({ success: false, error: "A commentary run is already in progress." });
    return;
  }
  res.status(202).json({ success: true, started: true });
});

// POST /api/commentary/reject — Mark threw the topic back. Bench it, record why,
// and write a fresh piece on the next-best topic ("a reject sends the agent back
// to step one", 9/4).
router.post("/commentary/reject", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  try {
    const reason = String((req.body as { reason?: string } | undefined)?.reason ?? "").slice(0, 500);
    const started = startCommentaryRun("reject", () => rejectAndRestage(reason));
    if (!started) {
      res.status(409).json({ success: false, error: "A commentary run is already in progress." });
      return;
    }
    res.status(202).json({ success: true, started: true });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// GET /api/commentary/draft — current draft state
router.get("/commentary/draft", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  res.json({ success: true, draft: await loadCommentaryDraft(), ...commentaryRunState() });
});

// POST /api/commentary/synthesize — { take } → write the commentary from
// Mark's opinion (repeatable: revise the take, re-synthesize)
router.post("/commentary/synthesize", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  try {
    const b = req.body as { take?: string; autonomous?: boolean } | undefined;
    const take = String(b?.take ?? "").trim();
    if (!take && !b?.autonomous) {
      res.status(400).json({ success: false, error: "take is required (or autonomous: true)" });
      return;
    }
    const started = startCommentaryRun(take ? "rewrite" : "write", () =>
      synthesizeCommentary(take || null),
    );
    if (!started) {
      res.status(409).json({ success: false, error: "A commentary run is already in progress." });
      return;
    }
    res.status(202).json({ success: true, started: true });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// POST /api/commentary/publish-draft — publish the woven draft to the site
router.post("/commentary/publish-draft", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  try {
    // a second press while the first is still translating: wait for it and answer with the same post
    if (draftPublishInFlight) {
      const first = await draftPublishInFlight;
      res.json({ success: true, post: first.post, duplicate: true });
      return;
    }
    const draft = await loadCommentaryDraft();
    if (!draft || draft.status !== "drafted") {
      res.status(400).json({ success: false, error: "No synthesized commentary to publish — give your take first" });
      return;
    }
    draftPublishInFlight = (async () => {
      const now = new Date().toISOString();
      const draftTitle = stripHtml(draft.suggestedTitle);
      const draftTitleEs = stripHtml(await translateTitle(draftTitle, draft.draftHtml));
      const post: CommentaryPost = {
        id: crypto.randomUUID(),
        title: draftTitle,
        ...(draftTitleEs ? { title_es: draftTitleEs } : {}),
        body_en: draft.draftHtml,
        body_es: await autoTranslate(draft.draftHtml),
        tags: cleanTags(draft.tags),
        status: "published",
        published_at: now,
        updated_at: now,
      };
      const draftTagsEs = await translateTags(post.tags);
      if (draftTagsEs.length) post.tags_es = draftTagsEs;
      const added = await addPublishedPost(post);
      if (!added.duplicate) await warnIfEsMissing(post);
      draft.status = "published";
      await saveCommentaryDraft(draft);
      return added;
    })();
    let added: { post: CommentaryPost; duplicate: boolean };
    try { added = await draftPublishInFlight; } finally { draftPublishInFlight = null; }
    res.json({ success: true, post: added.post, ...(added.duplicate ? { duplicate: true } : {}) });
  } catch (error) {
    res.status(500).json({ success: false, error: (error as Error).message });
  }
});

// POST /api/commentary/draft/discard — skip this week
router.post("/commentary/draft/discard", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).json({ success: false, error: "Unauthorized" });
    return;
  }
  const draft = await loadCommentaryDraft();
  if (draft && (draft.status === "awaiting_take" || draft.status === "drafted")) {
    draft.status = "discarded";
    await saveCommentaryDraft(draft);
  }
  res.json({ success: true });
});

// GET /api/commentary/review?token=… — self-contained review page:
// story + draft preview + the agent's questions + a textarea for Mark's take.
router.get("/commentary/review", async (req: Request, res: Response) => {
  if (!checkToken(req)) {
    res.status(401).send("Unauthorized");
    return;
  }
  const draft = await loadCommentaryDraft();
  const token = String(req.query["token"] ?? "");
  const esc = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const active = draft && (draft.status === "awaiting_take" || draft.status === "drafted");
  const storyLine = (s: { title: string; summary: string; link: string }): string =>
    `<div class="storyline"><b>${esc(s.title)}</b><br><span class="muted">${esc(
      s.summary,
    )}</span>${s.link ? ` <a href="${esc(s.link)}" target="_blank" rel="noopener">source →</a>` : ""}</div>`;

  // ONE story is the subject. Anything else on this page is labelled as background the
  // piece may cite — never as a second thing the commentary is also about (Mark, 9/4:
  // "it's not a commentary if it is synthesizing multiple ideas, that is a newsletter").
  const subject = active ? draft!.stories[0] : undefined;
  const legacyExtras = active ? draft!.stories.slice(1) : [];
  const background = active ? [...legacyExtras, ...draft!.research] : [];
  const storiesHtml = subject ? storyLine(subject) : "";

  const backgroundHtml =
    background.length > 0
      ? `<details style="margin-top:12px"><summary class="muted small" style="cursor:pointer">Background coverage the piece may cite (${background.length}) — not what it's about</summary>
         <div style="margin-top:8px">${background.map(storyLine).join("")}</div></details>`
      : "";

  const alternatesHtml =
    active && draft!.status === "awaiting_take" && (draft!.alternates ?? []).length > 0
      ? `<details style="margin-top:12px"><summary class="muted small" style="cursor:pointer">Rather argue a different story?</summary>
         <div style="margin-top:8px">${draft!
           .alternates!.map(
             (s) =>
               `<div class="storyline"><b>${esc(s.title)}</b><br><span class="muted">${esc(
                 s.summary,
               )}</span><br><button class="btn" style="margin-top:8px;padding:7px 14px;font-size:13px" onclick="reSubject(${JSON.stringify(
                 esc(s.id),
               )})">Use this story instead</button></div>`,
           )
           .join("")}</div></details>`
      : "";

  // The finished piece leads. Mark's three doors are Approve / Add my thoughts /
  // Reject (9/4) — his input is an option on a written piece, not a precondition.
  const traction = subject?.traction;
  const body = !active
    ? `<p class="muted">No commentary in progress.</p>
       <button class="btn" onclick="gen()">Find this week's topic &amp; write it</button>`
    : draft!.status !== "drafted"
      ? `<div class="panel">
    <div class="label">This week's story</div>
    ${storiesHtml}
    <p class="muted small">Staged but not yet written.</p>
    <div class="row">
      <button class="btn primary" onclick="write(this)">Write it now</button>
      <button class="btn danger" onclick="discard()">Skip this week</button>
    </div>
  </div>`
      : `
  ${
    draft!.sensitive
      ? `<div class="panel" style="border-color:rgba(255,180,80,.55);background:rgba(255,180,80,.10)">
    <div class="label" style="color:#ffcc80">⚠️ Sensitive subject — read before publishing</div>
    <p class="muted small" style="margin:0">${esc(draft!.sensitiveWhy || "This topic can hurt a reader personally.")} Autopilot will not publish this one; it needs your call.</p>
  </div>`
      : ""
  }
  ${
    (draft!.bannedWords ?? []).length > 0
      ? `<div class="panel" style="border-color:rgba(255,180,80,.55)">
    <div class="label" style="color:#ffcc80">Banned words scrubbed</div>
    <p class="muted small" style="margin:0">Removed before you saw this: ${draft!.bannedWords!.map((w) => esc(w)).join(", ")}. Worth a glance that the sentence still reads right.</p>
  </div>`
      : ""
  }
  <div class="panel">
    <div class="label">${draft!.authoredBy === "agent" ? "This week's commentary — written for you" : "Rewritten with your thoughts"}</div>
    <h2>${esc(draft!.suggestedTitle)}</h2>
    <div class="body">${draft!.draftHtml}</div>
    <div class="row">
      <button class="btn primary" onclick="publish()">✅ Approve as-is — publish EN + ES</button>
      <button class="btn" onclick="document.getElementById('takePanel').style.display='block';this.scrollIntoView()">✍️ Add my thoughts</button>
      <button class="btn danger" onclick="document.getElementById('rejectPanel').style.display='block';this.disabled=true">❌ Reject — find another topic</button>
    </div>
    <p class="muted small">Approve publishes to the Commentary section, Spanish auto-translated, and the piece then feeds the Short. Reject benches this topic for 30 days, records why, and writes a fresh one on the next-best topic.</p>
  </div>

  <div class="panel">
    <div class="label">Why this topic</div>
    ${storiesHtml}
    ${draft!.subjectReason ? `<p class="muted small" style="margin:10px 0 0"><b>The pick:</b> ${esc(draft!.subjectReason)}</p>` : ""}
    ${
      traction
        ? `<p class="muted small" style="margin:6px 0 0"><b>Traction ${traction.score}/100:</b> ${esc(traction.basis)}</p>`
        : `<p class="muted small" style="margin:6px 0 0">Traction signals unavailable this run — picked on editorial rank.</p>`
    }
    ${
      (draft!.rejectedThisCycle ?? 0) > 0
        ? `<p class="muted small" style="margin:6px 0 0">↩︎ ${draft!.rejectedThisCycle} topic(s) rejected this cycle.</p>`
        : ""
    }
    ${
      draft!.agentTake
        ? `<div class="storyline" style="border-left:3px solid #17a457;padding-left:10px;margin-top:12px">
      <div class="label" style="margin:0 0 6px">The lesson it teaches — judge this first</div>
      <b>${esc(draft!.agentTake.position)}</b>
      <div class="muted small" style="margin-top:6px">
        <b>Funny angle:</b> ${esc(draft!.agentTake.funny_angle ?? "")}<br>
        <b>Reader's move:</b> ${esc(draft!.agentTake.reader_move ?? "")}
      </div>
    </div>`
        : ""
    }
    ${
      draft!.verifiedBy === "sources-only"
        ? `<p class="muted small" style="margin:10px 0 0;color:#ffcc80">⚠️ Verified against the source articles ONLY — the live web-search check failed on this run. Treat outside-world claims (who runs it, who owns it, industry practice) as unchecked.</p>`
        : draft!.verifiedBy === "search"
          ? `<p class="muted small" style="margin:10px 0 0">🔎 Verified against live web search${(draft!.searched ?? []).length > 0 ? ` — ${draft!.searched!.length} lookup(s): ${draft!.searched!.map((q) => esc(q)).join(" · ")}` : ""}</p>`
          : ""
    }
    ${
      draft!.factCheck && draft!.factCheck.length > 0
        ? `<p class="muted small" style="margin:10px 0 0">🔍 Fact-check repaired ${draft!.factCheck.length} unsupported claim(s) before you saw this: ${draft!.factCheck
            .map((f) => esc(f.problem))
            .join(" · ")}</p>`
        : draft!.authoredBy === "agent"
          ? `<p class="muted small" style="margin:10px 0 0">🔍 Fact-check found nothing to repair.</p>`
          : ""
    }
    ${backgroundHtml}
    ${alternatesHtml}
  </div>

  <div class="panel" id="rejectPanel" style="display:none;border-color:rgba(255,90,90,.45)">
    <div class="label" style="color:#ff9a9a">Reject this topic</div>
    <p class="muted small" style="margin:0 0 8px">Why? One line is enough — it goes in the ledger so the picker learns what you throw back. You can leave it blank.</p>
    <textarea id="rejectReason" rows="2" placeholder="e.g. already covered this angle / too thin / not our lane"></textarea>
    <div class="row">
      <button class="btn danger" onclick="doReject(this)">Reject &amp; find another topic</button>
      <button class="btn" onclick="document.getElementById('rejectPanel').style.display='none'">Cancel</button>
    </div>
  </div>
  <div class="panel" id="takePanel" style="${draft!.markTake ? "" : "display:none"}">
    <div class="label">Your thoughts — they become the spine, the piece gets rewritten around them</div>
    ${draft!.questions.length > 0 ? `<p class="muted small" style="margin:0 0 8px">If it helps: ${draft!.questions.map((q) => esc(q)).join(" · ")}</p>` : ""}
    <textarea id="take" rows="8" placeholder="Your raw take — opinions, experiences, what you'd tell a client. Rough is fine; it gets woven for impact, not quoted verbatim.">${esc(draft!.markTake)}</textarea>
    <div class="row">
      <button class="btn primary" onclick="synth()">Rewrite with my thoughts</button>
    </div>
  </div>`;

  res.setHeader("content-type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Commentary Review — Still Afloat</title>
<style>
body{font-family:system-ui,sans-serif;background:#0b2238;color:#fff;margin:0;padding:20px;max-width:760px;margin:auto}
h1{font-size:22px}h2{font-size:19px;margin:6px 0 10px}
.panel{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);border-radius:14px;padding:16px 18px;margin:14px 0}
.label{font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#5dff9a;margin-bottom:6px}
.body p{line-height:1.65;color:rgba(255,255,255,.9)}
.muted{color:rgba(255,255,255,.65)}.small{font-size:12px}
.storyline{padding:10px 0;border-bottom:1px solid rgba(255,255,255,.1);line-height:1.5}
textarea{width:100%;box-sizing:border-box;border-radius:10px;border:1px solid rgba(255,255,255,.2);background:rgba(0,0,0,.25);color:#fff;padding:10px;font-size:15px}
.row{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px}
.btn{padding:12px 18px;border-radius:999px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.08);color:#fff;font-weight:700;cursor:pointer}
.btn.primary{background:#0e7a3d;border-color:#17a457}.btn.danger{border-color:rgba(255,90,90,.5)}
a{color:#7de3ff}
</style></head><body>
<h1>🗣️ Weekly Commentary</h1>
${body}
<script>
const TOKEN=${JSON.stringify(token)};
// A run takes 2-6 minutes and nginx closes proxied connections at 120s, so the
// POST only STARTS the work and we poll for the result. Waiting on the POST here
// is what produced a 504 on prod while the piece was written correctly anyway.
async function call(path, payload){
  const r=await fetch(path,{method:"POST",headers:{"content-type":"application/json","x-affiliate-token":TOKEN},body:JSON.stringify(payload||{})});
  const d=await r.json().catch(()=>({}));
  if(!r.ok||d.success===false){alert(d.error||("HTTP "+r.status));return false}
  return true;
}
function note(msg){
  let el=document.getElementById("workNote");
  if(!el){el=document.createElement("div");el.id="workNote";el.className="panel";
    el.style.cssText="border-color:#17a457;background:rgba(23,164,87,.12)";
    document.body.insertBefore(el,document.body.children[1]||null);}
  el.innerHTML=msg;
}
// Polls until the server reports it is no longer busy, then reloads. Survives the
// page being closed and reopened — the work is server-side, not in this tab.
async function waitForRun(label){
  const started=Date.now();
  note("<b>"+label+"</b><br><span class='muted small'>Working… this takes 2-6 minutes (the fact-check searches the web). Safe to leave this page open; the run continues on the server either way.</span>");
  for(;;){
    await new Promise(r=>setTimeout(r,5000));
    let d;
    try{
      const r=await fetch("/api/commentary/draft",{headers:{"x-affiliate-token":TOKEN}});
      d=await r.json();
    }catch(e){ continue; }           // transient network blip — keep waiting
    const secs=Math.round((Date.now()-started)/1000);
    if(d.busy){
      note("<b>"+label+"</b><br><span class='muted small'>Working… "+secs+"s elapsed. The fact-check searches the web, so 2-6 minutes is normal.</span>");
      continue;
    }
    if(d.lastError){ alert("The run failed: "+d.lastError); location.reload(); return; }
    location.reload(); return;
  }
}
async function gen(){ if(await call("/api/commentary/draft",{notify:false})) waitForRun("Finding this week's topic and writing it"); }
async function write(btn){ btn.disabled=true; btn.textContent="Writing…";
  if(await call("/api/commentary/synthesize",{autonomous:true})) waitForRun("Writing the commentary"); else btn.disabled=false; }
async function reSubject(id){
  if(!confirm("Write this week's commentary on that story instead?"))return;
  if(await call("/api/commentary/draft",{notify:false,subjectId:id})) waitForRun("Rewriting on the story you picked");
}
// No prompt()/confirm() anywhere in this flow. Chrome permanently suppresses those
// dialogs once "prevent this page from creating additional dialogs" has been ticked,
// and a suppressed prompt returns null — identical to the user pressing Cancel. The
// handler then returned silently and the button looked broken (Mark, 2026-09-04:
// "the reject button is not working" — no request ever reached the server).
async function doReject(btn){
  const reason=(document.getElementById("rejectReason").value||"").trim();
  btn.disabled=true; btn.textContent="Rejecting…";
  if(await call("/api/commentary/reject",{reason})) waitForRun("Rejected — finding another topic and writing it");
  else { btn.disabled=false; btn.textContent="Reject & find another topic"; }
}
async function synth(){
  const take=document.getElementById("take").value.trim();
  if(!take){alert("Add your thoughts first, or just approve the piece as-is.");return}
  const btn=event.target; btn.disabled=true; btn.textContent="Rewriting…";
  if(await call("/api/commentary/synthesize",{take})) waitForRun("Rewriting around your thoughts"); else {btn.disabled=false;}
}
async function publish(){
  // confirm() can be suppressed the same way prompt() is; if it is, it returns false
  // and the button dies silently. Treat a suppressed dialog as "go ahead" only when
  // we can tell the difference — we cannot, so ask inline instead.
  if(!window.__pubOk){ window.__pubOk=true; const b=event.target;
    b.textContent="Tap again to confirm — publishes EN + ES"; b.style.background="#b45309";
    setTimeout(()=>{window.__pubOk=false;if(window.__publishing)return;b.textContent="✅ Approve as-is — publish EN + ES";b.style.background="";},6000);
    return; }
  // One press publishes. The button used to stay live for the ~10 seconds the Spanish translation takes, and a
  // third tap published the piece a second time (2026-10-28). It is off while a publish is in flight and says why.
  if(window.__publishing) return;
  window.__publishing=true;
  const btn=event.target;
  btn.disabled=true; btn.textContent="Publishing… translating to Spanish, about 20 seconds. Leave this page open.";
  if(await call("/api/commentary/publish-draft")) { alert("Published!"); location.reload(); }
  else { window.__publishing=false; window.__pubOk=false; btn.disabled=false; btn.textContent="✅ Approve as-is — publish EN + ES"; btn.style.background=""; }
}
async function discard(){ if(confirm("Skip this week?") && await call("/api/commentary/draft/discard")) location.reload(); }
</script>
</body></html>`);
});

export default router;
