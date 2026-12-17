import { Router, type IRouter, type Request, type Response } from "express";
import { guestGroupName } from "../lib/group-marketing";
import { noCruise } from "../lib/no-cruise";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getSupabase } from "../lib/persistence";
import { requireToken } from "../lib/http-auth";
import { logger } from "../lib/logger";
import { clientIp } from "../lib/client-ip";
import { sendMail } from "../lib/mailer";
import { createAction } from "../lib/actions";
import { resolvePublicDir } from "../lib/public-dir";
import { BUSINESS, hashLinkToken, looksLikeLinkToken } from "../lib/group-secure";
import { renderSignedPdf } from "../lib/group-signature-pdf";
import { sealerFromEnv, type Sealer } from "../lib/group-pdf-seal";
import { DOC_SPECS, isAdultOn } from "../lib/group-documents";
import { advisoriesForGroup } from "../lib/travel-advisories";
import { SIGNER_COLS, TRAVELER_COLS, cardOf, chooseCardholder, chooseInsurance, formUrl, getChecklistPdf, getCopies, getCopiesZip, getCopyPdf, getPacket, giveConsent, insuranceStatus, issueToken, linkEmail, mailAllowed, organizerBlanks, packetStatuses, previewDocument, documentPdf, requestInsuranceQuote, sendCardLink, sendChecklist, signDocument, type FormsDeps, type FormsStore } from "../lib/group-forms";
import { entryRequirementsForGroup } from "../lib/entry-requirements";
import { supabaseVisaStore } from "../lib/visa-requirements";

// Client paperwork (migrations 0044 and 0052).
//
// Dashboard (token):
//   POST   /api/groups/:id/travelers/:tid/form-link        a new private link for one traveler (the URL is returned ONCE)
//   POST   /api/groups/:id/travelers/:tid/form-link/send   a new link, emailed to the traveler's own address on the file
//   POST   /api/groups/:id/organizer-link                  the organizer's link (the group contract)
//   GET    /api/groups/:id/signatures                      who signed what, and each traveler's progress
//   GET    /api/groups/:id/signatures/:sid/file            the signed copy: a 10-minute link to the private bucket
//   DELETE /api/groups/:id/signatures/:sid                 take a signature back (a mistake): the signer can sign again
// Public (the link's token is the credential; there is no other login):
//   GET    /api/forms/:token                               the packet: documents, their inputs, what is signed
//   POST   /api/forms/:token/sign                          { doc_key, answers, signer_name, agreed, content_sha256, newsletter_opt_in, website }
//   POST   /api/forms/:token/insurance/choice              { insurance_choice, insurance_plan }: the choice after the video and the price (Mark 2026-10-30)
//   POST   /api/forms/:token/card                          { cardholder, card_name, card_email }: whose card; someone else's gets a link of their own
//   POST   /api/groups/:id/travelers/:tid/card-link/send   the card owner's link again (dashboard)
//
// Environment: GROUP_PII_KEY (64 hex characters; without it no passport number is taken), PUBLIC_URL (the site the
// emailed link points at), and on the DEV box GROUP_FORMS_MAIL_ALLOW = a comma list of test addresses or "@domain"
// suffixes the send route may email (unset = any address on a traveler's row, which is how prod runs).
//
// The rules live in lib/group-forms.ts (unit-tested with its I/O injected); this file only wires them to
// Supabase, the mailer and the notifier, and holds the per-address limits.
//
// TODO(group-signing): the agent's countersignature on the group contract (09) is a later dashboard step:
// a group_signatures row with signer_role = 'agent' for the same doc_key and content hash.

const router: IRouter = Router();
type Row = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): any => getSupabase();
const BUCKET = "group-docs";

function fail(req: Request, res: Response, err: unknown, what: string) {
  req.log.error({ err }, what);
  return res.status(500).json({ success: false, error: (err as Error).message });
}

function publicSite(): string {
  return (process.env["PUBLIC_URL"] || "https://stillafloatcruising.com").replace(/\/$/, "");
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export const store: FormsStore = {
  async travelerByTokenHash(hash) {
    const { data, error } = await db().from("group_travelers").select(SIGNER_COLS).eq("form_token_hash", hash).maybeSingle();
    if (error) throw new Error(error.message);
    if (data) return data;
    // The traveler's cruise-page link (migration 0053) opens this page too: one link, one person, both pages. A box that
    // has not applied 0053 yet has no such column; the paperwork link must keep working there, so that error is not fatal.
    const hub = await db().from("group_travelers").select(SIGNER_COLS).eq("hub_token_hash", hash).maybeSingle();
    if (hub.error) return null;
    return hub.data ?? null;
  },
  async groupByOrganizerHash(hash) {
    const { data, error } = await db().from("groups").select("*").eq("organizer_token_hash", hash).maybeSingle();
    if (error) throw new Error(error.message);
    return data ?? null;
  },
  async group(id) {
    const { data, error } = await db().from("groups").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    return data ?? null;
  },
  async cabins(groupId) {
    const { data, error } = await db().from("group_cabins").select("*").eq("group_id", groupId).order("id", { ascending: true });
    if (error) throw new Error(error.message);
    return data ?? [];
  },
  async travelers(groupId) {
    const { data, error } = await db().from("group_travelers").select(TRAVELER_COLS).eq("group_id", groupId).order("id", { ascending: true });
    if (error) throw new Error(error.message);
    return data ?? [];
  },
  async signaturesFor({ groupId, travelerId }) {
    let q = db().from("group_signatures").select("id, doc_key, signer_role, signer_name, signed_at, traveler_id, pdf_path, sealed");
    q = travelerId ? q.eq("traveler_id", travelerId) : q.eq("group_id", groupId).eq("signer_role", "organizer").is("traveler_id", null);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return data ?? [];
  },
  async insertSignature(row) {
    const { data, error } = await db().from("group_signatures").insert(row).select("id").single();
    if (error) {
      if (error.code === "23505") return "duplicate";
      throw new Error(error.message);
    }
    return { id: data.id as string };
  },
  async deleteSignature(id) {
    const { error } = await db().from("group_signatures").delete().eq("id", id);
    if (error) throw new Error(error.message);
  },
  async mergeFormData(id, mutate) {
    // compare-and-swap on updated_at: a write that lost the race to another is read again and redone on top of it
    for (let attempt = 0; attempt < 8; attempt++) {
      const { data, error } = await db().from("group_travelers").select("form_data, updated_at").eq("id", id).maybeSingle();
      if (error || !data) throw new Error(error?.message ?? "traveler not found");
      const current = data.form_data && typeof data.form_data === "object" && !Array.isArray(data.form_data) ? data.form_data : {};
      let q = db().from("group_travelers").update({ form_data: mutate(current), updated_at: new Date().toISOString() }).eq("id", id);
      q = data.updated_at ? q.eq("updated_at", data.updated_at) : q.is("updated_at", null);
      const { data: won, error: ue } = await q.select("id");
      if (ue) throw new Error(ue.message);
      if ((won ?? []).length) return;
    }
    throw new Error("form_data kept changing under this save");
  },
  async updateTraveler(id, patch) {
    const { error } = await db().from("group_travelers").update(patch).eq("id", id);
    if (error) throw new Error(error.message);
  },
  async uploadPdf(p, bytes) {
    const { error } = await db().storage.from(BUCKET).upload(p, bytes, { contentType: "application/pdf", upsert: false });
    if (error) throw new Error(error.message);
  },
  async downloadPdf(p) {
    const { data, error } = await db().storage.from(BUCKET).download(p);
    if (error || !data) return null;
    return Buffer.from(await data.arrayBuffer());
  },
  async setSignaturePdf(id, p, meta) {
    const { error } = await db().from("group_signatures").update({ pdf_path: p, ...(meta ? { sealed: meta.sealed, seal_fingerprint: meta.seal_fingerprint } : {}) }).eq("id", id);
    if (error) throw new Error(error.message);
  },
  // Mark 2026-10-25, signature evidence (migration 0058)
  async updateGroup(id, patch) {
    const { error } = await db().from("groups").update(patch).eq("id", id);
    if (error) throw new Error(error.message);
  },
  async logMessage(row) {
    const { error } = await db().from("group_messages").insert(row);
    if (error) throw new Error(error.message);
  },
  async travelerByCopiesHash(hash) {
    const { data, error } = await db().from("group_travelers").select(SIGNER_COLS).eq("copies_token_hash", hash).maybeSingle();
    if (error) throw new Error(error.message);
    return data ?? null;
  },
  async groupByOrganizerCopiesHash(hash) {
    const { data, error } = await db().from("groups").select("*").eq("organizer_copies_token_hash", hash).maybeSingle();
    if (error) throw new Error(error.message);
    return data ?? null;
  },
  // Mark 2026-10-30: the card owner's own link and copies link live on the lead traveler's row (migration 0062). A box that has
  // not applied 0062 has no such columns; the traveler's link must keep working there, so that error is not fatal.
  async travelerByCardTokenHash(hash) {
    const { data, error } = await db().from("group_travelers").select(SIGNER_COLS).eq("card_token_hash", hash).maybeSingle();
    if (error) return null;
    return data ?? null;
  },
  async travelerByCardCopiesHash(hash) {
    const { data, error } = await db().from("group_travelers").select(SIGNER_COLS).eq("card_copies_token_hash", hash).maybeSingle();
    if (error) return null;
    return data ?? null;
  },
  // Mark 2026-10-31: the passport checklist's own link (migration 0063); a box without the column answers "not valid", nothing worse
  async travelerByChecklistHash(hash) {
    const { data, error } = await db().from("group_travelers").select(SIGNER_COLS).eq("checklist_token_hash", hash).maybeSingle();
    if (error) return null;
    return data ?? null;
  },
  async upsertProspect(row) {
    const found = await db().from("prospects").select("id").ilike("email", likeEscape(String(row["email"]))).limit(1).maybeSingle();
    if (found.data?.id) return found.data.id as string;
    const { data, error } = await db().from("prospects").insert(row).select("id").maybeSingle();
    if (error) {
      logger.warn({ err: error.message }, "paperwork: prospects insert failed (the newsletter choice is still recorded)");
      return null;
    }
    return (data?.id as string) ?? null;
  },
};

let logo: Buffer | null | undefined;
function logoBytes(): Buffer | null {
  if (logo === undefined) {
    try { logo = readFileSync(path.join(resolvePublicDir(), BUSINESS.logoPath)); } catch { logo = null; }
  }
  return logo;
}

/** The sealing certificate, read from the env once; a bad P12 is logged once and sealing is off. */
let sealerOnce: Sealer | null | undefined;
function sealer(): Sealer | null {
  if (sealerOnce !== undefined) return sealerOnce;
  try { sealerOnce = sealerFromEnv(); if (!sealerOnce) logger.warn("paperwork: GROUP_SIGN_P12_B64 unset; signed copies are saved unsealed"); }
  catch (err) { logger.error({ err: err instanceof Error ? err.message : String(err) }, "paperwork: the sealing certificate could not be read; signed copies are saved unsealed"); sealerOnce = null; }
  return sealerOnce;
}

function deps(): FormsDeps {
  return {
    store,
    now: () => new Date(),
    piiKey: process.env["GROUP_PII_KEY"],
    renderPdf: renderSignedPdf,
    logo: logoBytes(),
    // Signed paperwork is work waiting on Mark: a queue row he clears once processed, and
    // the one "Waiting on you" notification (Mark, 2026-10-22). One row per submission.
    notify: (n) => createAction({
      type: "group-paperwork",
      source_ref: `${n.groupId}-${Date.now()}`,
      title: n.title, body: n.body,
      buttons: [{ label: "Open the group file", href: `/groups/${n.groupId}` }],
    }).then(() => undefined),
    warn: (obj, msg) => logger.warn(obj, msg),
    seal: sealer(),
    // The signer's copies: the box's test-address rule applies to this email as to every paperwork email.
    mail: async (m) => {
      if (!mailAllowed(m.to, process.env["GROUP_FORMS_MAIL_ALLOW"])) { logger.warn({ to: m.to }, "paperwork copies: this box only emails its test addresses"); return false; }
      return sendMail({ ...m, fromName: BUSINESS.agentName, replyTo: BUSINESS.email });
    },
    publicSite: publicSite(),
    // Mark 2026-10-30: the advisory level per port, from the State Department; the insurance step's video and background quote.
    // Mark 2026-10-31: with it, each itinerary country's visa and vaccination requirements, for the passport checklist.
    advisories: (g) => advisoriesForGroup(g),
    entry: (g) => entryRequirementsForGroup(g, fetch, Date.now(), () => supabaseVisaStore().all("US")),
    insurance: {
      videoUrl: process.env["GROUP_INSURANCE_VIDEO_URL"] || null,
      chromePath: process.env["CHROME_PATH"], user: process.env["ALLIANZ_AGENT_USER"], password: process.env["ALLIANZ_AGENT_PASSWORD"],
      quoteNeeded: (n) => createAction({ type: "group-insurance-quote", source_ref: n.travelerId, title: n.title, body: n.body, priority: "lead", buttons: [{ label: "Open the group file", href: `/groups/${n.groupId}` }] }).then(() => undefined),
    },
  };
}

// ── Limits (per address, in memory — the same pattern as the group page's interest form) ────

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
const signLimited = limiter(20);   // signing attempts per address per hour
const missLimited = limiter(40);   // wrong links per address per hour: a guess is never worth trying
const previewLimited = limiter(300); // filled-in PDFs shown per address per hour (one per document screen and review)

function privateHeaders(res: Response) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Referrer-Policy", "no-referrer");
}

// ── Public ────────────────────────────────────────────────────────────────────

router.get("/forms/:token", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const out = await getPacket(deps(), req.params["token"]);
    if (out.status === 404 && missLimited(clientIp(req))) {
      return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email, or ask us for a new one." });
    }
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "paperwork packet failed");
  }
});

router.post("/forms/:token/sign", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const ip = clientIp(req);
    if (signLimited(ip)) {
      return res.status(429).json({ success: false, error: `Too many attempts. Please try again later, or email ${BUSINESS.email}.` });
    }
    const body = (req.body ?? {}) as Row;
    if (typeof body["website"] === "string" && body["website"]) return res.json({ success: true }); // honeypot: a person never fills it
    if (JSON.stringify(body).length > 120_000) return res.status(413).json({ success: false, error: "That is too much text for one form." });
    const out = await signDocument(deps(), req.params["token"], body, { ip, ua: String(req.headers["user-agent"] ?? "") });
    if (out.status === 404 && missLimited(ip)) {
      return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email, or ask us for a new one." });
    }
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "paperwork signing failed");
  }
});

// Mark 2026-10-28: each document is shown as its clean printed form, filled in with what the client has typed. Nothing is saved.
router.post("/forms/:token/preview", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const ip = clientIp(req);
    if (previewLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
    const body = (req.body ?? {}) as Row;
    if (typeof body["website"] === "string" && body["website"]) return res.status(204).end(); // honeypot
    if (JSON.stringify(body).length > 120_000) return res.status(413).json({ success: false, error: "That is too much text for one form." });
    const out = await previewDocument(deps(), req.params["token"], body);
    if ("bytes" in out) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${out.key.replace(/[^\w.-]/g, "_")}.pdf"`);
      // Mark 2026-10-31: where the client's own boxes and signature line sit, so the page lays its tick and name box right there
      res.setHeader("X-Doc-Marks", JSON.stringify(out.marks.map((m) => ({ ...m, x: Math.round(m.x * 100) / 100, y: Math.round(m.y * 100) / 100, w: Math.round(m.w * 100) / 100, h: Math.round(m.h * 100) / 100, ...("right" in m ? { right: Math.round(m.right * 100) / 100 } : {}) }))));
      return res.status(200).send(Buffer.from(out.bytes));
    }
    if (out.status === 404 && missLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email, or ask us for a new one." });
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "paperwork preview failed");
  }
});

// One document as its clean printed form (to read, print or save): as signed, or with what the file holds.
router.get("/forms/:token/document/:key", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const ip = clientIp(req);
    if (previewLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
    const out = await documentPdf(deps(), req.params["token"], req.params["key"]);
    if ("bytes" in out) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${out.key.replace(/[^\w.-]/g, "_")}.pdf"`);
      return res.status(200).send(Buffer.from(out.bytes));
    }
    if (out.status === 404 && missLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email, or ask us for a new one." });
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "paperwork document failed");
  }
});

// Mark 2026-10-25: the one-time consent to electronic records, before the first signature.
router.post("/forms/:token/consent", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const ip = clientIp(req);
    if (signLimited(ip)) return res.status(429).json({ success: false, error: `Too many attempts. Please try again later, or email ${BUSINESS.email}.` });
    const body = (req.body ?? {}) as Row;
    if (typeof body["website"] === "string" && body["website"]) return res.json({ success: true }); // honeypot
    const out = await giveConsent(deps(), req.params["token"], { agreed: body["agreed"] }, { ip, ua: String(req.headers["user-agent"] ?? "") });
    if (out.status === 404 && missLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email, or ask us for a new one." });
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "paperwork consent failed");
  }
});

// Mark 2026-10-30: the insurance step. The quote starts in the background when the information page is submitted; the page polls.
router.post("/forms/:token/insurance/quote", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const ip = clientIp(req);
    if (signLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
    const out = await requestInsuranceQuote(deps(), req.params["token"]);
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "insurance quote request failed");
  }
});
// Mark 2026-10-30: "the quotes should show up right after viewing the insurance video and they make a decision there": the choice
// is kept on the file and decides the insurance document that follows (23 the plan, or 07 the declination).
router.post("/forms/:token/insurance/choice", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const ip = clientIp(req);
    if (signLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
    const body = (req.body ?? {}) as Row;
    if (typeof body["website"] === "string" && body["website"]) return res.json({ success: true }); // honeypot
    const out = await chooseInsurance(deps(), req.params["token"], { insurance_choice: body["insurance_choice"], insurance_plan: body["insurance_plan"] });
    if (out.status === 404 && missLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email, or ask us for a new one." });
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "insurance choice failed");
  }
});
// Mark 2026-10-30: whose card pays. Someone else's: the owner, named with an email, gets a link of their own to fill in and sign the
// authorization; the lead's packet then has no card authorization in it.
router.post("/forms/:token/card", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const ip = clientIp(req);
    if (signLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
    const body = (req.body ?? {}) as Row;
    if (typeof body["website"] === "string" && body["website"]) return res.json({ success: true }); // honeypot
    const out = await chooseCardholder(deps(), req.params["token"], { cardholder: body["cardholder"], card_name: body["card_name"], card_email: body["card_email"] });
    if (out.status === 404 && missLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email, or ask us for a new one." });
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "cardholder choice failed");
  }
});
router.get("/forms/:token/insurance", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const out = await insuranceStatus(deps(), req.params["token"]);
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "insurance status failed");
  }
});

// Mark 2026-10-31: the passport and travel document checklist, prepared from the file, on the link from its own email.
// Mark 2026-12-09: a PDF filed on a booking (the cruise line's confirmation) that Mark chose to send the traveler, on the private link
// from the "Travel documents" email (routes/bookings.ts). Only the documents he ticked; a newer email's link replaces this one.
router.get("/forms/docs/:token/:did", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const ip = clientIp(req);
    if (previewLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
    const token = req.params["token"];
    const did = String(req.params["did"] ?? "").replace(/\.pdf$/i, "");
    const notFound = () => (missLimited(ip)
      ? res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email, or ask us for a new one." })
      : res.status(404).json({ success: false, error: "This link is not valid any more. Please ask us for a new one." }));
    if (!looksLikeLinkToken(token) || !/^[0-9a-f-]{36}$/i.test(did)) return notFound();
    const { data: t, error } = await db().from("group_travelers").select("id, group_id, docs_shared").eq("docs_token_hash", hashLinkToken(token)).maybeSingle();
    if (error) throw new Error(error.message);
    if (!t || !Array.isArray(t.docs_shared) || !t.docs_shared.includes(did)) return notFound();
    const { data: g } = await db().from("groups").select("status").eq("id", t.group_id).maybeSingle();
    if (!g || g.status === "cancelled") return notFound();
    const { data: d, error: de } = await db().from("group_documents").select("title, storage_path").eq("id", did).eq("group_id", t.group_id).maybeSingle();
    if (de) throw new Error(de.message);
    if (!d?.storage_path) return notFound();
    const bytes = await store.downloadPdf(d.storage_path);
    if (!bytes) return res.status(503).json({ success: false, error: "That document is not available right now. Please try again in a minute." });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${String(d.title ?? "document.pdf").replace(/[^\w.-]/g, "_")}"`);
    return res.status(200).send(bytes);
  } catch (err) {
    return fail(req, res, err, "booking document download failed");
  }
});

router.get("/forms/checklist/:token", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const ip = clientIp(req);
    if (previewLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please try again later." });
    const out = await getChecklistPdf(deps(), req.params["token"]);
    if ("bytes" in out) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${out.filename}"`);
      return res.status(200).send(Buffer.from(out.bytes));
    }
    if (out.status === 404 && missLimited(ip)) return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email, or ask us for a new one." });
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "paperwork checklist failed");
  }
});

// Mark 2026-10-25: the signer's own copies, on the long-lived link from the "your signed paperwork" email.
router.get("/forms/copies/:token", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    const out = await getCopies(deps(), req.params["token"]);
    if (out.status === 404 && missLimited(clientIp(req))) return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email." });
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "paperwork copies failed");
  }
});

router.get("/forms/copies/:token/:sid", async (req: Request, res: Response) => {
  try {
    privateHeaders(res);
    // Mark 2026-11-14: all of the signer's copies in one ZIP
    if (req.params["sid"] === "all.zip") {
      const all = await getCopiesZip(deps(), req.params["token"]);
      if ("bytes" in all) {
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", `attachment; filename="${all.filename.replace(/[^\w.-]/g, "_")}"`);
        return res.status(200).send(all.bytes);
      }
      if (all.status === 404 && missLimited(clientIp(req))) return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email." });
      return res.status(all.status).json(all.json);
    }
    const out = await getCopyPdf(deps(), req.params["token"], req.params["sid"]);
    if ("bytes" in out) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${out.filename.replace(/[^\w.-]/g, "_")}"`);
      return res.status(200).send(out.bytes);
    }
    if (out.status === 404 && missLimited(clientIp(req))) return res.status(429).json({ success: false, error: "Too many attempts. Please use the link from your email." });
    return res.status(out.status).json(out.json);
  } catch (err) {
    return fail(req, res, err, "paperwork copy download failed");
  }
});

// ── Dashboard ─────────────────────────────────────────────────────────────────

async function travelerInGroup(groupId: string, tid: string): Promise<Row | null> {
  const { data, error } = await db().from("group_travelers").select("id, group_id, cabin_id, is_lead, first_name, middle_name, last_name, dob, email, lang, form_token_hash, form_sent_at, form_data, card_link_sent_at").eq("id", tid).eq("group_id", groupId).maybeSingle();
  if (error) throw new Error(error.message);
  return data ?? null;
}

/** The lead signs for a minor on the cabin (Mark 2026-11-06), who has no paperwork link of their own. Mark 2026-11-14: another
 *  adult on the cabin signs their own terms, insurance document and waiver, so an adult is not refused. */
async function leadSignsFor(t: Row): Promise<string | null> {
  if (t.is_lead || !t.cabin_id) return null;
  const { data, error } = await db().from("group_travelers").select("first_name, last_name").eq("cabin_id", t.cabin_id).eq("is_lead", true).neq("id", t.id).limit(1);
  if (error) throw new Error(error.message);
  const lead = data?.[0];
  if (!lead) return null;
  const group = await store.group(String(t.group_id));
  if (isAdultOn(t.dob, group?.sail_date)) return null;
  return `${[lead.first_name, lead.last_name].filter(Boolean).join(" ") || "The cabin's lead"} signs the paperwork for this traveler, who is under 18. This traveler has nothing of their own to sign.`;
}

router.post("/groups/:id/travelers/:tid/form-link", requireToken, async (req: Request, res: Response) => {
  try {
    const t = await travelerInGroup(String(req.params["id"]), String(req.params["tid"]));
    if (!t) return res.status(404).json({ success: false, error: "Traveler not found" });
    const covered = await leadSignsFor(t);
    if (covered) return res.status(409).json({ success: false, code: "lead-signs", error: covered });
    const { token, hash } = issueToken();
    await store.updateTraveler(t.id, { form_token_hash: hash, form_sent_at: new Date().toISOString() });
    // The link is shown once: only its hash is kept. Asking again makes a new link and the old one stops working.
    return res.status(201).json({ success: true, url: formUrl(publicSite(), token) });
  } catch (err) {
    return fail(req, res, err, "paperwork link failed");
  }
});

router.post("/groups/:id/travelers/:tid/form-link/send", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]);
    const t = await travelerInGroup(groupId, String(req.params["tid"]));
    if (!t) return res.status(404).json({ success: false, error: "Traveler not found" });
    const to = String(t.email ?? "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) {
      return res.status(400).json({ success: false, error: "This traveler has no email address on the file. Add one, or make a link and send it yourself." });
    }
    const covered = await leadSignsFor(t);
    if (covered) return res.status(409).json({ success: false, code: "lead-signs", error: covered });
    if (!mailAllowed(to, process.env["GROUP_FORMS_MAIL_ALLOW"])) {
      return res.status(400).json({ success: false, error: "This box only emails its test addresses, so that address was not emailed." });
    }
    const group = await store.group(groupId);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    const { token, hash } = issueToken();
    // The new link is stored first so it works the moment the email arrives; a failed send puts the old one back.
    await store.updateTraveler(t.id, { form_token_hash: hash, form_sent_at: new Date().toISOString() });
    const mail = linkEmail({ firstName: String(t.first_name ?? ""), groupName: guestGroupName(group), noCruise: noCruise(group), ship: group.ship_name ?? null, sailDate: group.sail_date ?? null, url: formUrl(publicSite(), token) });
    const ok = await sendMail({ to, subject: mail.subject, html: mail.html, text: mail.text, fromName: BUSINESS.agentName, replyTo: BUSINESS.email });
    // The email log keeps who and when, never the link.
    await db().from("group_messages").insert({
      group_id: groupId, cabin_id: t.cabin_id ?? null, traveler_id: t.id, audience: "client", template: "paperwork-link",
      to_email: to, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? new Date().toISOString() : null, error: ok ? null : "mail sender refused or was unreachable",
    });
    logger.info({ group: groupId, traveler: t.id, sent: ok }, "paperwork link email to the traveler's own address on the file (sent=false means the mail sender refused it)");
    if (!ok) {
      await store.updateTraveler(t.id, { form_token_hash: t.form_token_hash ?? null, form_sent_at: t.form_sent_at ?? null });
      return res.status(502).json({ success: false, error: "The email did not go out, and the traveler's earlier link still works. Try again, or make a link and send it yourself." });
    }
    return res.json({ success: true, sentTo: to });
  } catch (err) {
    return fail(req, res, err, "paperwork link email failed");
  }
});

// Mark 2026-10-30: the card owner's link, sent again from the group file (a new link; the old one stops working).
router.post("/groups/:id/travelers/:tid/card-link/send", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]);
    const t = await travelerInGroup(groupId, String(req.params["tid"]));
    if (!t) return res.status(404).json({ success: false, error: "Traveler not found" });
    const card = cardOf(t);
    if (card.holder !== "other" || !card.email) return res.status(400).json({ success: false, error: "This traveler's booking is not paid with someone else's card, so there is no card owner to email." });
    if (!mailAllowed(card.email, process.env["GROUP_FORMS_MAIL_ALLOW"])) return res.status(400).json({ success: false, error: "This box only emails its test addresses, so that address was not emailed." });
    const group = await store.group(groupId);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    const ok = await sendCardLink(deps(), group, t);
    if (!ok) return res.status(502).json({ success: false, error: "The email did not go out. The card owner's new link is stored; try again in a minute." });
    return res.json({ success: true, sentTo: card.email });
  } catch (err) {
    return fail(req, res, err, "card link email failed");
  }
});

// Mark 2026-10-31: the passport checklist, emailed again from the group file (a new link; the old one stops working).
router.post("/groups/:id/travelers/:tid/checklist/send", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]);
    const t = (await store.travelers(groupId)).find((x) => x.id === String(req.params["tid"]));
    if (!t) return res.status(404).json({ success: false, error: "Traveler not found" });
    const to = String(t.email ?? "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) return res.status(400).json({ success: false, error: "This traveler has no email address on the file. Add one first." });
    if (!mailAllowed(to, process.env["GROUP_FORMS_MAIL_ALLOW"])) return res.status(400).json({ success: false, error: "This box only emails its test addresses, so that address was not emailed." });
    const group = await store.group(groupId);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    const ok = await sendChecklist(deps(), group, t);
    if (!ok) return res.status(502).json({ success: false, error: "The email did not go out. The checklist's new link is stored; try again in a minute." });
    return res.json({ success: true, sentTo: to });
  } catch (err) {
    return fail(req, res, err, "checklist email failed");
  }
});

router.post("/groups/:id/organizer-link", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]);
    const group = await store.group(groupId);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    if (!String(group.organizer_name ?? "").trim()) {
      return res.status(400).json({ success: false, error: "Add the organizer's name to the group first: it is printed on the contract." });
    }
    const { token, hash } = issueToken();
    const { error } = await db().from("groups").update({ organizer_token_hash: hash, organizer_link_sent_at: new Date().toISOString() }).eq("id", groupId);
    if (error) throw new Error(error.message);
    const [cabins, travelers] = await Promise.all([store.cabins(groupId), store.travelers(groupId)]);
    return res.status(201).json({
      success: true, url: formUrl(publicSite(), token),
      // lines of the contract the file cannot fill: they print blank, so Mark knows before the organizer signs
      blanks: organizerBlanks(group, cabins, travelers, new Date()),
    });
  } catch (err) {
    return fail(req, res, err, "organizer link failed");
  }
});

router.get("/groups/:id/signatures", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]);
    const group = await store.group(groupId);
    if (!group) return res.status(404).json({ success: false, error: "Group not found" });
    const { data, error } = await db().from("group_signatures")
      .select("id, group_id, cabin_id, traveler_id, doc_key, doc_version, signer_role, signer_name, signed_at, content_sha256, pdf_path, sealed, answers")
      .eq("group_id", groupId).order("signed_at", { ascending: false }).order("id", { ascending: true });
    if (error) throw new Error(error.message);
    const rows: Row[] = data ?? [];
    const [cabins, travelers] = await Promise.all([store.cabins(groupId), store.travelers(groupId)]);
    const names = new Map(travelers.map((t) => [t.id, [t.first_name, t.last_name].filter(Boolean).join(" ")]));
    // the insurance choice lives on the file (Mark 2026-10-30), the plan with it; older signatures carried it in their answers
    const insurance = new Map(travelers.map((t) => [t.id, (t.form_data && typeof t.form_data === "object" && t.form_data.insurance && typeof t.form_data.insurance === "object" ? t.form_data.insurance : {}) as Row]));
    const status = packetStatuses({ group, cabins, travelers, signatures: rows });
    return res.json({
      success: true,
      // no PDF bytes and no answers: the signed copy holds those. The insurance choice is the one answer Mark acts on.
      signatures: rows.map((s) => ({
        id: s.id, doc_key: s.doc_key, doc_title: DOC_SPECS[s.doc_key]?.title ?? s.doc_key, doc_version: s.doc_version,
        signer_role: s.signer_role, signer_name: s.signer_name, traveler_id: s.traveler_id ?? null, traveler_name: names.get(s.traveler_id) ?? null,
        cabin_id: s.cabin_id ?? null, signed_at: s.signed_at, content_sha256: s.content_sha256, has_pdf: !!s.pdf_path, sealed: !!s.sealed,
        choice: /^(07|23)-/.test(String(s.doc_key)) ? (insurance.get(s.traveler_id)?.["choice"] ?? s.answers?.insurance_choice ?? null) : null,
        plan: s.doc_key === "23-insurance-plan" ? (insurance.get(s.traveler_id)?.["plan"] ?? null) : null,
      })),
      packets: status.travelers,
      organizer: { ...status.organizer, link_sent_at: group.organizer_link_sent_at ?? null },
    });
  } catch (err) {
    return fail(req, res, err, "signatures list failed");
  }
});

router.get("/groups/:id/signatures/:sid/file", requireToken, async (req: Request, res: Response) => {
  try {
    const { data, error } = await db().from("group_signatures").select("pdf_path").eq("id", String(req.params["sid"])).eq("group_id", String(req.params["id"])).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ success: false, error: "Signature not found" });
    if (!data.pdf_path) return res.status(404).json({ success: false, error: "The signature is recorded, but its PDF copy could not be saved. The record (name, time and document hash) is intact." });
    const { data: signed, error: se } = await db().storage.from(BUCKET).createSignedUrl(data.pdf_path, 600);
    if (se || !signed) throw new Error(se?.message ?? "could not sign");
    return res.json({ success: true, url: signed.signedUrl, expiresIn: 600 });
  } catch (err) {
    return fail(req, res, err, "signed copy link failed");
  }
});

router.delete("/groups/:id/signatures/:sid", requireToken, async (req: Request, res: Response) => {
  try {
    const groupId = String(req.params["id"]);
    const { data: sig, error } = await db().from("group_signatures").select("id, traveler_id, doc_key, pdf_path").eq("id", String(req.params["sid"])).eq("group_id", groupId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!sig) return res.status(404).json({ success: false, error: "Signature not found" });
    if (sig.pdf_path) await db().storage.from(BUCKET).remove([sig.pdf_path]).catch(() => undefined);
    await store.deleteSignature(sig.id);
    // The packet is no longer complete, so the traveler is asked for this document again.
    if (sig.traveler_id) {
      const patch: Row = { form_submitted_at: null };
      if (sig.doc_key === "01-terms-and-conditions") Object.assign(patch, { consent_name: null, consent_signed_at: null, consent_ip_hash: null });
      await store.updateTraveler(sig.traveler_id, patch);
    }
    return res.json({ success: true });
  } catch (err) {
    return fail(req, res, err, "signature removal failed");
  }
});

export default router;
