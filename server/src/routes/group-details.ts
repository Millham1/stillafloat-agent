import { Router, type IRouter, type Request, type Response } from "express";
import { pagePhotos } from "../lib/group-page-photos";
import { getSupabase } from "../lib/persistence";
import { logger } from "../lib/logger";
import { clientIp } from "../lib/client-ip";
import { createAction, resolveActionsForSource, retitleActionsForSource } from "../lib/actions";
import { BUSINESS, callKeyMatches, deriveCallKey, hashLinkToken, hubKey, looksLikeLinkToken } from "../lib/group-secure";
import { creditsForPictures, tidyCopy, type Lang } from "../lib/group-marketing";
import { formUrl, issueToken, linkEmail, mailAllowed, packetStatuses } from "../lib/group-forms";
import { DOC_SPECS } from "../lib/group-documents";
import { pipelineStage } from "../lib/group-pipeline";
import { leadFollowsBooking, markQuotesUsed, settlePayments, tripDatesFollow } from "../lib/booking-store";
import { WHOLE_TRIP, noCruise, placesOf, readPlaces, whereText } from "../lib/no-cruise";
import { fillItineraryVisas } from "../lib/visa-fill";
import { CRUISE, PIECE_KINDS, askedNow, cruiseWord, newsOf, pieceDetails, pieceId, pieceProblem, pieceSig, pieceTitle, readChanges, staleProtection, storedAsked, storedNews, storedPieces, unsentOf, type Asked, type News, type Piece } from "../lib/trip-proposal";
import { renderQuotePdf } from "../lib/group-quote-pdf";
import { lineSource, pullLinePlanCoverage, readPolicyPdf, stateOf, type LinePullOutcome } from "../lib/line-protection";
import { allianzCoverage, lineCoverage, loadCoverages, saveCoverage, type StoredCoverage } from "../lib/protection-store";
import { resolvePublicDir } from "../lib/public-dir";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { sendMail } from "../lib/mailer";
import { requireToken } from "../lib/http-auth";
import { keepOnTrail, pullMailboxFor } from "./contact-trail";
import { trailEmail, trailEvent } from "../lib/contact-trail";
import {
  SELLER_OF_TRAVEL, WHEN_WORD, callBookedEmail, callEmail, decisionEmail, planBookedEmail, priceEmail, type QuoteDoc, callerPhone, detailsFacts, detailsTokenFresh, firstWord,  pickCabin, reasonsInWords, splitLegalName, storedAddress, storedConcierge,
  storedPick, storedTravelers, validCallWhen, validateConcierge, validateDetails, type DetailsFacts,
} from "../lib/group-details";
import { CALL, callWhenText, freeSlots, isRuleSlot, ruleWindow } from "../lib/flexpay-call";
import { opsBook, opsBusy, opsCancel } from "../lib/ops-schedule";
import { ageOnDay, fetchAllianzTripQuote, offeredTripPlans, planBenefits, planLabel, plansFromText, type PlanBenefit, type TripPlan, type TripQuoteInput } from "../lib/allianz-quote";
import { buildQuote, freeCabinFor, guestQuoteOptions, insuranceSeedOf, tripOf, quoteOptions, quoteSummary, storedQuote, validateQuoteAnswers, type Quote } from "../lib/group-quote";

// The guest's two roads after "Save my spot!" on a group page (migrations 0056 and 0057; Mark 2026-10-23, reshaped 2026-10-24: "the client should not get 2").
// Public, and the guest's private link is the only credential, exactly like the paperwork link: a random 43-character token whose sha256 alone is stored
// (group_interests.details_token_hash), good for 90 days, one neutral 404 for every kind of wrong link.
//
//   GET  /api/group-details/:token             what we already know (name, contact, how many), what they entered so far
//   POST /api/group-details/:token/choice      Road A, { choice: "call", when } "Walk me through it, Mark!": Mark gets one item to ring, the guest ONE email
//   POST /api/group-details/:token/pick        Road B, { concierge } the four answers; answers with our cabin pick (stored on the reply)
//   POST /api/group-details/:token             Road B, { travelers, address, concierge } the names, birthdays, home address and four answers; answers with our pick
//   POST /api/group-details/:token/hold        Road B, "Build my quote!": the names are in; Mark's item says a quote is under way; the guest gets ONE email
//                                              ("Let's begin!" opens the quote step). Nothing is booked or charged.
//   POST /api/group-details/:token/quote       Road B, { answers } the quote step (Mark 2026-11-01): which cabin, FlexPay yes/no, a drink package when the
//                                              fare has none, insurance, hotel / air / transfers; answers with the quote computed from the group file
//   POST /api/group-details/:token/request     Road B, "Send my choices to Mark!" (Mark 2026-11-05): the figure on the page is the starting price and is not
//                                              agreed to. The travelers go on the file (a free cabin of the chosen category) and Mark's item becomes
//                                              "Re-quote and book": he re-quotes in the cruise line's system, uploads that quote (it fills the booking
//                                              confirmation), checks the paperwork and sends it. The guest commits by signing. First press wins.
//   GET  /api/flexpay-call/:iid/:key           the FlexPay video call (Mark 2026-11-05): the times a guest may pick, Monday to Saturday 10 AM to 8 PM
//                                              Eastern, with every time that touches a meeting on Mark's schedule taken out (lib/flexpay-call.ts,
//                                              lib/ops-schedule.ts); or the time already picked
//   POST /api/flexpay-call/:iid/:key           { start } books it on Mark's calendar with a Google Meet link and emails the guest the time and the link
// Every POST carries the bot trap `website` (a person never fills it) and is limited per address. NO email goes out when a reply is saved: the one email
// is sent when the guest has chosen a road (routes/group-marketing.ts saves the reply and hands back the link).
//
// Dashboard side (token): POST /api/groups/:id/interests/:iid/to-file and .../mark/:how in routes/group-marketing.ts.

const router: IRouter = Router();
type Row = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): any => getSupabase();

function fail(req: Request, res: Response, err: unknown, what: string) {
  req.log.error({ err }, what);
  return res.status(500).json({ success: false, error: (err as Error).message });
}

function privateHeaders(res: Response) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Referrer-Policy", "no-referrer");
}

const notFound = (res: Response) => res.status(404).json({ success: false, error: "Not found" });
const publicSite = () => (process.env["PUBLIC_URL"] || "https://stillafloatcruising.com").replace(/\/$/, "");

// ── Limits (per address, in memory: the same pattern as the paperwork routes) ─────────────────────────────────

function limiter(max: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (ip: string): boolean => {
    const now = Date.now();
    if (hits.size > 5000) for (const [k, v] of hits) if (v.resetAt < now) hits.delete(k);
    const e = hits.get(ip);
    if (!e || e.resetAt < now) { hits.set(ip, { count: 1, resetAt: now + 60 * 60 * 1000 }); return false; }
    e.count++;
    return e.count > max;
  };
}
const writeLimited = limiter(30);   // saves, picks, holds and choices per address per hour
const missLimited = limiter(40);    // wrong links per address per hour: a guess is never worth trying
const TOO_MANY = { success: false, error: `Too many attempts. Please try again later, or email ${BUSINESS.email}.` };

// ── The reply behind a link ───────────────────────────────────────────────────────────────────────────────────

interface Loaded { reply: Row; group: Row; cabins: Row[]; travel: Row[]; lang: Lang }

/** The reply a link opens, with its group and cabins: null for every kind of failure (malformed, unknown, older than 90 days, a group that is no longer taking replies, a reply Mark marked as spam). */
async function load(token: unknown): Promise<Loaded | null> {
  if (!looksLikeLinkToken(token)) return null;
  const { data: reply, error } = await db().from("group_interests").select("*").eq("details_token_hash", hashLinkToken(token)).maybeSingle();
  if (error) throw new Error(error.message);
  if (!reply || reply.status === "spam" || !detailsTokenFresh(reply.details_token_issued_at, new Date())) return null;
  const { data: group, error: ge } = await db().from("groups").select("*").eq("id", reply.group_id).maybeSingle();
  if (ge) throw new Error(ge.message);
  if (!group || !["marketing", "booking"].includes(group.status)) return null;
  const { data: cabins, error: ce } = await db().from("group_cabins").select("*").eq("group_id", group.id).order("id", { ascending: true });
  if (ce) throw new Error(ce.message);
  // the group's own air / hotel / transfer offer (rows with no traveler and no cabin): the quote step's "getting there and back"
  const { data: travel, error: te } = await db().from("group_travel").select("*").eq("group_id", group.id).is("traveler_id", null).is("cabin_id", null).order("created_at", { ascending: true });
  if (te) throw new Error(te.message);
  return { reply, group, cabins: cabins ?? [], travel: travel ?? [], lang: reply.lang === "es" ? "es" : "en" };
}

const nameOf = (r: Row) => [r["first_name"], r["last_name"]].filter(Boolean).join(" ");
const reachOf = (r: Row) => String(r["email"] || r["phone"] || "no contact given");
const blurbOf = (group: Row, lang: Lang): string | undefined => (tidyCopy(group.marketing_copy?.[lang] ?? group.marketing_copy?.en ?? {}) as { cta_blurb?: string }).cta_blurb;

/** "today at 4:12 PM" / "Oct 23 at 4:12 PM", in Mark's time zone: when the guest saved their spot, for his list. */
function whenSaved(iso: unknown, now = new Date()): string {
  const t = new Date(String(iso));
  if (!Number.isFinite(t.getTime())) return "just now";
  const tz = "America/New_York";
  const day = (d: Date) => d.toLocaleDateString("en-US", { timeZone: tz });
  const clock = t.toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" });
  return day(t) === day(now) ? `today at ${clock}` : `${t.toLocaleDateString("en-US", { timeZone: tz, month: "short", day: "numeric" })} at ${clock}`;
}

/**
 * The ONE email of a road, after the answer has gone: what happened to it is written on the reply (ack_email_status) and in the email log (group_messages,
 * never the link). Only with an email address on the reply and an address this box may email (the dev box emails only its test addresses).
 */
async function deliver(o: { group: Row; reply: Row; template: "call-confirmation"; make: () => { subject: string; html: string; text: string } }): Promise<void> {
  const { group, reply } = o;
  const set = (patch: Row) => db().from("group_interests").update(patch).eq("id", reply.id).then((r: { error?: { message: string } }) => {
    if (r.error) logger.warn({ err: r.error.message }, "group details: the email status could not be saved");
  });
  const email = typeof reply.email === "string" ? reply.email.trim() : "";
  if (!email) { await set({ ack_email_status: "no-email" }); return; }
  if (!mailAllowed(email, process.env["GROUP_FORMS_MAIL_ALLOW"])) { // the dev box emails only its test addresses
    await set({ ack_email_status: "held" });
    await db().from("group_messages").insert({ group_id: group.id, audience: "client", template: o.template, to_email: email, subject: null, status: "skipped", error: "held: this box only emails its test addresses" });
    return;
  }
  const mail = o.make();
  const ok = await sendMail({ to: email, subject: mail.subject, html: mail.html, text: mail.text, fromName: BUSINESS.agentName, replyTo: BUSINESS.email });
  const at = new Date().toISOString();
  await set({ ack_email_status: ok ? "sent" : "failed", ack_email_at: ok ? at : null });
  await db().from("group_messages").insert({
    group_id: group.id, audience: "client", template: o.template, to_email: email, subject: mail.subject,
    status: ok ? "sent" : "failed", sent_at: ok ? at : null, error: ok ? null : "mail sender refused or was unreachable",
  });
}

// ── Public ────────────────────────────────────────────────────────────────────────────────────────────────────

router.get("/group-details/:token", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const loaded = await load(req.params["token"]);
    if (!loaded) {
      if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY);
      return notFound(res);
    }
    const { reply, group, cabins, travel, lang } = loaded;
    const f = detailsFacts({ group, cabins }, lang);
    // The credit line of the top picture, when the page shows one (a CC BY photo must be credited where it is shown): a failed read costs the line, never the page.
    let credits: string[] = [];
    if (f.heroUrl) {
      const { data: assetRows, error: ae } = await db().from("group_assets").select("public_url, attribution").in("public_url", [f.heroUrl]);
      if (ae) logger.warn({ err: ae.message }, "group details: photo credits lookup failed (the page is served without its credit line)");
      else credits = creditsForPictures([f.heroUrl], (assetRows ?? []) as Row[]);
    }
    const blurb = blurbOf(group, lang);
    // No cabin price is in this answer until the quote step (Mark 2026-10-24: nothing after the group page repeats a price; 2026-11-01: the quote step, which
    // opens once the names are in, shows the fares and the figures from the group file).
    const stored = storedQuote(reply.quote);
    // the guest gets their answers and figures back, never the cabin row it was filed on
    const quote = stored ? (({ cabin_id: _cabin, carrier_intake_id: _read, flexpay_link: _fp, flexpay_call: _call, plan_call: _plan, price: _price, ...rest }) => rest)(stored as Quote & { carrier_intake_id?: string; flexpay_link?: string; flexpay_call?: unknown; plan_call?: unknown; price?: unknown }) : null;
    return res.json({
      success: true,
      label: f.label, ship: f.ship, sailDateText: f.sailDateText, returnDateText: f.returnDateText, heroUrl: f.heroUrl, credits,
      // Mark 2026-10-26: the details page opens on its own three photos when the group file names them (otherwise the top picture as before)
      photos: pagePhotos(group.journey, "details"),
      firstName: reply.first_name ?? "", lastName: reply.last_name ?? "", email: reply.email ?? null, phone: reply.phone ?? null, guests: reply.guests ?? null,
      travelers: storedTravelers(reply.travelers) ?? [], address: storedAddress(reply.address), concierge: storedConcierge(reply.concierge), pick: storedPick(reply.pick),
      choice: reply.choice ?? null, callWhen: reply.call_when ?? null, holdRequestedAt: reply.hold_requested_at ?? null,
      quoteOptions: reply.hold_requested_at ? guestQuoteOptions(quoteOptions({ group, cabins, travel }, lang)) : null, quote, quoteRequestedAt: reply.quote_requested_at ?? null,
      paperwork: reply.quote_requested_at ? (stored?.paperwork ?? null) : null,
      depositPerPersonText: f.depositPerPersonText,
      phoneLine: typeof blurb === "string" && blurb.trim() ? blurb.trim() : null, businessPhone: callerPhone(blurb), lang,
      // Mark 2026-11-08: a FlexPay yes opens OUR scheduler in a pop-up on the quote page (Mark schedules nothing): the way in, and the time once it is set
      // Mark 2026-11-09: "Walk me through it, Mark!" opens the same scheduler for a PHONE planning call: the way in, and the time once it is set
      planCallUrl: planCallPath(reply, lang), planCall: ((c) => (c ? { start: c.start, whenText: callWhenText(c.start, lang) } : null))(storedCall(reply.quote, "plan")),
      flexpayCallUrl: flexpayCallPath(reply, lang), flexpayCall: ((c) => (c ? { start: c.start, whenText: callWhenText(c.start, lang) } : null))(storedCall(reply.quote)),   // the time only, never the video link
    });
  } catch (err) {
    return fail(req, res, err, "group details read failed");
  }
});

/** Common start of every POST: headers, the per-address limit, the bot trap. Returns true when the request was answered. */
function guardPost(req: Request, res: Response): boolean {
  privateHeaders(res);
  if (writeLimited(clientIp(req))) { res.status(429).json(TOO_MANY); return true; }
  const body = (req.body ?? {}) as Row;
  if (typeof body["website"] === "string" && body["website"]) { res.json({ success: true }); return true; } // honeypot: a person never fills it
  return false;
}

const askedLang = (req: Request, loaded: Loaded): Lang => {
  const asked = (req.body as Row | undefined)?.["lang"];
  return asked === "es" || asked === "en" ? asked : loaded.lang;
};

/** Once the names are in and the quote step has opened, Mark has the list in front of him: a change to a name, a birthday or the address goes through him, not through a form. */
const alreadyHeld = (lang: Lang) => ({
  success: false,
  error: lang === "es" ? `Sus nombres ya están registrados y su cotización está en marcha. Para cambiar algo, llame o escriba a Mark al ${BUSINESS.phone}.` : `Your names are in and your quote is under way. To change anything, call or text Mark at ${BUSINESS.phone}.`,
});
/** Once the choices are with Mark the travelers are on the file and he is re-quoting them with the cruise line: nothing on this page changes any more. */
const alreadyAgreed = (lang: Lang) => ({
  success: false,
  error: lang === "es" ? `Sus decisiones ya están con Mark y sus documentos le llegan por correo. Para cambiar algo, llame o escriba a Mark al ${BUSINESS.phone}.` : `Your choices are with Mark and your paperwork follows by email. To change anything, call or text Mark at ${BUSINESS.phone}.`,
});

// ── Road A: "Walk me through it, Mark!" ──────────────────────────────────────────────────────────────────────────

router.post("/group-details/:token/choice", async (req: Request, res: Response) => {
  try {
    if (guardPost(req, res)) return;
    const loaded = await load(req.params["token"]);
    if (!loaded) { if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY); return notFound(res); }
    const body = (req.body ?? {}) as Row;
    if (body["choice"] !== "call") return res.status(400).json({ success: false, error: "Unknown choice." });
    const { reply, group, cabins } = loaded;
    const lang = askedLang(req, loaded);
    const when = validCallWhen(body["when"]);
    if (!when) return res.status(400).json({ success: false, error: lang === "es" ? "Elija un horario que le convenga." : "Pick a time that suits you.", field: "when" });
    if (reply.hold_requested_at) return res.status(409).json(alreadyHeld(lang));

    const now = new Date().toISOString();
    // The first press wins (a double tap, a second tab): it makes the one item for Mark and sends the one email. A later press only changes the time.
    const { data: won, error } = await db().from("group_interests")
      .update({ choice: "call", choice_at: now, call_when: when, updated_at: now }).eq("id", reply.id).is("choice_at", null).select("id");
    if (error) throw new Error(error.message);
    const first = ((won ?? []) as unknown[]).length > 0;
    if (!first) {
      const { error: ue } = await db().from("group_interests").update({ call_when: when, updated_at: now }).eq("id", reply.id);
      if (ue) throw new Error(ue.message);
    }

    // Mark's list already holds this guest's "Group reply" item: it becomes the one to ring (one person, one item), in place, with no second ping. When he
    // has cleared it, this is new news and gets its own. ("Later tonight" is not offered: the actions list has no snooze to hang it on.)
    const f = detailsFacts({ group, cabins }, "en");
    const who = nameOf(reply);
    const title = `Ring ${who} · ${reply.guests ? `party of ${reply.guests} · ` : ""}${WHEN_WORD[when]}`;
    const note = `${f.label} · ${reachOf(reply)} · saved their spot ${whenSaved(reply.created_at)} and said "talk me into it".`;
    const buttons = [
      { label: "Open the group file", href: `/groups/${group.id}` },
      { label: "We talked", method: "POST", path: `/api/groups/${group.id}/interests/${reply.id}/mark/talked` },
    ];
    const changed = await retitleActionsForSource("lead", `group-interest-${reply.id}`, { title, body: note, buttons });
    if (!changed && first) {
      void createAction({ type: "lead", source_ref: `group-call-${reply.id}`, title, body: note, buttons, priority: "lead" })
        .catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group details: the call request could not be put on the list"));
    }
    res.json({ success: true });

    if (!first) return;
    // The ONE email, after the answer has gone, so the guest never waits on the mailer.
    void deliver({
      group, reply, template: "call-confirmation",
      make: () => callEmail({
        firstName: firstWord(reply.first_name), groupLabel: detailsFacts({ group, cabins }, lang).label, hostNames: detailsFacts({ group, cabins }, lang).hostNames, lang, publicSite: publicSite(),
        when, phone: callerPhone(blurbOf(group, lang)),
      }),
    }).catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group details: the call confirmation step failed"));
    return;
  } catch (err) {
    return fail(req, res, err, "group details choice failed");
  }
});

// ── Road B: "I've got this… let me fill it in!" ───────────────────────────────────────────────────────────────

router.post("/group-details/:token/pick", async (req: Request, res: Response) => {
  try {
    if (guardPost(req, res)) return;
    const loaded = await load(req.params["token"]);
    if (!loaded) { if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY); return notFound(res); }
    const { reply, group, cabins } = loaded;
    const lang = askedLang(req, loaded);
    if (reply.hold_requested_at) return res.status(409).json(alreadyHeld(lang));
    const v = validateConcierge(req.body, lang);
    if (!v.ok) return res.status(400).json({ success: false, error: v.error, field: v.field });
    const f = detailsFacts({ group, cabins }, lang);
    const pick = pickCabin(v.concierge, f.held, lang, f.upgradePerks);
    const { error } = await db().from("group_interests").update({ concierge: v.concierge, pick, updated_at: new Date().toISOString() }).eq("id", reply.id);
    if (error) throw new Error(error.message);
    return res.json({ success: true, pick });
  } catch (err) {
    return fail(req, res, err, "group details pick failed");
  }
});

router.post("/group-details/:token", async (req: Request, res: Response) => {
  try {
    if (guardPost(req, res)) return;
    const loaded = await load(req.params["token"]);
    if (!loaded) { if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY); return notFound(res); }
    const { reply, group, cabins } = loaded;
    const lang = askedLang(req, loaded);
    if (reply.hold_requested_at) return res.status(409).json(alreadyHeld(lang));
    const v = validateDetails(req.body, reply.guests, lang);
    if (!v.ok) return res.status(400).json({ success: false, error: v.error, field: v.field });
    const f = detailsFacts({ group, cabins }, lang);
    const pick = pickCabin(v.concierge, f.held, lang, f.upgradePerks);
    const { error } = await db().from("group_interests")
      .update({ travelers: v.travelers, address: v.address, concierge: v.concierge, pick, guests: v.count, updated_at: new Date().toISOString() }).eq("id", reply.id);
    if (error) throw new Error(error.message);
    return res.json({ success: true, pick });
  } catch (err) {
    return fail(req, res, err, "group details save failed");
  }
});

router.post("/group-details/:token/hold", async (req: Request, res: Response) => {
  try {
    if (guardPost(req, res)) return;
    const loaded = await load(req.params["token"]);
    if (!loaded) { if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY); return notFound(res); }
    const { reply, group, cabins, travel, lang } = loaded;
    const travelers = storedTravelers(reply.travelers);
    const pick = storedPick(reply.pick);
    const address = storedAddress(reply.address);
    if (!travelers || !pick || !address) {
      return res.status(400).json({ success: false, error: lang === "es" ? "Primero termine los nombres, la dirección y las preguntas." : "Please finish the names, the address and the four questions first." });
    }
    // Only the first press counts: a second one (a double tap, a reload) changes nothing, makes no second item for Mark and sends no second email.
    const now = new Date().toISOString();
    const { data: won, error } = await db().from("group_interests")
      .update({ hold_requested_at: now, choice: "finish", choice_at: now, updated_at: now })
      .eq("id", reply.id).is("hold_requested_at", null).select("id");
    if (error) throw new Error(error.message);
    // The answer carries what Part 4 offers, so the page opens the quote step at once (a second press gets the same answer and changes nothing).
    const opened = { success: true, quoteOptions: guestQuoteOptions(quoteOptions({ group, cabins, travel }, lang)) };
    if (!((won ?? []) as unknown[]).length) return res.json(opened);

    const f = detailsFacts({ group, cabins }, "en");
    const reasons = storedConcierge(reply.concierge);
    // Mark 2026-11-01: nothing is held yet ("i do not have the information needed to reserve the cabin"): the item says a quote is under way, and it becomes
    // "Quote agreed" when the guest agrees. Their earlier item on Mark's list ("Group reply", or "Ring …" if they had asked for a call first) is answered by
    // this one (one person, one item): close it only once the new one exists.
    const title = `Quote under way · ${nameOf(reply)} · our pick ${pick.category} · party of ${travelers.length}`;
    const body = `${f.label} · ${reachOf(reply)} · ${pick.where}${reasons ? ` (${reasonsInWords(reasons)})` : ""}. Names, birthdays and the address are on the reply; they are choosing cabin, FlexPay, insurance, drinks and travel now. Nothing to do yet.`;
    void createAction({
      type: "lead", source_ref: `group-hold-${reply.id}`, title, body, priority: "lead",
      buttons: [
        { label: "Open the group file", href: `/groups/${group.id}#replies` },
      ],
    }).then(async (made) => {
      if (!made.created) return;
      await resolveActionsForSource("lead", `group-interest-${reply.id}`, "done");
      await resolveActionsForSource("lead", `group-call-${reply.id}`, "done");
    }).catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group details: the hold request could not be put on the list"));
    // Mark 2026-11-07: no email here. The page takes the guest straight on to the quote page (their own link opens it again any time): one or the other, never both.
    return res.json(opened);
  } catch (err) {
    return fail(req, res, err, "group details hold failed");
  }
});

// ── The quote step (Mark 2026-11-01) ───────────────────────────────────────────────────────────────────────

router.post("/group-details/:token/quote", async (req: Request, res: Response) => {
  try {
    if (guardPost(req, res)) return;
    const loaded = await load(req.params["token"]);
    if (!loaded) { if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY); return notFound(res); }
    const { reply, group, cabins, travel } = loaded;
    const lang = askedLang(req, loaded);
    const travelers = storedTravelers(reply.travelers);
    if (!reply.hold_requested_at || !travelers) {
      return res.status(400).json({ success: false, error: lang === "es" ? "Primero termine los nombres, la dirección y las preguntas." : "Please finish the names, the address and the four questions first." });
    }
    if (reply.quote_requested_at) return res.status(409).json(alreadyAgreed(lang));
    const options = quoteOptions({ group, cabins, travel }, lang);
    const v = validateQuoteAnswers(req.body, options, lang);
    if (!v.ok) return res.status(400).json({ success: false, error: v.error, field: v.field });
    const quote: Row = buildQuote({ group, cabins, travel }, travelers, v.answers, lang);
    // Mark 2026-11-08: the time they already picked in the scheduler pop-up stays with the re-priced answers
    const before = (reply.quote ?? null) as Row | null;
    if (before?.["flexpay_call"]) quote["flexpay_call"] = before["flexpay_call"];
    if (before?.["plan_call"]) quote["plan_call"] = before["plan_call"];
    const { error } = await db().from("group_interests").update({ quote, updated_at: new Date().toISOString() }).eq("id", reply.id).is("quote_requested_at", null);
    if (error) throw new Error(error.message);
    const { flexpay_call: _call, plan_call: _plan, ...shown } = quote;   // the call row (with the video link) stays on the reply, never in the answer
    return res.json({ success: true, quote: shown });
  } catch (err) {
    return fail(req, res, err, "group details quote failed");
  }
});

/** The paperwork link to the lead traveler, the moment the quote is agreed ("once … the quote is agreed to then the documentation is sent"). The link is stored first (its hash only); what happened is written on the quote and in the email log, never the link. */
async function sendPaperwork(group: Row, lead: Row): Promise<Quote["paperwork"]> {
  const to = typeof lead["email"] === "string" ? lead["email"].trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return "no-email";
  const { token, hash } = issueToken();
  const { error } = await db().from("group_travelers").update({ form_token_hash: hash, form_sent_at: new Date().toISOString() }).eq("id", lead["id"]);
  if (error) throw new Error(error.message);
  if (!mailAllowed(to, process.env["GROUP_FORMS_MAIL_ALLOW"])) { // the dev box emails only its test addresses
    await db().from("group_messages").insert({ group_id: group.id, cabin_id: lead["cabin_id"] ?? null, traveler_id: lead["id"], audience: "client", template: "paperwork-link", to_email: to, subject: null, status: "skipped", error: "held: this box only emails its test addresses" });
    return "held";
  }
  const label = (detailsFacts({ group, cabins: [] }, lead["lang"] === "es" ? "es" : "en")).label;
  const mail = linkEmail({ firstName: String(lead["first_name"] ?? ""), groupName: label, ship: group.ship_name ?? null, sailDate: group.sail_date ?? null, url: formUrl(publicSite(), token) });
  const ok = await sendMail({ to, subject: mail.subject, html: mail.html, text: mail.text, fromName: BUSINESS.agentName, replyTo: BUSINESS.email });
  const at = new Date().toISOString();
  await db().from("group_messages").insert({
    group_id: group.id, cabin_id: lead["cabin_id"] ?? null, traveler_id: lead["id"], audience: "client", template: "paperwork-link",
    to_email: to, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? at : null, error: ok ? null : "mail sender refused or was unreachable",
  });
  return ok ? "sent" : "failed";
}

router.post("/group-details/:token/request", async (req: Request, res: Response) => {
  try {
    if (guardPost(req, res)) return;
    const loaded = await load(req.params["token"]);
    if (!loaded) { if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY); return notFound(res); }
    const { reply, group, cabins, travel } = loaded;
    const lang = askedLang(req, loaded);
    const travelers = storedTravelers(reply.travelers);
    const quote = storedQuote(reply.quote);
    const address = storedAddress(reply.address);
    if (!reply.hold_requested_at || !travelers || !quote || !address) {
      return res.status(400).json({ success: false, error: lang === "es" ? "Primero responda las preguntas de la cotización." : "Please answer the quote questions first." });
    }
    // The first press wins: a double tap or a reload files nobody twice, makes no second item and sends no second paperwork link.
    const now = new Date().toISOString();
    const { data: won, error } = await db().from("group_interests")
      .update({ quote_requested_at: now, updated_at: now }).eq("id", reply.id).is("quote_requested_at", null).select("id");
    if (error) throw new Error(error.message);
    if (!((won ?? []) as unknown[]).length) return res.json({ success: true, paperwork: quote.paperwork ?? null, already: true });

    // The travelers go on the file, on the first free cabin of the category they chose (Mark gives the cabin number with the cruise line); with none free, with no cabin, for Mark to place.
    const options = quoteOptions({ group, cabins, travel }, lang);
    const chosen = options.cabins.find((c) => c.key === quote.cabinKey) ?? null;
    const { data: onCabins, error: oe } = await db().from("group_travelers").select("cabin_id").eq("group_id", group.id);
    if (oe) throw new Error(oe.message);
    const used = new Set(((onCabins ?? []) as Row[]).map((t) => String(t["cabin_id"] ?? "")).filter(Boolean));
    const cabin = chosen ? freeCabinFor(cabins, chosen, used) : null;
    let leadRow: Row | null = null;
    if (!reply.traveler_id) {
      // Mark 2026-11-06: the insurance answer on the quote goes on every traveler's file, so the paperwork opens with it chosen
      const insurance = insuranceSeedOf(options, quote.answers, group.line_protection);
      const rows = travelers.map((p, i) => {
        const { first, last } = splitLegalName(p.legal_name);
        return {
          group_id: group.id, cabin_id: cabin ? cabin["id"] : null, is_lead: i === 0, first_name: first, last_name: last, dob: p.dob, lang,
          // form_data is NOT NULL and a bulk insert sends NULL (not the column default) for a key a row leaves out, so every traveler names it.
          form_data: {
            ...(i === 0 ? { address: address.street, city_state_zip: `${address.city}, ${address.state} ${address.zip}`, trip: tripOf(travel as Array<Record<string, unknown>>, quote.answers) } : {}),
            ...(insurance ? { insurance } : {}),
          },
          ...(i === 0 ? { email: reply.email ?? null, phone: reply.phone ?? null } : {}),
        };
      });
      const { data: made, error: me } = await db().from("group_travelers").insert(rows).select("id, cabin_id, email, first_name, lang");
      if (me) {
        // Nobody was filed, so the agreement must not stay stamped: a retry would read "already agreed" and file no one.
        await db().from("group_interests").update({ quote_requested_at: null, updated_at: new Date().toISOString() }).eq("id", reply.id);
        throw new Error(me.message);
      }
      leadRow = ((made ?? []) as Row[])[0] ?? null;
      if (leadRow) {
        const { error: ue } = await db().from("group_interests").update({ traveler_id: leadRow["id"], status: reply.status === "new" ? "contacted" : reply.status, updated_at: now }).eq("id", reply.id);
        if (ue) logger.warn({ err: ue.message }, "group details: the reply could not be marked as filed (the travelers are in the file)");
      }
    } else {
      const { data: lead, error: le } = await db().from("group_travelers").select("id, cabin_id, email, first_name, lang").eq("id", reply.traveler_id).maybeSingle();
      if (le) throw new Error(le.message);
      leadRow = lead ?? null;
    }

    // Mark 2026-11-03: "there is an intermediary step before signing documents and after filling in the info: I need to book and get the
    // room number, and validate the flights, hotels and any transfers." The paperwork link waits for "Booked" on Mark's list.
    const paperwork: Quote["paperwork"] = "booking";
    const agreed: Quote = { ...quote, paperwork, cabin_id: cabin ? String(cabin["id"]) : null };
    const { error: qe } = await db().from("group_interests").update({ quote: agreed, updated_at: new Date().toISOString() }).eq("id", reply.id);
    if (qe) logger.warn({ err: qe.message }, "group details: the agreed quote could not be saved with its paperwork status");
    res.json({ success: true, paperwork });

    // Mark's item: one person, one item. "Quote under way" (or the reply / the call) is closed once this one exists.
    const f = detailsFacts({ group, cabins }, "en");
    const where = cabin ? (cabin["cabin_num"] ? `cabin ${cabin["cabin_num"]}` : `a ${quote.category} cabin on the file`) : `NO free ${quote.category} cabin: place them`;
    const title = `Re-quote and book · ${nameOf(reply)} · ${quote.category} · party of ${travelers.length}`;
    const toCheck = agreed.lines.filter((l) => l.key.startsWith("travel-") || l.key.startsWith("need-")).map((l) => l.label);
    const body = `${f.label} · ${reachOf(reply)} · ${quoteSummary(agreed, quoteOptions({ group, cabins, travel }, "en"))}. Travelers are on the file (${where}). `
      + `The price the guest saw is the starting price: nothing is agreed and the paperwork link is NOT sent yet. Do this: (1) re-quote these choices in the cruise line's system; `
      + `(2) upload that quote in the group file: it fills the booking confirmation; (3) validate ${toCheck.length ? toCheck.join("; ") : "the flights, hotel and transfers, if they asked for any"} and enter the suppliers' confirmations; `
      + `(4) check what the paperwork will say and send it. The guest signs it and it comes back to you; then confirm the booking with the cruise line and the vendors.`;
    void createAction({
      type: "lead", source_ref: `group-quote-${reply.id}`, title, body, priority: "lead",
      buttons: [
        { label: "Upload the cruise line's quote", href: `/groups/${group.id}/booking/${reply.id}` },
        { label: "Send the paperwork (needs the confirmation)", method: "POST", path: `/api/groups/${group.id}/interests/${reply.id}/booked` },
      ],
    }).then(async (made) => {
      if (!made.created) return;
      await resolveActionsForSource("lead", `group-hold-${reply.id}`, "done");
      await resolveActionsForSource("lead", `group-interest-${reply.id}`, "done");
      await resolveActionsForSource("lead", `group-call-${reply.id}`, "done");
    }).catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group details: the agreed quote could not be put on the list"));
    return;
  } catch (err) {
    return fail(req, res, err, "group details agree failed");
  }
});

// ── The booking confirmation (Mark 2026-11-04) ─────────────────────────────────────────────────────────────────────────────
// The guest's choices are in. Mark re-quotes them in the cruise line's system and uploads that quote: it fills this form (Mark 2026-11-05). He checks
// it, adds the suppliers' confirmations and any change, sees what the paperwork will now say, and sends it. Signed and back, he closes the booking. The cabin lives on group_cabins (booking number, cabin number, deck, prices);
// the flights, hotels and transfers on the lead's file (form_data.trip.chosen), which the Cruise Booking Agreement already prints.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRIP_KINDS = ["flight", "hotel", "transfer", "package"] as const;
const text = (v: unknown, max = 200): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const money = (v: unknown): number | null | undefined => {
  if (v === null || v === "") return null;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 && n < 1e7 ? Math.round(n * 100) / 100 : undefined;
};
const isoOrNull = (v: unknown): string | null => { const t = text(v, 40); return t && !Number.isNaN(Date.parse(t)) ? t : null; };

/** What a package line says about its air and its hotel. */
interface PackageDetail { flights: string | null; return_flights: string | null; return_from: string | null; return_to: string | null; /** departure and arrival times of each leg, "HH:MM" */ depart_time: string | null; arrive_time: string | null; return_depart_time: string | null; return_arrive_time: string | null; air_class: string | null; hotel: string | null; hotel_city: string | null; check_in: string | null; check_out: string | null; beds: "1" | "2" | null; breakfast: boolean | null }
const packageDetail = (v: unknown): PackageDetail | null => {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const dayOf = (x: unknown) => { const t = text(x, 40); return t && /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : null; };
  const timeOf = (x: unknown) => { const t = text(x, 10); return t && /^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? t : null; };
  return {
    flights: text(r["flights"], 120), return_flights: text(r["return_flights"], 120), return_from: text(r["return_from"], 120), return_to: text(r["return_to"], 120),
    depart_time: timeOf(r["depart_time"]), arrive_time: timeOf(r["arrive_time"]), return_depart_time: timeOf(r["return_depart_time"]), return_arrive_time: timeOf(r["return_arrive_time"]), air_class: text(r["air_class"], 60), hotel: text(r["hotel"], 120), hotel_city: text(r["hotel_city"], 120),
    check_in: dayOf(r["check_in"]), check_out: dayOf(r["check_out"]), beds: r["beds"] === "1" || r["beds"] === "2" ? r["beds"] : null,
    breakfast: typeof r["breakfast"] === "boolean" ? r["breakfast"] : null,
  };
};
/** A package in one line, as the booking confirmation and the agreement print it: the air, then the hotel, each with what Mark entered. */
export function packageLabel(r: { direction: string | null; provider: string | null; from_place: string | null; to_place: string | null; starts_at: string | null; ends_at: string | null; pkg?: PackageDetail | null }): string {
  const d = (x: string | null) => (x ? x.slice(0, 10) : "");
  const k = r.pkg;
  const out = [k?.flights ? `flight ${k.flights}` : "", [r.from_place, r.to_place].filter(Boolean).join(" to "), d(r.starts_at), k?.depart_time ? `departs ${k.depart_time}` : "", k?.arrive_time ? `arrives ${k.arrive_time}` : ""].filter(Boolean).join(" ");
  const back = [k?.return_flights ? `flight ${k.return_flights}` : "", [k?.return_from, k?.return_to].filter(Boolean).join(" to "), d(r.ends_at), k?.return_depart_time ? `departs ${k.return_depart_time}` : "", k?.return_arrive_time ? `arrives ${k.return_arrive_time}` : ""].filter(Boolean).join(" ");
  const air = [r.provider, k?.air_class, out ? `out: ${out}` : "", back ? `back: ${back}` : ""].filter(Boolean).join(", ");
  const hotel = [k?.hotel, k?.hotel_city, [d(k?.check_in ?? null), d(k?.check_out ?? null)].filter(Boolean).join(" to "), k?.beds === "1" ? "1 bed" : k?.beds === "2" ? "2 beds" : "", k?.breakfast === true ? "breakfast included" : k?.breakfast === false ? "no breakfast" : ""].filter(Boolean).join(", ");
  const parts = [air ? `air (${air})` : "", hotel ? `hotel (${hotel})` : ""].filter(Boolean).join(" and ");
  if (r.direction === WHOLE_TRIP) return `Package${parts ? `: ${parts}` : ""}`;   // there is no cruise for it to be before or after
  return `${r.direction === "post" ? "After" : "Before"} the cruise: package${parts ? `, ${parts}` : ""}`;
}
interface TripEntry { kind: string; direction: string | null; provider: string | null; from_place: string | null; to_place: string | null; starts_at: string | null; ends_at: string | null; label: string; confirmation: string | null; /** the quoted price of the whole line FOR THE BOOKING (Mark 2026-11-09): what the totals, the quote and the paperwork add up */ price: number | null;
  /** Mark 2026-11-12 ("the quoted price in this pane is for one person, not the booking"): a vendor quotes most travel per person. A line says which it
   *  is: "person" keeps the price as quoted (unit_price) and `price` is that times everyone on the booking; "booking" is one figure for everybody. */
  per?: "person" | "booking"; unit_price?: number | null; /** A piece of an individual client's proposal (lib/trip-proposal.ts): its lasting id, its name (an event, another item), what the client reads about it. */ id?: string; name?: string | null; about?: string | null; /** The supplier's PDF it was filled from, "<upload id>:<which piece of it>" (lib/piece-extract.ts). Mark's screen only. */ source?: string; /** A package (air and hotel sold as one, Mark 2026-11-09): the air and the hotel in their own fields; the line's price is the package price. */ pkg?: PackageDetail | null }
const SOURCE_RE = /^[0-9a-f-]{36}:\d{1,2}$/i;
const tripEntries = (formData: unknown): TripEntry[] => {
  const t = formData && typeof formData === "object" ? (formData as Record<string, unknown>)["trip"] : null;
  const list = t && typeof t === "object" ? (t as Record<string, unknown>)["chosen"] : null;
  if (!Array.isArray(list)) return [];
  return list.filter((r): r is Record<string, unknown> => !!r && typeof r === "object").map((r): TripEntry => ({
    kind: String(r["kind"] ?? ""), direction: text(r["direction"], 10), provider: text(r["provider"]), from_place: text(r["from_place"]), to_place: text(r["to_place"]),
    starts_at: text(r["starts_at"], 40), ends_at: text(r["ends_at"], 40), label: text(r["label"]) ?? String(r["kind"] ?? ""), confirmation: text(r["confirmation"]),
    price: typeof r["price"] === "number" && Number.isFinite(r["price"]) ? r["price"] : null,
    per: r["per"] === "person" ? "person" : "booking", unit_price: r["per"] === "person" && typeof r["unit_price"] === "number" && Number.isFinite(r["unit_price"]) ? r["unit_price"] : null,
    ...(String(r["kind"] ?? "") === "package" ? { pkg: packageDetail(r["pkg"]) } : {}),
    ...(pieceId(r["id"]) ? { id: pieceId(r["id"])!, name: text(r["name"], 120), about: text(r["about"], 600), ...(SOURCE_RE.test(String(r["source"] ?? "")) ? { source: String(r["source"]) } : {}) } : {}),
  })).map((e) => (e.kind === "package" ? { ...e, label: packageLabel(e) } : e));   // a package's line is always written from its fields
};
/** Each guest's price lines as the cruise line's quote prints them (Mark 2026-11-09: "read the quote, not make assumptions"): kept beside the travel. */
interface GuestPriceRow { name: string; cruise: number; packaging: number; addons: number; insurance: number; taxes: number; total: number | null; items: string[] }
const guestPriceRows = (v: unknown): GuestPriceRow[] => {
  if (!Array.isArray(v)) return [];
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? cents(x) : null);
  const rows: GuestPriceRow[] = [];
  for (const r of v.slice(0, 8)) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>, name = text(o["name"], 120), cruise = n(o["cruise"]), taxes = n(o["taxes"]);
    if (!name || cruise === null || taxes === null) continue;
    rows.push({ name, cruise, packaging: n(o["packaging"]) ?? 0, addons: n(o["addons"]) ?? 0, insurance: n(o["insurance"]) ?? 0, taxes, total: n(o["total"]),
      items: (Array.isArray(o["items"]) ? o["items"] : []).map((i) => text(i, 160)).filter((i): i is string => !!i).slice(0, 12) });
  }
  return rows;
};
const storedGuestPrices = (formData: unknown): GuestPriceRow[] => guestPriceRows(((formData as Record<string, any> | null)?.["trip"] ?? {})["guest_prices"]);
/** The cruise line's own paid extras on this booking (a dining package, a drink package): read off the uploaded quote, checked by Mark (Mark 2026-11-09). */
interface CruiseExtra { name: string; total: number }
const cruiseExtras = (formData: unknown): CruiseExtra[] => {
  const t = formData && typeof formData === "object" ? (formData as Record<string, unknown>)["trip"] : null;
  const list = t && typeof t === "object" ? (t as Record<string, unknown>)["extras"] : null;
  if (!Array.isArray(list)) return [];
  return list.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && typeof r["total"] === "number" && Number.isFinite(r["total"]))
    .map((r) => ({ name: text(r["name"], 120) ?? "Cruise extra", total: r["total"] as number }));
};
/** Travel protection as Mark priced it for THIS booking (Mark 2026-11-10: "create an insurance section on the quote… add Allianz too"): each plan
 *  with its price per person, typed on the booking card and kept on the lead's file (form_data.trip.protection). The guest picks one on the quote page. */
/** A plan is priced EITHER per person (the cruise line's plan, a plan typed by hand) OR as one total for the whole party (the way Allianz's site prices
 *  a trip: one figure for everyone, never divided). */
interface ProtectionPlan { name: string; per_person: number | null; total: number | null; line: boolean }
const posNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? cents(v) : null);
const protectionPlans = (formData: unknown): ProtectionPlan[] => {
  const list = ((formData as Record<string, any> | null)?.["trip"] ?? {})["protection"];
  if (!Array.isArray(list)) return [];
  return list.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && (posNum(r["per_person"]) !== null || posNum(r["total"]) !== null) && !!text(r["name"], 120))
    .slice(0, 12).map((r) => ({ name: text(r["name"], 120)!, per_person: posNum(r["total"]) !== null ? null : posNum(r["per_person"]), total: posNum(r["total"]), line: r["line"] === true }));
};
/** Where the Allianz quote for this booking stands (lead's file, trip.allianz): asked from the booking card once the costs are in. */
interface AllianzRecord { status: "pending" | "ready" | "unavailable"; requested_at: string; quoted_at: string | null; plans: TripPlan[]; reason: string | null; input: TripQuoteInput | null }
const allianzRecord = (formData: unknown): AllianzRecord | null => {
  const a = ((formData as Record<string, any> | null)?.["trip"] ?? {})["allianz"];
  if (!a || typeof a !== "object" || !["pending", "ready", "unavailable"].includes(a["status"])) return null;
  const plans = (Array.isArray(a["plans"]) ? a["plans"] : []).filter((p: unknown): p is Row => !!p && typeof p === "object").map((p: Row): TripPlan => {
    // the plan's benefit table and description, as read off Allianz's screen with the price (Mark 2026-11-13: the guest can view the coverages)
    const benefits = planBenefits(p["benefits"]), about = text(p["about"], 1200);
    return { name: text(p["name"], 120) ?? "", total: posNum(p["total"]) ?? 0, ...(benefits.length ? { benefits } : {}), ...(about ? { about } : {}) };
  }).filter((p: TripPlan) => p.name && p.total > 0);
  return { status: a["status"], requested_at: String(a["requested_at"] ?? ""), quoted_at: text(a["quoted_at"], 40), plans, reason: text(a["reason"], 400), input: a["input"] && typeof a["input"] === "object" ? (a["input"] as TripQuoteInput) : null };
};
const cents = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** The pull of a cruise line's plan document, swappable in tests (no network there). One try an hour for a cruise line and state. */
let linePull: (cruiseLine: string, state: string) => Promise<LinePullOutcome> = (cruiseLine, state) => pullLinePlanCoverage(cruiseLine, state, { pdfText: readPolicyPdf });
export function setLinePullForTests(f: ((cruiseLine: string, state: string) => Promise<LinePullOutcome>) | null): void { linePull = f ?? ((cruiseLine, state) => pullLinePlanCoverage(cruiseLine, state, { pdfText: readPolicyPdf })); lineTried.clear(); }
const lineTried = new Map<string, number>();
async function ensureLineCoverage(cruiseLine: string, state: string): Promise<void> {
  const key = `${cruiseLine.toLowerCase()}|${state}`, last = lineTried.get(key) ?? 0;
  if (Date.now() - last < 3_600_000) return;
  lineTried.set(key, Date.now());
  try {
    const out = await linePull(cruiseLine, state);
    if (out.status !== "ready") { logger.warn({ cruiseLine, state, reason: out.reason }, "group booking: the cruise line's plan coverages could not be pulled"); return; }
    await saveCoverage(db(), { provider: "cruise-line", ...out.plan });
    logger.info({ cruiseLine, state, lines: out.plan.benefits.length }, "group booking: the cruise line's plan coverages were pulled and kept");
  } catch (e) { logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group booking: keeping the cruise line's plan coverages failed"); }
}
/**
 * Pull a cruise line's own plan coverages for a state now, and keep them (Mark 2026-11-13: "do a test by pulling the plans for Norwegian"). The same
 * pull a booking makes by itself the first time it needs them; this lets Mark (or a check) ask for a cruise line and a state ahead of any booking.
 * Answers with what was read, or with why nothing could be read. Coverages only: no price.
 */
router.post("/protection-plans/pull", requireToken, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Row;
    const cruiseLine = text(body["cruise_line"], 80), state = (typeof body["state"] === "string" ? body["state"].trim() : "").toUpperCase();
    if (!cruiseLine) return res.status(400).json({ success: false, error: "Name the cruise line." });
    if (!/^[A-Z]{2}$/.test(state)) return res.status(400).json({ success: false, error: "Give the state of residence as two letters, for example NC." });
    if (!lineSource(cruiseLine)) return res.status(409).json({ success: false, error: `No published source is known yet for ${cruiseLine}'s own plan. It has to be added before its coverages can be pulled.` });
    const out = await linePull(cruiseLine, state);
    if (out.status !== "ready") return res.status(502).json({ success: false, error: `Nothing was kept: ${out.reason}.` });
    await saveCoverage(db(), { provider: "cruise-line", ...out.plan });
    lineTried.set(`${cruiseLine.toLowerCase()}|${state}`, Date.now());
    return res.json({ success: true, kept: true, plan: out.plan });
  } catch (err) {
    return fail(req, res, err, "protection plan pull failed");
  }
});

async function loadBooking(groupId: string, iid: string) {
  const { data: reply, error } = await db().from("group_interests").select("id, status, traveler_id, quote, quote_requested_at, booking_completed_at, first_name, last_name, email, phone, lang, note, created_at, concierge, pick").eq("id", iid).eq("group_id", groupId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!reply || !reply.quote_requested_at || !reply.traveler_id) return null;
  const { data: lead, error: le } = await db().from("group_travelers").select("id, cabin_id, email, phone, first_name, last_name, lang, form_data").eq("id", reply.traveler_id).maybeSingle();
  if (le) throw new Error(le.message);
  if (!lead) return null;
  const { data: cabin, error: ce } = lead.cabin_id ? await db().from("group_cabins").select("id, cabin_num, deck, category, status, booking_number, price_total, deposit_amount").eq("id", lead.cabin_id).maybeSingle() : { data: null, error: null };
  if (ce) throw new Error(ce.message);
  const quote = storedQuote(reply.quote);
  // the cruise line's quote Mark uploaded for this guest, as the reader left it
  const readId = text((reply.quote as Record<string, unknown> | null)?.["carrier_intake_id"], 60);
  const { data: carrier, error: ie } = readId ? await db().from("group_intakes").select("id, filename, status, error, extracted").eq("id", readId).maybeSingle() : { data: null, error: null };
  if (ie) throw new Error(ie.message);
  // once the paperwork is out: what this party has signed
  let signed: SignedView | null = null;
  if (quote?.paperwork && quote.paperwork !== "booking") signed = await signedFor(groupId, lead);
  // the sailing's protection quotes on the group file (the cruise line's plan and the Allianz plans, as Mark typed them there)
  const { data: file, error: fe } = await db().from("groups").select("booking_kind, line_protection, insurance_plans, sail_date, return_date, cruise_line, ship_name, embark_port, nights, itinerary").eq("id", groupId).maybeSingle();
  if (fe) throw new Error(fe.message);
  // everyone on this booking (the lead and whoever shares the lead's cabin), for Mark's review of the customer
  const { data: party, error: pe } = lead.cabin_id
    ? await db().from("group_travelers").select("id, first_name, last_name, dob, is_lead").eq("cabin_id", lead.cabin_id)
    : await db().from("group_travelers").select("id, first_name, last_name, dob, is_lead").eq("id", lead.id);
  if (pe) throw new Error(pe.message);
  // Mark 2026-11-13: what each plan covers is kept in the database and reused (protection_plans). The cruise line's own plan is pulled off its
  // insurer's site the first time it is needed for a state, in the background; the next read of the booking has it.
  const state = stateOf((lead.form_data as Record<string, any> | null)?.["city_state_zip"]);
  let coverages: StoredCoverage[] = [];
  try { coverages = await loadCoverages(db(), state); }
  catch (e) { logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group booking: the kept coverages could not be read"); }
  if (state && lineSource(file?.["cruise_line"]) && !lineCoverage(coverages, lineSource(file?.["cruise_line"])!.cruiseLine)) void ensureLineCoverage(String(file!["cruise_line"]), state);
  return { reply, lead, cabin, quote, carrier: (carrier ?? null) as Row | null, signed, file: (file ?? null) as Row | null, party: (party ?? []) as Row[], coverages };
}

interface SignedView { required: number; signed: number; complete: boolean; docs: Array<{ id: string; title: string; signer: string | null; has_pdf: boolean }> }
/** The documents the guest's party must sign and the ones that are back: the lead and everyone on the lead's cabin. */
interface SignSets { group: Row; cabins: Row[]; travelers: Row[]; signatures: Row[] }
async function loadSignSets(groupId: string): Promise<SignSets> {
  const [g, c, t, sg] = await Promise.all([
    db().from("groups").select("*").eq("id", groupId).maybeSingle(),
    db().from("group_cabins").select("*").eq("group_id", groupId),
    db().from("group_travelers").select("*").eq("group_id", groupId),
    db().from("group_signatures").select("id, traveler_id, doc_key, signer_role, signer_name, signed_at, pdf_path").eq("group_id", groupId),
  ]);
  for (const r of [g, c, t, sg]) if (r.error) throw new Error(r.error.message);
  return { group: (g.data ?? {}) as Row, cabins: (c.data ?? []) as Row[], travelers: (t.data ?? []) as Row[], signatures: (sg.data ?? []) as Row[] };
}
function signedFrom(sets: SignSets, lead: Row): SignedView {
  const party = sets.travelers.filter((x) => x["id"] === lead["id"] || (lead["cabin_id"] && x["cabin_id"] === lead["cabin_id"]));
  const ids = new Set(party.map((x) => String(x["id"])));
  const signatures = sets.signatures.filter((x) => ids.has(String(x["traveler_id"] ?? "")));
  const status = packetStatuses({ group: sets.group, cabins: sets.cabins, travelers: party, signatures }).travelers;
  const each = Object.values(status);
  return {
    required: each.reduce((n, x) => n + x.required.length, 0), signed: each.reduce((n, x) => n + x.signed.length, 0),
    complete: each.length > 0 && each.every((x) => x.complete),
    docs: signatures.map((x) => ({ id: String(x["id"]), title: DOC_SPECS[String(x["doc_key"])]?.title ?? String(x["doc_key"]), signer: text(x["signer_name"]), has_pdf: !!x["pdf_path"] })),
  };
}
const signedFor = async (groupId: string, lead: Row): Promise<SignedView> => signedFrom(await loadSignSets(groupId), lead);

/**
 * Mark 2026-11-14 (he uploaded a quote made in his own name on a guest's booking: "the names should change to Susan and Michael. I only wanted the
 * numbers brought over. this will be sent to them"): a quote supplies FIGURES; the names on a booking are always the booking's own travelers. Each
 * guest on the quote is matched to a traveler by name; the ones that match nobody take the travelers left over, in order (the lead first). The
 * same swap is made at the front of an add-on's name ("MARK MILLHAM: drink package").
 */
function onThisBooking<T extends ReturnType<typeof carrierView>>(view: T, b: BookingFile): T {
  if (!view?.read || view.read.guests.length === 0) return view;
  const key = (s: string) => s.toLowerCase().replace(/[^a-z]+/g, " ").trim();
  const travelers = [...b.party].sort((x, y) => Number(y["id"] === b.lead.id) - Number(x["id"] === b.lead.id)).map((t) => nameOf(t)).filter(Boolean);
  const left = [...travelers];
  const to = new Map<string, string>();
  for (const g of view.read.guests) { const i = left.findIndex((t) => key(t) === key(g.name)); if (i >= 0) to.set(key(g.name), left.splice(i, 1)[0]!); }
  for (const g of view.read.guests) if (!to.has(key(g.name)) && left.length) to.set(key(g.name), left.shift()!);
  const named = (n: string) => to.get(key(n)) ?? n;
  const addon = (n: string) => { const m = /^([^:]+):(.*)$/s.exec(n); return m && to.has(key(m[1]!)) ? `${to.get(key(m[1]!))}:${m[2]}` : n; };
  return { ...view, read: { ...view.read, guests: view.read.guests.map((g) => ({ ...g, name: named(g.name) })), addons: view.read.addons.map((x) => ({ ...x, name: addon(x.name) })) } };
}
/** What the reader found on the cruise line's quote, in the booking confirmation's own fields. Mark checks every line before he saves it. */
function carrierView(intake: Row | null) {
  if (!intake) return null;
  // the read is stored already normalized (routes/group-intake.ts); it is taken as stored, so this file stays clear of the reader and its model clients
  const x = intake["extracted"] && typeof intake["extracted"] === "object" ? (intake["extracted"] as Record<string, any>) : null;
  const first = x && Array.isArray(x["cabin_categories"]) && x["cabin_categories"][0] && typeof x["cabin_categories"][0] === "object" ? (x["cabin_categories"][0] as Record<string, unknown>) : {};
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const twice = (v: unknown): number | null => (num(v) === null ? null : Math.round(num(v)! * 2 * 100) / 100);   // a quote prints per person; a cabin is sold for two
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && !!s.trim()) : []);
  return {
    id: String(intake["id"]), filename: text(intake["filename"]) ?? "quote.pdf", status: String(intake["status"] ?? "queued"), error: text(intake["error"], 400),
    read: x ? {
      booking_number: text(x["booking_number"], 60), cabin_num: text(x["cabin_number"], 60), category: text(first["category"]),
      price_total: num(x["total_price"]) ?? twice(first["price_per_person"]),
      // the quote's own Total Booking Amount, when it prints one: the cabin and the extras must add up to it
      booking_total: num(x["total_price"]),
      deposit_amount: twice(first["deposit_per_person"] ?? x["deposit_per_person"]),
      addons: (Array.isArray(x["addons"]) ? x["addons"] : []).filter((a: unknown): a is Record<string, unknown> => !!a && typeof a === "object")
        .map((a: Record<string, unknown>) => ({ name: text(a["name"]) ?? "Add-on", total: num(a["total"]) ?? 0, includes: list(a["includes"]) })),
      inclusions: list(x["guest_inclusions"]), warnings: list(x["warnings"]),
      // each guest's lines as the quote prints them, when it prices the guests apart
      guests: guestPriceRows(x["guest_prices"]),
      // an optioned booking: the day (and hour) the hold ends unless the deposit is paid
      option_until: text(x["option_until"], 10), option_until_time: text(x["option_until_time"], 30),
    } : null,
  };
}

/** An individual booking (My Bookings) goes through these same routes; only what was never true of it is worded apart. */
const isIndividual = (g: Row | null | undefined): boolean => g?.["booking_kind"] === "individual";
/** The button on Mark's list item: the booking where he works on it. */
const bookingButton = (group: Row, iid: string) => (isIndividual(group)
  ? { label: "Open the booking", href: `/bookings?open=${group["id"]}` }
  : { label: "Open the booking confirmation", href: `/groups/${group["id"]}/booking/${iid}` });
type BookingFile = NonNullable<Awaited<ReturnType<typeof loadBooking>>>;

// ── The price, approved by the guest before the paperwork goes out (Mark 2026-11-09) ──
// Kept on the reply's quote under "price": when Mark emailed it, when it was approved and by whom (the guest's "Book It", or Mark for a yes he got
// another way), and what the guest asked to change. Sending the price again clears the approval and closes the open change request.
interface PriceState { sent: string | null; sent_at: string | null; approved_at: string | null; approved_how: "guest" | "mark" | null; changes: Array<{ at: string; text: string; items?: Asked[]; /** beside the pieces: what else they wrote */ rest?: string }>; changes_open: boolean;
  /** An individual client's proposal (lib/trip-proposal.ts): the pieces as last shown to them, what was new in it, and what Mark has changed since. */
  seen?: Piece[]; news?: News; unsent?: string[];
  /** the travel protection the guest picked on the quote page with their "Book It" (null: not asked, or not answered yet) */
  protection: { key: string; label: string } | null }
function storedPrice(quote: unknown): PriceState {
  const o = quote && typeof quote === "object" ? (quote as Row)["price"] : null;
  const p = o && typeof o === "object" ? (o as Row) : {};
  const changes = (Array.isArray(p["changes"]) ? p["changes"] : []).filter((c: unknown): c is Row => !!c && typeof c === "object")
    .map((c: Row) => ({ at: String(c["at"] ?? ""), text: text(c["text"], 4000) ?? "", ...(storedAsked(c["items"]).length ? { items: storedAsked(c["items"]), rest: text(c["rest"], 2000) ?? "" } : {}) })).filter((c: { text: string }) => c.text);
  return {
    sent: text(p["sent"], 20), sent_at: text(p["sent_at"], 40), approved_at: text(p["approved_at"], 40),
    approved_how: p["approved_how"] === "guest" || p["approved_how"] === "mark" ? p["approved_how"] : null, changes, changes_open: p["changes_open"] === true && changes.length > 0,
    ...(storedPieces(p["seen"]) ? { seen: storedPieces(p["seen"])! } : {}), ...(storedNews(p["news"]) ? { news: storedNews(p["news"])! } : {}),
    ...(Array.isArray(p["unsent"]) && p["unsent"].length ? { unsent: (p["unsent"] as unknown[]).map((x) => text(x)).filter((x): x is string => !!x) } : {}),
    protection: ((o: unknown) => (o && typeof o === "object" && text((o as Row)["key"], 20) && text((o as Row)["label"], 200) ? { key: text((o as Row)["key"], 20)!, label: text((o as Row)["label"], 200)! } : null))(p["protection"]),
  };
}
const QUOTE_WORDS = {
  en: { trip: "What is included", tripOnly: "Trip total", pkgOnly: "Air and hotel package", pieces: "Flights, hotels and extras", piecesTotal: "Trip total (the cruise and everything above)", cruise: "Your cruise", travel: "Getting there", fare: "Cruise fare", packaging: "Packaging items", addons: "Add-ons", insurance: "Insurance", taxes: "Taxes", guest: "Total per guest",
    cruiseTotal: "Cruise total", tripTotal: "Trip total (cruise and travel)", addonsAll: "Add-ons for each guest", addonsFor: (n: string) => `Add-ons for ${n}`, cabin: "Cabin",
    each: (price: string, n: number) => `${price} per person × ${n} travelers`,
    pkg: (post: boolean) => `Air and hotel package, ${post ? "after" : "before"} the cruise`, flights: "Flights", going: "Going", back: "Coming back", hotel: "Hotel", bed1: "1 bed", bed2: "2 beds",
    breakfast: "breakfast included", noBreakfast: "no breakfast", departs: "departs", arrives: "arrives", to: "to", flight: "flight",
    protect: "Travel protection", protectLede: "Priced for your trip. Pick one on your quote page before you tap Book It.", perPerson: "per person", linePlan: "The cruise line's protection plan",
    forParty: (n: number) => (n === 1 ? "total for 1 traveler" : `total for ${n} travelers`), inCruise: "already in your cruise total above", lineOwn: "the cruise line's own plan", own: "I have my own policy", none: "No insurance for us", tripWith: (n: string) => `Trip total with ${n}` },
  es: { trip: "Lo que incluye", tripOnly: "Total del viaje", pkgOnly: "Paquete de vuelo y hotel", pieces: "Vuelos, hoteles y extras", piecesTotal: "Total del viaje (el crucero y todo lo anterior)", cruise: "Su crucero", travel: "Cómo llegar", fare: "Tarifa del crucero", packaging: "Paquetes", addons: "Complementos", insurance: "Seguro", taxes: "Impuestos", guest: "Total por pasajero",
    cruiseTotal: "Total del crucero", tripTotal: "Total del viaje (crucero y traslados)", addonsAll: "Complementos de cada pasajero", addonsFor: (n: string) => `Complementos de ${n}`, cabin: "Cabina",
    each: (price: string, n: number) => `${price} por persona × ${n} pasajeros`,
    pkg: (post: boolean) => `Paquete de vuelo y hotel, ${post ? "después" : "antes"} del crucero`, flights: "Vuelos", going: "Ida", back: "Regreso", hotel: "Hotel", bed1: "1 cama", bed2: "2 camas",
    breakfast: "desayuno incluido", noBreakfast: "sin desayuno", departs: "sale", arrives: "llega", to: "a", flight: "vuelo",
    protect: "Protección de viaje", protectLede: "Cotizada para su viaje. Elija una en la página de su cotización antes de tocar Reservar.", perPerson: "por persona", linePlan: "El plan de protección de la naviera",
    forParty: (n: number) => (n === 1 ? "total para 1 pasajero" : `total para ${n} pasajeros`), inCruise: "ya está en el total de su crucero, arriba", lineOwn: "el plan propio de la naviera", own: "Tengo mi propia póliza", none: "Sin seguro para nosotros", tripWith: (n: string) => `Total del viaje con ${n}` },
} as const;
/** "MARK MILLHAM" as a quote prints it → "Mark Millham" for reading. */
const properName = (n: string) => n.toLowerCase().replace(/(^|[\s'-])([a-záéíóúñ])/g, (_m, a: string, b: string) => a + b.toUpperCase());
const longDay = (ymd: string | null | undefined, lang: Lang) => (ymd && /^\d{4}-\d{2}-\d{2}/.test(ymd)
  ? new Date(`${ymd.slice(0, 10)}T12:00:00Z`).toLocaleDateString(lang === "es" ? "es-US" : "en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : "");
const clockTime = (hm: string | null | undefined, lang: Lang) => {
  const m = hm ? /^(\d{2}):(\d{2})$/.exec(hm) : null;
  if (!m) return "";
  if (lang === "es") return `${m[1]}:${m[2]}`;
  const h = Number(m[1]);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
};
/** The quote as the guest reads it (Mark 2026-11-10): the cruise as ONE matrix (a column per guest, each cell the figure the cruise line's quote prints
 *  for that guest), the add-ons named once, the cruise total; then each piece of travel as its own block, its details on their own lines; then the trip
 *  total. The per-guest matrix shows only while the guests' printed totals still add up to the total cruise price Mark saved; otherwise the cabin and
 *  each cruise extra as plain lines. Nothing here is worked out beyond the totals the booking confirmation already holds. */
const ALLIANZ_SOURCE = { en: "As listed by Allianz for this trip. The policy itself governs.", es: "Según Allianz para este viaje. La póliza es la que manda." } as const;
function quoteDoc(b: BookingFile, lang: Lang): QuoteDoc {
  const v = bookingView(b), W = QUOTE_WORDS[lang], own = isIndividual(b.file), none = noCruise(b.file);
  const guests = v.guestPrices;
  const asPrinted = guests.length > 0 && v.totals.cruise !== null && guests.every((g) => g.total !== null) && Math.abs(guests.reduce((n, g) => n + (g.total as number), 0) - v.totals.cruise) < 0.005;
  let matrix: QuoteDoc["matrix"] = null;
  const cruise: QuoteDoc["cruise"] = [];
  if (asPrinted) {
    const row = (label: string, pick: (g: (typeof guests)[number]) => number, strong = false) => ({ label, values: guests.map((g) => usd(pick(g))), ...(strong ? { strong } : {}) });
    const rows = [row(W.fare, (g) => g.cruise)];
    if (guests.some((g) => g.packaging > 0)) rows.push(row(W.packaging, (g) => g.packaging));
    if (guests.some((g) => g.addons > 0)) rows.push(row(W.addons, (g) => g.addons));
    if (guests.some((g) => g.insurance > 0)) rows.push(row(W.insurance, (g) => g.insurance));
    rows.push(row(W.taxes, (g) => g.taxes), row(W.guest, (g) => g.total as number, true));
    const withItems = guests.filter((g) => g.addons > 0 && g.items.length > 0);
    const same = withItems.length === guests.length && withItems.every((g) => g.items.join("|") === withItems[0]!.items.join("|"));
    const addons = same ? [{ title: W.addonsAll, items: withItems[0]!.items }] : withItems.map((g) => ({ title: W.addonsFor(properName(g.name)), items: g.items }));
    matrix = { names: guests.map((g) => properName(g.name)), rows, addons };
  } else {
    if (v.totals.cabin !== null) cruise.push({ label: [W.cabin, text(b.cabin?.["category"])].filter(Boolean).join(": "), value: usd(v.totals.cabin) });
    for (const x of v.extras) cruise.push({ label: x.name, value: usd(x.total) });
  }
  const count = guests.length || b.quote?.party || 0;
  const travel: QuoteDoc["travel"] = [];
  // Mark 2026-11-11: "the quote email didn't pick up the transfers to/from hotel/cruise" and "the quote should not show zero lines". A travel line
  // with a price is on the quote; a line priced at 0 is left off; a line with NO price yet is named to Mark before the quote can go (unpricedTravel),
  // never dropped silently.
  for (const r of v.trip) {
    if (r.price === null || r.price === 0) continue;
    const post = r.direction === "post", k = r.pkg ?? null;
    const amount = usd(r.price);
    const each = r.per === "person" && typeof r.unit_price === "number" && count > 1 ? W.each(usd(r.unit_price), count) : "";
    if (r.kind === "package") {
      const leg = (word: string, no: string | null | undefined, from: string | null | undefined, to: string | null | undefined, day: string | null, dep: string | null | undefined, arr: string | null | undefined) => {
        const bits = [no ? `${W.flight} ${no}` : "", [from, to].filter(Boolean).join(` ${W.to} `), longDay(day, lang), dep ? `${W.departs} ${clockTime(dep, lang)}` : "", arr ? `${W.arrives} ${clockTime(arr, lang)}` : ""].filter(Boolean);
        return bits.length ? `${word}: ${bits.join(" · ")}` : "";
      };
      const air = [r.provider, k?.air_class].filter(Boolean).join(", ");
      const hotel = [k?.hotel, k?.hotel_city, [longDay(k?.check_in, lang), longDay(k?.check_out, lang)].filter(Boolean).join(` ${W.to} `), k?.beds === "1" ? W.bed1 : k?.beds === "2" ? W.bed2 : "", k?.breakfast === true ? W.breakfast : k?.breakfast === false ? W.noBreakfast : ""].filter(Boolean).join(" · ");
      travel.push({ ...(own ? { id: r.id } : {}), title: none ? W.pkgOnly : W.pkg(post), value: amount, details: [
        air ? `${W.flights}: ${air}` : "", leg(W.going, k?.flights, r.from_place, r.to_place, r.starts_at, k?.depart_time, k?.arrive_time),
        leg(W.back, k?.return_flights, k?.return_from, k?.return_to, r.ends_at, k?.return_depart_time, k?.return_arrive_time), hotel ? `${W.hotel}: ${hotel}` : "", each,
      ].filter(Boolean) });
    } else if (own) {
      travel.push({ id: r.id, title: pieceTitle(r, lang), value: amount, details: [...pieceDetails(r, lang, (d) => longDay(d, lang)), each].filter(Boolean) });
    } else {
      travel.push({ title: r.label, value: amount, details: [[r.provider, [r.from_place, r.to_place].filter(Boolean).join(` ${W.to} `)].filter(Boolean).join(" · "), [longDay(r.starts_at, lang), r.kind === "hotel" ? longDay(r.ends_at, lang) : ""].filter(Boolean).join(` ${W.to} `), each].filter(Boolean) });
    }
  }
  // Travel protection (Mark 2026-11-10): the plans Mark priced for this booking, per person, for the guest to pick from on the quote page. A plan the
  // cruise line's quote already prints inside each guest's price is listed as printed and marked as already in the cruise total. A plan's "trip total
  // with" is the trip total plus that plan for everyone on the booking; it is left out when the cruise total already holds the line's plan.
  const insured = guests.filter((g) => g.insurance > 0);
  const plans: NonNullable<QuoteDoc["protection"]>["plans"] = [];
  if (asPrinted && insured.length) {
    const same = insured.length === guests.length && insured.every((g) => g.insurance === insured[0]!.insurance);
    plans.push({ key: "included", name: W.linePlan, price: same ? `${usd(insured[0]!.insurance)} ${W.perPerson}` : insured.map((g) => `${properName(g.name)} ${usd(g.insurance)}`).join(" · "), note: W.inCruise, withTotal: null });
  }
  // what each plan covers, from the database (protection_plans): the cruise line's own plan by the cruise line, an Allianz plan by its name. An
  // Allianz plan not kept yet falls back to the quote the agent fetched for this trip (it is kept at the next fetch).
  const fetched = allianzRecord(b.lead.form_data)?.plans ?? [];
  const ownPlan = lineCoverage(b.coverages, lineSource(b.file?.["cruise_line"])?.cruiseLine ?? b.file?.["cruise_line"]);
  const allianzOf = (name: string): { benefits: PlanBenefit[]; about: string | null; source: string } | null => {
    const kept = allianzCoverage(b.coverages, name);
    if (kept) return { benefits: kept.benefits, about: kept.about, source: lang === "es" ? kept.source_es : kept.source_en };
    const f = fetched.find((x) => `${x.name} (Allianz)`.toLowerCase() === name.trim().toLowerCase() || x.name.toLowerCase() === name.trim().toLowerCase());
    return f?.benefits?.length ? { benefits: f.benefits, about: f.about ?? null, source: ALLIANZ_SOURCE[lang] } : null;
  };
  v.protection.forEach((p, i) => plans.push({
    ...(p.line && ownPlan ? { covers: ownPlan.benefits, ...(ownPlan.about ? { about: ownPlan.about } : {}), source: lang === "es" ? ownPlan.source_es : ownPlan.source_en }
      : !p.line && allianzOf(p.name) ? { covers: allianzOf(p.name)!.benefits, ...(allianzOf(p.name)!.about ? { about: allianzOf(p.name)!.about! } : {}), source: allianzOf(p.name)!.source } : {}),
    key: `p${i}`, name: p.name, price: p.total !== null ? `${usd(p.total)} ${W.forParty(count)}` : `${usd(p.per_person ?? 0)} ${W.perPerson}`, note: p.line ? W.lineOwn : null,
    withTotal: !insured.length && v.totals.trip !== null && count > 0 ? { label: W.tripWith(p.name), value: usd(cents(v.totals.trip + (p.total ?? (p.per_person ?? 0) * count))) } : null,
  }));
  return {
    heads: { cruise: W.cruise, travel: none ? W.trip : own ? W.pieces : W.travel }, ...(own && travel.length ? { proposal: true } : {}), ...(none ? { noCruise: true } : {}), cabin: text(b.cabin?.["category"]), matrix, cruise,
    cruiseTotal: v.totals.cruise !== null ? { label: W.cruiseTotal, value: usd(v.totals.cruise) } : null,
    // the trip total shows whenever travel is priced, or protection is offered (the guest needs the figure the plans add to)
    travel, tripTotal: (v.totals.travel !== null || plans.length > 0) && v.totals.trip !== null ? { label: none ? W.tripOnly : own && travel.length ? W.piecesTotal : W.tripTotal, value: usd(v.totals.trip) } : null,
    protection: plans.length ? { head: W.protect, lede: W.protectLede, plans, own: W.own, none: W.none } : null,
  };
}
/** An individual client's proposal in pieces: the cruise, then each item as the client reads it. A piece's sig says when it reads differently. */
function piecesOf(b: BookingFile): Piece[] {
  const en = quoteDoc(b, "en"), lang: Lang = b.lead.lang === "es" ? "es" : "en", shown = lang === "en" ? en : quoteDoc(b, lang);
  return [
    ...(noCruise(b.file) ? [] : [{ id: CRUISE, title: cruiseWord(lang), value: en.cruiseTotal?.value ?? "", sig: pieceSig([en.cruiseTotal?.value ?? "", b.file?.["cruise_line"], b.file?.["ship_name"], b.file?.["sail_date"], b.file?.["return_date"]]) }]),
    ...en.travel.map((t, i) => ({ id: String(t.id), title: shown.travel[i]!.title, value: t.value, sig: pieceSig([t.title, t.value, t.details]) })),
  ];
}
/** What Mark's screen says about the proposal: each piece the client asked to change, what they have not been shown yet, and a protection price gone old. */
function proposalOf(b: BookingFile) {
  const price = storedPrice(b.reply.quote), now = piecesOf(b), seen = price.seen ?? null, last = price.changes_open ? price.changes.at(-1) : undefined;
  return { asked: askedNow(last?.items ?? [], seen, now), said: last ? (last.items ? last.rest ?? "" : last.text) : "", unsent: unsentOf(seen, now), stale: protectionStale(b) };
}
function protectionStale(b: BookingFile): string | null {
  if (!isIndividual(b.file)) return null;
  const a = allianzRecord(b.lead.form_data);
  return staleProtection(protectionPlans(b.lead.form_data), a ? { status: a.status, plans: a.plans, cost: a.input?.total_trip_cost ?? null } : null, bookingView(b).totals.trip);
}
/** Why there is nothing to show the client yet, in words that name the fix; null when there is a price. */
const noPriceYet = (b: BookingFile, doc: QuoteDoc, to: "print" | "show" | "send"): string | null => noCruise(b.file)
  ? (doc.tripTotal ? null : `There is no price to ${to} yet. On the "Flights, hotels, extras" tab, add each piece of the trip with its price and save, then press this again.`)
  : doc.cruiseTotal ? null : `Enter the cabin fare and save the confirmation first: there is no price to ${to} yet.`;
/** The travel lines on the booking that have no quoted price yet: the quote does not go out while there is one. */
const unpricedTravel = (b: BookingFile): string[] => bookingView(b).trip.filter((r) => r.price === null).map((r) => r.label);
const unpricedError = (lines: string[], own = false) => own ? `No price yet, so the client would not see: ${lines.join("; ")}. On the "Flights, hotels, extras" tab, enter each price and save, then press this again. (An item priced at 0 is left off.)` : `These travel lines have no quoted price, so they would be missing from the quote: ${lines.join("; ")}. Enter each price on the booking's "Flights, hotels, transfers" tab and save, then press this again. (A line priced at 0 is left off the quote.)`;
/** What this send changes for an individual client, against what they were last shown; null on a first send or when nothing is different. */
function nextNews(b: BookingFile): News | null {
  const seen = isIndividual(b.file) ? storedPrice(b.reply.quote).seen : undefined;
  const n = seen ? newsOf(seen, piecesOf(b)) : null;
  return n && (n.updated.length || n.removed.length) ? n : null;
}
const priceKey = (iid: string) => `price:${iid}`;
function pricePath(iid: string, lang: Lang, open?: "book" | "changes"): string | null {
  const linkKey = hubKey();
  return linkKey ? `${lang === "es" ? "/es" : ""}/price.html?r=${iid}&k=${deriveCallKey(priceKey(iid), linkKey)}${open ? `&do=${open}` : ""}` : null;
}
/**
 * Mark 2026-11-12: "this does not give me the information I need for the review of this customer … I need information at my fingertips." Everything
 * about the customer the file already holds, in one block for the booking's first screen: who is travelling (with ages), how to reach them, where they
 * live, what they chose, what they asked Mark to price, and what has happened so far with its dates. Nothing here is worked out or guessed.
 */
// The four cabin questions and their answers exactly as the details page words them (public/details.html, the list Q). "No" on the last one covers
// both of the page's no answers: only yes or no is kept.
const ASKED: Array<{ k: "room" | "priority" | "budget" | "motion"; q: string; a: Record<string, string> }> = [
  { k: "room", q: "How do you picture using your room?", a: { inside: "Crash and recharge", oceanview: "Wake up to daylight and water", balcony: "Coffee outside in my pajamas", suite: "The room is part of the vacation" } },
  { k: "priority", q: "What matters most once you're aboard?", a: { ocean: "Waking up to the ocean", quiet: "Peace and quiet", action: "Being near the action", space: "Room to spread out" } },
  { k: "budget", q: "How does the trip budget work, honestly?", a: { lean: "There's a number, and we respect it", middle: "Comfortable, but every dollar should earn its spot", treat: "For the right room, the budget moves", sky: "The budget is whatever makes it perfect" } },
  { k: "motion", q: "Does anyone get seasick?", a: { yes: "Yes", no: "No" } },
];
function askedOf(v: unknown): Array<{ q: string; a: string }> {
  const c = storedConcierge(v);
  return c ? ASKED.map((x) => ({ q: x.q, a: x.a[c[x.k]] ?? c[x.k] })) : [];
}
function reviewOf(b: BookingFile) {
  const fd = (b.lead.form_data && typeof b.lead.form_data === "object" ? b.lead.form_data : {}) as Record<string, any>;
  const today = new Date().toISOString().slice(0, 10);
  const price = storedPrice(b.reply.quote);
  const happened: Array<{ at: string | null; label: string }> = [
    ...(isIndividual(b.file) ? [{ at: text(b.reply.created_at, 40), label: "Booking entered" }] : [
      { at: text(b.reply.created_at, 40), label: "Answered the group page" },
      { at: text(b.reply.quote_requested_at, 40), label: "Sent their choices" },
    ]),
    ...(price.sent_at ? [{ at: price.sent_at, label: price.sent === "sent" ? "Quote emailed" : "Quote email did NOT go out" }] : []),
    ...price.changes.map((c) => ({ at: c.at || null, label: `Asked for changes: "${c.text}"` })),
    ...(price.approved_at ? [{ at: price.approved_at, label: price.approved_how === "mark" ? "Said yes (you recorded it)" : "Said Book It" }] : []),
    ...(b.reply.booking_completed_at ? [{ at: text(b.reply.booking_completed_at, 40), label: noCruise(b.file) ? "Booking confirmed with the suppliers" : "Booking confirmed with the cruise line and vendors" }] : []),
  ];
  return {
    travelers: b.party.map((t) => {
      const dob = text(t["dob"], 10);
      return { name: nameOf(t) || "Unnamed traveler", dob, age: dob && /^\d{4}-\d{2}-\d{2}$/.test(dob) ? ageOnDay(dob, today) : null, lead: t["id"] === b.lead.id };
    }).sort((x, y) => Number(y.lead) - Number(x.lead)),
    email: text(b.lead.email ?? b.reply.email, 200), phone: text(b.lead.phone ?? b.reply.phone, 40), lang: b.lead.lang === "es" ? "es" : "en",
    home: [text(fd["address"], 200), text(fd["city_state_zip"], 120)].filter(Boolean).join(", ") || null,
    note: text(b.reply.note, 2000),
    chose: (b.quote?.lines ?? []).map((l) => ({ label: l.label, detail: l.detail, amount: l.amountText ?? null, toPrice: l.toQuote === true })),
    // Mark 2026-11-14 ("how do I see what she actually checked on the form"): the four cabin questions in the page's own words, and our pick
    asked: askedOf(b.reply.concierge), pick: storedPick(b.reply.pick),
    flexpay: b.quote?.flexpay === true, toPrice: b.quote?.toQuote ?? [],
    happened: happened.filter((h) => h.at).sort((x, y) => String(x.at).localeCompare(String(y.at))),
  };
}
/**
 * The facts of the booking laid out the way the cruise line's own confirmation lays them out (Mark 2026-11-12, of MSC's confirmation page: "it is
 * clean, easy to understand and the info is at my fingertips"): the booking number and where it stands on top, then the trip, then who is in the
 * cabin with what each of them has. The money is the quote's own document (quoteDoc). Read from the file; nothing is worked out.
 */
function sheetOf(b: BookingFile, lang: Lang) {
  const g = (b.file ?? {}) as Row;
  const read = b.carrier && b.carrier["extracted"] && typeof b.carrier["extracted"] === "object" ? (b.carrier["extracted"] as Record<string, unknown>) : null;
  const guests = storedGuestPrices(b.lead.form_data);
  const none = noCruise(g);   // the places of a trip with no cruise are one line, not a table of port days
  const stops = (!none && Array.isArray(g["itinerary"]) ? g["itinerary"] : []).filter((x: unknown): x is Row => !!x && typeof x === "object").slice(0, 40).map((x: Row) => {
    const day = text(x["date"], 10);
    return {
      weekday: day ? new Date(`${day}T12:00:00Z`).toLocaleDateString(lang === "es" ? "es-US" : "en-US", { weekday: "short", timeZone: "UTC" }) : "",
      date: day ? new Date(`${day}T12:00:00Z`).toLocaleDateString(lang === "es" ? "es-US" : "en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : "",
      port: text(x["port"], 120) ?? "", arrive: clockTime(text(x["arrive"], 10), lang) || null, depart: clockTime(text(x["depart"], 10), lang) || null,
    };
  });
  // Mark 2026-11-14 ("change the hold date to 12/15", then "Add it now"): the day Mark typed on the Cruise tab wins over the day read off the quote
  const typedDay = text(((b.lead.form_data as Record<string, any> | null)?.["trip"] ?? {})["option_until"], 10);
  const optionDay = typedDay && /^\d{4}-\d{2}-\d{2}$/.test(typedDay) ? typedDay : text(read?.["option_until"], 10);
  return {
    bookingNumber: text(b.cabin?.["booking_number"], 60),
    // an optioned booking: the day (and hour) the cruise line holds the cabin until, as its quote prints it
    optionUntil: optionDay ? { day: optionDay, text: [longDay(optionDay, lang), text(read?.["option_until_time"], 30)].filter(Boolean).join(", ") } : null,
    trip: {
      ...(none ? { where: whereText(g, lang) || null } : {}),
      line: text(g["cruise_line"], 80), ship: text(g["ship_name"], 80), from: text(g["embark_port"], 120), nights: Number.isFinite(Number(g["nights"])) && Number(g["nights"]) > 0 ? Number(g["nights"]) : null,
      departs: longDay(text(g["sail_date"], 10), lang) || null, returns: longDay(text(g["return_date"], 10), lang) || null, stops,
    },
    cabin: { number: text(b.cabin?.["cabin_num"], 20), deck: text(b.cabin?.["deck"], 20), type: text(b.cabin?.["category"], 120) },
    // each traveler with the add-ons the cruise line's quote lists under their name
    travelers: b.party.map((t) => {
      const name = nameOf(t) || "Traveler";
      const first = name.split(/\s+/)[0]!.toLowerCase(), last = name.split(/\s+/).slice(-1)[0]!.toLowerCase();
      const own = guests.find((x) => { const n = x.name.toLowerCase(); return n.includes(first) && n.includes(last); }) ?? guests.find((x) => x.name.toLowerCase().includes(first));
      return { name, lead: t["id"] === b.lead.id, items: own?.items ?? [] };
    }).sort((x, y) => Number(y.lead) - Number(x.lead)),
  };
}
/** What Mark's booking page is sent: the booking, and the money exactly as the guest's quote prints it (the per-guest lines, the travel, the totals). */
const bookingPage = (b: BookingFile) => ({ ...bookingView(b), doc: quoteDoc(b, "en"), ...(isIndividual(b.file) ? { proposal: proposalOf(b) } : {}) });
function bookingView(b: BookingFile) {
  // a piece saved before pieces had ids is known by its place until the next save gives it one
  const chosen = isIndividual(b.file) ? tripEntries(b.lead.form_data).map((r, i) => (r.id ? r : { ...r, id: `t${i}` })) : tripEntries(b.lead.form_data);
  const needs = ((b.lead.form_data as Record<string, any> | null)?.["trip"]?.["needs"] ?? {}) as Record<string, boolean>;
  const missing: string[] = [];
  // Mark 2026-11-07: the booking number and the cabin number are not needed before the paperwork goes out (he enters them when the
  // line gives them); the cabin itself and the travel the guest asked for are.
  if (!b.cabin) missing.push("The cabin this guest is on is not on the group file");
  for (const r of chosen) if (!r.confirmation) missing.push(`Confirmation for ${r.label}`);
  for (const k of TRIP_KINDS) if (needs[k] === true && !chosen.some((r) => r.kind === k)) missing.push(`The ${k} the guest asked you to quote: add it below`);
  // Mark 2026-11-09: the cabin row's total is the whole cruise price (the cabin and the cruise line's extras, as the quote totals them);
  // each flight, hotel and transfer carries what it was booked for; the trip total is the two together.
  const extras = cruiseExtras(b.lead.form_data);
  const cruise = typeof b.cabin?.["price_total"] === "number" || (b.cabin?.["price_total"] != null && Number.isFinite(Number(b.cabin["price_total"]))) ? Number(b.cabin!["price_total"]) : null;
  const extrasTotal = cents(extras.reduce((n, x) => n + x.total, 0));
  const priced = chosen.filter((r) => r.price !== null);
  const travelTotal = priced.length ? cents(priced.reduce((n, r) => n + (r.price as number), 0)) : null;
  const none = noCruise(b.file);
  const totals = { cabin: cruise !== null ? cents(cruise - extrasTotal) : null, extras: extrasTotal, cruise, travel: travelTotal, trip: none ? (travelTotal || null) : cruise !== null ? cents(cruise + (travelTotal ?? 0)) : null };
  const fills = [
    ...(none ? [] : [{ label: "Cruise line booking number", value: text(b.cabin?.["booking_number"]) ?? "" },
    { label: "Cabin number", value: text(b.cabin?.["cabin_num"]) ?? "" },
    { label: "Deck", value: text(b.cabin?.["deck"]) ?? "" },
    ...extras.map((x) => ({ label: `Cruise extra: ${x.name}`, value: usd(x.total) })),
    { label: "Total cruise price (cabin and cruise extras)", value: cruise !== null ? usd(cruise) : "" }]),
    ...chosen.map((r) => ({ label: r.label, value: [r.provider, [r.from_place, r.to_place].filter(Boolean).join(" to "), r.confirmation ? `conf. ${r.confirmation}` : "", r.price !== null ? usd(r.price) : ""].filter(Boolean).join(" · ") })),
    ...(travelTotal !== null && totals.trip !== null ? [{ label: none ? "Trip total" : "Trip total (cruise and travel)", value: usd(totals.trip) }] : []),
  ];
  return {
    success: true,
    guest: { name: [b.lead.first_name, b.lead.last_name].filter(Boolean).join(" ") || nameOf(b.reply) || "Guest", email: b.lead.email ?? b.reply.email ?? null },
    quote: b.quote ? { category: b.quote.category, party: b.quote.party, total: b.quote.totalText, deposit: b.quote.depositText } : null,
    review: reviewOf(b), sheet: sheetOf(b, "en"),
    // the guest's own private quote page, once the quote has been emailed (it does not open before): for Mark to see exactly what they see
    guestPage: storedPrice(b.reply.quote).sent_at ? pricePath(String(b.reply.id), b.lead.lang === "es" ? "es" : "en") : null,
    paperwork: b.quote?.paperwork ?? "booking",
    // a trip with no cruise (lib/no-cruise.ts): where it goes, as Mark types it
    noCruise: none, places: none ? placesOf(b.file).join("; ") : null,
    // the price the guest approves before the paperwork goes out
    price: storedPrice(b.reply.quote),
    guestPrices: storedGuestPrices(b.lead.form_data),
    // travel protection Mark priced for this booking; the guest picks one on the quote page
    protection: protectionPlans(b.lead.form_data),
    // Mark 2026-11-10 ("it does not show me the quotes from Allianz nor the cruise line so I cannot select which ones to add"): the quotes on the
    // group file for this sailing, for him to tick onto this guest's quote: the cruise line's plan first, then each Allianz plan
    protectionOnFile: [
      ...plansFromText(b.file?.["line_protection"]).slice(0, 1).map((q) => ({ name: q.name, per_person: q.price_per_person, line: true })),
      ...plansFromText(b.file?.["insurance_plans"]).map((q) => ({ name: q.name, per_person: q.price_per_person, line: false })),
    ],
    // the Allianz quote the agent fetched for THIS trip (the whole trip cost, each traveler's age): each plan with its one price for the party
    allianz: ((a) => (a ? { on: allianzOnMac() ? "mac" : "box", status: a.status, requested_at: a.requested_at, quoted_at: a.quoted_at, plans: offeredTripPlans(a.plans), hidden: a.plans.length - offeredTripPlans(a.plans).length, reason: a.reason, travelers: a.input?.ages.length ?? null, trip_cost: a.input?.total_trip_cost ?? null } : null))(allianzRecord(b.lead.form_data)),
    cabin: b.cabin, trip: chosen, extras, totals, needs, missing, ready: missing.length === 0, fills,
    carrier: onThisBooking(carrierView(b.carrier), b), signed: b.signed, completedAt: b.reply.booking_completed_at ?? null,
    // after the signatures: who Mark confirms the booking with, and FlexPay's appointment link when the guest asked for FlexPay
    confirmWith: [...(none ? [] : ["The cruise line"]), ...chosen.map((r) => [r.label, r.provider].filter(Boolean).join(" · "))],
    flexpay: b.quote?.answers?.flexpay === true ? { call: callView(storedCall(b.reply.quote), "en") } : null,
  };
}

/** The guests whose choices are in, for the group manager's "Booking confirmations" card: the ones still waiting on Mark first. */
router.get("/groups/:id/bookings", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]);
    if (!UUID_RE.test(groupId)) return res.status(404).json({ success: false, error: "Group not found" });
    const { data, error } = await db().from("group_interests").select("id, first_name, last_name, quote, quote_requested_at, booking_completed_at").eq("group_id", groupId).not("quote_requested_at", "is", null).order("quote_requested_at", { ascending: true });
    if (error) throw new Error(error.message);
    const rows = (data ?? []).map((r: Row) => {
      const q = storedQuote(r["quote"]);
      return { id: String(r["id"]), name: nameOf(r) || "Guest", category: q?.category ?? null, party: q?.party ?? null, paperwork: q?.paperwork ?? "booking", requested_at: r["quote_requested_at"], completed_at: r["booking_completed_at"] ?? null };
    });
    rows.sort((a: { paperwork: string }, b: { paperwork: string }) => Number(b.paperwork === "booking") - Number(a.paperwork === "booking"));
    return res.json({ success: true, bookings: rows });
  } catch (err) {
    return fail(req, res, err, "group bookings list failed");
  }
});

// ── Deleting (Mark 2026-11-12: "i need to be able to delete a group, quotes, and individuals") ──
// A delete is for test data, a duplicate or a mistake. What is a RECORD is never deleted: a person or a group with a signed document or a recorded
// payment is refused, in words that say what to do instead (close it). Everything else of the person or the group goes: the reply, the travelers it
// put on the file, the uploaded cruise line quote, Mark's open items; the cabin goes back to held.
const RECORD_ACTIONS = ["group-interest", "group-call", "group-hold", "group-quote", "group-price-ok", "group-price-change"];
const DOCS_BUCKET = "group-docs";
/** A deleted guest's planning call and FlexPay call come off Mark's calendar. Answers how many were on it and how many came off. */
async function cancelCallsOf(quote: unknown): Promise<{ calls: number; removed: number }> {
  const ids = (["plan", "flexpay"] as const).map((k) => storedCall(quote, k)?.event_id).filter((x): x is string => !!x);
  let removed = 0;
  for (const id of ids) if (await opsCancel(id)) removed++;
  return { calls: ids.length, removed };
}
/** The person's line on the paper trail when they leave a group, and what the mailbox holds for them (asked in the background: a slow mailbox must not hold up the delete). */
async function leaveOnTrail(reply: Row, groupId: string, groupName: string | null, what: string): Promise<void> {
  const email = trailEmail(reply["email"]);
  if (!email) return;
  const since = text(reply["created_at"], 40);
  await keepOnTrail([trailEvent({ email, name: nameOf(reply) || null, what, groupId, groupName, key: `left:${reply["id"]}`,
    detail: [since ? `Signed up ${since.slice(0, 10)}` : null, reply["guests"] ? `party of ${reply["guests"]}` : null].filter(Boolean).join(", ") || null })]);
  void pullMailboxFor(email, nameOf(reply) || null).catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "paper trail: the mailbox could not be read for a deleted guest"));
}
async function closeItemsOf(replyId: string): Promise<void> {
  for (const k of RECORD_ACTIONS) await resolveActionsForSource("lead", `${k}-${replyId}`, "dismissed").catch(() => undefined);
}
async function dropIntake(intakeId: string | null): Promise<void> {
  if (!intakeId) return;
  const { data } = await db().from("group_intakes").select("id, storage_path").eq("id", intakeId).maybeSingle();
  if (!data) return;
  if (data.storage_path) await db().storage.from(DOCS_BUCKET).remove([String(data.storage_path)]).catch(() => undefined);
  await db().from("group_intakes").delete().eq("id", intakeId);
}

/** One person off the group: a lead, a quote or a booking. Refused once there is a signed document or a recorded payment. */
router.post("/groups/:id/interests/:iid/delete", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID_RE.test(groupId) || !UUID_RE.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const { data: reply, error } = await db().from("group_interests").select("id, traveler_id, quote, first_name, last_name, email, guests, created_at").eq("id", iid).eq("group_id", groupId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!reply) return res.status(404).json({ success: false, error: "Reply not found" });
    const { data: kind, error: ke } = await db().from("groups").select("booking_kind").eq("id", groupId).maybeSingle();
    if (ke) throw new Error(ke.message);
    if (isIndividual(kind)) return res.status(409).json({ success: false, error: "This is an individual booking: close it on My Bookings instead. Nothing was deleted." });
    let cabinNote: string | null = null, travelersGone = 0;
    if (reply.traveler_id) {
      const { data: lead, error: le } = await db().from("group_travelers").select("id, cabin_id, created_at").eq("id", reply.traveler_id).maybeSingle();
      if (le) throw new Error(le.message);
      // With a cabin, the party is everyone on it. With NO cabin (every cabin of the type was taken), the lead's companions are the travelers of
      // the group with no cabin that were put on the file in the same moment as the lead: they go too (2026-11-12: two were left behind as orphans).
      const { data: party, error: pe } = lead?.cabin_id
        ? await db().from("group_travelers").select("id, created_at, is_lead").eq("cabin_id", lead.cabin_id)
        : await db().from("group_travelers").select("id, created_at, is_lead").eq("group_id", groupId).is("cabin_id", null);
      if (pe) throw new Error(pe.message);
      const born = Date.parse(String(lead?.created_at ?? ""));
      const ids = ((party ?? []) as Row[])
        .filter((t) => lead?.cabin_id || t["id"] === reply.traveler_id || (t["is_lead"] !== true && Number.isFinite(born) && Math.abs(Date.parse(String(t["created_at"] ?? "")) - born) < 10_000))
        .map((t) => String(t["id"]));
      if (ids.length) {
        const { data: sigs, error: se } = await db().from("group_signatures").select("id").in("traveler_id", ids);
        if (se) throw new Error(se.message);
        if ((sigs ?? []).length) return res.status(409).json({ success: false, error: `${nameOf(reply) || "This person"} has ${(sigs ?? []).length} signed document${(sigs ?? []).length === 1 ? "" : "s"} on file. Signed documents are records and are kept, so this booking cannot be deleted. Close it as declined instead.` });
      }
      if (lead?.cabin_id) {
        const { data: paid, error: ye } = await db().from("group_payments").select("id, paid_at").eq("cabin_id", lead.cabin_id);
        if (ye) throw new Error(ye.message);
        if (((paid ?? []) as Row[]).some((x) => x["paid_at"])) return res.status(409).json({ success: false, error: `A payment is recorded on this booking's cabin. Payments are records and are kept, so this booking cannot be deleted. Close it as declined instead.` });
      }
      for (const id of ids) { const { error: de } = await db().from("group_travelers").delete().eq("id", id); if (de) throw new Error(de.message); travelersGone++; }
      // the cabin goes back to the block: held, with no booking on it; its type and price come back from another held cabin of the same code
      if (lead?.cabin_id) {
        const { data: cabin } = await db().from("group_cabins").select("id, category_code").eq("id", lead.cabin_id).maybeSingle();
        const { data: sibs } = cabin?.category_code ? await db().from("group_cabins").select("id, category, price_total, deposit_amount, status").eq("group_id", groupId).eq("category_code", cabin.category_code) : { data: [] };
        const like = ((sibs ?? []) as Row[]).find((c) => c["id"] !== lead.cabin_id && c["status"] === "held");
        const { error: ce } = await db().from("group_cabins").update({ status: "held", booking_number: null, cabin_num: null, deck: null, ...(like ? { category: like["category"], price_total: like["price_total"], deposit_amount: like["deposit_amount"] } : {}) }).eq("id", lead.cabin_id);
        if (ce) throw new Error(ce.message);
        cabinNote = like ? "The cabin is back in the block as held, with its type and price as the other held cabins of its code." : "The cabin is back in the block as held. No other held cabin of its code was found to copy the price from: check its type and price in Group details, Cabins.";
      }
    }
    await dropIntake(text((reply.quote as Row | null)?.["carrier_intake_id"], 60));
    await closeItemsOf(iid);
    // Mark 2026-11-14 (paper trail): the person leaves the group's lists, their trail stays. Their emails are on it already (the email log's
    // trigger); here go what the mailbox holds for them, and a line saying they were removed. Their calls come off Mark's calendar: a call
    // with someone who is no longer on the group is not an appointment any more.
    const { data: grp } = await db().from("groups").select("name, marketing").eq("id", groupId).maybeSingle();
    const groupName = text((grp?.marketing as Row | null)?.["page_label"], 120) ?? text(grp?.name, 120);
    const callsOff = await cancelCallsOf(reply.quote);
    const { error: de } = await db().from("group_interests").delete().eq("id", iid).eq("group_id", groupId);
    if (de) throw new Error(de.message);
    await leaveOnTrail(reply as Row, groupId, groupName, `Removed from ${groupName ?? "the group"}`);
    return res.json({ success: true, deleted: { name: nameOf(reply) || "Guest", travelers: travelersGone }, cabin: cabinNote, calendar: callsOff });
  } catch (err) {
    return fail(req, res, err, "group person delete failed");
  }
});

/** A whole group, with everything in it. The request must carry the group's name ({ confirm }), and a group with a signed document or a recorded payment is refused. */
router.delete("/groups/:id", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]);
    if (!UUID_RE.test(groupId)) return res.status(404).json({ success: false, error: "Group not found" });
    const { data: group, error } = await db().from("groups").select("id, name").eq("id", groupId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    if (String((req.body as Row | undefined)?.["confirm"] ?? "").trim() !== String(group.name ?? "").trim()) return res.status(400).json({ success: false, error: "Type the group's name exactly to delete it." });
    const { data: sigs, error: se } = await db().from("group_signatures").select("id").eq("group_id", groupId);
    if (se) throw new Error(se.message);
    if ((sigs ?? []).length) return res.status(409).json({ success: false, error: `This group has ${(sigs ?? []).length} signed document${(sigs ?? []).length === 1 ? "" : "s"} on file. Signed documents are records and are kept, so the group cannot be deleted. Set its stage to closed or cancelled instead.` });
    const { data: paid, error: ye } = await db().from("group_payments").select("id, paid_at").eq("group_id", groupId);
    if (ye) throw new Error(ye.message);
    if (((paid ?? []) as Row[]).some((x) => x["paid_at"])) return res.status(409).json({ success: false, error: "This group has a recorded payment. Payments are records and are kept, so the group cannot be deleted. Set its stage to closed or cancelled instead." });
    const { data: replies, error: re } = await db().from("group_interests").select("id, quote, first_name, last_name, email, guests, created_at").eq("group_id", groupId);
    if (re) throw new Error(re.message);
    for (const r of (replies ?? []) as Row[]) await closeItemsOf(String(r["id"]));
    // Mark 2026-11-14 (paper trail): the group's email log goes with the group, the trail does not (it holds its own copy of every email).
    // Each person gets a line saying their group was deleted, and their calls come off the calendar.
    for (const r of (replies ?? []) as Row[]) { await cancelCallsOf(r["quote"]); await leaveOnTrail(r, groupId, text(group.name, 120), `Their group was deleted: ${text(group.name, 120) ?? "group"}`); }
    // the uploaded documents of the group would otherwise stay behind with no group (their rows are not removed with it)
    const { data: intakes, error: ie } = await db().from("group_intakes").select("id").eq("group_id", groupId);
    if (ie) throw new Error(ie.message);
    for (const x of (intakes ?? []) as Row[]) await dropIntake(String(x["id"]));
    const { error: de } = await db().from("groups").delete().eq("id", groupId);
    if (de) throw new Error(de.message);
    return res.json({ success: true, deleted: { name: group.name, people: (replies ?? []).length } });
  } catch (err) {
    return fail(req, res, err, "group delete failed");
  }
});

/**
 * Where every person of the group stands and whose move it is (Mark 2026-11-11: "i need to see all the groups, the top level shows me the status. then
 * be able to branch through it … leads, quotes, and booked … i cannot see currently what the status is and what the next step is after the client says
 * Book it"). One row a reply: its level (lead, quote, booked, closed), its status and next step in words, and "on" (mark, guest, done).
 * The rules are lib/group-pipeline.ts. Mark's alone; a name, never an address, a phone or a link.
 */
router.get("/groups/:id/pipeline", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]);
    if (!UUID_RE.test(groupId)) return res.status(404).json({ success: false, error: "Group not found" });
    const { data: group, error: ge } = await db().from("groups").select("id").eq("id", groupId).maybeSingle();
    if (ge) throw new Error(ge.message);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    const { data, error } = await db().from("group_interests")
      .select("id, first_name, last_name, status, choice, call_when, cabin_type, guests, created_at, quote, quote_requested_at, booking_completed_at, traveler_id")
      .eq("group_id", groupId).order("created_at", { ascending: true });
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Row[];
    // the signatures are read once for the group, and only when somebody's paperwork is out
    const out = rows.filter((r) => r["quote_requested_at"] && r["traveler_id"] && (storedQuote(r["quote"])?.paperwork ?? "booking") !== "booking");
    const sets = out.length ? await loadSignSets(groupId) : null;
    const people = rows.map((r) => {
      const q = r["quote_requested_at"] ? storedQuote(r["quote"]) : null;
      const price = storedPrice(r["quote"]);
      const lead = sets && r["traveler_id"] ? sets.travelers.find((x) => x["id"] === r["traveler_id"]) : null;
      const signedView = lead && q?.paperwork && q.paperwork !== "booking" ? signedFrom(sets!, lead) : null;
      const stage = pipelineStage({
        status: text(r["status"], 20), choice: text(r["choice"], 20), call_when: text(r["call_when"], 40),
        quote_requested_at: text(r["quote_requested_at"], 40), booking_completed_at: text(r["booking_completed_at"], 40),
        price: { sent: price.sent, sent_at: price.sent_at, approved_at: price.approved_at, approved_how: price.approved_how, changes_open: price.changes_open },
        paperwork: r["quote_requested_at"] ? q?.paperwork ?? "booking" : null,
        signed: signedView ? { required: signedView.required, signed: signedView.signed, complete: signedView.complete } : null,
      });
      return {
        id: String(r["id"]), name: nameOf(r) || "Guest", ...stage,
        // what they asked for: the cabin type and party on the quote once the choices are in, the reply's own answer before
        category: q?.category ?? text(r["cabin_type"], 80), party: q?.party ?? (Number.isFinite(Number(r["guests"])) && Number(r["guests"]) > 0 ? Number(r["guests"]) : null),
        replied_at: text(r["created_at"], 40), protection: price.protection?.label ?? null,
        // a booking confirmation exists to open once the choices are in and the lead is on the file
        has_booking: !!(r["quote_requested_at"] && r["traveler_id"]),
      };
    });
    return res.json({ success: true, people });
  } catch (err) {
    return fail(req, res, err, "group pipeline read failed");
  }
});

router.get("/groups/:id/interests/:iid/booking", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID_RE.test(groupId) || !UUID_RE.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const b = await loadBooking(groupId, iid);
    if (!b) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    return res.json(bookingPage(b));
  } catch (err) {
    return fail(req, res, err, "group booking read failed");
  }
});

router.put("/groups/:id/interests/:iid/booking", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID_RE.test(groupId) || !UUID_RE.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const b = await loadBooking(groupId, iid);
    if (!b) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, any>;
    const bad = (error: string) => res.status(400).json({ success: false, error });
    if (body["places"] !== undefined && noCruise(b.file) && String(body["places"]).trim() !== placesOf(b.file).join("; ")) {
      const places = readPlaces(body["places"]);
      if (!places.ok) return bad(places.error);
      const { data: g, error } = await db().from("groups").update({ itinerary: places.stops, updated_at: new Date().toISOString() }).eq("id", groupId).select("*").single();
      if (error) throw new Error(error.message);
      void fillItineraryVisas(g as Row);
    }
    if (body["cabin"] !== undefined) {
      if (!b.cabin) return bad("This guest is not on a cabin in the group file yet.");
      const c = (body["cabin"] && typeof body["cabin"] === "object" ? body["cabin"] : {}) as Record<string, unknown>;
      const patch: Record<string, unknown> = {};
      for (const k of ["cabin_num", "deck", "category", "booking_number"] as const) if (c[k] !== undefined) patch[k] = text(c[k], 60);
      for (const k of ["price_total", "deposit_amount"] as const) if (c[k] !== undefined) { const m = money(c[k]); if (m === undefined) return bad(`${k === "price_total" ? "The cabin total" : "The deposit"} is not an amount.`); patch[k] = m; }
      const num = "cabin_num" in patch ? patch["cabin_num"] : b.cabin["cabin_num"], bk = "booking_number" in patch ? patch["booking_number"] : b.cabin["booking_number"];
      if (text(num) && text(bk)) patch["status"] = "booked";
      if (Object.keys(patch).length) {
        const { error } = await db().from("group_cabins").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", b.cabin["id"]);
        if (error) throw new Error(error.message);
      }
    }
    if (body["trip"] !== undefined) {
      if (!Array.isArray(body["trip"]) || body["trip"].length > 20) return bad("The travel list is not valid.");
      const chosen: TripEntry[] = [];
      const own = isIndividual(b.file), kinds: readonly string[] = own ? PIECE_KINDS : TRIP_KINDS;
      const everyone = b.quote?.party && b.quote.party > 0 ? b.quote.party : 1;
      for (const r of body["trip"] as Array<Record<string, unknown>>) {
        const kind = String(r?.["kind"] ?? "");
        if (!kinds.includes(kind)) return bad(own ? pieceProblem(r)! : "Each travel line must be a flight, hotel, transfer or package.");
        const dir = noCruise(b.file) ? WHOLE_TRIP : r["direction"] === "post" ? "post" : "pre";
        const entry: TripEntry = {
          kind, direction: dir, provider: text(r["provider"]), from_place: text(r["from_place"]), to_place: text(r["to_place"]),
          starts_at: isoOrNull(r["starts_at"]), ends_at: isoOrNull(r["ends_at"]), confirmation: text(r["confirmation"]),
          price: ((m) => (m === undefined ? NaN : m))(money(r["price"] ?? null)),
          label: text(r["label"]) ?? `${dir === "post" ? "After" : "Before"} the cruise: ${kind}`,
        };
        // a package says its air and its hotel in the line itself: the label is written from the fields, so the paperwork prints what was entered
        if (kind === "package") { entry.pkg = packageDetail(r["pkg"]); entry.label = packageLabel(entry); }
        if (own) {
          const id = pieceId(r["id"]);
          entry.id = id && !chosen.some((x) => x.id === id) ? id : randomUUID();
          entry.name = text(r["name"], 120); entry.about = text(r["about"], 600);
          if (SOURCE_RE.test(String(r["source"] ?? ""))) entry.source = String(r["source"]);
          const why = pieceProblem(entry);
          if (why) return bad(why);
          if (kind !== "package") entry.label = pieceTitle(entry, "en");
        }
        // a per-person price is kept as quoted and counted once for everyone on the booking
        if (r["per"] === "person") { entry.per = "person"; entry.unit_price = entry.price; if (typeof entry.price === "number" && Number.isFinite(entry.price)) entry.price = cents(entry.price * everyone); }
        else entry.per = "booking";
        chosen.push(entry);
      }
      if (chosen.some((r) => Number.isNaN(r.price))) return bad("A travel price is not an amount.");
      const fd = (b.lead.form_data && typeof b.lead.form_data === "object" ? b.lead.form_data : {}) as Record<string, any>;
      const { error } = await db().from("group_travelers").update({ form_data: { ...fd, trip: { ...(fd["trip"] ?? {}), chosen } } }).eq("id", b.lead.id);
      if (error) throw new Error(error.message);
      if (own) await tripDatesFollow({ ...(b.file as Row), id: groupId }, chosen);
      if (own) {
        const had = new Set(tripEntries(fd).map((e) => e.source)), fresh = chosen.filter((e) => e.source && !had.has(e.source));
        if (fresh.length) await markQuotesUsed(groupId, fresh.map((e) => ({ source: e.source!, piece: e.id! })));
      }
    }
    if (body["guest_prices"] !== undefined) {
      if (body["guest_prices"] !== null && !Array.isArray(body["guest_prices"])) return bad("The per-guest price list is not valid.");
      const { data: fresh, error: fe } = await db().from("group_travelers").select("form_data").eq("id", b.lead.id).maybeSingle();
      if (fe) throw new Error(fe.message);
      const fd = (fresh?.form_data && typeof fresh.form_data === "object" ? fresh.form_data : {}) as Record<string, any>;
      const { error } = await db().from("group_travelers").update({ form_data: { ...fd, trip: { ...(fd["trip"] ?? {}), guest_prices: guestPriceRows(body["guest_prices"]) } } }).eq("id", b.lead.id);
      if (error) throw new Error(error.message);
    }
    if (body["option_until"] !== undefined) {
      // the hold date typed on the Cruise tab: a real day (yyyy-mm-dd), or empty to go back to the day on the cruise line's quote
      const raw = body["option_until"] === null ? "" : String(body["option_until"]).trim();
      if (raw && (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T12:00:00Z`)))) return bad("The hold date is not a date.");
      const { data: fresh, error: fe } = await db().from("group_travelers").select("form_data").eq("id", b.lead.id).maybeSingle();
      if (fe) throw new Error(fe.message);
      const fd = (fresh?.form_data && typeof fresh.form_data === "object" ? fresh.form_data : {}) as Record<string, any>;
      const { error } = await db().from("group_travelers").update({ form_data: { ...fd, trip: { ...(fd["trip"] ?? {}), option_until: raw || null } } }).eq("id", b.lead.id);
      if (error) throw new Error(error.message);
    }
    if (body["extras"] !== undefined) {
      if (!Array.isArray(body["extras"]) || body["extras"].length > 20) return bad("The cruise extras list is not valid.");
      const extras: CruiseExtra[] = [];
      for (const r of body["extras"] as Array<Record<string, unknown>>) {
        const name = text(r?.["name"], 120), total = money(r?.["total"] ?? null);
        if (!name) return bad("Each cruise extra needs a name.");
        if (total === undefined || total === null) return bad(`The price of ${name} is not an amount.`);
        extras.push({ name, total });
      }
      // read again: the travel lines above may have just been written to the same file
      const { data: fresh, error: fe } = await db().from("group_travelers").select("form_data").eq("id", b.lead.id).maybeSingle();
      if (fe) throw new Error(fe.message);
      const fd = (fresh?.form_data && typeof fresh.form_data === "object" ? fresh.form_data : {}) as Record<string, any>;
      const { error } = await db().from("group_travelers").update({ form_data: { ...fd, trip: { ...(fd["trip"] ?? {}), extras } } }).eq("id", b.lead.id);
      if (error) throw new Error(error.message);
    }
    if (body["protection"] !== undefined) {
      if (!Array.isArray(body["protection"]) || body["protection"].length > 8) return bad("The travel protection list is not valid.");
      const plans: ProtectionPlan[] = [];
      for (const r of body["protection"] as Array<Record<string, unknown>>) {
        const name = text(r?.["name"], 120), per = money(r?.["per_person"] ?? null), tot = money(r?.["total"] ?? null);
        if (!name) return bad("Each travel protection plan needs a name.");
        if (tot !== null && tot !== undefined && tot > 0) { plans.push({ name, per_person: null, total: cents(tot), line: r["line"] === true }); continue; }
        if (tot === undefined || per === undefined || per === null || per <= 0) return bad(`The price of ${name} is not an amount.`);
        plans.push({ name, per_person: cents(per), total: null, line: r["line"] === true });
      }
      const { data: fresh, error: fe } = await db().from("group_travelers").select("form_data").eq("id", b.lead.id).maybeSingle();
      if (fe) throw new Error(fe.message);
      const fd = (fresh?.form_data && typeof fresh.form_data === "object" ? fresh.form_data : {}) as Record<string, any>;
      const { error } = await db().from("group_travelers").update({ form_data: { ...fd, trip: { ...(fd["trip"] ?? {}), protection: plans } } }).eq("id", b.lead.id);
      if (error) throw new Error(error.message);
    }
    if (isIndividual(b.file) && body["cabin"] !== undefined) {
      await settlePayments(groupId);
      if (b.cabin?.["status"] !== "booked" && (await loadBooking(groupId, iid))?.cabin?.["status"] === "booked") await leadFollowsBooking(groupId, "sale");
    }
    let again = await loadBooking(groupId, iid);
    if (again && isIndividual(again.file)) {
      // what the client has not been shown yet, kept with the quote: their page and the booking's step both read it
      const price = storedPrice(again.reply.quote), unsent = unsentOf(price.seen ?? null, piecesOf(again));
      if (price.sent_at && JSON.stringify(unsent) !== JSON.stringify(price.unsent ?? [])) {
        const raw = (again.reply.quote ?? {}) as Row, { error } = await db().from("group_interests").update({ quote: { ...raw, price: { ...(raw["price"] ?? {}), unsent } }, updated_at: new Date().toISOString() }).eq("id", iid);
        if (error) throw new Error(error.message);
        again = await loadBooking(groupId, iid);
      }
    }
    return res.json(bookingPage(again ?? b));
  } catch (err) {
    return fail(req, res, err, "group booking save failed");
  }
});

/** Mark 2026-11-10: "once I complete adding the travel costs (cruise, air, hotel, transfers) the agent goes out to Allianz and enters the information
 *  to get the quotes." Asked by the booking card after a save: the whole trip cost for everyone, the lead's home state, each traveler's age, the first
 *  and last day of the trip, today as the deposit day until one is paid. The agent drives Allianz's agent site in the background; the card polls the
 *  booking for the plans. The same trip is not quoted twice; a trip that changed is. What is missing is named, never guessed. */
function allianzInputFor(b: BookingFile, party: Row[], today: string): TripQuoteInput | { missing: string[] } {
  const v = bookingView(b), missing: string[] = [];
  const csz = text((b.lead.form_data as Record<string, any> | null)?.["city_state_zip"], 120) ?? "";
  const state = (/,\s*([A-Za-z]{2})\s+\d{5}/.exec(csz)?.[1] ?? "").toUpperCase();
  if (!state) missing.push(isIndividual(b.file) ? "the client's home city, state and ZIP (under Travelers, below)" : "the lead guest's home state (their address on the group file)");
  if (v.totals.trip === null || v.totals.trip <= 0) missing.push(noCruise(b.file) ? "a price on each piece of the trip" : "the cruise price (enter the cabin fare and save)");
  const days = [text(b.file?.["sail_date"], 10), text(b.file?.["return_date"], 10), ...v.trip.flatMap((r) => [r.starts_at, r.ends_at]).map((d) => (d ? d.slice(0, 10) : null))].filter((d): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (!text(b.file?.["sail_date"], 10) || !text(b.file?.["return_date"], 10)) missing.push(noCruise(b.file) ? "the dates on the pieces of the trip" : "the sailing dates on the group file");
  const dobs = party.map((t) => text(t["dob"], 10)).filter((d): d is string => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (!dobs.length || dobs.length < party.length) missing.push(isIndividual(b.file) ? "every traveler's birth date (under Travelers, below)" : "every traveler's birth date");
  if (missing.length) return { missing };
  return { state, total_trip_cost: v.totals.trip as number, ages: dobs.map((d) => ageOnDay(d, today)), depart_date: days[0]!, return_date: days[days.length - 1]!, deposit_date: today };
}
router.post("/groups/:id/interests/:iid/protection-quote", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID_RE.test(groupId) || !UUID_RE.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const b = await loadBooking(groupId, iid);
    if (!b) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    const { data: party, error: pe } = b.lead.cabin_id
      ? await db().from("group_travelers").select("id, dob").eq("cabin_id", b.lead.cabin_id)
      : await db().from("group_travelers").select("id, dob").eq("id", b.lead.id);
    if (pe) throw new Error(pe.message);
    const now = new Date(), input = allianzInputFor(b, (party ?? []) as Row[], now.toISOString().slice(0, 10));
    if ("missing" in input) return res.status(409).json({ success: false, error: `Allianz cannot be quoted yet. Still needed: ${input.missing.join("; ")}.`, missing: input.missing });
    const have = allianzRecord(b.lead.form_data), force = (req.body as Row | undefined)?.["again"] === true;
    const same = !!have?.input && JSON.stringify(have.input) === JSON.stringify(input);
    if (!force && same && have.status === "ready") return res.json({ success: true, status: "ready", already: true });
    if (same && have.status === "pending" && now.getTime() - Date.parse(have.requested_at) < 5 * 60_000) return res.json({ success: true, status: "pending", already: true });
    const saveRecord = async (rec: AllianzRecord) => {
      const { data: fresh, error: fe } = await db().from("group_travelers").select("form_data").eq("id", b.lead.id).maybeSingle();
      if (fe) throw new Error(fe.message);
      const fd = (fresh?.form_data && typeof fresh.form_data === "object" ? fresh.form_data : {}) as Record<string, any>;
      const { error } = await db().from("group_travelers").update({ form_data: { ...fd, trip: { ...(fd["trip"] ?? {}), allianz: rec } } }).eq("id", b.lead.id);
      if (error) throw new Error(error.message);
    };
    const base: AllianzRecord = { status: "pending", requested_at: now.toISOString(), quoted_at: null, plans: [], reason: null, input };
    await saveRecord(base);
    // Mark 2026-11-14 ("you need to code this into the process, to use my local to connect to Allianz"): the box does not sign in to Allianz.
    // The request waits here as "pending"; the worker on Mark's Mac takes it (GET /allianz/requests), asks Allianz in the Mac's own browser and
    // sends the answer back (POST /allianz/requests/:id/result). ALLIANZ_RUNS_ON=box keeps the old way (this process asks), for the local preview.
    if (allianzOnMac()) return res.status(202).json({ success: true, status: "pending", on: "mac" });
    res.status(202).json({ success: true, status: "pending" });
    void allianzFetch(input, { chromePath: process.env["CHROME_PATH"], user: process.env["ALLIANZ_AGENT_USER"], password: process.env["ALLIANZ_AGENT_PASSWORD"] })
      .then(async (out) => {
        await saveRecord(out.status === "ready" ? { ...base, status: "ready", quoted_at: new Date().toISOString(), plans: out.plans } : { ...base, status: "unavailable", reason: out.reason });
        if (out.status === "ready") await keepAllianzCoverages(out.plans, input.state);
      })
      .catch((e: unknown) => saveRecord({ ...base, status: "unavailable", reason: e instanceof Error ? e.message.slice(0, 300) : String(e) }).catch(() => undefined));
    return;
  } catch (err) {
    return fail(req, res, err, "group protection quote failed");
  }
});
/** Where Allianz is asked from: Mark's Mac (the default: Allianz lets his own computer in, not the box), or this process when ALLIANZ_RUNS_ON=box. */
const allianzOnMac = (): boolean => process.env["ALLIANZ_RUNS_ON"] !== "box";
// Mark 2026-11-13: every plan's coverages, as Allianz listed them, are kept for the state they were quoted for (reused by any later quote)
async function keepAllianzCoverages(plans: TripPlan[], state: string): Promise<void> {
  for (const p of plans) {
    if (p.benefits?.length) await saveCoverage(db(), { provider: "allianz", cruise_line: null, plan_name: p.name, product_code: null, state, about: p.about ?? null, source_en: ALLIANZ_SOURCE.en, source_es: ALLIANZ_SOURCE.es, source_url: "https://www.agentmaxonline.com", benefits: p.benefits })
      .catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e), plan: p.name }, "group booking: an Allianz plan's coverages could not be kept"));
  }
}
/** The Allianz requests waiting for Mark's Mac: one a lead traveler, with the trip to quote. Mark's token only. */
router.get("/allianz/requests", requireToken, async (req: Request, res: Response) => {
  try {
    const { data, error } = await db().from("group_travelers").select("id, form_data").eq("is_lead", true);
    if (error) throw new Error(error.message);
    const waiting = ((data ?? []) as Row[]).map((t) => ({ id: String(t["id"]), rec: allianzRecord(t["form_data"]) }))
      .filter((x) => x.rec?.status === "pending" && x.rec.input)
      .map((x) => ({ id: x.id, requested_at: x.rec!.requested_at, input: x.rec!.input }));
    return res.json({ success: true, on: allianzOnMac() ? "mac" : "box", requests: allianzOnMac() ? waiting : [] });
  } catch (err) {
    return fail(req, res, err, "allianz requests failed");
  }
});
/** The Mac's answer for one request: the plans Allianz showed, or why it could not be quoted. Kept only while that same request is still waiting. */
router.post("/allianz/requests/:id/result", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"]);
    if (!/^[\w-]{1,64}$/.test(id)) return res.status(404).json({ success: false, error: "Request not found" });
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Row;
    const { data: fresh, error: fe } = await db().from("group_travelers").select("form_data").eq("id", id).maybeSingle();
    if (fe) throw new Error(fe.message);
    const fd = (fresh?.form_data && typeof fresh.form_data === "object" ? fresh.form_data : {}) as Record<string, any>;
    const have = allianzRecord(fd);
    if (!have || have.status !== "pending" || have.requested_at !== body["requested_at"]) return res.status(409).json({ success: false, error: "That request is no longer waiting (it was answered, or asked again)." });
    let rec: AllianzRecord;
    if (body["status"] === "ready") {
      const plans: TripPlan[] = (Array.isArray(body["plans"]) ? body["plans"] : []).filter((p: unknown): p is Row => !!p && typeof p === "object")
        .map((p: Row) => ({ name: text(p["name"], 160) ?? "", total: Number(p["total"]), ...(Array.isArray(p["benefits"]) ? { benefits: planBenefits(p["benefits"]) } : {}), ...(text(p["about"], 4000) ? { about: text(p["about"], 4000)! } : {}) }))
        .filter((p: TripPlan) => p.name && Number.isFinite(p.total) && p.total > 0);
      if (!plans.length) return res.status(400).json({ success: false, error: "No plan with a name and a price came with that answer." });
      rec = { ...have, status: "ready", quoted_at: new Date().toISOString(), plans };
    } else if (body["status"] === "unavailable") {
      rec = { ...have, status: "unavailable", reason: text(body["reason"], 300) ?? "no reason given" };
    } else return res.status(400).json({ success: false, error: "The answer must say ready or unavailable." });
    const { error } = await db().from("group_travelers").update({ form_data: { ...fd, trip: { ...(fd["trip"] ?? {}), allianz: rec } } }).eq("id", id);
    if (error) throw new Error(error.message);
    if (rec.status === "ready" && have.input) await keepAllianzCoverages(rec.plans, have.input.state);
    return res.json({ success: true, status: rec.status, plans: rec.plans.length });
  } catch (err) {
    return fail(req, res, err, "allianz result failed");
  }
});
/** The fetch itself, swappable in tests (no browser, no sign-in there). */
let allianzFetch: typeof fetchAllianzTripQuote = fetchAllianzTripQuote;
export function setAllianzFetchForTests(f: typeof fetchAllianzTripQuote | null): void { allianzFetch = f ?? fetchAllianzTripQuote; }

/** Mark's "Booked" (2026-11-03): the cabin is booked with the cruise line and its number is on the file; the travel is validated. Only then does the
 *  guest's paperwork link go out. Refused until the cabin number is in the group file. Pressed twice, it sends nothing twice. */
router.post("/groups/:id/interests/:iid/booked", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID.test(groupId) || !UUID.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const { data: reply, error } = await db().from("group_interests").select("id, status, traveler_id, quote, quote_requested_at").eq("id", iid).eq("group_id", groupId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!reply || !reply.quote_requested_at || !reply.traveler_id) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    const quote = storedQuote(reply.quote);
    if (quote && quote.paperwork && quote.paperwork !== "booking") return res.json({ success: true, paperwork: quote.paperwork, already: true });
    const { data: lead, error: le } = await db().from("group_travelers").select("id, cabin_id, email, first_name, lang").eq("id", reply.traveler_id).maybeSingle();
    if (le) throw new Error(le.message);
    if (!lead) return res.status(404).json({ success: false, error: "The lead traveler is not on the file." });
    const booking = await loadBooking(groupId, iid);
    const view = booking ? bookingView(booking) : null;
    if (!view || !view.ready) return res.status(409).json({ success: false, error: `Finish the booking confirmation first: ${(view?.missing ?? ["the cabin"]).join("; ")}.`, missing: view?.missing ?? [] });
    // Mark 2026-11-09: the guest approves the price first ("Book It" in the price email, or Mark records a yes he got another way)
    if (!storedPrice(reply.quote).approved_at) return res.status(409).json({ success: false, error: "The guest has not approved the price yet. Email the price to them, or record their yes if they gave it another way." });
    const { data: group, error: ge } = await db().from("groups").select("*").eq("id", groupId).maybeSingle();
    if (ge) throw new Error(ge.message);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    // Mark 2026-11-14 ("I never was offered a way to sign the documents where the advisor signs. this should be done before they are sent
    // to the client"): sending IS the advisor's signing. The name is typed in the send box and kept on the lead's file with the time, and
    // every form the client is shown, and every signed copy, carries it on the agent's signature lines.
    const typedName = typeof req.body?.advisor_name === "string" ? req.body.advisor_name.replace(/\s+/g, " ").trim() : "";
    if (typedName.toLowerCase() !== BUSINESS.agentName.toLowerCase()) {
      return res.status(400).json({ success: false, code: "advisor-sign", error: `The documents carry your signature as the advisor, so type your full name, ${BUSINESS.agentName}, to sign them before they go to the guest.` });
    }
    const { data: fdRow, error: fe } = await db().from("group_travelers").select("form_data").eq("id", lead.id).maybeSingle();
    if (fe) throw new Error(fe.message);
    const fd = fdRow?.form_data && typeof fdRow.form_data === "object" ? fdRow.form_data : {};
    const { error: ae } = await db().from("group_travelers").update({ form_data: { ...fd, advisor: { name: BUSINESS.agentName, signed_at: new Date().toISOString() } } }).eq("id", lead.id);
    if (ae) throw new Error(ae.message);
    let paperwork: Quote["paperwork"];
    try { paperwork = await sendPaperwork(group, lead); }
    catch (e) { logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group details: the paperwork link could not be sent after Booked"); paperwork = "failed"; }
    await db().from("group_interests").update({ quote: { ...(quote ?? {}), paperwork }, status: "booked", updated_at: new Date().toISOString() }).eq("id", iid);
    await resolveActionsForSource("lead", `group-quote-${iid}`, "done");
    await resolveActionsForSource("lead", `group-price-ok-${iid}`, "done");
    return res.json({ success: true, paperwork });
  } catch (err) {
    return fail(req, res, err, "group booked failed");
  }
});

let cornerstoneLogo: Buffer | null | undefined;
function quoteLogo(): Buffer | null {
  if (cornerstoneLogo === undefined) {
    try { cornerstoneLogo = readFileSync(path.join(resolvePublicDir(), BUSINESS.logoPath)); } catch { cornerstoneLogo = null; }
  }
  return cornerstoneLogo;
}
/** The guest's quote as a PDF (Mark 2026-11-12): the same document the email and the quote page print. null when there is no price to print yet. */
async function quotePdf(b: BookingFile, group: Row): Promise<{ bytes: Buffer; filename: string } | { error: string }> {
  const lang: Lang = b.lead.lang === "es" ? "es" : "en";
  const doc = quoteDoc(b, lang);
  const unready = noPriceYet(b, doc, "print");
  if (unready) return { error: unready };
  if (unpricedTravel(b).length) return { error: unpricedError(unpricedTravel(b), isIndividual(b.file)) };
  const facts = detailsFacts({ group, cabins: [] }, lang);
  const answer = pricePath(String(b.reply.id), lang);
  const who = [b.lead.first_name, b.lead.last_name].filter(Boolean).join(" ") || nameOf(b.reply) || "Guest";
  const bytes = await renderQuotePdf({
    lang, doc, guestName: who, groupLabel: facts.label,
    dateText: new Date().toLocaleDateString(lang === "es" ? "es-US" : "en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" }),
    agentName: BUSINESS.agentName, businessName: BUSINESS.legalName, phone: BUSINESS.phone, email: BUSINESS.email, sellerOfTravel: SELLER_OF_TRAVEL,
    answerUrl: answer ? `${publicSite()}${answer}` : null, logo: quoteLogo(), sheet: sheetOf(b, lang),
    // the travel protection the guest chose on the page, when they have: the PDF then prints that one and the trip total with it
    picked: ((key) => {
      if (!key || !doc.protection) return null;
      const plan = doc.protection.plans.find((p) => p.key === key);
      return plan ? { name: plan.name, price: plan.price, withTotal: plan.withTotal } : key === "own" ? { name: doc.protection.own, price: "", withTotal: null } : key === "none" ? { name: doc.protection.none, price: "", withTotal: null } : null;
    })(storedPrice(b.reply.quote).protection?.key),
  });
  return { bytes, filename: `${lang === "es" ? "cotizacion" : "quote"}-${who.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "guest"}.pdf` };
}
/**
 * The insurance video the guest may choose to watch before they pick (Mark 2026-11-12: "Watch this insurance video (the video in the group library)").
 * It is Mark's own booking video, "Travel Insurance Pros and Cons", in English and Spanish, kept on OUR server for booking and never on YouTube
 * (Mark 2026-11-01: "the insurance video is not posted to youtube, it only resides on the servers for use in booking activities"; 2026-11-13: "that
 * is why the video resides in the db so you do not call youtube"). GROUP_INSURANCE_VIDEO_URL may point somewhere else of ours; nothing here ever
 * answers with a YouTube address.
 */
const BOOKING_VIDEO = { en: "/media/booking/booking-01-travel-insurance-pros-and-cons.mp4", es: "/media/booking/booking-01-travel-insurance-pros-and-cons-es.mp4" } as const;
function insuranceVideo(lang: Lang): string | null {
  const set = (process.env["GROUP_INSURANCE_VIDEO_URL"] ?? "").trim();
  if (/^https:\/\//.test(set) && !/youtu\.?be|youtube/i.test(set)) return set;
  return `${BUSINESS.site.replace(/\/$/, "").replace("://", "://www.")}${BOOKING_VIDEO[lang]}`;
}
const pdfPath = (iid: string): string | null => {
  const linkKey = hubKey();
  return linkKey ? `/api/price-confirm/${iid}/${deriveCallKey(priceKey(iid), linkKey)}/quote.pdf` : null;
};
const sendPdf = (res: Response, f: { bytes: Buffer; filename: string }) => {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${f.filename}"`);
  res.setHeader("Cache-Control", "no-store");
  return res.send(f.bytes);
};

/** The quote PDF for Mark, to read or to hand over himself (Mark 2026-11-12). Nothing is sent and nothing is recorded. */
router.get("/groups/:id/interests/:iid/quote-pdf", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID_RE.test(groupId) || !UUID_RE.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const b = await loadBooking(groupId, iid);
    if (!b) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    const { data: group, error: ge } = await db().from("groups").select("*").eq("id", groupId).maybeSingle();
    if (ge) throw new Error(ge.message);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    const f = await quotePdf(b, group);
    if ("error" in f) return res.status(409).json({ success: false, error: f.error });
    return sendPdf(res, f);
  } catch (err) {
    return fail(req, res, err, "group quote pdf failed");
  }
});

/** The price email exactly as it would go out now, for Mark to read before he sends it: nothing is sent and nothing is recorded. */
router.get("/groups/:id/interests/:iid/price-preview", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID_RE.test(groupId) || !UUID_RE.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const b = await loadBooking(groupId, iid);
    if (!b) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    const lang: Lang = b.lead.lang === "es" ? "es" : "en";
    const doc = quoteDoc(b, lang);
    const unready = noPriceYet(b, doc, "show");
    if (unready) return res.status(409).json({ success: false, error: unready });
    if (unpricedTravel(b).length) return res.status(409).json({ success: false, error: unpricedError(unpricedTravel(b), isIndividual(b.file)) });
    const old = protectionStale(b);
    if (old) return res.status(409).json({ success: false, error: old });
    const { data: group, error: ge } = await db().from("groups").select("*").eq("id", groupId).maybeSingle();
    if (ge) throw new Error(ge.message);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    const facts = detailsFacts({ group, cabins: [] }, lang);
    const mail = priceEmail({ individual: isIndividual(group), proposal: !!doc.proposal, noCruise: noCruise(group), news: nextNews(b), firstName: firstWord(b.lead.first_name), groupLabel: facts.label, hostNames: facts.hostNames, lang, publicSite: publicSite(), pageUrl: "#" });
    return res.json({ success: true, subject: mail.subject, html: mail.html, to: (b.lead.email ?? b.reply.email ?? "").trim() });
  } catch (err) {
    return fail(req, res, err, "group price preview failed");
  }
});

/** Mark emails the price to the guest (Mark 2026-11-09). Refused once the paperwork is out, and until the cabin fare is entered. Sent again after a
 *  change, it is a new price: the earlier approval is cleared and the open change request is closed. */
router.post("/groups/:id/interests/:iid/price-email", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID_RE.test(groupId) || !UUID_RE.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const b = await loadBooking(groupId, iid);
    if (!b) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    if (b.quote?.paperwork && b.quote.paperwork !== "booking") return res.status(409).json({ success: false, error: "The paperwork is already out to this guest." });
    const lang: Lang = b.lead.lang === "es" ? "es" : "en";
    const doc = quoteDoc(b, lang);
    const unready = noPriceYet(b, doc, "send");
    if (unready) return res.status(409).json({ success: false, error: unready });
    if (unpricedTravel(b).length) return res.status(409).json({ success: false, error: unpricedError(unpricedTravel(b), isIndividual(b.file)) });
    const old = protectionStale(b);
    if (old) return res.status(409).json({ success: false, error: old });
    const book = pricePath(iid, lang, "book"), changes = pricePath(iid, lang, "changes");
    if (!book || !changes) return res.status(409).json({ success: false, error: "The link key is not set on this box (GROUP_PII_KEY), so there is no link to send." });
    const { data: group, error: ge } = await db().from("groups").select("*").eq("id", groupId).maybeSingle();
    if (ge) throw new Error(ge.message);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    const to = (b.lead.email ?? b.reply.email ?? "").trim();
    const facts = detailsFacts({ group, cabins: [] }, lang);
    let sent: "sent" | "held" | "no-email" | "failed";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) sent = "no-email";
    else if (!mailAllowed(to, process.env["GROUP_FORMS_MAIL_ALLOW"])) { // the dev box emails only its test addresses
      await db().from("group_messages").insert({ group_id: groupId, traveler_id: b.lead.id, audience: "client", template: "price-confirmation", to_email: to, subject: null, status: "skipped", error: "held: this box only emails its test addresses" });
      sent = "held";
    } else {
      const mail = priceEmail({ individual: isIndividual(group), proposal: !!doc.proposal, noCruise: noCruise(group), news: nextNews(b), firstName: firstWord(b.lead.first_name), groupLabel: facts.label, hostNames: facts.hostNames, lang, publicSite: publicSite(), pageUrl: `${publicSite()}${pricePath(iid, lang)}` });
      const ok = await sendMail({ to, subject: mail.subject, html: mail.html, text: mail.text, fromName: BUSINESS.agentName, replyTo: BUSINESS.email });
      const at = new Date().toISOString();
      await db().from("group_messages").insert({ group_id: groupId, traveler_id: b.lead.id, audience: "client", template: "price-confirmation", to_email: to, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? at : null, error: ok ? null : "mail sender refused or was unreachable" });
      sent = ok ? "sent" : "failed";
    }
    const before = storedPrice(b.reply.quote);
    const price: PriceState = { ...before, sent, sent_at: new Date().toISOString(), approved_at: null, approved_how: null, changes_open: false, protection: null };
    // what they are now shown is the new starting point; a send that did not go out showed them nothing, so it changes nothing here
    if (isIndividual(group) && (sent === "sent" || sent === "held")) { price.seen = piecesOf(b); price.news = nextNews(b) ?? { updated: [], removed: [] }; price.unsent = []; }
    const { error } = await db().from("group_interests").update({ quote: { ...((b.reply.quote ?? {}) as Row), price }, updated_at: new Date().toISOString() }).eq("id", iid);
    if (error) throw new Error(error.message);
    await resolveActionsForSource("lead", `group-price-change-${iid}`, "done");
    await resolveActionsForSource("lead", `group-price-ok-${iid}`, "done");
    return res.json({ success: true, price });
  } catch (err) {
    return fail(req, res, err, "group price email failed");
  }
});

/** Mark records a yes the guest gave another way (a call, a text): the price counts as approved and the paperwork can go. */
router.post("/groups/:id/interests/:iid/price-approved", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID_RE.test(groupId) || !UUID_RE.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const b = await loadBooking(groupId, iid);
    if (!b) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    const before = storedPrice(b.reply.quote);
    if (before.approved_at) return res.json({ success: true, price: before, already: true });
    const price: PriceState = { ...before, approved_at: new Date().toISOString(), approved_how: "mark", changes_open: false, ...(isIndividual(b.file) ? { seen: piecesOf(b), unsent: [] } : {}) };
    const { error } = await db().from("group_interests").update({ quote: { ...((b.reply.quote ?? {}) as Row), price }, updated_at: new Date().toISOString() }).eq("id", iid);
    if (error) throw new Error(error.message);
    await resolveActionsForSource("lead", `group-price-change-${iid}`, "done");
    return res.json({ success: true, price });
  } catch (err) {
    return fail(req, res, err, "group price approved failed");
  }
});

// The guest's own price page (public/price.html): the address carries the reply's id and a key derived from it, like the FlexPay scheduler's.
async function loadPrice(iid: unknown, key: unknown): Promise<{ b: BookingFile; group: Row; lang: Lang; price: PriceState } | null> {
  if (typeof iid !== "string" || !UUID_RE.test(iid) || !callKeyMatches(priceKey(iid), key, hubKey())) return null;
  const { data: reply, error } = await db().from("group_interests").select("id, group_id, status").eq("id", iid).maybeSingle();
  if (error) throw new Error(error.message);
  if (!reply || reply.status === "spam") return null;
  const b = await loadBooking(String(reply.group_id), iid);
  if (!b) return null;
  const price = storedPrice(b.reply.quote);
  if (!price.sent_at) return null;   // nothing has been sent to approve
  const { data: group, error: ge } = await db().from("groups").select("*").eq("id", reply.group_id).maybeSingle();
  if (ge) throw new Error(ge.message);
  if (!group) return null;
  return { b, group, lang: b.lead.lang === "es" ? "es" : "en", price };
}
const priceState = (b: BookingFile, p: PriceState): "approved" | "changes" | "open" | "paperwork" | "updating" =>
  b.quote?.paperwork && b.quote.paperwork !== "booking" ? "paperwork"
    // an individual client's proposal that is not the one they were shown: no Book It until Mark emails it. Once the cruise is booked on their yes, the yes stands.
    : isIndividual(b.file) && !p.changes_open && !(p.approved_at && b.cabin?.["status"] === "booked") && unsentOf(p.seen ?? null, piecesOf(b)).length ? "updating" : p.approved_at ? "approved" : p.changes_open ? "changes" : "open";

router.get("/price-confirm/:iid/:key", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const loaded = await loadPrice(req.params["iid"], req.params["key"]);
    if (!loaded) {
      if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY);
      return notFound(res);
    }
    const { b, group, lang, price } = loaded;
    const facts = detailsFacts({ group, cabins: [] }, lang);
    return res.json({ success: true, firstName: firstWord(b.lead.first_name), label: facts.label, lang, doc: quoteDoc(b, lang), state: priceState(b, price), protection: price.protection?.key ?? null, sheet: sheetOf(b, lang), businessPhone: BUSINESS.phone, pdf: pdfPath(String(req.params["iid"])), video: insuranceVideo(lang), individual: isIndividual(group), ...(isIndividual(group) ? { pieces: piecesOf(b).map((x) => ({ id: x.id, title: x.title })), news: price.news ?? null } : {}) });
  } catch (err) {
    return fail(req, res, err, "price confirm read failed");
  }
});

/** The guest's own quote as a PDF, behind the same private link as the quote page (Mark 2026-11-12: "we need to build it into a PDF for download"). */
router.get("/price-confirm/:iid/:key/quote.pdf", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const loaded = await loadPrice(req.params["iid"], req.params["key"]);
    if (!loaded) {
      if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY);
      return notFound(res);
    }
    const f = await quotePdf(loaded.b, loaded.group);
    if ("error" in f) return notFound(res);
    return sendPdf(res, f);
  } catch (err) {
    return fail(req, res, err, "price confirm pdf failed");
  }
});

/** { action: "book" } the guest's "Book It": Mark gets one item to book it and send the paperwork. { action: "changes", text } "I need changes": what
 *  they want changed, in their own words, on Mark's list. Neither books, charges or signs anything. */
router.post("/price-confirm/:iid/:key", async (req: Request, res: Response) => {
  try {
    if (guardPost(req, res)) return;
    const loaded = await loadPrice(req.params["iid"], req.params["key"]);
    if (!loaded) {
      if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY);
      return notFound(res);
    }
    const { b, group, lang, price } = loaded;
    const iid = String(b.reply.id), body = (req.body ?? {}) as Row, action = body["action"];
    const state = priceState(b, price);
    const who = nameOf(b.reply) || "Guest";
    const label = detailsFacts({ group, cabins: [] }, "en").label;
    const save = async (next: PriceState) => {
      const { error } = await db().from("group_interests").update({ quote: { ...((b.reply.quote ?? {}) as Row), price: next }, updated_at: new Date().toISOString() }).eq("id", iid);
      if (error) throw new Error(error.message);
    };
    // Mark 2026-11-12: the guest chooses the travel protection on the page (a pop-up with the video and the plans) BEFORE Book It: the choice is kept
    // so that the quote on the page and the PDF show it. It approves nothing and tells Mark nothing yet.
    if (action === "protect") {
      if (state !== "open") return res.json({ success: true, state, already: true });
      const key = typeof body["protection"] === "string" ? body["protection"] : "";
      const plan = quoteDoc(b, "en").protection?.plans.find((p) => p.key === key);
      if (!quoteDoc(b, "en").protection || (!plan && key !== "own" && key !== "none")) return res.status(400).json({ success: false, field: "protection", error: lang === "es" ? "Elija una de las opciones, por favor." : "Pick one of the choices, please." });
      await save({ ...price, protection: { key, label: plan ? `${plan.name}, ${plan.price}` : key === "own" ? "their own policy" : "no insurance" } });
      return res.json({ success: true, state: "open", protection: key });
    }
    if (action === "book") {
      if (state === "approved" || state === "paperwork") return res.json({ success: true, state, already: true });
      if (state === "updating") return res.json({ success: true, state });   // Mark is changing it: the page says so, and nothing is approved
      // Mark 2026-11-10: when the quote offers travel protection, the guest picks one (a plan, their own policy, or none) with their "Book It"
      const offer = quoteDoc(b, "en").protection, stored = protectionPlans(b.lead.form_data);
      let picked: PriceState["protection"] = null, protectNote = "";
      if (offer) {
        // the choice made in the pop-up is on file; a choice sent with Book It itself still counts
        const key = typeof body["protection"] === "string" && body["protection"] ? body["protection"] : price.protection?.key ?? "";
        const plan = offer.plans.find((p) => p.key === key);
        if (!plan && key !== "own" && key !== "none") return res.status(400).json({ success: false, field: "protection", error: lang === "es" ? "Elija primero su protección de viaje." : "Choose your travel protection first." });
        picked = { key, label: plan ? `${plan.name}, ${plan.price}` : key === "own" ? "their own policy" : "no insurance" };
        const typed = /^p\d+$/.test(key) ? stored[Number(key.slice(1))] : undefined;
        const inPrice = offer.plans.some((p) => p.key === "included");
        protectNote = ` Travel protection: ${picked.label}.`
          + (inPrice && key !== "included" ? " The cruise line's quote has its protection plan in the price and they did not pick it: re-quote without it." : "")
          + (typed?.line ? " Add the cruise line's protection plan when you book." : "");
        // the pick goes on the file of everyone on the cabin, in the paperwork's own words, so the insurance step opens with it chosen
        const choice = key === "own" ? "own" : key === "none" ? "decline" : key === "included" || typed?.line ? "line" : "quote";
        const planText = choice === "quote" && typed ? (typed.total !== null ? `${typed.name}: ${plan?.price ?? usd(typed.total)}` : planLabel({ name: typed.name, price_per_person: typed.per_person })) : choice === "line" ? text(group["line_protection"], 300) : null;
        const { data: party, error: pe } = b.lead.cabin_id
          ? await db().from("group_travelers").select("id, form_data").eq("cabin_id", b.lead.cabin_id)
          : await db().from("group_travelers").select("id, form_data").eq("id", b.lead.id);
        if (pe) throw new Error(pe.message);
        for (const t of (party ?? []) as Row[]) {
          const fd = (t["form_data"] && typeof t["form_data"] === "object" ? t["form_data"] : {}) as Record<string, any>;
          const { error: ue } = await db().from("group_travelers").update({ form_data: { ...fd, insurance: { ...(fd["insurance"] ?? {}), choice, plan: planText, chosen_at: new Date().toISOString(),
            // Mark 2026-11-13: "the only place the insurance option is is in the quote email. if they have made their choice then it is done and only
            // the decision is needed in the paperwork and part of the final quote in the paperwork." The paperwork reads these: it does not ask again.
            from_quote: true, name: plan?.name ?? (key === "own" ? "My own policy" : key === "none" ? "No travel insurance" : null),
            amount: typed ? cents(typed.total ?? (typed.per_person ?? 0) * Math.max(1, ((party ?? []) as Row[]).length)) : null } } }).eq("id", t["id"]);
          if (ue) throw new Error(ue.message);
        }
      }
      const now = new Date().toISOString();
      await save({ ...price, approved_at: now, approved_how: "guest", changes_open: false, protection: picked });
      res.json({ success: true, state: "approved" });
      // Mark 2026-11-11: the guest hears back at once: "I have your decision", the paperwork arrives within 24 hours. A box that only emails its test
      // addresses holds it and says so on the file; a send that fails is on the file too. Neither undoes the guest's Book It.
      void (async () => {
        const to = (b.lead.email ?? b.reply.email ?? "").trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return;
        const row = { group_id: String(group.id), traveler_id: b.lead.id, audience: "client", template: "booking-decision", to_email: to };
        if (!mailAllowed(to, process.env["GROUP_FORMS_MAIL_ALLOW"])) { await db().from("group_messages").insert({ ...row, subject: null, status: "skipped", error: "held: this box only emails its test addresses" }); return; }
        const shown = picked ? quoteDoc(b, lang).protection : null;
        const pickText = !picked || !shown ? null : picked.key === "own" ? shown.own : picked.key === "none" ? shown.none : ((p) => (p ? `${p.name}, ${p.price}` : null))(shown.plans.find((p) => p.key === picked!.key));
        const facts = detailsFacts({ group, cabins: [] }, lang);
        const mail = decisionEmail({ firstName: firstWord(b.lead.first_name), groupLabel: facts.label, hostNames: facts.hostNames, lang, publicSite: publicSite(), protection: pickText, noCruise: noCruise(group) });
        const ok = await sendMail({ to, subject: mail.subject, html: mail.html, text: mail.text, fromName: BUSINESS.agentName, replyTo: BUSINESS.email });
        await db().from("group_messages").insert({ ...row, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? new Date().toISOString() : null, error: ok ? null : "mail sender refused or was unreachable" });
      })().catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group details: the Book It confirmation email could not be sent"));
      void createAction({
        type: "lead", source_ref: `group-price-ok-${iid}`, title: `Price approved: book it · ${who}`, priority: "lead",
        body: `${label} · ${who} tapped "Book It" on the price you sent.${protectNote} Do this: ${noCruise(group) ? "open the booking, press Sale, book each piece and type its confirmation number on it" : "book it with the cruise line and the vendors, enter the confirmation numbers on the booking confirmation"}, then send the paperwork.`,
        buttons: [bookingButton(group, iid)],
      }).then(async (made) => { if (made.created) await resolveActionsForSource("lead", `group-price-change-${iid}`, "done"); })
        .catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group details: the price approval could not be put on the list"));
      return;
    }
    if (action === "changes") {
      if (state === "paperwork") return res.status(409).json({ success: false, error: lang === "es" ? `Sus documentos ya salieron. Para cambiar algo, llame o escriba a Mark al ${BUSINESS.phone}.` : `Your paperwork is already out. To change anything, call or text Mark at ${BUSINESS.phone}.` });
      const own = isIndividual(group) ? readChanges(body, piecesOf(b), lang) : null;
      if (own && !own.ok) return res.status(400).json({ success: false, error: own.error });
      const said = own?.ok ? own.text : text(body["text"], 2000), items = own?.ok ? own.items : [];
      if (!said || said.length < 3) return res.status(400).json({ success: false, error: lang === "es" ? "Díganos qué desea cambiar." : "Please tell us what you would like changed." });
      const now = new Date().toISOString();
      await save({ ...price, approved_at: null, approved_how: null, changes: [...price.changes, { at: now, text: said, ...(own?.ok && items.length ? { items, rest: own.rest } : {}) }].slice(-10), changes_open: true });
      res.json({ success: true, state: "changes" });
      await resolveActionsForSource("lead", `group-price-change-${iid}`, "done");   // a second request replaces the first on Mark's list
      void createAction({
        type: "lead", source_ref: `group-price-change-${iid}`, title: `Changes asked on the price · ${who}`, priority: "lead",
        body: isIndividual(group) ? `${label} · ${who} tapped "I need changes" and wrote:\n${said}\nDo this: open the booking, update each piece they named, then email the proposal again.`
          : `${label} · ${who} tapped "I need changes" and wrote: "${said}". Do this: re-quote, update the booking confirmation, then email the price again.`,
        buttons: [bookingButton(group, iid)],
      }).catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group details: the change request could not be put on the list"));
      return;
    }
    return res.status(400).json({ success: false, error: "Unknown action." });
  } catch (err) {
    return fail(req, res, err, "price confirm write failed");
  }
});

/** Mark 2026-11-05: "the client confirms and it comes back to me. I upload to my system in a secured DB to hold the personal information. I then confirm
 *  the booking with the cruise line and any other vendors agreed to." The signed copies are stored by the signing itself (private bucket; passport data
 *  encrypted). This is his "confirmed with the cruise line and the vendors": refused until the paperwork is out and every document this party owes is
 *  signed. Pressed twice, the first moment stays. */
router.post("/groups/:id/interests/:iid/complete", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID_RE.test(groupId) || !UUID_RE.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const b = await loadBooking(groupId, iid);
    if (!b) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    if (b.reply.booking_completed_at) return res.json({ success: true, completedAt: b.reply.booking_completed_at, already: true });
    if (!b.signed) return res.status(409).json({ success: false, error: "The paperwork has not gone to this guest yet." });
    if (!b.signed.complete) return res.status(409).json({ success: false, error: `Not every document is signed yet: ${b.signed.signed} of ${b.signed.required} are back.` });
    const now = new Date().toISOString();
    const { error } = await db().from("group_interests").update({ booking_completed_at: now, updated_at: now }).eq("id", iid).is("booking_completed_at", null);
    if (error) throw new Error(error.message);
    return res.json({ success: true, completedAt: now });
  } catch (err) {
    return fail(req, res, err, "group booking complete failed");
  }
});

// Mark 2026-11-09: there is no "FlexPay appointment link" email. The scheduler pops up on the quote page the moment the guest says yes to FlexPay, so
// the appointment is already made there; the one email is the confirmation of the time they picked.

// ── FlexPay: the guest picks the time of the video call (Mark 2026-11-05) ─────────────────────────────────────────
// "it should bring up a scheduler for a video conference. M-S 10-8 and doesn't conflict with any meetings on my schedule already". The page is ours
// (public/flexpay-call.html); its address carries the reply's id and a key derived from it. Mark 2026-11-08: the quote page opens it in a pop-up the
// moment the guest says yes to FlexPay (Mark schedules nothing); Mark's "send the FlexPay link" email carries the same address for a guest who closed it.
// One appointment per guest: once a time is picked, a change goes through Mark (he moves it on his calendar).

interface StoredCall { start: string; minutes: number; meet_link: string | null; event_id: string | null; booked_at: string | null }
/** The two meetings a guest books on our scheduler (Mark 2026-11-09): the FlexPay application (a video call) and the trip planning call (a phone call). */
type CallKind = "flexpay" | "plan";
const callKindOf = (v: unknown): CallKind => (v === "plan" ? "plan" : "flexpay");
const CALL_FIELD: Record<CallKind, string> = { flexpay: "flexpay_call", plan: "plan_call" };
function storedCall(quote: unknown, kind: CallKind = "flexpay"): StoredCall | null {
  const c = (quote as Row | null)?.[CALL_FIELD[kind]] as Row | undefined;
  if (!c || typeof c["start"] !== "string" || !Number.isFinite(Date.parse(c["start"]))) return null;
  return {
    start: new Date(c["start"]).toISOString(), minutes: Number(c["minutes"]) || CALL.minutes,
    meet_link: typeof c["meet_link"] === "string" ? c["meet_link"] : null, event_id: typeof c["event_id"] === "string" ? c["event_id"] : null,
    booked_at: typeof c["booked_at"] === "string" ? c["booked_at"] : null,
  };
}
const callView = (c: StoredCall | null, lang: Lang) => (c ? { start: c.start, minutes: c.minutes, whenText: callWhenText(c.start, lang), meetLink: c.meet_link } : null);

/** The way into the scheduler for a reply whose names are in (Mark 2026-11-08: the quote page opens it in a pop-up on a FlexPay yes); null before that, and on a box with no link key. */
/** The way into the scheduler for a planning call: open from the moment the guest has saved their spot (no names needed first). */
function planCallPath(reply: Row, lang: Lang): string | null {
  const linkKey = hubKey();
  return linkKey ? `${lang === "es" ? "/es" : ""}/flexpay-call.html?r=${reply.id}&k=${deriveCallKey(reply.id, linkKey)}&kind=plan` : null;
}
function flexpayCallPath(reply: Row, lang: Lang): string | null {
  const linkKey = hubKey();
  if (!reply.hold_requested_at || !linkKey) return null;
  return `${lang === "es" ? "/es" : ""}/flexpay-call.html?r=${reply.id}&k=${deriveCallKey(reply.id, linkKey)}`;
}

/** The reply an appointment link opens: null for a wrong key, an unknown reply, and a reply whose names are not in yet (the quote step, where the pop-up lives, is not open).
 *  Mark 2026-11-08: the pop-up opens the moment the guest says yes to FlexPay, so neither a stored yes nor Mark's email is waited for. */
async function loadCall(iid: unknown, key: unknown, kind: CallKind = "flexpay"): Promise<{ reply: Row; group: Row; lang: Lang; call: StoredCall | null } | null> {
  if (typeof iid !== "string" || !UUID_RE.test(iid) || !callKeyMatches(iid, key, hubKey())) return null;
  const { data: reply, error } = await db().from("group_interests").select("*").eq("id", iid).maybeSingle();
  if (error) throw new Error(error.message);
  const quote = (reply?.quote ?? null) as Row | null;
  // the FlexPay call belongs to the quote step (names in); a planning call can be booked from the choice page, before any names
  if (!reply || reply.status === "spam" || (kind === "flexpay" && !reply.hold_requested_at)) return null;
  const { data: group, error: ge } = await db().from("groups").select("*").eq("id", reply.group_id).maybeSingle();
  if (ge) throw new Error(ge.message);
  if (!group) return null;
  return { reply, group, lang: reply.lang === "es" ? "es" : "en", call: storedCall(quote, kind) };
}

const calendarQuiet = (lang: Lang) => ({
  success: false,
  error: lang === "es" ? `El calendario no responde en este momento. Intente de nuevo en unos minutos, o llame o escriba a Mark al ${BUSINESS.phone}.` : `The calendar is not answering right now. Please try again in a few minutes, or call or text Mark at ${BUSINESS.phone}.`,
});

/** The trip planning call (Mark 2026-11-09: "if they want a phone meeting to plan, they should be able to schedule the meeting through a pop up like
 *  flexpay… we need to identify the type of meeting in my schedule so i know what im talking about"). A PHONE call: the calendar entry's title says
 *  "Trip planning call (phone)", the number to ring is in it, Mark gets one item, the guest one email confirming the time. */
async function bookPlanCall(req: Request, res: Response, o: { reply: Row; group: Row; lang: Lang; iso: string; now: Date; label: string; hostNames: string }) {
  const { reply, group, lang, iso, now } = o;
  const typed = text((req.body as Row | undefined)?.["phone"], 40);
  const phone = text(reply.phone, 40) ?? (typed && typed.replace(/\D/g, "").length >= 10 ? typed : null);
  if (!phone) return res.status(400).json({ success: false, field: "phone", error: lang === "es" ? "Escriba el número de teléfono al que Mark debe llamar." : "Please enter the phone number Mark should call." });
  const who = nameOf(reply) || "guest";
  const booked = await opsBook({
    start: iso, minutes: CALL.minutes, title: `Trip planning call (phone): ${who} (${o.label})`,
    description: ["PHONE call to plan the trip: ring the guest. Picked by the guest on the site.", `Guest: ${who}`, `Ring: ${phone}`, `Email: ${reply.email || "none given"}`, `Party of: ${reply.guests ?? "not said"}`, `Group: ${group.name ?? o.label}`, lang === "es" ? "Language: Spanish" : "Language: English"].join("\n"),
    requestId: `plan-${reply.id}-${Math.floor(Date.parse(iso) / 60_000)}`,
  });
  if (!booked.ok && booked.reason === "taken") {
    const window = ruleWindow(now), busy = await opsBusy(window.start, window.end);
    return res.status(409).json({ success: false, field: "start", days: busy ? freeSlots(now, busy) : [], error: lang === "es" ? "Esa hora se acaba de ocupar. Estas son las que siguen libres." : "That time was just taken. These are the ones still open." });
  }
  if (!booked.ok) return res.status(503).json(calendarQuiet(lang));
  const saved: StoredCall = { start: iso, minutes: CALL.minutes, meet_link: null, event_id: booked.eventId, booked_at: now.toISOString() };
  const { error } = await db().from("group_interests").update({
    quote: { ...((reply.quote ?? {}) as Row), plan_call: saved }, ...(text(reply.phone, 40) ? {} : { phone }), ...(reply.choice ? {} : { choice: "call", choice_at: now.toISOString() }), updated_at: now.toISOString(),
  }).eq("id", reply.id);
  if (error) throw new Error(error.message);
  const whenEn = callWhenText(iso, "en");
  void createAction({
    type: "lead", source_ref: `group-call-${reply.id}`, title: `Planning call booked · ${who} · ${whenEn}`, priority: "lead",
    body: `${o.label} · ${who} picked a time for a PHONE planning call: ${whenEn}. Ring ${phone}. It is on your calendar as "Trip planning call (phone)".`,
    buttons: [{ label: "Open the group file", href: `/groups/${group.id}#replies` }],
  }).then(async (made) => { if (made.created) await resolveActionsForSource("lead", `group-interest-${reply.id}`, "done"); })
    .catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "group details: the planning call could not be put on the list"));
  // the one email that confirms the time (the dev box emails only its test addresses)
  const to = typeof reply.email === "string" ? reply.email.trim() : "";
  let email: "sent" | "held" | "no-email" | "failed";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) email = "no-email";
  else if (!mailAllowed(to, process.env["GROUP_FORMS_MAIL_ALLOW"])) {
    await db().from("group_messages").insert({ group_id: group.id, audience: "client", template: "plan-call-booked", to_email: to, subject: null, status: "skipped", error: "held: this box only emails its test addresses" });
    email = "held";
  } else {
    const mail = planBookedEmail({ firstName: firstWord(reply.first_name), groupLabel: o.label, hostNames: o.hostNames, lang, publicSite: publicSite(), whenText: callWhenText(iso, lang), phone });
    const ok = await sendMail({ to, subject: mail.subject, html: mail.html, text: mail.text, fromName: BUSINESS.agentName, replyTo: BUSINESS.email });
    await db().from("group_messages").insert({ group_id: group.id, audience: "client", template: "plan-call-booked", to_email: to, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? now.toISOString() : null, error: ok ? null : "mail sender refused or was unreachable" });
    email = ok ? "sent" : "failed";
  }
  return res.json({ success: true, booked: callView(saved, lang), email });
}

router.get("/flexpay-call/:iid/:key", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const kind = callKindOf(req.query["kind"]);
    const loaded = await loadCall(req.params["iid"], req.params["key"], kind);
    if (!loaded) {
      if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY);
      return notFound(res);
    }
    const { reply, group, lang, call } = loaded;
    const facts = detailsFacts({ group, cabins: [] }, lang);
    // a planning call is a phone call: the page asks for the number when the guest gave only an email
    const base = { success: true, kind, firstName: reply.first_name ?? "", label: facts.label, lang, tz: CALL.tz, minutes: CALL.minutes, businessPhone: BUSINESS.phone, ...(kind === "plan" ? { needsPhone: !text(reply.phone, 40) } : {}) };
    if (call) return res.json({ ...base, booked: callView(call, lang), days: [] });
    const now = new Date(), window = ruleWindow(now);
    const busy = await opsBusy(window.start, window.end);
    if (!busy) return res.status(503).json(calendarQuiet(lang));
    return res.json({ ...base, booked: null, days: freeSlots(now, busy) });
  } catch (err) {
    return fail(req, res, err, "flexpay call read failed");
  }
});

router.post("/flexpay-call/:iid/:key", async (req: Request, res: Response) => {
  try {
    if (guardPost(req, res)) return;
    const kind = callKindOf((req.body as Row | undefined)?.["kind"] ?? req.query["kind"]);
    const loaded = await loadCall(req.params["iid"], req.params["key"], kind);
    if (!loaded) {
      if (missLimited(clientIp(req))) return res.status(429).json(TOO_MANY);
      return notFound(res);
    }
    const { reply, group, lang, call } = loaded;
    if (call) {
      return res.status(409).json({
        success: false, booked: callView(call, lang),
        error: lang === "es" ? `Su hora ya está apartada. Para cambiarla, llame o escriba a Mark al ${BUSINESS.phone}.` : `Your time is already set. To change it, call or text Mark at ${BUSINESS.phone}.`,
      });
    }
    const now = new Date(), start = (req.body as Row | undefined)?.["start"];
    if (!isRuleSlot(start, now)) return res.status(400).json({ success: false, field: "start", error: lang === "es" ? "Elija una de las horas que se muestran." : "Pick one of the times shown." });
    const iso = new Date(start).toISOString();
    const facts = detailsFacts({ group, cabins: [] }, lang);
    if (kind === "plan") return await bookPlanCall(req, res, { reply, group, lang, iso, now, label: facts.label, hostNames: facts.hostNames });
    const booked = await opsBook({
      start: iso, minutes: CALL.minutes, title: `FlexPay application: ${nameOf(reply) || "guest"} (${facts.label})`,
      description: [`Video call to complete the FlexPay application. Picked by the guest on the site.`, `Guest: ${nameOf(reply)}`, `Reach: ${[reply.phone, reply.email].filter(Boolean).join(" · ") || "no contact given"}`, `Group: ${group.name ?? facts.label}`, lang === "es" ? "Language: Spanish" : "Language: English"].join("\n"),
      requestId: `fp-${reply.id}-${Math.floor(Date.parse(iso) / 60_000)}`,
    });
    if (!booked.ok && booked.reason === "taken") {
      const window = ruleWindow(now), busy = await opsBusy(window.start, window.end);
      return res.status(409).json({ success: false, field: "start", days: busy ? freeSlots(now, busy) : [], error: lang === "es" ? "Esa hora se acaba de ocupar. Estas son las que siguen libres." : "That time was just taken. These are the ones still open." });
    }
    if (!booked.ok) return res.status(503).json(calendarQuiet(lang));
    const saved: StoredCall = { start: iso, minutes: CALL.minutes, meet_link: booked.meetLink, event_id: booked.eventId, booked_at: now.toISOString() };
    const { error } = await db().from("group_interests").update({ quote: { ...((reply.quote ?? {}) as Row), flexpay_call: saved }, updated_at: now.toISOString() }).eq("id", reply.id);
    if (error) throw new Error(error.message);

    // the one email that confirms the time, with the video link (the dev box emails only its test addresses)
    const to = typeof reply.email === "string" ? reply.email.trim() : "";
    let email: "sent" | "held" | "no-email" | "failed";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) email = "no-email";
    else if (!mailAllowed(to, process.env["GROUP_FORMS_MAIL_ALLOW"])) {
      await db().from("group_messages").insert({ group_id: group.id, audience: "client", template: "flexpay-call-booked", to_email: to, subject: null, status: "skipped", error: "held: this box only emails its test addresses" });
      email = "held";
    } else {
      const mail = callBookedEmail({ firstName: firstWord(reply.first_name), groupLabel: facts.label, hostNames: facts.hostNames, lang, publicSite: publicSite(), whenText: callWhenText(iso, lang), meetLink: booked.meetLink });
      const ok = await sendMail({ to, subject: mail.subject, html: mail.html, text: mail.text, fromName: BUSINESS.agentName, replyTo: BUSINESS.email });
      await db().from("group_messages").insert({ group_id: group.id, audience: "client", template: "flexpay-call-booked", to_email: to, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? now.toISOString() : null, error: ok ? null : "mail sender refused or was unreachable" });
      email = ok ? "sent" : "failed";
    }
    return res.json({ success: true, booked: callView(saved, lang), email });
  } catch (err) {
    return fail(req, res, err, "flexpay call booking failed");
  }
});


export type { DetailsFacts };
export default router;
