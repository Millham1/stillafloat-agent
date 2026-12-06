import { Router, type IRouter, type Request, type Response } from "express";
import { randomBytes } from "node:crypto";
import { getSupabase } from "../lib/persistence";
import { requireToken, tokenOk } from "../lib/http-auth";
import { logger } from "../lib/logger";
import { llmJson } from "../lib/llm";
import { verifyTurnstile } from "../lib/turnstile";
import { createAction } from "../lib/actions";
import { hashForAudit } from "../lib/group-secure";
import { issueToken } from "../lib/group-forms";
import { MSG, callUrl as makeCallUrl, detailsUrl as makeDetailsUrl, firstWord, splitLegalName, storedAddress, storedTravelers, tidyLegalName } from "../lib/group-details";
import { clientIp } from "../lib/client-ip";
import {
  ANSWER_MAX, COPY_FIELDS, COPY_SCHEMA, INTERVIEW, buildFacts, copyNotes, creditedPictureLinks, creditsForPictures, ctaLine, ignoredPictureAnswers, missingAnswers, newShareCode, normalizeAnswers, pageLook, pitchGate, pitchNumberProblems, publicCopy, retryNote, validEmail, validPhone,
  publicFacts, shipSlugCandidate, systemPrompt, tidyCopy, userPrompt, validateCopy,
  type GroupCopy, type GroupFacts, type Lang,
  guestGroupName,
} from "../lib/group-marketing";
import { assetsFor, fetchAssets, putPublic, type AssetRow } from "../lib/group-assets";
import { pickPhotos, posterPdf, posterSpec, renderPoster, renderSocial } from "../lib/group-package";
import { CAMPAIGN_SCHEMA, campaignSystemPrompt, campaignUserPrompt, facebookPostText, renderCampaignEmails, tidyCampaign, validateCampaign, type Campaign } from "../lib/group-campaign";

// Group marketing (migration 0045).
//
// Dashboard (token):
//   GET  /api/groups/:id/marketing                 interview + answers + facts + copy + problems
//   PUT  /api/groups/:id/marketing/answers         save the interview
//   POST /api/groups/:id/marketing/write           write the copy for one language (job groups.marketing)
//   PUT  /api/groups/:id/marketing/copy            save Mark's edits to the copy
//   POST /api/groups/:id/marketing/approve         { approved: true|false } — the page goes live / comes down
//   GET  /api/groups/:id/interests                 replies from the page
//   PATCH /api/groups/:id/interests/:rowId         { status }
//   POST /api/groups/:id/interests/:iid/to-file    { cabin_id } the travelers a reply typed on its details page become travelers on that cabin
//   POST /api/groups/:id/interests/:iid/mark/:how  how = talked | confirmed — the buttons on Mark's list ("We talked", "Confirmed with MSC")
// Public (the group page):
//   GET  /api/group-page/:code?lang=en|es          facts + approved copy (or with the dashboard token: a preview)
//   POST /api/group-page/:code/interest            "Save my spot!" — stored, Mark is told, no payment, no card; the answer carries the guest's own
//                                                  {detailsUrl, callUrl, first} (migration 0056). NO email goes out here: the guest's ONE email is sent when they
//                                                  choose a road (routes/group-details.ts holds the choice, the details page's API and both emails)
//
// Facts come from the group file on every request; copy never carries a figure
// the validator has not matched to the file.

const router: IRouter = Router();
type Row = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): any => getSupabase();

function fail(req: Request, res: Response, err: unknown, what: string) {
  req.log.error({ err }, what);
  return res.status(500).json({ success: false, error: (err as Error).message });
}

function langsFor(group: Row): Lang[] {
  return group.lang === "es" ? ["es"] : group.lang === "both" ? ["en", "es"] : ["en"];
}

async function loadGroup(where: { id?: string; code?: string }): Promise<{ group: Row; cabins: Row[]; travel: Row[]; rating: Row | null } | null> {
  let q = db().from("groups").select("*");
  q = where.id ? q.eq("id", where.id) : q.eq("share_code", where.code);
  const { data: group, error } = await q.maybeSingle();
  if (error) throw new Error(error.message);
  if (!group) return null;
  const { data: cabins, error: ce } = await db().from("group_cabins").select("*").eq("group_id", group.id).order("id", { ascending: true });
  if (ce) throw new Error(ce.message);
  // The group's own air / hotel / transfer offer: rows with no traveler and no cabin.
  const { data: travel, error: tre } = await db().from("group_travel").select("*").eq("group_id", group.id).is("traveler_id", null).is("cabin_id", null).order("created_at", { ascending: true });
  if (tre) throw new Error(tre.message);

  // The ship's Conga Line row, when we know the hull. Resolve the slug once from
  // the name and remember it on the file.
  let slug: string | null = group.ship_slug ?? null;
  if (!slug && group.ship_name) {
    const candidate = shipSlugCandidate(group.ship_name);
    if (candidate) {
      const { data: hull } = await db().from("cabin_ships").select("slug").eq("slug", candidate).maybeSingle();
      if (hull?.slug) {
        slug = hull.slug;
        await db().from("groups").update({ ship_slug: slug }).eq("id", group.id);
        group.ship_slug = slug;
      }
    }
  }
  let rating: Row | null = null;
  if (slug) {
    const { data } = await db().from("conga_line_ratings").select("*").eq("ship_slug", slug).maybeSingle();
    rating = data ?? null;
  }
  return { group, cabins: cabins ?? [], travel: travel ?? [], rating };
}

function copyFor(group: Row, lang: Lang): GroupCopy | null {
  const c = group.marketing_copy?.[lang];
  return c && typeof c === "object" ? tidyCopy(c) : null;
}

// ── Dashboard ─────────────────────────────────────────────────────────────────

router.get("/groups/:id/marketing", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const { group, cabins, travel, rating } = loaded;
    const answers = normalizeAnswers(group.marketing);
    const langs = langsFor(group);
    const perLang: Row = {};
    for (const lang of langs) {
      const facts = buildFacts({ group, cabins, travel }, rating, lang);
      const copy = copyFor(group, lang);
      perLang[lang] = { facts, copy, problems: copy ? validateCopy(copy, facts, answers) : [], notes: copy ? copyNotes(copy, facts, answers) : [] };
    }
    return res.json({
      success: true,
      interview: INTERVIEW, answers, missing: missingAnswers(answers), copyFields: COPY_FIELDS, langs, perLang,
      shareCode: group.share_code ?? null, approvedAt: group.marketing_approved_at ?? null,
      writtenAt: group.marketing_copy?.written_at ?? null,
    });
  } catch (err) {
    return fail(req, res, err, "group marketing read failed");
  }
});

router.put("/groups/:id/marketing/answers", requireToken, async (req: Request, res: Response) => {
  try {
    // The pitch is kept word for word, so it is never cut to fit: too long is refused, not trimmed.
    const rawPitch = (req.body as Row | undefined)?.["pitch"];
    if (typeof rawPitch === "string" && rawPitch.trim().length > ANSWER_MAX) {
      return res.status(400).json({ success: false, error: `Mark's pitch is ${rawPitch.trim().length} characters; the most that can be kept word for word is ${ANSWER_MAX}. Shorten it — nothing is cut silently.` });
    }
    const answers = normalizeAnswers(req.body);
    const { data, error } = await db().from("groups")
      .update({ marketing: answers, updated_at: new Date().toISOString() })
      .eq("id", String(req.params["id"])).select("id").maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ success: false, error: "Group not found" });
    // `ignored`: a picture link that was typed but is not on one of our hosts, so the page will not show it.
    return res.json({ success: true, answers, missing: missingAnswers(answers), ignored: ignoredPictureAnswers(answers) });
  } catch (err) {
    return fail(req, res, err, "group marketing answers failed");
  }
});

/** Write (or rewrite) the copy for one language. One retry with the validator's findings. */
router.post("/groups/:id/marketing/write", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const { group, cabins, travel, rating } = loaded;
    const lang: Lang = (req.body as Row)?.["lang"] === "es" ? "es" : "en";
    if (!langsFor(group).includes(lang)) return res.status(400).json({ success: false, error: "This group is not set to that language" });
    const answers = normalizeAnswers(group.marketing);
    const gate = pitchGate(answers);
    if (gate) return res.status(400).json({ success: false, error: gate });
    const missing = missingAnswers(answers);
    if (missing.length) return res.status(400).json({ success: false, error: "Answer the questions marked required in the interview before writing the copy" });
    if (!group.ship_name || !group.sail_date) return res.status(400).json({ success: false, error: "The group file needs a ship and a sail date first" });

    const facts = buildFacts({ group, cabins, travel }, rating, lang);
    // The pitch is fact-checked before any paid call: a number in it that the file does not have is Mark's to fix.
    const badPitch = pitchNumberProblems(answers, facts);
    if (badPitch.length) return res.status(400).json({ success: false, error: `${badPitch.map((p) => p.problem).join(". ")}. Fix the pitch or the group file first.`, problems: badPitch });
    const base = { job: "groups.marketing" as const, system: systemPrompt(lang, answers), schema: COPY_SCHEMA, maxTokens: 4500, timeoutMs: 180_000 };
    let copy = tidyCopy(await llmJson<Row>({ ...base, user: userPrompt(facts, answers) }));
    let problems = validateCopy(copy, facts, answers);
    if (problems.length) {
      // The notes (the walk-through line misses the moments Mark named) ride along on a retry that happens anyway; they never cause one.
      copy = tidyCopy(await llmJson<Row>({
        ...base,
        user: `${userPrompt(facts, answers)}\n\n<previous_draft>\n${JSON.stringify(copy)}\n</previous_draft>\n\n${retryNote(problems, copyNotes(copy, facts, answers))}`,
      }));
      problems = validateCopy(copy, facts, answers);
    }
    const notes = copyNotes(copy, facts, answers);

    // New words are unapproved words: writing takes the page down until Mark approves again.
    const next = { ...(group.marketing_copy ?? {}), [lang]: copy, written_at: new Date().toISOString() };
    const { error } = await db().from("groups")
      .update({ marketing_copy: next, marketing_approved_at: null, updated_at: new Date().toISOString() })
      .eq("id", group.id);
    if (error) throw new Error(error.message);
    logger.info({ group: group.id, lang, problems: problems.length, notes: notes.length }, "group marketing copy written");
    return res.json({ success: true, lang, copy, problems, notes });
  } catch (err) {
    return fail(req, res, err, "group marketing write failed");
  }
});

router.put("/groups/:id/marketing/copy", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const { group, cabins, travel, rating } = loaded;
    const body = (req.body ?? {}) as Row;
    const lang: Lang = body["lang"] === "es" ? "es" : "en";
    const copy = tidyCopy(body["copy"]);
    const facts = buildFacts({ group, cabins, travel }, rating, lang);
    const answers = normalizeAnswers(group.marketing);
    const problems = validateCopy(copy, facts, answers);
    const notes = copyNotes(copy, facts, answers);   // gentle: shown to Mark, never blocks approval
    const next = { ...(group.marketing_copy ?? {}), [lang]: copy };
    // An edit to approved copy that introduces a problem takes the page down;
    // a clean edit keeps the approval (Mark is the one editing).
    const patch: Row = { marketing_copy: next, updated_at: new Date().toISOString() };
    if (problems.length) patch["marketing_approved_at"] = null;
    const { error } = await db().from("groups").update(patch).eq("id", group.id);
    if (error) throw new Error(error.message);
    return res.json({ success: true, lang, copy, problems, notes, approvedAt: problems.length ? null : group.marketing_approved_at ?? null });
  } catch (err) {
    return fail(req, res, err, "group marketing copy save failed");
  }
});

router.post("/groups/:id/marketing/approve", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const { group, cabins, travel, rating } = loaded;
    const approve = (req.body as Row)?.["approved"] !== false;
    if (!approve) {
      const { error } = await db().from("groups").update({ marketing_approved_at: null }).eq("id", group.id);
      if (error) throw new Error(error.message);
      return res.json({ success: true, approvedAt: null, shareCode: group.share_code ?? null });
    }
    // Every language the group uses must have clean copy before the page goes live.
    const answers = normalizeAnswers(group.marketing);
    for (const lang of langsFor(group)) {
      const copy = copyFor(group, lang);
      if (!copy) return res.status(400).json({ success: false, error: `There is no ${lang === "es" ? "Spanish" : "English"} copy yet` });
      const problems = validateCopy(copy, buildFacts({ group, cabins, travel }, rating, lang), answers);
      if (problems.length) {
        return res.status(400).json({ success: false, error: `The ${lang === "es" ? "Spanish" : "English"} copy still has ${problems.length} problem(s) to fix`, problems });
      }
    }
    const shareCode = group.share_code ?? newShareCode((n) => randomBytes(n));
    const approvedAt = new Date().toISOString();
    const { error } = await db().from("groups")
      .update({ share_code: shareCode, marketing_approved_at: approvedAt, status: group.status === "draft" ? "marketing" : group.status })
      .eq("id", group.id);
    if (error) throw new Error(error.message);
    return res.json({ success: true, approvedAt, shareCode });
  } catch (err) {
    return fail(req, res, err, "group marketing approve failed");
  }
});

/** Preview needs a code even before approval. */
router.post("/groups/:id/marketing/share-code", requireToken, async (req: Request, res: Response) => {
  try {
    const { data: group, error } = await db().from("groups").select("id, share_code").eq("id", String(req.params["id"])).maybeSingle();
    if (error) throw new Error(error.message);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    if (group.share_code) return res.json({ success: true, shareCode: group.share_code });
    const shareCode = newShareCode((n) => randomBytes(n));
    const { error: ue } = await db().from("groups").update({ share_code: shareCode }).eq("id", group.id);
    if (ue) throw new Error(ue.message);
    return res.json({ success: true, shareCode });
  } catch (err) {
    return fail(req, res, err, "group share code failed");
  }
});

router.get("/groups/:id/interests", requireToken, async (req: Request, res: Response) => {
  try {
    const { data, error } = await db().from("group_interests")
      .select("id, first_name, last_name, email, phone, lang, cabin_type, guests, note, newsletter_opt_in, status, created_at, choice, choice_at, call_when, travelers, address, concierge, pick, quote, quote_requested_at, hold_requested_at, ack_email_status, traveler_id")
      .eq("group_id", String(req.params["id"])).order("created_at", { ascending: false }).order("id", { ascending: true });
    if (error) throw new Error(error.message);
    return res.json({ success: true, interests: data ?? [] });
  } catch (err) {
    return fail(req, res, err, "group interests read failed");
  }
});

router.patch("/groups/:id/interests/:rowId", requireToken, async (req: Request, res: Response) => {
  try {
    const status = String((req.body as Row)?.["status"] ?? "");
    if (!["new", "contacted", "booked", "declined", "spam"].includes(status)) return res.status(400).json({ success: false, error: "Unknown status" });
    const { data, error } = await db().from("group_interests")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", String(req.params["rowId"])).eq("group_id", String(req.params["id"])).select("id").maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ success: false, error: "Reply not found" });
    return res.json({ success: true });
  } catch (err) {
    return fail(req, res, err, "group interest update failed");
  }
});

/**
 * What a guest typed on the details page becomes travelers on a cabin of Mark's choosing (Mark 2026-10-23). The legal name splits on the LAST space
 * (first / last), the birthday goes in as typed, and the first person is the cabin's lead (when it has none yet) and carries the reply's email, phone and
 * language. Mark books with the cruise line himself: nothing here changes the cabin's status, charges anything or sends anything. A reply goes into the
 * file once (it remembers the first traveler it made); Mark deletes that traveler to put the reply in again.
 */
router.post("/groups/:id/interests/:iid/to-file", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    const cabinId = String((req.body as Row | undefined)?.["cabin_id"] ?? "");
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID.test(groupId) || !UUID.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const { data: reply, error } = await db().from("group_interests")
      .select("id, group_id, first_name, email, phone, lang, travelers, address, traveler_id").eq("id", iid).eq("group_id", groupId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!reply) return res.status(404).json({ success: false, error: "Reply not found" });
    const people = storedTravelers(reply.travelers);
    if (!people) return res.status(400).json({ success: false, error: "This reply has no travelers yet: the guest has not finished the details page." });
    if (!cabinId) return res.status(400).json({ success: false, error: "Choose a cabin first." });
    if (!UUID.test(cabinId)) return res.status(404).json({ success: false, error: "That cabin is not on this group." });
    const { data: cabin, error: ce } = await db().from("group_cabins").select("id").eq("id", cabinId).eq("group_id", groupId).maybeSingle();
    if (ce) throw new Error(ce.message);
    if (!cabin) return res.status(404).json({ success: false, error: "That cabin is not on this group." });
    if (reply.traveler_id) return res.status(409).json({ success: false, error: "These travelers are already in the file. Delete the traveler first if you want to add them again." });

    const { data: onCabin, error: le } = await db().from("group_travelers").select("id, is_lead").eq("cabin_id", cabinId);
    if (le) throw new Error(le.message);
    const hasLead = ((onCabin ?? []) as Row[]).some((t) => t["is_lead"] === true);
    const guestLang = reply.lang === "es" ? "es" : "en";
    // The one home address for the cabin goes on the first traveler, in the two parts the paperwork pre-fills from (form_data.address = the street,
    // form_data.city_state_zip; Mark 2026-10-30: "the questions should be pre-filled from information we already have"); someone who lives
    // elsewhere says so on their own paperwork page.
    const home = storedAddress(reply.address);
    const rows = people.map((p, i) => {
      const { first, last } = splitLegalName(p.legal_name);
      return {
        group_id: groupId, cabin_id: cabinId, is_lead: i === 0 && !hasLead, first_name: first, last_name: last, dob: p.dob, lang: guestLang,
        ...(i === 0 ? { email: reply.email ?? null, phone: reply.phone ?? null, ...(home ? { form_data: { address: home.street, city_state_zip: `${home.city}, ${home.state} ${home.zip}` } } : {}) } : {}),
      };
    });
    const { data: made, error: me } = await db().from("group_travelers").insert(rows).select("id");
    if (me) throw new Error(me.message);
    const ids = ((made ?? []) as Row[]).map((r) => String(r["id"]));
    if (ids[0]) {
      const { error: ue } = await db().from("group_interests").update({ traveler_id: ids[0], updated_at: new Date().toISOString() }).eq("id", iid);
      if (ue) logger.warn({ err: ue.message }, "to-file: the reply could not be marked as added (the travelers are in the file)");
    }
    return res.json({ success: true, count: ids.length, ids });
  } catch (err) {
    return fail(req, res, err, "group interest to-file failed");
  }
});

/**
 * The two buttons on Mark's list that close a guest's item (the brief calls the path, then clears the item): "We talked" after the call of Road A, and
 * "Confirmed with MSC" after the hold of Road B. They move the reply along in the replies table (talked = contacted, confirmed = booked) and never
 * change a reply Mark has already marked declined or spam.
 */
router.post("/groups/:id/interests/:iid/mark/:how", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]), how = String(req.params["how"]);
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID.test(groupId) || !UUID.test(iid) || !["talked", "confirmed"].includes(how)) return res.status(404).json({ success: false, error: "Reply not found" });
    const { data: reply, error } = await db().from("group_interests").select("id, status").eq("id", iid).eq("group_id", groupId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!reply) return res.status(404).json({ success: false, error: "Reply not found" });
    const status = how === "talked" ? "contacted" : "booked";
    if (["new", "contacted"].includes(String(reply.status))) {
      const { error: ue } = await db().from("group_interests").update({ status, updated_at: new Date().toISOString() }).eq("id", iid);
      if (ue) throw new Error(ue.message);
      return res.json({ success: true, status });
    }
    return res.json({ success: true, status: reply.status });
  } catch (err) {
    return fail(req, res, err, "group interest mark failed");
  }
});

// ── Public page ───────────────────────────────────────────────────────────────

const CODE = /^[a-hjkmnp-z2-9]{10}$/;

router.get("/group-page/:code", async (req: Request, res: Response) => {
  try {
    const code = String(req.params["code"]);
    if (!CODE.test(code)) return res.status(404).json({ success: false, error: "Not found" });
    const loaded = await loadGroup({ code });
    if (!loaded) return res.status(404).json({ success: false, error: "Not found" });
    const { group, cabins, travel, rating } = loaded;
    const preview = tokenOk(req);
    const live = !!group.marketing_approved_at && ["marketing", "booking"].includes(group.status);
    if (!live && !preview) return res.status(404).json({ success: false, error: "Not found" });

    const langs = langsFor(group);
    const asked = req.query["lang"] === "es" ? "es" : req.query["lang"] === "en" ? "en" : langs[0]!;
    const lang: Lang = langs.includes(asked) ? asked : langs[0]!;
    const copy = copyFor(group, lang);
    if (!copy) return res.status(404).json({ success: false, error: "Not found" });
    const answers = normalizeAnswers(group.marketing);
    const facts = buildFacts({ group, cabins, travel }, rating, lang);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    // The credit lines of the pictures the page shows (Mark 2026-10-23: a small photo-credits line in the footer): one read of group_assets by the
    // pictures' public addresses. A failed read costs the credit line, never the page.
    const links = creditedPictureLinks(pageLook(answers));
    let credits: string[] = [];
    if (links.length) {
      const { data: assetRows, error: ae } = await db().from("group_assets").select("public_url, attribution").in("public_url", links);
      if (ae) logger.warn({ err: ae.message }, "group page: photo credits lookup failed (the page is served without its credit line)");
      else credits = creditsForPictures(links, (assetRows ?? []) as Row[]);
    }
    return res.json({
      success: true, live, preview: preview && !live, langs,
      facts: publicFacts(facts, answers),
      // How the page looks (the interview's picture links and taxes answer, who signs the welcome, Mark's notes for days of the plan and the pictures' credit lines): only validated values, nulls when absent or refused.
      look: pageLook(answers, credits),
      // Only what the page shows: the welcome, the organizer's line and the button's words (publicCopy says why).
      copy: publicCopy(copy),
      turnstileSiteKey: process.env["TURNSTILE_SITE_KEY"] || "",
    });
  } catch (err) {
    return fail(req, res, err, "group page read failed");
  }
});

const hits = new Map<string, { count: number; resetAt: number }>();
function limited(ip: string): boolean {
  const now = Date.now();
  const e = hits.get(ip);
  if (!e || e.resetAt < now) { hits.set(ip, { count: 1, resetAt: now + 60 * 60 * 1000 }); return false; }
  e.count++;
  return e.count > 5;
}

router.post("/group-page/:code/interest", async (req: Request, res: Response) => {
  try {
    const code = String(req.params["code"]);
    if (!CODE.test(code)) return res.status(404).json({ success: false, error: "Not found" });
    const ip = clientIp(req);
    if (limited(ip)) return res.status(429).json({ success: false, error: "Too many requests. Please email mark@stillafloatcruising.com." });

    const body = (req.body ?? {}) as Row;
    if (typeof body["website"] === "string" && body["website"]) return res.json({ success: true }); // honeypot
    if (!(await verifyTurnstile((body["cf-turnstile-response"] as string) || null))) {
      return res.status(400).json({ success: false, error: "Please complete the check and try again." });
    }
    const loaded = await loadGroup({ code });
    if (!loaded) return res.status(404).json({ success: false, error: "Not found" });
    const { group } = loaded;
    if (!group.marketing_approved_at || !["marketing", "booking"].includes(group.status)) {
      return res.status(404).json({ success: false, error: "Not found" });
    }

    const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
    const first = text(body["first_name"], 80);
    const last = text(body["last_name"], 80);
    const lang: Lang = body["lang"] === "es" ? "es" : "en";
    // A first AND a last name, letters, spaces, hyphens and apostrophes only, the way the passport has it (Mark 2026-10-24); the page checks the same and says the same.
    if (!first || !tidyLegalName(`${first} ${last}`)) return res.status(400).json({ success: false, error: MSG.name[lang], field: "name" });
    // One way to reach them is enough (Mark 2026-10-23: one box, "Email or phone"): a valid email, or a phone with at least seven digits. What they typed
    // is kept as they typed it (the phone is only checked, not rewritten); an email is stored in lower case.
    const rawEmail = text(body["email"], 200).toLowerCase();
    const rawPhone = text(body["phone"], 40);
    const email = validEmail(rawEmail) ? rawEmail : null;
    const phone = validPhone(rawPhone) ? rawPhone : null;
    if (!email && !phone) {
      return res.status(400).json({ success: false, error: lang === "es" ? "Revise su correo electrónico o su teléfono." : "Please check your email address or phone number.", field: "contact" });
    }
    const guests = Number.isInteger(Number(body["guests"])) && Number(body["guests"]) > 0 && Number(body["guests"]) <= 12 ? Number(body["guests"]) : null;
    const optIn = body["newsletter_opt_in"] === true;

    // Clients also land in the website's contact list (Mark 2026-10-02). The
    // newsletter is NOT implied: opt-in is stored and handled by the normal
    // confirmation flow, never auto-subscribed here.
    // prospects.email (and last_name) are NOT NULL: a phone-only reply is not added to the contact list (nothing is invented for it), and a one-word
    // name goes in with an empty last name. The reply itself is always saved below.
    let prospectId: string | null = null;
    if (!email) {
      logger.warn("group interest: phone-only reply, no email, so no prospects row (interest still saved)");
    } else {
      const { data: prospect, error: pe } = await db().from("prospects").insert({
        first_name: first, last_name: last, email, phone,
        destination: `${group.ship_name ?? "Group cruise"} — ${guestGroupName(group)}`,
        preferred_lang: lang, num_travelers: guests, cruise_line_pref: group.cruise_line ?? null,
        referral_source: "group-page", source: "group-page",
        notes: `Group: ${guestGroupName(group)}. ${text(body["note"], 800)}`.trim(),
        status: "new",
      }).select("id").maybeSingle();
      if (pe) logger.warn({ err: pe.message }, "group interest: prospects insert failed (interest still saved)");
      else prospectId = prospect?.id ?? null;
    }

    const { data: created, error } = await db().from("group_interests").insert({
      group_id: group.id, first_name: first, last_name: last || null, email, phone, lang,
      guests, note: text(body["note"], 800) || null,
      newsletter_opt_in: optIn, ip_hash: hashForAudit(ip), prospect_id: prospectId,
    }).select("id").maybeSingle();
    if (error) throw new Error(error.message);
    const interestId: string | null = created?.id ? String(created.id) : null;

    // A lead is a decision waiting on Mark: one row in the queue (he clears it once he has
    // replied) and the one "Waiting on you" notification, keeping the email floor a lead
    // has had since 2026-10-07. Each enquiry is its own row, so two people interested in
    // the same group never collapse into one.
    void createAction({
      type: "lead",
      source_ref: interestId ? `group-interest-${interestId}` : `group-interest-${group.id}-${Date.now()}`,
      title: `Group reply: ${first}${last ? " " + last : ""}`,
      body: `${guestGroupName(group)} — ${guests ? `party of ${guests}` : "party size not given"}. Reply within a few hours.`,
      buttons: [{ label: "Open the group file", href: `/groups/${group.id}` }],
      priority: "lead",
    }).catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group interest notify failed"));

    // The guest's own private link, handed back to them and to nobody else (it is the credential for their page). Made AFTER the reply is safely stored, so a
    // box that has not applied migration 0056 yet still takes every reply (it just has no links to hand back).
    // NO email goes out now (Mark 2026-10-24: "the client should not get 2"): the one email is sent when they choose a road, "Walk me through it, Mark!" (a call
    // confirmation) or "I've got this" and then "Build my quote!" (the "Let's begin!" email, Mark 2026-11-01). Until then the status says so.
    const answer = { success: true as const, first: firstWord(first) };
    if (!interestId) return res.json(answer);
    const { token, hash } = issueToken();
    const { error: te } = await db().from("group_interests").update({ details_token_hash: hash, details_token_issued_at: new Date().toISOString(), ack_email_status: "awaiting-choice" }).eq("id", interestId);
    if (te) {
      logger.warn({ err: te.message }, "group interest: the details link could not be saved (migration 0056 applied?); the reply is kept without one");
      return res.json(answer);
    }
    return res.json({ ...answer, detailsUrl: makeDetailsUrl(publicSite(), token, lang), callUrl: makeCallUrl(publicSite(), token, lang) });
  } catch (err) {
    return fail(req, res, err, "group interest failed");
  }
});

// ── THE MARKETING PACKAGE (Mark 2026-10-10: "A poster, email campaign, a facebook campaign") ──
// Photos are fetched by the system (openly licensed; the line's kit when the rep sends it), the
// poster and Facebook images are rendered from the file + Mark's approved copy, and the campaign
// words are written from his interview. Every piece is previewed on the dashboard before use.

function publicSite(): string { return (process.env["PUBLIC_URL"] || "https://stillafloatcruising.com").replace(/\/$/, ""); }
function pkgOf(group: Row): Row { return (group.marketing_package && typeof group.marketing_package === "object" ? group.marketing_package : {}) as Row; }
async function savePkg(groupId: string, next: Row): Promise<void> {
  const { error } = await db().from("groups").update({ marketing_package: next, updated_at: new Date().toISOString() }).eq("id", groupId);
  if (error) throw new Error(error.message);
}
/** The destinations to picture: the itinerary's full port names (never the home port or a sea day), else the short list. */
function subjectsFor(facts: { ports: string[]; itinerary: Array<{ port: string | null }>; embarkPort: string | null }): string[] {
  const home = (facts.embarkPort ?? "").toLowerCase().slice(0, 4);
  const full = facts.itinerary.map((s) => s.port ?? "").filter((p) => p && !/^(at sea|sea day|en el mar)/i.test(p) && !(home && p.toLowerCase().startsWith(home)));
  const names = [...new Set(full.length ? full : facts.ports)];
  return names.filter((n) => !/^(miami|mia|port canaveral|fort lauderdale|galveston|new york)/i.test(n)).slice(0, 3);
}
async function shareCodeFor(group: Row): Promise<string> {
  if (group.share_code) return String(group.share_code);
  const code = newShareCode((n) => randomBytes(n));
  const { error } = await db().from("groups").update({ share_code: code }).eq("id", group.id);
  if (error) throw new Error(error.message);
  group.share_code = code;
  return code;
}

/** Everything the package screen shows. */
router.get("/groups/:id/marketing/package", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const { group, cabins, travel, rating } = loaded;
    const facts = buildFacts({ group, cabins, travel }, rating, langsFor(group)[0]!);
    const assets = group.ship_name ? await assetsFor(String(group.ship_name), ["ship", ...subjectsFor(facts).map((d) => `destination:${d}`)]) : [];
    const pkg = pkgOf(group);
    // The campaign as it is sent or posted: each email as HTML with a "Tap here" button and the plain link (no QR code: that is for the poster), and each
    // Facebook text with its tap-the-link line. Read-only, so a group with no share code yet simply has no link to draw.
    const lang = langsFor(group)[0]!;
    const campaign = pkg["campaign"] && typeof pkg["campaign"] === "object" ? tidyCampaign(pkg["campaign"]) : null;
    const url = group.share_code ? `${publicSite()}/group.html?g=${group.share_code}` : null;
    const answers = normalizeAnswers(group.marketing);
    const rendered = campaign && url
      ? { emails: renderCampaignEmails(campaign, { url, lang, answers }),
          facebook: Object.fromEntries((["announcement", "reminder", "event_description", "boosted"] as const).map((k) => [k, facebookPostText(campaign.facebook[k], { url, lang, answers })])) }
      : null;
    return res.json({ success: true, assets, chosen: Array.isArray(pkg["chosen"]) ? pkg["chosen"] : [], renders: pkg["renders"] ?? null, campaign: pkg["campaign"] ?? null, rendered,
      campaignProblems: pkg["campaign_problems"] ?? [], notes: pkg["notes"] ?? [], hasCopy: !!copyFor(group, langsFor(group)[0]!), shareCode: group.share_code ?? null });
  } catch (err) { return fail(req, res, err, "group package read failed"); }
});

/** Fetch photographs for the ship and the ports (idempotent: only what is missing). */
router.post("/groups/:id/marketing/assets/fetch", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const { group, cabins, travel, rating } = loaded;
    if (!group.ship_name) return res.status(400).json({ success: false, error: "The group file needs a ship first" });
    const facts = buildFacts({ group, cabins, travel }, rating, langsFor(group)[0]!);
    const r = await fetchAssets({ cruiseLine: group.cruise_line ?? null, shipName: String(group.ship_name), destinations: subjectsFor(facts) });
    const pkg = pkgOf(group);
    await savePkg(group.id, { ...pkg, notes: r.notes, assets_fetched_at: new Date().toISOString() });
    return res.json({ success: true, assets: r.assets, fetched: r.fetched, notes: r.notes });
  } catch (err) { return fail(req, res, err, "group assets fetch failed"); }
});

/** Mark's choice of photos (ids, hero first). */
router.put("/groups/:id/marketing/package/choose", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const ids = Array.isArray((req.body as Row)?.["assetIds"]) ? ((req.body as Row)["assetIds"] as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 4) : [];
    await savePkg(loaded.group.id, { ...pkgOf(loaded.group), chosen: ids });
    return res.json({ success: true, chosen: ids });
  } catch (err) { return fail(req, res, err, "group package choose failed"); }
});

/** Render the poster (PNG + PDF) and the two Facebook images from the approved-or-draft copy. */
router.post("/groups/:id/marketing/package/render", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const { group, cabins, travel, rating } = loaded;
    const lang = langsFor(group)[0]!;
    const copy = copyFor(group, lang);
    if (!copy) return res.status(400).json({ success: false, error: "Write the group page copy first — the poster uses its headline" });
    const facts = buildFacts({ group, cabins, travel }, rating, lang);
    const assets = await assetsFor(String(group.ship_name), ["ship", ...subjectsFor(facts).map((d) => `destination:${d}`)]);
    const pkg = pkgOf(group);
    const { hero, second, credits } = pickPhotos(assets, Array.isArray(pkg["chosen"]) ? (pkg["chosen"] as string[]) : []);
    if (!hero) return res.status(400).json({ success: false, error: "No photo on file yet — fetch photographs first" });
    const code = await shareCodeFor(group);
    const url = `${publicSite()}/group.html?g=${code}`;
    const spec = posterSpec(facts, copy, { url, credits, lang, cta: ctaLine(normalizeAnswers(group.marketing), lang, "print").text });
    const get = async (a: AssetRow) => Buffer.from(await (await fetch(a.public_url, { signal: AbortSignal.timeout(30_000) })).arrayBuffer());
    const heroBytes = await get(hero);
    const secondBytes = second ? await get(second) : null;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const base = `renders/${group.id}/${stamp}`;
    const posterPng = await renderPoster(spec, heroBytes, secondBytes);
    const [poster, pdf, fbLandscape, fbSquare] = await Promise.all([
      putPublic(`${base}/poster.png`, posterPng, "image/png"),
      posterPdf(posterPng).then((b) => putPublic(`${base}/poster.pdf`, b, "application/pdf")),
      renderSocial(spec, heroBytes, "landscape").then((b) => putPublic(`${base}/facebook-1200x628.jpg`, b, "image/jpeg")),
      renderSocial(spec, second ? secondBytes! : heroBytes, "square").then((b) => putPublic(`${base}/facebook-1080x1080.jpg`, b, "image/jpeg")),
    ]);
    const renders = { at: new Date().toISOString(), poster_png: poster.url, poster_pdf: pdf.url, facebook_landscape: fbLandscape.url, facebook_square: fbSquare.url, hero: hero.id, second: second?.id ?? null, credits };
    await savePkg(group.id, { ...pkg, renders });
    logger.info({ group: group.id }, "group package rendered");
    return res.json({ success: true, renders });
  } catch (err) { return fail(req, res, err, "group package render failed"); }
});

/** Write the email + Facebook campaign from the interview and the file (one retry on validator findings). */
router.post("/groups/:id/marketing/campaign/write", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const { group, cabins, travel, rating } = loaded;
    const lang = langsFor(group)[0]!;
    const answers = normalizeAnswers(group.marketing);
    const gate = pitchGate(answers);
    if (gate) return res.status(400).json({ success: false, error: gate });
    if (missingAnswers(answers).length) return res.status(400).json({ success: false, error: "Answer the questions marked required in the interview first" });
    const facts = buildFacts({ group, cabins, travel }, rating, lang);
    const badPitch = pitchNumberProblems(answers, facts);
    if (badPitch.length) return res.status(400).json({ success: false, error: `${badPitch.map((p) => p.problem).join(". ")}. Fix the pitch or the group file first.`, problems: badPitch });
    const url = `${publicSite()}/group.html?g=${await shareCodeFor(group)}`;
    const base = { job: "groups.marketing" as const, system: campaignSystemPrompt(lang, answers), schema: CAMPAIGN_SCHEMA, maxTokens: 4000, timeoutMs: 180_000 };
    let campaign = tidyCampaign(await llmJson<Row>({ ...base, user: campaignUserPrompt(facts, answers, url) }));
    let problems = validateCampaign(campaign, facts, answers, url);
    if (problems.length) {
      campaign = tidyCampaign(await llmJson<Row>({ ...base, user: `${campaignUserPrompt(facts, answers, url)}\n\n<previous_draft>\n${JSON.stringify(campaign)}\n</previous_draft>\n\nFix only these problems and return the whole campaign again:\n${problems.map((p) => `- ${p.field}: ${p.problem}`).join("\n")}` }));
      problems = validateCampaign(campaign, facts, answers, url);
    }
    await savePkg(group.id, { ...pkgOf(group), campaign, campaign_problems: problems, campaign_written_at: new Date().toISOString(), campaign_approved_at: null });
    logger.info({ group: group.id, problems: problems.length }, "group campaign written");
    return res.json({ success: true, campaign, problems });
  } catch (err) { return fail(req, res, err, "group campaign write failed"); }
});

/** Mark's edits to the campaign words, or his approval. */
router.put("/groups/:id/marketing/campaign", requireToken, async (req: Request, res: Response) => {
  try {
    const loaded = await loadGroup({ id: String(req.params["id"]) });
    if (!loaded) return res.status(404).json({ success: false, error: "Group not found" });
    const { group, cabins, travel, rating } = loaded;
    const lang = langsFor(group)[0]!;
    const answers = normalizeAnswers(group.marketing);
    const facts = buildFacts({ group, cabins, travel }, rating, lang);
    const url = `${publicSite()}/group.html?g=${await shareCodeFor(group)}`;
    const body = (req.body ?? {}) as Row;
    const pkg = pkgOf(group);
    const campaign: Campaign = tidyCampaign(body["campaign"] ?? pkg["campaign"]);
    const problems = validateCampaign(campaign, facts, answers, url);
    const approve = body["approved"] === true && problems.length === 0;
    await savePkg(group.id, { ...pkg, campaign, campaign_problems: problems, campaign_approved_at: approve ? new Date().toISOString() : (body["approved"] === false ? null : pkg["campaign_approved_at"] ?? null) });
    return res.json({ success: true, campaign, problems, approvedAt: approve ? new Date().toISOString() : null });
  } catch (err) { return fail(req, res, err, "group campaign save failed"); }
});

export default router;
