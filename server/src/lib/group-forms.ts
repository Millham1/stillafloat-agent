// group-forms.ts — the client-paperwork flow, with its I/O injected so every rule is unit-tested
// (routes/group-forms.ts wires it to Supabase, the mailer and the notifier).
//
// A traveler (or the group's organizer) opens a private link, sees the documents their role calls for,
// and signs each one with a typed full name, an explicit "I agree" and a server timestamp.
//
// THE RULES THIS FILE ENFORCES (Mark 2026-10-02/03):
//   * the link is the only credential: a random 43-character token, only its sha256 is stored; an
//     unknown or malformed token gets one neutral 404 whatever the reason;
//   * a signature pins the TEXT the signer saw: the page sends the sha256 it was given, the server
//     re-renders from the file and refuses (409) when it no longer matches;
//   * one signature per traveler, document and role; a second attempt is a 409, never a second row;
//   * passport numbers: entered only here, encrypted (GROUP_PII_KEY, fails closed with a plain
//     message), never stored in the signature's answers and never returned by any API;
//   * ip and user agent are kept only as salted hashes;
//   * the traveler's file changes only after the signature row is saved, and a failed save removes
//     the signature again, so a signature without its data (or data without its signature) cannot stay;
//   * no email goes out from the sign path; the newsletter box only records the choice and a prospect.
//
// MARK 2026-10-30 (later the same day):
//   * the insurance choice is made on the page after the video and the price, and kept on the file (chooseInsurance); the
//     packet then carries ONE insurance document: 23 (the plan, Allianz or the line's own) or 07 (Cornerstone's declination);
//   * a card that belongs to someone else: the lead names the owner and their email (chooseCardholder); the owner gets a link of
//     their own (kind "cardholder", card_* columns on the lead's row, migration 0062), fills in the card form and signs it as
//     signer_role "cardholder"; the lead's own packet has no card authorization in it.

import {
  BUSINESS, encryptPii, hashForAudit, hashLinkToken, looksLikeLinkToken, newLinkToken, piiConfigured, safeEqualHex,
} from "./group-secure";
import {
  CARD_DOCUMENT, CHECKLIST_DOCUMENT, DOC_SPECS, applyAnswers, askedOf, blocksFor, buildCtx, cabinLead, cardHolderOf, isAdultOn, leadOfCabin, fillBlocks, packetFor, prefillValue, publicField, renderDocument,
  type Answers, type DocCtx, type RenderedDoc, type Row,
} from "./group-documents";
import { INSURANCE_CHOICES, INSURANCE_CHOICE_FIELDS, INSURANCE_DOCUMENTS } from "./group-document-specs";
import { renderFormPdf, signAgent, type FormMark } from "./group-form-pdf";
import { zipName, zipStored } from "./group-zip";
import type { AuditInfo, SignedCopyInput } from "./group-signature-pdf";
import type { Sealer } from "./group-pdf-seal";
import { fmtLong, type Advisory, type EntryRequirement } from "./group-document-kit";
import { looksLikeCardNumber } from "./group-file";
import { QUOTE_NOTE, fetchAllianzQuote, planLabel, plansFromText, quoteInputFor, type QuoteEnv, type QuoteRecord } from "./allianz-quote";
import { displayName, guestGroupName } from "./group-marketing";
import { noCruise, tripWords } from "./no-cruise";
import { pagePhotos } from "./group-page-photos";

export type Reply = { status: number; json: Record<string, unknown> };
const reply = (status: number, json: Record<string, unknown>): Reply => ({ status, json });
// Mark 2026-11-13: a guest who opens an OLDER email after a newer one went out landed on "This link is not valid" with nowhere to go. Only the newest
// link works (a new link cancels the one before it), and the page cannot tell an old link from a mistyped one, so it says both and gives the phone.
const NOT_FOUND = reply(404, { success: false, error: `This link no longer works. If we sent you more than one email, please use the link in the newest one. If that one does not work either, call or text Mark at ${BUSINESS.phone} and he will send a new link.` });

// ── What the flow needs from the outside ──────────────────────────────────────

export interface FormsStore {
  travelerByTokenHash(hash: string): Promise<Row | null>;
  groupByOrganizerHash(hash: string): Promise<Row | null>;
  group(id: string): Promise<Row | null>;
  cabins(groupId: string): Promise<Row[]>;
  travelers(groupId: string): Promise<Row[]>;
  /** The signatures one signer has made: a traveler's own, or the organizer's for the group. */
  signaturesFor(who: { groupId: string; travelerId: string | null }): Promise<Row[]>;
  insertSignature(row: Row): Promise<{ id: string } | "duplicate">;
  /** Change the traveler's form_data from what is stored RIGHT NOW (never from a copy read earlier): a background job and a page save
   *  that overlap each used to overwrite one another, and the card owner's choice vanished (walkthrough 11/03 05:05Z). */
  mergeFormData(id: string, mutate: (current: Row) => Row): Promise<void>;
  deleteSignature(id: string): Promise<void>;
  updateTraveler(id: string, patch: Row): Promise<void>;
  uploadPdf(path: string, bytes: Buffer): Promise<void>;
  downloadPdf(path: string): Promise<Buffer | null>;
  setSignaturePdf(id: string, path: string, meta?: { sealed: boolean; seal_fingerprint: string | null }): Promise<void>;
  /** Find a prospect by email or add one; returns its id (null when the website's contact list refused it). */
  upsertProspect(row: Row): Promise<string | null>;
  // Mark 2026-10-25, signature evidence (migration 0058):
  updateGroup(id: string, patch: Row): Promise<void>;
  /** The email log (group_messages): who, when, which template. Never a link. */
  logMessage(row: Row): Promise<void>;
  travelerByCopiesHash(hash: string): Promise<Row | null>;
  groupByOrganizerCopiesHash(hash: string): Promise<Row | null>;
  // Mark 2026-10-30, the card owner's own link (migration 0062): the lead traveler's row, found by the owner's link or copies link
  travelerByCardTokenHash(hash: string): Promise<Row | null>;
  travelerByCardCopiesHash(hash: string): Promise<Row | null>;
  // Mark 2026-10-31, the passport checklist's own link (migration 0063)
  travelerByChecklistHash(hash: string): Promise<Row | null>;
}

export interface FormsDeps {
  store: FormsStore;
  now: () => Date;
  /** GROUP_PII_KEY; undefined or malformed means no passport number is taken. */
  piiKey: string | undefined;
  renderPdf: (input: SignedCopyInput) => Promise<Buffer>;
  logo: Buffer | null;
  /** Tell Mark a packet is complete (one notification per traveler, on the last signature). */
  notify: (n: { title: string; body: string; groupId: string }) => Promise<void>;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  /** The certificate that seals signed copies (GROUP_SIGN_P12_*); null = none configured, copies are saved unsealed and their evidence page says so. */
  seal: Sealer | null;
  /** Sends the signer their copies; false = the mail sender refused (the box's test-address rule lives in here too). */
  mail: (m: { to: string; subject: string; html: string; text: string }) => Promise<boolean>;
  /** The site the copies links point at (PUBLIC_URL). */
  publicSite: string;
  /** The State Department advisory per port of the itinerary (Mark 2026-10-30); absent = the waiver says they could not be read. */
  advisories?: (group: Row) => Promise<Advisory[]>;
  /** Each itinerary country's visa and vaccination requirements (Mark 2026-10-31), for the checklist; absent = it says they could not be read. */
  entry?: (group: Row) => Promise<EntryRequirement[]>;
  /** The insurance step: the video, the box's browser and Allianz sign-in for the background quote, and Mark's row when it cannot quote. */
  insurance?: InsuranceDeps;
}

export interface InsuranceDeps extends QuoteEnv {
  /** Tests only: stands in for the Allianz portal so the background quote can be timed. */
  fetchQuote?: typeof fetchAllianzQuote;
  /** GROUP_INSURANCE_VIDEO_URL: the video the client watches before choosing; null = no video yet. */
  videoUrl: string | null;
  /** "Waiting on you": send this traveler an Allianz quote by hand (made once per traveler). */
  quoteNeeded: (n: { title: string; body: string; groupId: string; travelerId: string }) => Promise<void>;
}

// ── Loading a link ────────────────────────────────────────────────────────────

/** The traveler columns any private page may read. Never passport_enc, dl_enc, form_token_hash, hub_token_hash or consent_ip_hash. */
export const TRAVELER_COLS =
  "id, group_id, cabin_id, is_lead, first_name, middle_name, last_name, dob, gender, citizenship, email, phone, lang, " +
  "passport_last4, passport_country, passport_expiry, dl_last4, dl_state, emergency_name, emergency_phone, special_needs, form_data, " +
  "newsletter_opt_in, prospect_id, form_sent_at, form_submitted_at, consent_name, consent_signed_at, " +
  "esign_consent_at, esign_consent_version, form_opened_at, copies_sent_at, " +
  "card_link_sent_at, card_form_opened_at, card_esign_consent_at, card_esign_consent_version, card_copies_sent_at, checklist_sent_at, " +
  // Mark 2026-12-09: the documents he chose for this traveler (0083); packetFor reads it
  "packet_keys, docs_sent_at";
/** The signer's own row adds the consent's network address, for the evidence page only (never in the shared list above). */
export const SIGNER_COLS = `${TRAVELER_COLS}, esign_consent_ip, card_esign_consent_ip`;

export interface Loaded {
  /** "cardholder": the owner of someone else's card, on their own link; `traveler` is then the cabin's lead (the booking). */
  kind: "traveler" | "organizer" | "cardholder";
  group: Row;
  traveler: Row | null;
  cabin: Row | null;
  mates: Row[];
  ctx: DocCtx;
  packet: string[];
  /** doc_key → the signature row */
  signed: Map<string, Row>;
}

/** Look a link up. null for every kind of failure: malformed, unknown, replaced, or a group that was cancelled. */
/** The travel checks for a group's itinerary (Mark 2026-10-30/31): the State Department advisory per port and each country's visa
 *  and vaccination requirements, read together; a source that fails answers empty, and the documents say so. */
async function travelChecks(deps: Pick<FormsDeps, "advisories" | "entry">, group: Row): Promise<{ advisories: Advisory[]; entry: EntryRequirement[] }> {
  const [advisories, entry] = await Promise.all([
    deps.advisories ? deps.advisories(group).catch(() => [] as Advisory[]) : Promise.resolve([] as Advisory[]),
    deps.entry ? deps.entry(group).catch(() => [] as EntryRequirement[]) : Promise.resolve([] as EntryRequirement[]),
  ]);
  return { advisories, entry };
}

/** Mark 2026-11-14: another adult on the lead's cabin signs their own terms, insurance document and waiver. Those documents carry the
 *  LEAD's decisions (the plan chosen once, on the quote; the trip that was priced), so the companion's row is read with them laid over
 *  it. Only in memory: nothing of the lead's is written on the companion's file. */
/** The advisor's signature on a booking's documents (Mark 2026-11-14): typed when the paperwork is sent, kept on the lead's file. */
export function advisorOf(traveler: Row | null | undefined): { name: string; signedAt: string } | null {
  const a = traveler?.form_data?.advisor;
  return a && typeof a === "object" && typeof a.name === "string" && a.name && typeof a.signed_at === "string" ? { name: a.name, signedAt: a.signed_at } : null;
}

function withLeadsChoices(traveler: Row, travelers: Row[]): Row {
  const lead = leadOfCabin(travelers, traveler);
  if (!lead) return traveler;
  const own = traveler.form_data && typeof traveler.form_data === "object" ? traveler.form_data : {};
  const from = lead.form_data && typeof lead.form_data === "object" ? lead.form_data : {};
  return { ...traveler, form_data: { ...own, ...(from.insurance ? { insurance: from.insurance } : {}), ...(from.trip ? { trip: from.trip } : {}), ...(from.advisor ? { advisor: from.advisor } : {}) } };
}

export async function loadByToken(deps: Pick<FormsDeps, "store" | "now" | "advisories" | "entry">, token: unknown): Promise<Loaded | null> {
  if (!looksLikeLinkToken(token)) return null;
  const hash = hashLinkToken(token);
  const { store } = deps;
  const found = await store.travelerByTokenHash(hash);
  const now = deps.now();
  if (found) {
    const group = await store.group(found.group_id);
    if (!group || group.status === "cancelled") return null;
    const [cabins, travelers] = await Promise.all([store.cabins(group.id), store.travelers(group.id)]);
    const traveler = withLeadsChoices(found, travelers);
    const checks = await travelChecks(deps, group);
    const ctx = buildCtx({ business: BUSINESS, group, cabins, travelers, traveler, now, ...checks });
    const packet = packetFor({ group, cabin: ctx.cabin, traveler, travelers });
    const sigs = await store.signaturesFor({ groupId: group.id, travelerId: traveler.id });
    return { kind: "traveler", group, traveler, cabin: ctx.cabin, mates: ctx.mates, ctx, packet, signed: new Map(sigs.map((s) => [s.doc_key as string, s])) };
  }
  const lead = await store.travelerByCardTokenHash(hash);
  if (lead) {
    // the card owner's link opens only while the card is still someone else's (the lead can take it back)
    if (cardHolderOf(lead) !== "other") return null;
    const group = await store.group(lead.group_id);
    if (!group || group.status === "cancelled") return null;
    const [cabins, travelers] = await Promise.all([store.cabins(group.id), store.travelers(group.id)]);
    const ctx = { ...buildCtx({ business: BUSINESS, group, cabins, travelers, traveler: lead, now }), cardholderSigner: true };
    const sigs = await store.signaturesFor({ groupId: group.id, travelerId: lead.id });
    return { kind: "cardholder", group, traveler: lead, cabin: ctx.cabin, mates: ctx.mates, ctx, packet: packetFor({ group, cardholder: true }), signed: new Map(sigs.map((s) => [s.doc_key as string, s])) };
  }
  const group = await store.groupByOrganizerHash(hash);
  if (!group || group.status === "cancelled") return null;
  const [cabins, travelers] = await Promise.all([store.cabins(group.id), store.travelers(group.id)]);
  const ctx = buildCtx({ business: BUSINESS, group, cabins, travelers, traveler: null, now });
  const packet = packetFor({ group, organizer: true });
  const sigs = await store.signaturesFor({ groupId: group.id, travelerId: null });
  return { kind: "organizer", group, traveler: null, cabin: null, mates: [], ctx, packet, signed: new Map(sigs.map((s) => [s.doc_key as string, s])) };
}

const personName = (t: Row | null) => [t?.first_name, t?.middle_name, t?.last_name].filter(Boolean).join(" ");

/** Whose card pays for the booking, as the lead answered on their page, with the owner's name and email when it is someone else's. */
export function cardOf(t: Row | null | undefined): { holder: "me" | "other" | null; name: string; email: string } {
  const c = t?.form_data?.card;
  const o: Row = c && typeof c === "object" ? c : {};
  return { holder: cardHolderOf(t), name: typeof o["name"] === "string" ? o["name"].replace(/\s+/g, " ").trim() : "", email: typeof o["email"] === "string" ? o["email"].trim().toLowerCase() : "" };
}
const firstOf = (name: string) => name.split(" ")[0] ?? "";
const restOf = (name: string) => name.split(" ").slice(1).join(" ");

/** The card owner's answers carry what the lead already said and the owner is never asked: whose card it is, and the email the link went to. */
function signerAnswers(loaded: Loaded, raw: unknown): unknown {
  if (loaded.kind !== "cardholder") return raw;
  const base = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Row) : {};
  const card = cardOf(loaded.traveler);
  return { ...base, cardholder: "other", ...(card.email ? { card_email: card.email } : {}) };
}

/** What the lead's page sees of the card: whose it is, the owner named, whether their link went out and whether it is signed. */
function cardPublic(loaded: Loaded): Record<string, unknown> | null {
  const t = loaded.traveler;
  if (loaded.kind !== "traveler" || !t || !t.is_lead || !loaded.cabin) return null;
  const card = cardOf(t);
  const spec = DOC_SPECS[CARD_DOCUMENT]!;
  const names = ["cardholder", "card_name", "card_email"];
  return {
    holder: card.holder, name: card.name || null, email: card.email || null,
    link_sent_at: t.card_link_sent_at ?? null, signed: loaded.signed.has(CARD_DOCUMENT),
    fields: spec.fields.filter((f) => names.includes(f.name)).map((f) => publicField(f, loaded.ctx)),
  };
}

/** What the page may see: the safe columns of the signer, the group's headline facts, the cabin's other
 * travelers by name, and each document (its page, the hash to send back, its inputs). Never a passport
 * number, a token, an audit hash or another traveler's details. */
export function publicPacket(loaded: Loaded, deps: Pick<FormsDeps, "piiKey" | "insurance">): Record<string, unknown> {
  const { group, traveler, ctx } = loaded;
  const docs = loaded.packet.map((key) => {
    const sig = loaded.signed.get(key);
    const d: RenderedDoc = renderDocument(key, ctx);
    return {
      key, title: d.title, status: sig ? "signed" : "pending",
      signed_at: sig?.signed_at ?? null,
      html: d.html,
      text_sha256: d.sha256,
      fields: sig ? [] : askedOf(d.fields, loaded.kind === "cardholder" ? "cardholder" : "lead").map((f) => publicField(f, ctx, loaded.kind === "cardholder" ? { cardholder: "other" } : undefined)),
      agent_countersign_pending: !!DOC_SPECS[key]?.agentCountersign,
    };
  });
  const card = cardOf(traveler);
  return {
    success: true,
    kind: loaded.kind,
    business: { name: BUSINESS.legalName, trade_name: BUSINESS.tradeName, email: BUSINESS.email, phone: BUSINESS.phone, contact: BUSINESS.contactLine },
    traveler: loaded.kind === "cardholder"
      ? { first_name: firstOf(card.name) || null, last_name: restOf(card.name) || null, is_lead: false, passport_on_file: null, newsletter_opt_in: true }
      : traveler
        ? { first_name: traveler.first_name ?? null, last_name: traveler.last_name ?? null, is_lead: !!traveler.is_lead, passport_on_file: traveler.passport_last4 ? `ending ${traveler.passport_last4}` : null, newsletter_opt_in: !!traveler.newsletter_opt_in }
        : { first_name: group.organizer_name ?? null, last_name: null, is_lead: false, passport_on_file: null, newsletter_opt_in: false },
    // the card owner's page says whose booking they are paying for (Mark 2026-10-30)
    ...(loaded.kind === "cardholder" ? { cardholder: { for: personName(traveler), travelers: [personName(traveler), ...loaded.mates.map(personName)].filter(Boolean) } } : {}),
    card: cardPublic(loaded),
    group: {
      ...(noCruise(group) ? { no_cruise: true } : {}),
      name: guestGroupName(group) || null, cruise_line: displayName(group.cruise_line) || null, ship_name: displayName(group.ship_name) || null,
      sail_date_text: fmtLong(group.sail_date) || null, return_date_text: fmtLong(group.return_date) || null,
      nights: group.nights ?? null, embark_port: group.embark_port ?? null,
      photos: pagePhotos(group.journey, "paperwork"),
    },
    cabin: loaded.cabin ? { cabin_num: loaded.cabin.cabin_num ?? null, category: loaded.cabin.category ?? null } : null,
    mates: loaded.mates.map(personName).filter(Boolean),
    docs,
    complete: loaded.packet.length > 0 && loaded.packet.every((k) => loaded.signed.has(k)),
    pii_ready: piiConfigured(deps.piiKey),
    insurance: insurancePublic(loaded, deps),
    // Mark 2026-10-31: the passport checklist is prepared from the file and emailed on its own once the paperwork is complete
    checklist: loaded.kind === "traveler" ? { sent_at: traveler?.checklist_sent_at ?? null } : null,
    // Mark 2026-10-25: consent to electronic records comes first, once per signer; the page shows the box until it is given.
    esign: { consent_given_at: consentOf(loaded), version: ESIGN_CONSENT_VERSION, text: esignConsentText(loaded.ctx.lang) },
    copies_sent_at: (loaded.kind === "cardholder" ? traveler?.card_copies_sent_at : traveler ? traveler.copies_sent_at : group.organizer_copies_sent_at) ?? null,
  };
}

// ── Consent to electronic records (ESIGN consumer consent), once per signer ──

// 2026-10-26: the paper-copy point reworded (Mark: copies are emailed once every document is done; paper on request, still free).
export const ESIGN_CONSENT_VERSION = "2026-10-26";

export interface ConsentText { title: string; intro: string; points: string[]; tick: string; button: string }

/** The disclosure a signer agrees to before the first signature. Plain words; the legal substance is the five points. */
export function esignConsentText(lang: "en" | "es"): ConsentText {
  return lang === "es"
    ? {
        title: "Antes de empezar: firmar en línea",
        intro: "Estos documentos se firman electrónicamente, aquí mismo en esta página. Al marcar la casilla usted acepta que:",
        points: [
          "podemos entregarle estos documentos, y sus copias firmadas, de forma electrónica a la dirección de correo de su expediente;",
          "escribir su nombre en un documento es su firma legal, igual que firmar en papel;",
          "sus copias firmadas se le envían por correo cuando todos los documentos estén listos; si alguna vez desea una copia en papel, solo pídala, sin costo;",
          "puede cambiar de opinión para documentos futuros avisándonos, y firmarlos en papel;",
          "para leer y guardar sus copias necesita un dispositivo con navegador web, una dirección de correo y un lector de PDF.",
        ],
        tick: "Acepto recibir y firmar estos documentos electrónicamente.",
        button: "Continuar a mis documentos",
      }
    : {
        title: "Before you start: signing online",
        intro: "These documents are signed electronically, right here on this page. By ticking the box you agree that:",
        points: [
          "we may give you these documents, and your signed copies, electronically at the email address on your file;",
          "typing your name on a document is your legal signature, the same as signing on paper;",
          "your signed copies are emailed to you once every document is done; if you'd ever like a paper copy, just ask, at no charge;",
          "you can change your mind for future documents by telling us, and sign those on paper instead;",
          "to read and keep your copies you need a device with a web browser, an email address and a PDF reader.",
        ],
        tick: "I agree to receive and sign these documents electronically.",
        button: "Continue to my paperwork",
      };
}

/** When this signer agreed to electronic records, or null. */
export function consentOf(loaded: Loaded): string | null {
  const v = loaded.kind === "cardholder" ? loaded.traveler?.card_esign_consent_at : loaded.traveler ? loaded.traveler.esign_consent_at : loaded.group.organizer_esign_consent_at;
  return typeof v === "string" && v ? v : null;
}

export async function giveConsent(deps: FormsDeps, token: unknown, body: { agreed?: unknown }, meta: { ip?: string; ua?: string }): Promise<Reply> {
  const loaded = await loadByToken(deps, token);
  if (!loaded) return NOT_FOUND;
  if (body.agreed !== true) return reply(400, { success: false, error: "Please tick the box to agree to signing electronically, then continue." });
  if (!consentOf(loaded)) {
    const at = deps.now().toISOString();
    const ip = meta.ip?.trim() || null;
    const ua = (meta.ua ?? "").trim().slice(0, 300) || null;
    if (loaded.kind === "cardholder" && loaded.traveler) await deps.store.updateTraveler(loaded.traveler.id, { card_esign_consent_at: at, card_esign_consent_ip: ip, card_esign_consent_ua: ua, card_esign_consent_version: ESIGN_CONSENT_VERSION });
    else if (loaded.traveler) await deps.store.updateTraveler(loaded.traveler.id, { esign_consent_at: at, esign_consent_ip: ip, esign_consent_ua: ua, esign_consent_version: ESIGN_CONSENT_VERSION });
    else await deps.store.updateGroup(loaded.group.id, { organizer_esign_consent_at: at, organizer_esign_consent_ip: ip, organizer_esign_consent_ua: ua, organizer_esign_consent_version: ESIGN_CONSENT_VERSION });
  }
  const again = await loadByToken(deps, token);
  return reply(200, { success: true, ...(again ? { packet: publicPacket(again, deps) } : {}) });
}

/** The first and latest opening of the link, for the evidence page. Best effort: a failure here never costs the page. */
async function recordOpen(deps: FormsDeps, loaded: Loaded): Promise<void> {
  const at = deps.now().toISOString();
  try {
    if (loaded.kind === "cardholder" && loaded.traveler) await deps.store.updateTraveler(loaded.traveler.id, { card_form_opened_at: loaded.traveler.card_form_opened_at ?? at, card_form_last_opened_at: at });
    else if (loaded.traveler) await deps.store.updateTraveler(loaded.traveler.id, { form_opened_at: loaded.traveler.form_opened_at ?? at, form_last_opened_at: at });
    else await deps.store.updateGroup(loaded.group.id, { organizer_form_opened_at: loaded.group.organizer_form_opened_at ?? at, organizer_form_last_opened_at: at });
  } catch (err) {
    deps.warn({ err: err instanceof Error ? err.message : String(err), group: loaded.group.id }, "paperwork: the link's opening could not be recorded");
  }
}

export async function getPacket(deps: FormsDeps, token: unknown): Promise<Reply> {
  const loaded = await loadByToken(deps, token);
  if (!loaded) return NOT_FOUND;
  await recordOpen(deps, loaded);
  return reply(200, publicPacket(loaded, deps));
}

// ── Signing ───────────────────────────────────────────────────────────────────

export interface SignBody {
  doc_key?: unknown;
  signer_name?: unknown;
  agreed?: unknown;
  content_sha256?: unknown;
  answers?: unknown;
  newsletter_opt_in?: unknown;
}

const CHANGED = reply(409, { success: false, code: "document-changed", error: "This document changed while you had it open. Please reload the page and read it again before signing." });

const rowOf = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const cardRow = (fd: unknown): Row => rowOf(rowOf(fd)["card"]);

function deepMerge(base: unknown, patch: Row): Row {
  const out: Row = base && typeof base === "object" && !Array.isArray(base) ? { ...(base as Row) } : {};
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge(out[k], v as Row) : v;
  }
  return out;
}

const nameKey = (v: string) => v.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
/** First and last word agree; a middle name on either side is no matter. */
function sameName(typed: string, on: string): boolean {
  const a = nameKey(typed).split(" "), b = nameKey(on).split(" ");
  return a.length >= 2 && b.length >= 2 && a[0] === b[0] && a[a.length - 1] === b[b.length - 1];
}
/** The names a signature may carry: the traveler on file and the legal name they entered; the card's owner on their own link. */
function signatureNames(loaded: Loaded, answers: Row | undefined): string[] {
  const typed = (k: string) => (typeof answers?.[k] === "string" ? String(answers[k]).trim() : "");
  if (loaded.kind === "cardholder") return [typed("card_name") || cardOf(loaded.traveler).name].filter(Boolean);
  if (!loaded.traveler) return [];
  const t = loaded.traveler;
  return [[t.first_name, t.last_name].filter(Boolean).join(" "), personName(t), typed("legal_name")].filter((n, i, all) => n && all.indexOf(n) === i);
}
const SIGNER_NAME = /^[\p{L}\p{M}][\p{L}\p{M}\d'’.\- ]{1,118}[\p{L}\p{M}\d.]$/u;   // digits allowed: the whole-site gate's fixture traveler is \"E2E Fixture\"

export async function signDocument(deps: FormsDeps, token: unknown, body: SignBody, meta: { ip?: string; ua?: string }): Promise<Reply> {
  const loaded = await loadByToken(deps, token);
  if (!loaded) return NOT_FOUND;
  const docKey = typeof body.doc_key === "string" ? body.doc_key : "";
  if (!loaded.packet.includes(docKey)) return reply(404, { success: false, error: "That document is not part of this paperwork." });
  if (loaded.signed.has(docKey)) return reply(409, { success: false, code: "already-signed", error: "This document is already signed. Thank you." });
  // Mark 2026-10-25: no signature before the one-time consent to electronic records (ESIGN consumer consent).
  if (!consentOf(loaded)) return reply(400, { success: false, code: "consent-required", error: "Please agree to signing electronically first: the box at the top of your paperwork." });
  if (body.agreed !== true) return reply(400, { success: false, error: "Please tick the box to say you agree, then sign." });
  const signerName = typeof body.signer_name === "string" ? body.signer_name.replace(/\s+/g, " ").trim() : "";
  if (!SIGNER_NAME.test(signerName) || signerName.split(" ").length < 2) {
    return reply(400, { success: false, error: "Please type your full name (first and last) as your signature." });
  }
  const sha = typeof body.content_sha256 === "string" ? body.content_sha256 : "";
  if (!/^[0-9a-f]{64}$/.test(sha)) return reply(400, { success: false, error: "Please reload the page and try again." });

  const doc = renderDocument(docKey, loaded.ctx);
  if (!safeEqualHex(doc.sha256, sha)) return CHANGED;

  const applied = applyAnswers(doc, signerAnswers(loaded, body.answers), loaded.ctx);
  if (!applied.ok) return reply(400, { success: false, error: "Please check the answers marked below.", fields: applied.errors });
  // Mark 2026-11-03: "a check that the signature name matches the traveler's name": the typed signature must be the person this
  // link is for (first and last name, accents and case aside; a middle name may be left out). On the card owner's link it is the
  // card's owner. The organizer's contract has no traveler on file to compare with.
  const expected = signatureNames(loaded, applied.answers);
  if (expected.length && !expected.some((n) => sameName(signerName, n))) {
    return reply(400, { success: false, code: "name-mismatch", error: `The name you typed does not match the name on this paperwork (${expected[0]}). Please type it the way it appears there.`, fields: {} });
  }
  // FAIL CLOSED: no key, no passport number — never a plaintext fallback.
  if ((applied.passport || applied.matePassports?.length) && !piiConfigured(deps.piiKey)) {
    return reply(503, {
      success: false, code: "passport-unavailable",
      error: "We cannot take a passport number on this page right now. Please leave that line empty and sign; we will collect it another way.",
      fields: { passport_number: "Not available right now. Leave this empty." },
    });
  }
  if (applied.license && !piiConfigured(deps.piiKey)) {
    return reply(503, {
      success: false, code: "license-unavailable",
      error: "We cannot take a driver's licence number on this page right now. Please leave that line empty; we will collect it another way.",
      fields: { dl_number: "Not available right now. Leave this empty." },
    });
  }

  const now = deps.now();
  const spec = DOC_SPECS[docKey]!;
  const traveler = loaded.traveler;
  const ipHash = hashForAudit(meta.ip);
  const stored: Answers = { ...applied.answers, _agreed: true };
  const saved = await deps.store.insertSignature({
    group_id: loaded.group.id,
    cabin_id: traveler?.cabin_id ?? null,
    traveler_id: traveler?.id ?? null,
    doc_key: docKey,
    doc_version: doc.version,
    lang: loaded.ctx.lang,
    signer_role: loaded.kind === "cardholder" ? "cardholder" : spec.signerRole,
    signer_name: signerName,
    signed_at: now.toISOString(),
    ip_hash: ipHash,
    ua_hash: hashForAudit(meta.ua),
    // Mark 2026-10-25: in clear as well, as an e-signature service records them; the table is service-key only.
    ip: meta.ip?.trim() || null,
    ua: (meta.ua ?? "").trim().slice(0, 300) || null,
    answers: stored,
    content_sha256: doc.sha256,
  });
  if (saved === "duplicate") return reply(409, { success: false, code: "already-signed", error: "This document is already signed. Thank you." });

  // The traveler's file: only now that the signature is safely saved.
  const signedKeys = new Set([...loaded.signed.keys(), docKey]);
  const complete = loaded.packet.every((k) => signedKeys.has(k));
  let newsletterProspect: string | null = null;
  if (traveler) {
    try {
      const patch: Row = { ...applied.travelerPatch, updated_at: now.toISOString() };
      if (applied.passport) patch["passport_enc"] = encryptPii(applied.passport.number, deps.piiKey);
      if (applied.license) patch["dl_enc"] = encryptPii(applied.license.number, deps.piiKey);
      // the terms are on 01 (the Cornerstone set) or inside 21 (Mark 2026-10-29): signing either records the consent to them
      if (docKey === "01-terms-and-conditions" || docKey === "21-your-booking") Object.assign(patch, { consent_name: signerName, consent_signed_at: now.toISOString(), consent_ip_hash: ipHash });
      // the card owner's signature completes THEIR packet, never the lead's own paperwork
      if (complete && loaded.kind !== "cardholder") patch["form_submitted_at"] = now.toISOString();
      const email = String(patch["email"] ?? traveler.email ?? "").trim().toLowerCase();
      if (body.newsletter_opt_in === true && loaded.kind === "traveler" && !traveler.newsletter_opt_in && email) {
        newsletterProspect = await deps.store.upsertProspect({
          first_name: String(patch["first_name"] ?? traveler.first_name ?? "").trim() || signerName.split(" ")[0],
          last_name: String(patch["last_name"] ?? traveler.last_name ?? "").trim(),
          email, phone: String(patch["phone"] ?? traveler.phone ?? "").trim() || null,
          destination: noCruise(loaded.group) ? guestGroupName(loaded.group) : `${loaded.group.ship_name ?? "Group cruise"} — ${guestGroupName(loaded.group)}`,
          preferred_lang: traveler.lang === "es" ? "es" : "en",
          cruise_line_pref: loaded.group.cruise_line ?? null,
          referral_source: "group-paperwork", source: "paperwork",
          notes: `${noCruise(loaded.group) ? "Trip" : "Group"}: ${guestGroupName(loaded.group)}. Ticked the newsletter box on the paperwork form.`,
          status: "new",
        });
        patch["newsletter_opt_in"] = true;
        if (newsletterProspect) patch["prospect_id"] = newsletterProspect;
      }
      await deps.store.updateTraveler(traveler.id, patch);
      // the cabin's other travelers, as the lead gave them (Mark 2026-11-03): each on their own row, their passport number encrypted
      for (const { index, patch: matePatch } of applied.mates ?? []) {
        const mate = loaded.mates[index - 1];
        if (!mate?.id) continue;
        const own: Row = { ...matePatch, updated_at: now.toISOString() };
        const pp = applied.matePassports?.find((x) => x.index === index);
        if (pp) Object.assign(own, { passport_enc: encryptPii(pp.number, deps.piiKey), passport_last4: pp.last4 });
        await deps.store.updateTraveler(String(mate.id), own);
      }
      if (Object.keys(applied.formData).length) await deps.store.mergeFormData(traveler.id, (fd) => deepMerge(fd, applied.formData));
      // Mark 2026-11-07: an answer that differs from the file is not written over it; Mark is told and makes the change himself
      if (applied.corrections?.length) {
        const lines = applied.corrections.map((c) => `${c.who} — ${c.label}: the file says "${c.was}", the form says "${c.now}".`);
        void deps.notify({
          title: `Paperwork correction: ${personName(traveler) || signerName}`,
          body: `${guestGroupName(loaded.group)} — ${docKey.replace(/^\d+-/, "")}. ${lines.join(" ")} Nothing on the file was changed. The booking is already made (Mark 2026-11-07): make the correction in the group file and with the cruise line and every vendor it concerns.`,
          groupId: loaded.group.id,
        }).catch((err: unknown) => deps.warn({ err: err instanceof Error ? err.message : String(err) }, "paperwork: the correction notice failed"));
      }
    } catch (err) {
      await deps.store.deleteSignature(saved.id).catch(() => undefined);
      deps.warn({ err: err instanceof Error ? err.message : String(err), group: loaded.group.id }, "paperwork: saving the traveler's answers failed; the signature was removed");
      return reply(500, { success: false, error: "Something went wrong on our side and nothing was saved. Please try again in a minute." });
    }
  }

  // The signed copy, with its evidence page, sealed when the server has a certificate. A failure here never undoes a
  // valid signature: the hash and answers are stored.
  let pdfSaved = true;
  try {
    const base = {
      businessName: BUSINESS.legalName, title: doc.title, blocks: fillBlocks(doc, stored, now),
      signerName, signerRole: spec.signerRole, signedAt: now, docVersion: doc.version, contentSha256: doc.sha256,
      signatureId: saved.id, agentCountersignPending: !!spec.agentCountersign, advisor: advisorOf(loaded.traveler), logo: deps.logo,
    };
    const audit = auditFor(loaded, { ip: meta.ip, ua: meta.ua, at: now, seal: deps.seal });
    let bytes = await deps.renderPdf({ ...base, audit });
    let sealed = false;
    if (deps.seal) {
      try {
        bytes = await deps.seal.seal(bytes, { reason: `Signed copy: ${doc.title}`, contactInfo: BUSINESS.email, name: BUSINESS.legalName, location: BUSINESS.arbitrationCity }, now);
        sealed = true;
      } catch (err) {
        // The copy must not claim a seal it does not carry: render again saying so.
        deps.warn({ err: err instanceof Error ? err.message : String(err), signature: saved.id }, "paperwork: the signed copy could not be sealed; saved unsealed");
        bytes = await deps.renderPdf({ ...base, audit: { ...audit, seal: null } });
      }
    }
    const path = `signatures/${loaded.group.id}/${saved.id}.pdf`;
    await deps.store.uploadPdf(path, bytes);
    await deps.store.setSignaturePdf(saved.id, path, { sealed, seal_fingerprint: sealed && deps.seal ? deps.seal.fingerprint : null });
  } catch (err) {
    pdfSaved = false;
    deps.warn({ err: err instanceof Error ? err.message : String(err), signature: saved.id }, "paperwork: the signed copy could not be saved (the signature itself is recorded)");
  }

  // Mark 2026-11-14: the lead's traveler information form names the cabin's other adults and their email; each gets a link of their own
  if (traveler && loaded.kind === "traveler" && traveler.is_lead && docKey === "15-emergency-contact-form") {
    try { await sendCompanionLinks(deps, loaded.group, traveler); } catch (err) {
      deps.warn({ err: err instanceof Error ? err.message : String(err), group: loaded.group.id }, "paperwork: the second adult's link could not be sent (the signature is recorded)");
    }
  }
  if (complete) {
    // One notice per signer, on the last signature. The organizer's contract also waits for Mark's countersignature.
    const card = cardOf(traveler);
    const cardNote = loaded.kind === "traveler" && card.holder === "other"
      ? ` The credit card authorization is ${card.name || "the card's owner"}'s to sign${signedKeys.has(CARD_DOCUMENT) ? " (signed)" : traveler?.card_link_sent_at ? " (their link was emailed)" : " (their link has NOT been emailed yet)"}.`
      : "";
    void deps.notify(loaded.kind === "cardholder"
      ? { title: `Card authorization signed: ${signerName}`, body: `${guestGroupName(loaded.group)} — the card for ${personName(traveler) || "the lead"}'s cabin, signed by its owner.`, groupId: loaded.group.id }
      : traveler
        ? { title: `Paperwork returned: ${personName(traveler) || signerName}`, body: `${guestGroupName(loaded.group)} — all ${loaded.packet.length} documents signed.${cardNote}`, groupId: loaded.group.id }
        : { title: `Group contract signed: ${signerName}`, body: `${guestGroupName(loaded.group)} — the organizer signed. Your countersignature is still to do.`, groupId: loaded.group.id },
    ).catch((err: unknown) => deps.warn({ err: err instanceof Error ? err.message : String(err) }, "paperwork: the completion notice failed"));
  }

  // The refreshed packet: the documents after this one may now show what was just entered (and so carry a new hash).
  let again = await loadByToken(deps, token);
  // Mark 2026-10-25: the signer keeps their own copies. One email on the last signature, with a long-lived link per document.
  if (complete && again) {
    try { await sendCopies(deps, again); again = (await loadByToken(deps, token)) ?? again; } catch (err) {
      deps.warn({ err: err instanceof Error ? err.message : String(err), group: loaded.group.id }, "paperwork: the signer's copies email failed (the signatures are recorded)");
    }
    // Mark 2026-10-31: the passport and travel document checklist, prepared from the file, goes out on its own right after
    if (again.kind === "traveler" && again.traveler) {
      try { await sendChecklist(deps, again.group, again.traveler); again = (await loadByToken(deps, token)) ?? again; } catch (err) {
        deps.warn({ err: err instanceof Error ? err.message : String(err), group: loaded.group.id }, "paperwork: the checklist email failed (the signatures are recorded)");
      }
    }
  }
  return reply(200, {
    success: true, signed: docKey, complete, pdf_saved: pdfSaved,
    ...(again ? { packet: publicPacket(again, deps) } : {}),
  });
}

/** The evidence page's facts, read from the file at the moment of signing. */
function auditFor(loaded: Loaded, m: { ip?: string; ua?: string; at: Date; seal: Sealer | null }): AuditInfo {
  const t = loaded.traveler; const g = loaded.group;
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  if (loaded.kind === "cardholder" && t) {
    return {
      signerEmail: cardOf(t).email || null, linkSentAt: str(t.card_link_sent_at), firstOpenedAt: str(t.card_form_opened_at) ?? m.at.toISOString(),
      consentAt: consentOf(loaded), consentVersion: str(t.card_esign_consent_version), consentIp: str(t.card_esign_consent_ip),
      ip: m.ip?.trim() || null, ua: (m.ua ?? "").trim().slice(0, 300) || null,
      seal: m.seal ? { fingerprint: m.seal.fingerprint, subject: m.seal.subject } : null,
    };
  }
  return {
    signerEmail: str(t ? t.email : g.organizer_email),
    linkSentAt: str(t ? t.form_sent_at : g.organizer_link_sent_at),
    firstOpenedAt: str(t ? t.form_opened_at : g.organizer_form_opened_at) ?? m.at.toISOString(),
    consentAt: consentOf(loaded),
    consentVersion: str(t ? t.esign_consent_version : g.organizer_esign_consent_version),
    consentIp: str(t ? t.esign_consent_ip : g.organizer_esign_consent_ip),
    ip: m.ip?.trim() || null,
    ua: (m.ua ?? "").trim().slice(0, 300) || null,
    seal: m.seal ? { fingerprint: m.seal.fingerprint, subject: m.seal.subject } : null,
  };
}

// ── The signer's own copies (Mark 2026-10-25) ─────────────────────────────────

export function copiesUrl(publicSite: string, token: string, signatureId: string): string {
  return `${publicSite.replace(/\/$/, "")}/api/forms/copies/${token}/${signatureId}.pdf`;
}

/** Mark 2026-11-14 ("there should be an option to download all at once"): every signed copy of this link, in one ZIP file. */
export function copiesAllUrl(publicSite: string, token: string): string {
  return `${publicSite.replace(/\/$/, "")}/api/forms/copies/${token}/all.zip`;
}

/** The email that carries the signer's copies: warm, one tip, the facts. Mark's register (a laugh and a cruise-smart tip in every beat). */
export function copiesEmail(input: { lang: "en" | "es"; firstName: string; groupName: string; trip: string; noCruise?: boolean; docs: Array<{ title: string; url: string }>; sealed: boolean; allUrl?: string }): { subject: string; text: string; html: string } {
  const es = input.lang === "es"; const n = input.docs.length;
  // one link for all of them, offered first, when there is more than one
  const all = input.allUrl && n > 1 ? { label: es ? `Descargar los ${n} documentos en un solo archivo (ZIP)` : `Download all ${n} documents in one file (ZIP)`, url: input.allUrl } : null;
  const hello = es ? (input.firstName ? `Hola ${input.firstName},` : "Hola,") : (input.firstName ? `Hi ${input.firstName},` : "Hi,");
  const opening = es
    ? `¡Firmado, sellado… y entregado! ${n === 1 ? "Su documento" : `Los ${n} documentos`} de ${input.trip} ${n === 1 ? "está listo" : "están listos"}. Aquí ${n === 1 ? "tiene su copia" : "tiene sus copias, un PDF por documento"}:`
    : `Signed, sealed… and here it is, delivered! ${n === 1 ? "Your document" : `All ${n} documents`} for ${input.trip} ${n === 1 ? "is" : "are"} done. ${n === 1 ? "Your copy is" : "Your copies are"} below${n === 1 ? "" : ", one PDF each"}:`;
  const traveler = input.noCruise === true;   // nobody is called a cruiser on a trip with no cruise
  const tip = es
    ? `Consejo de ${traveler ? "viajero" : "crucerista"}: guárdelos en la misma carpeta que la copia de su pasaporte, así todo el viaje vive en un solo lugar.`
    : `Smart-${traveler ? "traveler" : "cruiser"} tip: save them in the same folder as your passport scan, so the whole trip lives in one place.`;
  const seal = input.sealed
    ? (es ? "Cada PDF lleva nuestro sello digital: cualquier cambio al archivo después de hoy quedaría a la vista. Los enlaces son solo suyos; por favor no los reenvíe."
          : "Each PDF is sealed with our certificate, which means any change to the file after today would show. The links are yours alone, so please don't forward them.")
    : (es ? "Los enlaces son solo suyos; por favor no los reenvíe." : "The links are yours alone, so please don't forward them.");
  const fix = es ? `¿Algo que corregir? Responda a este correo o llame al ${BUSINESS.phone} y lo resolvemos juntos.` : `Spot something that needs fixing? Reply to this email or call ${BUSINESS.phone}, and we'll sort it together.`;
  const bye = traveler ? (es ? "¡Buen viaje!" : "Safe travels!") : es ? "¡Nos vemos a bordo!" : "See you on board!";
  const sign = [BUSINESS.agentName, BUSINESS.tradeName, BUSINESS.contactLine.split(" · ").slice(1).join(" · ")]; // Mark 2026-10-30: the signature reads "Still Afloat Cruising"
  const text = [hello, opening, ...(all ? [`${all.label}\n${all.url}`] : []), ...input.docs.map((d) => `${d.title}\n${d.url}`), tip, seal, fix, bye, sign.join("\n")].join("\n\n") + "\n";
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#07183f">`
    + `<p>${esc(hello)}</p><p>${esc(opening)}</p>`
    + (all ? `<p><a href="${esc(all.url)}" style="font-weight:bold">${esc(all.label)}</a></p>` : "")
    + `<ul>${input.docs.map((d) => `<li><a href="${esc(d.url)}">${esc(d.title)}</a></li>`).join("")}</ul>`
    + `<p>${esc(tip)}</p><p>${esc(seal)}</p><p>${esc(fix)}</p><p>${esc(bye)}</p><p>${sign.map(esc).join("<br>")}</p></div>`;
  return { subject: es ? `Sus documentos firmados: ${input.groupName}` : `Your signed paperwork for ${input.groupName}`, text, html };
}

/** On the last signature: a long-lived copies link is issued, the email goes to the address on file, and the send is logged. */
async function sendCopies(deps: FormsDeps, loaded: Loaded): Promise<void> {
  const t = loaded.traveler; const g = loaded.group;
  const owner = loaded.kind === "cardholder"; // the card's owner gets their own copy at the address the lead gave (Mark 2026-10-30)
  const to = owner ? cardOf(t).email : String((t ? t.email : g.organizer_email) ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) {
    deps.warn({ group: g.id, traveler: t?.id ?? null }, "paperwork: packet complete but no email address on file for the signer's copies");
    return;
  }
  const now = deps.now().toISOString();
  const { token, hash } = issueToken();
  if (owner && t) await deps.store.updateTraveler(t.id, { card_copies_token_hash: hash, card_copies_sent_at: now });
  else if (t) await deps.store.updateTraveler(t.id, { copies_token_hash: hash, copies_sent_at: now });
  else await deps.store.updateGroup(g.id, { organizer_copies_token_hash: hash, organizer_copies_sent_at: now });
  const docs = loaded.packet.map((key) => ({ key, sig: loaded.signed.get(key) })).filter((d): d is { key: string; sig: Row } => !!d.sig)
    .map((d) => ({ title: renderDocument(d.key, loaded.ctx).title, url: copiesUrl(deps.publicSite, token, String(d.sig.id)) }));
  const when = fmtLong(g.sail_date);
  const trip = noCruise(g) ? tripWords(g, loaded.ctx.lang) : [guestGroupName(g), [displayName(g.ship_name), when ? (loaded.ctx.lang === "es" ? `zarpa ${when}` : `sailing ${when}`) : ""].filter(Boolean).join(", ")].filter(Boolean).join(" — ");
  const mail = copiesEmail({ lang: loaded.ctx.lang, firstName: owner ? firstOf(cardOf(t).name) : String((t ? t.first_name : g.organizer_name) ?? ""), groupName: guestGroupName(g), trip, noCruise: noCruise(g), docs, sealed: !!deps.seal, allUrl: copiesAllUrl(deps.publicSite, token) });
  const ok = await deps.mail({ to, subject: mail.subject, html: mail.html, text: mail.text });
  await deps.store.logMessage({
    group_id: g.id, cabin_id: t?.cabin_id ?? null, traveler_id: t?.id ?? null, audience: "client", template: owner ? "paperwork-copies-cardholder" : "paperwork-copies",
    to_email: to, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? now : null, error: ok ? null : "mail sender refused or was unreachable",
  });
  if (!ok) {
    if (owner && t) await deps.store.updateTraveler(t.id, { card_copies_sent_at: null });
    else if (t) await deps.store.updateTraveler(t.id, { copies_sent_at: null });
    else await deps.store.updateGroup(g.id, { organizer_copies_sent_at: null });
  }
}

// ── Mark 2026-10-31: the passport and travel document checklist, prepared from the file, emailed on its own, never signed ──

const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function checklistUrl(publicSite: string, token: string): string {
  return `${publicSite.replace(/\/$/, "")}/api/forms/checklist/${token}.pdf`;
}

/** The email that carries the checklist: what we filled in, what is theirs, one tip, the link. */
export function checklistEmail(input: { lang: "en" | "es"; firstName: string; groupName: string; trip: string; noCruise?: boolean; url: string }): { subject: string; text: string; html: string } {
  const es = input.lang === "es";
  const hello = es ? (input.firstName ? `Hola ${input.firstName},` : "Hola,") : (input.firstName ? `Hi ${input.firstName},` : "Hi,");
  const lines = es
    ? [
        `Aquí está su lista de pasaporte y documentos de viaje para ${input.trip}. Ya llenamos lo que sabemos: su pasaporte en nuestro expediente, lo que cada país del itinerario pide a un viajero de EE. UU. (visas y vacunas), su elección de seguro de viaje y su contacto de emergencia. El resto es suyo para ir marcando.`,
        input.url,
        `Consejo de ${input.noCruise ? "viajero" : "crucerista"}: imprímala y guárdela con su pasaporte. Es la única lista que se acorta a medida que se acerca el ${input.noCruise ? "viaje" : "crucero"}.`,
        `El enlace es solo suyo. Muestra la lista tal como está hoy y se actualiza cuando algo cambia en su expediente. ¿Preguntas? Responda a este correo o llame al ${BUSINESS.phone}.`,
      ]
    : [
        `Here is your passport and travel document checklist for ${input.trip}. We filled in what we already know: your passport on file, what each country on the itinerary asks of a U.S. traveler (visas and vaccinations), your travel insurance choice and your emergency contact. The rest is yours to tick off as you go.`,
        input.url,
        `Smart-${input.noCruise ? "traveler" : "cruiser"} tip: print it and keep it with your passport. It is the one list that gets shorter as the ${input.noCruise ? "trip" : "sailing"} gets closer.`,
        `The link is yours alone. It shows the checklist as it stands today and is updated whenever something on your file changes. Questions? Reply to this email or call ${BUSINESS.phone}.`,
      ];
  const sign = [BUSINESS.agentName, BUSINESS.tradeName, BUSINESS.contactLine.split(" · ").slice(1).join(" · ")];
  const text = `${[hello, ...lines].join("\n\n")}\n\n${sign.join("\n")}\n`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#07183f"><p>${esc(hello)}</p>${lines
    .map((l) => (l === input.url ? `<p><a href="${esc(l)}">${esc(l)}</a></p>` : `<p>${esc(l)}</p>`)).join("")}<p>${sign.map(esc).join("<br>")}</p></div>`;
  return { subject: es ? `Su lista de pasaporte y documentos de viaje: ${input.groupName}` : `Your passport and travel document checklist: ${input.groupName}`, text, html };
}

/** A new checklist link for a traveler, emailed to the address on their file (the earlier link stops working). A refused email
 *  (this box's test-address rule, or the sender down) leaves the link usable and marks it unsent. true = the email went out. */
export async function sendChecklist(deps: FormsDeps, group: Row, traveler: Row): Promise<boolean> {
  const to = String(traveler.email ?? "").trim();
  if (!EMAIL_OK.test(to)) {
    deps.warn({ group: group.id, traveler: traveler.id }, "paperwork: no email address on file for the traveler's checklist");
    return false;
  }
  const now = deps.now().toISOString();
  const { token, hash } = issueToken();
  await deps.store.updateTraveler(traveler.id, { checklist_token_hash: hash, checklist_sent_at: now });
  const when = fmtLong(group.sail_date);
  const lang: "en" | "es" = traveler.lang === "es" ? "es" : "en";
  const trip = noCruise(group) ? tripWords(group, lang) : [guestGroupName(group), [displayName(group.ship_name), when ? (lang === "es" ? `zarpa ${when}` : `sailing ${when}`) : ""].filter(Boolean).join(", ")].filter(Boolean).join(" — ");
  const mail = checklistEmail({ lang, firstName: String(traveler.first_name ?? ""), groupName: guestGroupName(group), trip, noCruise: noCruise(group), url: checklistUrl(deps.publicSite, token) });
  const ok = await deps.mail({ to, subject: mail.subject, html: mail.html, text: mail.text });
  await deps.store.logMessage({
    group_id: group.id, cabin_id: traveler.cabin_id ?? null, traveler_id: traveler.id, audience: "client", template: "paperwork-checklist",
    to_email: to, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? now : null, error: ok ? null : "mail sender refused or was unreachable",
  });
  if (!ok) {
    await deps.store.updateTraveler(traveler.id, { checklist_sent_at: null });
    deps.warn({ group: group.id, traveler: traveler.id }, "paperwork: the checklist email did not go out (the link itself is stored and works)");
  }
  return ok;
}

/** GET /api/forms/checklist/:token.pdf — the traveler's checklist as it stands today, prepared from the file. */
export async function getChecklistPdf(deps: FormsDeps, token: unknown): Promise<{ status: 200; bytes: Uint8Array; filename: string } | Reply> {
  const tok = typeof token === "string" ? token.replace(/\.pdf$/i, "") : token;
  if (!looksLikeLinkToken(tok)) return NOT_FOUND;
  const t = await deps.store.travelerByChecklistHash(hashLinkToken(tok));
  if (!t) return NOT_FOUND;
  const group = await deps.store.group(t.group_id);
  if (!group || group.status === "cancelled") return NOT_FOUND;
  const [cabins, travelers] = await Promise.all([deps.store.cabins(group.id), deps.store.travelers(group.id)]);
  const checks = await travelChecks(deps, group);
  const now = deps.now();
  const ctx = buildCtx({ business: BUSINESS, group, cabins, travelers, traveler: t, now, ...checks });
  return { status: 200, bytes: await formPdf(deps, CHECKLIST_DOCUMENT, ctx, {}, fmtLong(now.toISOString()), ""), filename: "passport-and-travel-document-checklist.pdf" };
}

/** The copies link's owner: a traveler, or the group's organizer. */
async function loadByCopiesToken(deps: FormsDeps, token: unknown): Promise<Loaded | null> {
  if (!looksLikeLinkToken(token)) return null;
  const hash = hashLinkToken(token);
  const owner = await deps.store.travelerByCopiesHash(hash);
  const now = deps.now();
  if (owner) {
    const group = await deps.store.group(owner.group_id);
    if (!group || group.status === "cancelled") return null;
    const [cabins, travelers] = await Promise.all([deps.store.cabins(group.id), deps.store.travelers(group.id)]);
    const t = withLeadsChoices(owner, travelers);
    const ctx = buildCtx({ business: BUSINESS, group, cabins, travelers, traveler: t, now });
    const sigs = await deps.store.signaturesFor({ groupId: group.id, travelerId: t.id });
    return { kind: "traveler", group, traveler: t, cabin: ctx.cabin, mates: ctx.mates, ctx, packet: packetFor({ group, cabin: ctx.cabin, traveler: t, travelers }), signed: new Map(sigs.map((s) => [s.doc_key as string, s])) };
  }
  const lead = await deps.store.travelerByCardCopiesHash(hash);
  if (lead) {
    const group = await deps.store.group(lead.group_id);
    if (!group || group.status === "cancelled") return null;
    const [cabins, travelers] = await Promise.all([deps.store.cabins(group.id), deps.store.travelers(group.id)]);
    const ctx = { ...buildCtx({ business: BUSINESS, group, cabins, travelers, traveler: lead, now }), cardholderSigner: true };
    const sigs = await deps.store.signaturesFor({ groupId: group.id, travelerId: lead.id });
    return { kind: "cardholder", group, traveler: lead, cabin: ctx.cabin, mates: ctx.mates, ctx, packet: packetFor({ group, cardholder: true }), signed: new Map(sigs.map((s) => [s.doc_key as string, s])) };
  }
  const group = await deps.store.groupByOrganizerCopiesHash(hash);
  if (!group || group.status === "cancelled") return null;
  const [cabins, travelers] = await Promise.all([deps.store.cabins(group.id), deps.store.travelers(group.id)]);
  const ctx = buildCtx({ business: BUSINESS, group, cabins, travelers, traveler: null, now });
  const sigs = await deps.store.signaturesFor({ groupId: group.id, travelerId: null });
  return { kind: "organizer", group, traveler: null, cabin: null, mates: [], ctx, packet: packetFor({ group, organizer: true }), signed: new Map(sigs.map((s) => [s.doc_key as string, s])) };
}

/** GET /api/forms/copies/:token — the signer's signed documents, each with its download link. */
export async function getCopies(deps: FormsDeps, token: unknown): Promise<Reply> {
  const loaded = await loadByCopiesToken(deps, token);
  if (!loaded) return NOT_FOUND;
  const tok = String(token);
  const docs = loaded.packet.map((key) => ({ key, sig: loaded.signed.get(key) })).filter((d): d is { key: string; sig: Row } => !!d.sig)
    .map((d) => ({ id: String(d.sig.id), title: renderDocument(d.key, loaded.ctx).title, signed_at: d.sig.signed_at ?? null, sealed: !!d.sig.sealed, url: copiesUrl(deps.publicSite, tok, String(d.sig.id)) }));
  return reply(200, { success: true, group: { name: guestGroupName(loaded.group) || null }, docs, ...(docs.length > 1 ? { all_url: copiesAllUrl(deps.publicSite, tok) } : {}) });
}

/** GET /api/forms/copies/:token/all.zip — every signed copy that belongs to this link's owner, in one file. The PDFs are stored
 *  as they are (a sealed copy stays sealed). One that cannot be read fails the whole download: a partial set would look complete. */
export async function getCopiesZip(deps: FormsDeps, token: unknown): Promise<{ status: 200; bytes: Buffer; filename: string } | Reply> {
  const loaded = await loadByCopiesToken(deps, token);
  if (!loaded) return NOT_FOUND;
  const signed = loaded.packet.map((key) => ({ key, sig: loaded.signed.get(key) })).filter((d): d is { key: string; sig: Row } => !!d.sig && typeof d.sig.pdf_path === "string" && !!d.sig.pdf_path);
  if (!signed.length) return NOT_FOUND;
  const files: Array<{ name: string; bytes: Uint8Array }> = [];
  for (const [i, d] of signed.entries()) {
    const bytes = await deps.store.downloadPdf(String(d.sig.pdf_path));
    if (!bytes) return reply(503, { success: false, error: "Your copies are not available right now. Please try again in a minute." });
    files.push({ name: zipName(`${i + 1} ${renderDocument(d.key, loaded.ctx).title} signed.pdf`), bytes });
  }
  return { status: 200, bytes: zipStored(files, deps.now()), filename: zipName(`${guestGroupName(loaded.group) || "Signed paperwork"} signed paperwork.zip`) };
}

// ── Mark's own PDF of a document, filled in (Mark 2026-10-27: "show the client the actual populated document") ──

/** What the page sends to be shown: known names only, plain values only, nothing long. Nothing here is kept. */
function previewInput(raw: unknown): Answers {
  const out: Answers = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z0-9_]{1,40}$/.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 1000);
    else if (typeof v === "boolean") out[k] = v;
    else if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string").slice(0, 20).map((x) => x.slice(0, 100));
  }
  return out;
}

/** The clean printed form of one document (lib/group-form-pdf.ts) with these answers, this date and, once typed, this name. */
async function formPdf(deps: Pick<FormsDeps, "logo">, key: string, ctx: DocCtx, answers: Answers, today: string, signer: string, onMark?: (m: FormMark) => void): Promise<Uint8Array> {
  const { spec, blocks: plain } = blocksFor(key, ctx, { paper: true });
  const advisor = advisorOf(ctx.traveler);
  const blocks = signAgent(plain, advisor ? { name: advisor.name, date: fmtLong(advisor.signedAt) } : null);
  return renderFormPdf({ title: spec.title, businessName: BUSINESS.legalName, blocks, answers, today, ...(signer ? { signer } : {}), logo: deps.logo, ...(onMark ? { onMark } : {}) });
}

/** POST /api/forms/:token/preview — one document of this link's packet as its clean printed form, filled in with what the client
 *  has typed so far. The answers to the documents before it are read as they will be on the file once those are signed (the
 *  traveler form's address and birth date fill the waiver's), so the form shows what will be signed. Nothing is saved. With the
 *  bytes come the marks: where the client's own boxes and signature line sit, so the page lays its tick and name box right there. */
export async function previewDocument(deps: FormsDeps, token: unknown, body: { doc_key?: unknown; answers?: unknown; signer_name?: unknown }): Promise<{ status: 200; bytes: Uint8Array; key: string; marks: FormMark[] } | Reply> {
  const loaded = await loadByToken(deps, token);
  if (!loaded) return NOT_FOUND;
  const key = typeof body.doc_key === "string" ? body.doc_key : "";
  if (!loaded.packet.includes(key)) return reply(404, { success: false, error: "That document is not part of this paperwork." });
  const typed = previewInput(signerAnswers(loaded, body.answers));
  const now = deps.now();

  let ctx: DocCtx = loaded.ctx;
  for (const earlier of loaded.packet.slice(0, loaded.packet.indexOf(key))) {
    if (loaded.signed.has(earlier) || !ctx.traveler) continue;
    const applied = applyAnswers(renderDocument(earlier, ctx), typed, ctx);
    if (!applied.ok) continue;
    const t = ctx.traveler;
    const mates = ctx.mates.map((m, i) => {
      const own = applied.mates?.find((x) => x.index === i + 1);
      const pp = applied.matePassports?.find((x) => x.index === i + 1);
      return own || pp ? { ...m, ...(own?.patch ?? {}), ...(pp ? { passport_last4: pp.last4 } : {}) } : m;
    });
    ctx = { ...ctx, mates, traveler: { ...t, ...applied.travelerPatch, form_data: mergeDeep((t["form_data"] as Row) ?? {}, applied.formData) } };
  }
  const doc = renderDocument(key, ctx);
  let own: Answers = {};
  for (const f of doc.fields) if (typed[f.name] !== undefined) own[f.name] = typed[f.name]!;
  // Mark 2026-11-14 ("the cc auth says N/A instead of transferring the details from the booking"): whose card it is was answered and kept
  // on the file when its screen was left, so the form shown reads it from there when the page did not send it again; and the lines the
  // file fills (the traveler's own card: name, billing address, phone, email) show even while another line is still empty or refused.
  if (key === CARD_DOCUMENT && loaded.kind === "traveler" && own["cardholder"] === undefined) { const holder = cardOf(loaded.traveler).holder; if (holder) own["cardholder"] = holder; }
  const filled = DOC_SPECS[key]?.complete;
  if (filled) own = filled(own, ctx);
  // shown as it will be kept: a passport or licence number never in full
  const applied = applyAnswers(doc, own, ctx);
  const answers: Answers = applied.ok ? applied.answers : { ...own, ...(typeof own["passport_number"] === "string" ? { passport_number: "" } : {}), ...(typeof own["dl_number"] === "string" ? { dl_number: "" } : {}) };
  // the name typed to sign goes on the client's signature line (only a first and last name, as the signing itself asks)
  const name = typeof body.signer_name === "string" ? body.signer_name.replace(/\s+/g, " ").trim().slice(0, 120) : "";
  const signer = SIGNER_NAME.test(name) && name.split(" ").length >= 2 ? name : "";
  const marks: FormMark[] = [];
  const fieldNames = new Set(doc.fields.map((f) => f.name));
  const bytes = await formPdf(deps, key, ctx, answers, fmtLong(now.toISOString()), signer, (m) => { if (m.kind === "sig" || fieldNames.has(m.field)) marks.push(m); });
  return { status: 200, bytes, key, marks };
}

/** GET /api/forms/:token/document/:key — one document of this link's packet as its clean printed form: signed, as it was signed
 *  (the answers kept with the signature, the name and the day); not yet signed, with what the file already holds. */
export async function documentPdf(deps: FormsDeps, token: unknown, docKey: unknown): Promise<{ status: 200; bytes: Uint8Array; key: string } | Reply> {
  const loaded = await loadByToken(deps, token);
  if (!loaded) return NOT_FOUND;
  const key = typeof docKey === "string" ? docKey.replace(/\.pdf$/i, "") : "";
  // Mark 2026-10-31: the passport checklist is a traveler's to read and print from their page, though it is never signed
  if (key === CHECKLIST_DOCUMENT && loaded.kind === "traveler") return { status: 200, bytes: await formPdf(deps, key, loaded.ctx, {}, fmtLong(deps.now().toISOString()), ""), key };
  if (!loaded.packet.includes(key)) return reply(404, { success: false, error: "That document is not part of this paperwork." });
  const sig = loaded.signed.get(key);
  if (sig) {
    const answers = (sig["answers"] && typeof sig["answers"] === "object" ? sig["answers"] : {}) as Answers;
    return { status: 200, bytes: await formPdf(deps, key, loaded.ctx, answers, fmtLong(String(sig["signed_at"] ?? "")), String(sig["signer_name"] ?? "")), key };
  }
  let answers: Answers = {};
  for (const f of renderDocument(key, loaded.ctx).fields) {
    const v = prefillValue(f, loaded.ctx);
    if (v !== undefined) answers[f.name] = v;
  }
  // Mark 2026-11-14 ("I opened up the view or print for the cc auth. the cardholder info is blank"): the printed copy fills the same
  // lines from the file as the page does (whose card it is, then the cardholder's name, billing address, phone and email).
  if (key === CARD_DOCUMENT && loaded.kind === "traveler" && answers["cardholder"] === undefined) { const holder = cardOf(loaded.traveler).holder; if (holder) answers["cardholder"] = holder; }
  const filled = DOC_SPECS[key]?.complete;
  if (filled) answers = filled(answers, loaded.ctx);
  return { status: 200, bytes: await formPdf(deps, key, loaded.ctx, answers, fmtLong(deps.now().toISOString()), ""), key };
}

function mergeDeep(a: Row, b: Row): Row {
  const out: Row = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k]) ? mergeDeep(out[k] as Row, v as Row) : v;
  }
  return out;
}

/** GET /api/forms/copies/:token/:sid.pdf — one signed copy, only when it belongs to this link's owner. */
export async function getCopyPdf(deps: FormsDeps, token: unknown, signatureId: unknown): Promise<{ status: 200; bytes: Buffer; filename: string } | Reply> {
  const loaded = await loadByCopiesToken(deps, token);
  if (!loaded) return NOT_FOUND;
  const sid = typeof signatureId === "string" ? signatureId.replace(/\.pdf$/i, "") : "";
  const sig = [...loaded.signed.values()].find((s) => String(s.id) === sid);
  if (!sig || typeof sig.pdf_path !== "string" || !sig.pdf_path) return NOT_FOUND;
  const bytes = await deps.store.downloadPdf(sig.pdf_path);
  if (!bytes) return reply(503, { success: false, error: "That copy is not available right now. Please try again in a minute." });
  return { status: 200, bytes, filename: `${String(sig.doc_key)}-signed.pdf` };
}

// ── Dashboard side: links ─────────────────────────────────────────────────────

export function formUrl(publicSite: string, token: string): string {
  return `${publicSite.replace(/\/$/, "")}/forms.html?t=${token}`;
}

/** A new token for a traveler. The old link stops working the moment this is stored. */
export function issueToken(): { token: string; hash: string } {
  const token = newLinkToken();
  return { token, hash: hashLinkToken(token) };
}

/** The plain, short email that carries a traveler's link. The business signature is the legal name. */
export function linkEmail(input: { firstName: string; groupName: string; noCruise?: boolean; ship: string | null; sailDate: string | null; url: string }): { subject: string; text: string; html: string } {
  const when = fmtLong(input.sailDate);
  const trip = [input.groupName, [displayName(input.ship), when ? `${input.noCruise ? "starting" : "sailing"} ${when}` : ""].filter(Boolean).join(", ")].filter(Boolean).join(" — ");
  const hello = input.firstName ? `Hello ${input.firstName},` : "Hello,";
  const lines = [
    hello,
    `Please complete your travel paperwork for ${trip} using your private link:`,
    input.url,
    "It takes about ten minutes, and it helps to have your passport handy. The link is only for you, so please do not forward it.",
    `Questions? Reply to this email or call ${BUSINESS.phone}.`,
  ];
  const sign = [BUSINESS.agentName, BUSINESS.tradeName, BUSINESS.contactLine.split(" · ").slice(1).join(" · ")]; // Mark 2026-10-30: the signature reads "Still Afloat Cruising"
  const text = `${lines.join("\n\n")}\n\n${sign.join("\n")}\n`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#07183f">${lines
    .map((l) => (l === input.url ? `<p><a href="${esc(l)}">${esc(l)}</a></p>` : `<p>${esc(l)}</p>`)).join("")}<p>${sign.map(esc).join("<br>")}</p></div>`;
  return { subject: `Your travel paperwork for ${input.groupName}`, text, html };
}

/** The dev box emails only the addresses it is told are test addresses (Mark 2026-10-08). */
export function mailAllowed(to: string, allow: string | undefined): boolean {
  if (!allow || !allow.trim()) return true; // prod: any traveler's own address on the file
  const list = allow.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const addr = to.trim().toLowerCase();
  return list.some((x) => (x.startsWith("@") ? addr.endsWith(x) : addr === x));
}

// ── Dashboard side: who has signed what ───────────────────────────────────────

/** The card for a lead's booking: whose, and where the owner's own signing stands (null: not a cabin's lead). */
export interface CardStatus { holder: "me" | "other" | null; name: string | null; email: string | null; link_sent_at: string | null; signed: boolean }
export interface PacketStatus { required: string[]; signed: string[]; complete: boolean; /** the cabin's lead, when the lead signs for this traveler */ covered_by?: string; card?: CardStatus | null; checklist_sent_at?: string | null }

/** For each traveler (and the organizer), the documents asked for and the ones signed. */
export function packetStatuses(input: { group: Row; cabins: Row[]; travelers: Row[]; signatures: Row[] }): { travelers: Record<string, PacketStatus>; organizer: PacketStatus } {
  const out: Record<string, PacketStatus> = {};
  for (const t of input.travelers) {
    const cabin = input.cabins.find((c) => c.id === t.cabin_id) ?? null;
    const required = packetFor({ group: input.group, cabin, traveler: t, travelers: input.travelers });
    const signed = required.filter((k) => input.signatures.some((s) => s.traveler_id === t.id && s.doc_key === k));
    const card = cardOf(t);
    const lead = cabinLead(input.travelers, t, input.group);
    out[t.id] = {
      required, signed, complete: required.length > 0 && signed.length === required.length,
      ...(lead ? { covered_by: String(lead.id) } : {}),
      checklist_sent_at: t.checklist_sent_at ?? null,
      card: t.is_lead && cabin
        ? { holder: card.holder, name: card.name || null, email: card.email || null, link_sent_at: t.card_link_sent_at ?? null, signed: input.signatures.some((s) => s.traveler_id === t.id && s.doc_key === CARD_DOCUMENT) }
        : null,
    };
  }
  // a traveler the lead signs for is complete when the lead is
  for (const s of Object.values(out)) if (s.covered_by) s.complete = !!out[s.covered_by]?.complete;
  const required = packetFor({ group: input.group, organizer: true });
  const signed = required.filter((k) => input.signatures.some((s) => !s.traveler_id && s.signer_role === "organizer" && s.doc_key === k));
  return { travelers: out, organizer: { required, signed, complete: signed.length === required.length } };
}

// ── Whose card (Mark 2026-10-30): the lead says, and the owner of someone else's card gets a link of their own ──

/** The email that carries the card owner's link: who asked, what for, what the form takes, and that the number is never asked. */
export function cardLinkEmail(input: { name: string; leadName: string; groupName: string; noCruise?: boolean; ship: string | null; sailDate: string | null; url: string }): { subject: string; text: string; html: string } {
  const when = fmtLong(input.sailDate);
  const trip = [input.groupName, [displayName(input.ship), when ? `${input.noCruise ? "starting" : "sailing"} ${when}` : ""].filter(Boolean).join(", ")].filter(Boolean).join(" — ");
  const first = firstOf(input.name);
  const lines = [
    first ? `Hello ${first},` : "Hello,",
    `${input.leadName || "A traveler"} has asked that the deposit and the payments for ${trip} go on your card. Please fill in and sign the credit card authorization on your private link:`,
    input.url,
    "It asks for your name as it appears on the card, your billing address, the last four digits of the card and its expiry date (never the full number or the security code), and your driver's licence, which Cornerstone Collective uses to verify your identity. It takes about five minutes. The link is only for you, so please do not forward it.",
    `Questions? Reply to this email or call ${BUSINESS.phone}.`,
  ];
  const sign = [BUSINESS.agentName, BUSINESS.tradeName, BUSINESS.contactLine.split(" · ").slice(1).join(" · ")];
  const text = `${lines.join("\n\n")}\n\n${sign.join("\n")}\n`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#07183f">${lines
    .map((l) => (l === input.url ? `<p><a href="${esc(l)}">${esc(l)}</a></p>` : `<p>${esc(l)}</p>`)).join("")}<p>${sign.map(esc).join("<br>")}</p></div>`;
  return { subject: `Credit card authorization for ${input.leadName ? `${input.leadName}'s` : "a"} ${input.noCruise ? "trip" : "cruise booking"}`, text, html };
}

/** Mark 2026-11-14: another adult on the lead's cabin signs their own documents. Their link goes to the address the lead gave on the
 *  traveler information form, once, when the lead signs that form. A companion who already has a link, has no address, or owes
 *  nothing (a minor) is left alone. A refused email leaves the link stored, marks it unsent and tells Mark where to send it from. */
export async function sendCompanionLinks(deps: FormsDeps, group: Row, lead: Row): Promise<number> {
  if (!lead.is_lead || !lead.cabin_id) return 0;
  const [cabins, travelers] = await Promise.all([deps.store.cabins(group.id), deps.store.travelers(group.id)]);
  const cabin = cabins.find((c) => c.id === lead.cabin_id) ?? null;
  let sent = 0;
  for (const mate of travelers) {
    if (leadOfCabin(travelers, mate)?.id !== lead.id || !isAdultOn(mate.dob, group.sail_date)) continue;
    if (mate.form_token_hash || mate.form_sent_at || mate.form_submitted_at) continue;
    if (!packetFor({ group, cabin, traveler: mate, travelers }).length) continue;
    const to = String(mate.email ?? "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(to)) continue;
    const now = deps.now().toISOString();
    const { token, hash } = issueToken();
    await deps.store.updateTraveler(mate.id, { form_token_hash: hash, form_sent_at: now });
    const mail = linkEmail({ firstName: String(mate.first_name ?? ""), groupName: guestGroupName(group), noCruise: noCruise(group), ship: group.ship_name ?? null, sailDate: group.sail_date ?? null, url: formUrl(deps.publicSite, token) });
    const ok = await deps.mail({ to, subject: mail.subject, html: mail.html, text: mail.text });
    await deps.store.logMessage({
      group_id: group.id, cabin_id: mate.cabin_id ?? null, traveler_id: mate.id, audience: "client", template: "paperwork-link",
      to_email: to, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? now : null, error: ok ? null : "mail sender refused or was unreachable",
    });
    if (ok) { sent++; continue; }
    await deps.store.updateTraveler(mate.id, { form_sent_at: null });
    deps.warn({ group: group.id, traveler: mate.id }, "paperwork: the second adult's link email did not go out (the link itself is stored)");
    await deps.notify({
      title: `Paperwork link to send: ${personName(mate) || "the second adult"}`,
      body: `${guestGroupName(group)} — ${personName(mate) || "The second adult"} on ${personName(lead) || "the lead"}'s cabin signs their own terms, insurance document and waiver, and the email with their link did not go out (the mail sender refused it, or this box emails only its test addresses). Send it from Group details, Travelers, "Email link".`,
      groupId: group.id,
    }).catch((err: unknown) => deps.warn({ err: err instanceof Error ? err.message : String(err) }, "paperwork: the second adult's link notice failed"));
  }
  return sent;
}

/** A new link for the card's owner, emailed to the address the lead gave. The old link stops working the moment the new one is
 *  stored; a refused email (this box's test-address rule, or the sender down) leaves the link usable, marks it unsent, and tells
 *  Mark. true = the email went out. */
export async function sendCardLink(deps: FormsDeps, group: Row, lead: Row): Promise<boolean> {
  const card = cardOf(lead);
  if (card.holder !== "other" || !card.email) return false;
  const now = deps.now().toISOString();
  const { token, hash } = issueToken();
  await deps.store.updateTraveler(lead.id, { card_token_hash: hash, card_link_sent_at: now });
  const mail = cardLinkEmail({ name: card.name, leadName: personName(lead), groupName: guestGroupName(group), noCruise: noCruise(group), ship: group.ship_name ?? null, sailDate: group.sail_date ?? null, url: formUrl(deps.publicSite, token) });
  const ok = await deps.mail({ to: card.email, subject: mail.subject, html: mail.html, text: mail.text });
  await deps.store.logMessage({
    group_id: group.id, cabin_id: lead.cabin_id ?? null, traveler_id: lead.id, audience: "client", template: "card-link",
    to_email: card.email, subject: mail.subject, status: ok ? "sent" : "failed", sent_at: ok ? now : null, error: ok ? null : "mail sender refused or was unreachable",
  });
  if (!ok) {
    await deps.store.updateTraveler(lead.id, { card_link_sent_at: null });
    deps.warn({ group: group.id, traveler: lead.id }, "paperwork: the card owner's link email did not go out (the link itself is stored and works)");
    await deps.notify({
      title: `Card authorization link to send: ${card.name}`,
      body: `${guestGroupName(group)} — ${personName(lead)}'s booking is paid with ${card.name}'s card, and the email with their signing link did not go out (the mail sender refused it, or this box emails only its test addresses). Send it again from the group file.`,
      groupId: group.id,
    }).catch((err: unknown) => deps.warn({ err: err instanceof Error ? err.message : String(err) }, "paperwork: the card-link notice failed"));
  }
  return ok;
}

/** POST …/card — the lead says whose card pays: theirs (the card lines are theirs to fill and sign), or someone else's, named
 *  with an email, who then gets a link of their own. Kept on the file (form_data.card); the lead's packet follows. */
export async function chooseCardholder(deps: FormsDeps, token: unknown, body: { cardholder?: unknown; card_name?: unknown; card_email?: unknown }): Promise<Reply> {
  const loaded = await loadByToken(deps, token);
  if (!loaded || loaded.kind !== "traveler" || !loaded.traveler) return NOT_FOUND;
  const t = loaded.traveler;
  if (!t.is_lead || !loaded.cabin) return reply(400, { success: false, error: "Only the cabin's lead traveler authorizes the card for the booking." });
  if (!consentOf(loaded)) return reply(400, { success: false, code: "consent-required", error: "Please agree to signing electronically first: the box at the top of your paperwork." });
  const holder = body.cardholder === "me" || body.cardholder === "other" ? body.cardholder : "";
  // signed (by the lead, or by the card's owner on their own link): the answer stands; saying it again is fine, changing it is not
  if (loaded.signed.has(CARD_DOCUMENT)) {
    if (holder && holder === cardOf(t).holder) return reply(200, { success: true, holder, sent: null, packet: publicPacket(loaded, deps) });
    return reply(409, { success: false, code: "card-signed", error: "The credit card authorization for this booking is already signed, so whose card it is cannot change here." });
  }
  const name = typeof body.card_name === "string" ? body.card_name.replace(/\s+/g, " ").trim().slice(0, 120) : "";
  const email = typeof body.card_email === "string" ? body.card_email.trim().toLowerCase().slice(0, 200) : "";
  const errors: Record<string, string> = {};
  if (!holder) errors["cardholder"] = "Please choose one.";
  if (holder === "other") {
    if (!SIGNER_NAME.test(name) || name.split(" ").length < 2) errors["card_name"] = "The cardholder's first and last name, please.";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errors["card_email"] = "Please check the email address.";
  }
  if (Object.keys(errors).length) return reply(400, { success: false, error: "Please check the answers marked below.", fields: errors });
  const was = cardRow(t.form_data);
  const now = deps.now().toISOString();
  if (holder === "me") {
    // the lead's own card: the owner's lines come off the file and any link that went to someone else stops working
    await deps.store.updateTraveler(t.id, { card_token_hash: null, card_link_sent_at: null, updated_at: now });
    await deps.store.mergeFormData(t.id, (cur) => {
      const { name: _n, email: _e, ...rest } = cardRow(cur);
      return { ...cur, card: { ...rest, holder: "me" } };
    });
    const again = await loadByToken(deps, token);
    return reply(200, { success: true, holder, sent: null, ...(again ? { packet: publicPacket(again, deps) } : {}) });
  }
  const changed = was["holder"] !== "other" || String(was["email"] ?? "").trim().toLowerCase() !== email;
  await deps.store.mergeFormData(t.id, (cur) => ({ ...cur, card: { ...cardRow(cur), holder: "other", name, email } }));
  // a new owner or a new address gets a new link; an address that already has its link out is not emailed again
  let sent: boolean | null = null;
  if (changed || !t.card_link_sent_at) {
    const fresh = await loadByToken(deps, token);
    if (fresh?.traveler) sent = await sendCardLink(deps, fresh.group, fresh.traveler);
  }
  const again = await loadByToken(deps, token);
  return reply(200, { success: true, holder, sent, ...(again ? { packet: publicPacket(again, deps) } : {}) });
}

// ── The insurance choice (Mark 2026-10-30): made on the page after the video and the price; it decides the document that follows ──

/** POST …/insurance/choice — kept on the file (form_data.insurance.choice / .plan); the packet then carries 23 (the plan) or 07
 *  (the declination). Allianz needs one of the plans the page offered, word for word; the line's plan needs the line's rate on file. */
export async function chooseInsurance(deps: FormsDeps, token: unknown, body: { insurance_choice?: unknown; insurance_plan?: unknown; ins_provider?: unknown; ins_policy?: unknown }): Promise<Reply> {
  const loaded = await loadByToken(deps, token);
  if (!loaded || loaded.kind !== "traveler" || !loaded.traveler) return NOT_FOUND;
  if (!consentOf(loaded)) return reply(400, { success: false, code: "consent-required", error: "Please agree to signing electronically first: the box at the top of your paperwork." });
  if (INSURANCE_DOCUMENTS.some((k) => loaded.signed.has(k))) return reply(409, { success: false, code: "insurance-signed", error: "Your travel insurance document is already signed, so the choice cannot change here. Ask Mark to take that signature back if you need to change it." });
  // a choice made on the quote stands: whatever the page sends, the decision on the file is the one kept (only the details of an own policy are taken)
  const made = rowOf(rowOf(loaded.traveler.form_data)["insurance"]);
  const fromQuote = made["from_quote"] === true && (INSURANCE_CHOICES as readonly string[]).includes(made["choice"]);
  const choice = fromQuote ? String(made["choice"]) : typeof body.insurance_choice === "string" ? body.insurance_choice : "";
  if (!(INSURANCE_CHOICES as readonly string[]).includes(choice)) return reply(400, { success: false, error: "Please choose one of the options.", fields: { insurance_choice: "Please choose one." } });
  const pub = insurancePublic(loaded, deps);
  const quote = pub["quote"] as { status: string; plans: Row[] };
  let plan: string | null = fromQuote && typeof made["plan"] === "string" ? made["plan"] : null;
  if (choice === "quote" && !fromQuote) {
    const typed = typeof body.insurance_plan === "string" ? body.insurance_plan.replace(/\s+/g, " ").trim() : "";
    const offered = (quote.plans ?? []).map((p) => planLabel(p));
    if (!offered.length) return reply(400, { success: false, error: "There is no price to pick from yet. Please wait for the quote, or choose another option for now.", fields: { insurance_plan: "No plan to pick from yet." } });
    if (!offered.includes(typed)) return reply(400, { success: false, error: "Please choose your plan.", fields: { insurance_plan: "Please choose your plan." } });
    plan = typed;
  }
  if (choice === "line" && !fromQuote) {
    const line = pub["line_protection"];
    if (typeof line !== "string" || !line) return reply(400, { success: false, error: "The cruise line's own plan is not on file for this sailing. Please choose another option, or ask Mark.", fields: { insurance_choice: "Not on file for this sailing." } });
    plan = line;
  }
  // Mark 2026-10-31: a policy of their own names its company and number; they go on the waiver's insurance line
  let own: { provider: string; policy_number: string } | null = null;
  if (choice === "own") {
    const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
    const provider = clean(body.ins_provider, 120), policy = clean(body.ins_policy, 60);
    const fields: Record<string, string> = {};
    if (!provider) fields["ins_provider"] = "Please name your insurance company.";
    else if (looksLikeCardNumber(provider)) fields["ins_provider"] = "Card numbers are never collected here. Please remove it.";
    if (!policy) fields["ins_policy"] = "Please give the policy number.";
    else if (looksLikeCardNumber(policy)) fields["ins_policy"] = "Card numbers are never collected here. Please remove it.";
    if (Object.keys(fields).length) return reply(400, { success: false, error: "Please check the answers marked below.", fields });
    own = { provider, policy_number: policy };
  }
  const t = loaded.traveler;
  const chosenAt = deps.now().toISOString();
  await deps.store.mergeFormData(t.id, (cur) => ({ ...cur, insurance: { ...rowOf(cur["insurance"]), choice, plan, provider: own?.provider ?? null, policy_number: own?.policy_number ?? null, chosen_at: chosenAt } }));
  const again = await loadByToken(deps, token);
  return reply(200, { success: true, choice, plan, ...(again ? { packet: publicPacket(again, deps) } : {}) });
}

/** The blanks in the organizer's contract the file cannot fill (what Mark should know before he sends the link). */
export function organizerBlanks(group: Row, cabins: Row[], travelers: Row[], now: Date): string[] {
  const ctx = buildCtx({ business: BUSINESS, group, cabins, travelers, traveler: null, now });
  return renderDocument("09-group-travel-contract", ctx).unfilled;
}



// ── The insurance step (Mark 2026-10-30): the video, the Allianz quote fetched in the background, the line's own plan ──

const quoteOf = (traveler: Row | null): QuoteRecord | null => {
  const q = traveler?.form_data?.insurance?.quote;
  return q && typeof q === "object" && typeof q.status === "string" ? (q as QuoteRecord) : null;
};

/** What the page sees of the insurance step: never the sign-in, never the reason a quote failed (that is Mark's row). */
export function insurancePublic(loaded: Loaded, deps: Pick<FormsDeps, "insurance">): Record<string, unknown> {
  const q = quoteOf(loaded.traveler);
  // Mark 2026-10-30: "they should be able to select the policy/price here" — the box's own quote for this traveler first; until it
  // has one, the plans Mark quoted for the sailing on the group file, so the client always has prices to pick from on the page.
  const file = plansFromText(loaded.group.insurance_plans);
  // Mark 2026-11-10: the plans he priced for THIS booking on the booking card (the lead's file, trip.protection; the ones that are not the cruise
  // line's own) come before everything else: they are what the guest saw, and picked from, on the quote.
  const bookedRaw: unknown = rowOf(rowOf(loaded.traveler?.form_data)["trip"])["protection"];
  const booked = (Array.isArray(bookedRaw) ? bookedRaw : [])
    .filter((r): r is Row => !!r && typeof r === "object" && r["line"] !== true && typeof r["name"] === "string" && !!r["name"].trim() && typeof r["per_person"] === "number" && r["per_person"] > 0)
    .map((r) => ({ name: String(r["name"]).trim(), price_per_person: r["per_person"] as number }));
  const quote = booked.length
    ? { status: "ready", source: "booking", plans: booked, quoted_at: null, note: QUOTE_NOTE, trip_cost: null }
    : q?.status === "ready"
    ? { status: "ready", source: "portal", plans: q.plans, quoted_at: q.quoted_at, note: QUOTE_NOTE, trip_cost: q.input?.trip_cost ?? null }
    : file.length
      ? { status: "ready", source: "file", plans: file, quoted_at: null, note: QUOTE_NOTE, trip_cost: null }
      : q
        ? { status: q.status, source: null, plans: [], quoted_at: q.quoted_at, note: QUOTE_NOTE, trip_cost: q.input?.trip_cost ?? null }
        : { status: "none", source: null, plans: [], quoted_at: null, note: QUOTE_NOTE, trip_cost: null };
  const ins: Row = loaded.traveler?.form_data?.insurance && typeof loaded.traveler.form_data.insurance === "object" ? loaded.traveler.form_data.insurance : {};
  const lineText = typeof loaded.group.line_protection === "string" && loaded.group.line_protection.trim() ? loaded.group.line_protection.trim() : null;
  // Mark 2026-10-31 ("provide the cruise line's insurance quote with Allianz"): the line's own plan is offered with its price beside
  // the Allianz plans; with no rate on the file the option is not offered at all
  const fields = loaded.kind === "traveler" ? INSURANCE_CHOICE_FIELDS.map((f) => {
    const pub = publicField(f, loaded.ctx);
    if (f.name === "insurance_choice") pub["options"] = (pub["options"] as Array<{ value: string; label: string }>).flatMap((o) => (o.value !== "line" ? [o] : lineText ? [{ value: "line", label: `The cruise line's own protection plan: ${lineText}` }] : []));
    return pub;
  }) : [];
  // Mark 2026-11-13: a choice made on the quote is DONE: the paperwork states it and never offers or asks again (no video, no prices, no options)
  const decidedChoice = ins["from_quote"] === true && (INSURANCE_CHOICES as readonly string[]).includes(ins["choice"]) ? String(ins["choice"]) : null;
  const decided = decidedChoice ? {
    choice: decidedChoice, plan: typeof ins["plan"] === "string" ? ins["plan"] : null,
    label: decidedChoice === "own" ? "My own travel insurance policy" : decidedChoice === "decline" ? "No travel insurance for this trip"
      : (typeof ins["plan"] === "string" && ins["plan"].trim() ? ins["plan"].trim() : typeof ins["name"] === "string" ? ins["name"] : "Travel protection through Mark"),
  } : null;
  return {
    decided,
    video_url: decided ? null : deps.insurance?.videoUrl ?? null,
    line_protection: lineText,
    quote: decided ? { status: "decided", source: null, plans: [], quoted_at: null, note: QUOTE_NOTE, trip_cost: null } : quote,
    // the choice made on the page (Mark 2026-10-30) and the lines that ask it; locked once the insurance document is signed
    choice: {
      value: (INSURANCE_CHOICES as readonly string[]).includes(ins["choice"]) ? ins["choice"] : null,
      plan: typeof ins["plan"] === "string" ? ins["plan"] : null,
      chosen_at: typeof ins["chosen_at"] === "string" ? ins["chosen_at"] : null,
      locked: INSURANCE_DOCUMENTS.some((k) => loaded.signed.has(k)),
    },
    fields,
  };
}

async function saveQuote(deps: Pick<FormsDeps, "store">, traveler: Row, q: QuoteRecord): Promise<void> {
  // The quote can finish a minute after it started, with the guest saving other answers meanwhile: it is laid onto what is stored now.
  await deps.store.mergeFormData(traveler.id, (cur) => ({ ...cur, insurance: { ...rowOf(cur["insurance"]), quote: q } }));
  traveler.form_data = { ...rowOf(traveler.form_data), insurance: { ...rowOf(rowOf(traveler.form_data)["insurance"]), quote: q } };
}

const TEN_MINUTES = 10 * 60_000;

/** POST …/insurance/quote: start the background quote for this traveler (once; again when the last one failed or stalled). */
export async function requestInsuranceQuote(deps: FormsDeps, token: unknown): Promise<{ status: number; json: Row }> {
  const loaded = await loadByToken(deps, token);
  if (!loaded || !loaded.traveler) return { status: 404, json: NOT_FOUND.json as Row }; // the one answer every wrong paperwork link gets
  const t = loaded.traveler;
  const now = deps.now();
  const have = quoteOf(t);
  if (have?.status === "ready") return { status: 200, json: { success: true, status: "ready" } };
  if (have?.status === "pending" && now.getTime() - Date.parse(have.requested_at) < TEN_MINUTES) return { status: 200, json: { success: true, status: "pending" } };
  const input = quoteInputFor(loaded);
  const base: QuoteRecord = { status: "pending", requested_at: now.toISOString(), quoted_at: null, plans: [], note: QUOTE_NOTE, reason: null, input: "missing" in input ? null : input, action_at: have?.action_at ?? null };
  if ("missing" in input) {
    await finishQuote(deps, loaded, { ...base, status: "unavailable", reason: `the file is missing: ${input.missing.join(", ")}` });
    return { status: 200, json: { success: true, status: "unavailable" } };
  }
  await saveQuote(deps, t, base);
  // In the background: the client reads on while the portal is driven; the page polls GET …/insurance.
  void (deps.insurance?.fetchQuote ?? fetchAllianzQuote)(input, deps.insurance ?? { chromePath: undefined, user: undefined, password: undefined })
    .then((out) => finishQuote(deps, loaded, out.status === "ready"
      ? { ...base, status: "ready", quoted_at: deps.now().toISOString(), plans: out.plans }
      : { ...base, status: "unavailable", reason: out.reason }))
    .catch((err) => deps.warn({ err, traveler: t.id }, "insurance quote: the background job failed"));
  return { status: 202, json: { success: true, status: "pending" } };
}

async function finishQuote(deps: FormsDeps, loaded: Loaded, q: QuoteRecord): Promise<void> {
  const t = loaded.traveler!;
  // no row for Mark when the group file already carries the sailing's plans: the client has prices to pick from
  if (q.status === "unavailable" && !q.action_at && deps.insurance && !plansFromText(loaded.group.insurance_plans).length) {
    const who = personName(t) || "a traveler";
    const i = q.input;
    const facts = i ? `${i.destination}, ${fmtLong(i.depart_date)} to ${fmtLong(i.return_date)}, $${i.trip_cost} per person, home state ${i.state}, birth date${i.birth_dates.length > 1 ? "s" : ""} ${i.birth_dates.map((d) => fmtLong(d)).join(", ")}.` : "";
    await deps.insurance.quoteNeeded({
      title: `Allianz quote to send: ${who}`,
      body: `${guestGroupName(loaded.group)} — the background quote could not run (${q.reason ?? "unknown"}). ${facts} Send the quote by email; the client's paperwork page says it is coming from you.`.trim(),
      groupId: loaded.group.id, travelerId: t.id,
    }).then(() => { q.action_at = deps.now().toISOString(); }).catch((err) => deps.warn({ err }, "insurance quote: could not make Mark's row"));
  }
  await saveQuote(deps, t, q);
}

/** GET …/insurance: where the quote stands, for the page to poll. */
export async function insuranceStatus(deps: FormsDeps, token: unknown): Promise<{ status: number; json: Row }> {
  const loaded = await loadByToken(deps, token);
  if (!loaded || !loaded.traveler) return { status: 404, json: NOT_FOUND.json as Row }; // the one answer every wrong paperwork link gets
  return { status: 200, json: { success: true, ...insurancePublic(loaded, deps) } };
}
