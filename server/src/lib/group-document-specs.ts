// group-document-specs.ts — the data behind each Cornerstone template: which blank is which fact,
// which blanks and ☐ boxes become the traveler's inputs, where each answer is kept, and the
// structural edits (tables built from the group file, the sections Mark's rulings change).
// The engine is group-documents.ts. Every rule's `after` text is matched against the template, in
// document order, and group-documents.test.ts renders every document so a template that drifts from
// its spec fails the build instead of printing a wrong page.
//
// WHO SIGNS WHAT (Mark 2026-10-30: the live Cornerstone documents plus the card authorization, behind one information page):
//   every traveler        15 traveler information, 01 terms, then ONE insurance document decided by the choice made on the page
//                         after the video and the price (Mark 2026-10-30: "either a declination or the approval with the quote"):
//                         23 Travel insurance: your plan (Allianz at the quoted price, or the line's own plan) or
//                         07 Cornerstone's declination (no insurance, or the traveler's own policy); then 05 waiver
//   the cabin's lead      + 12 cruise booking agreement right after the insurance document (Mark 2026-10-31: its protection line
//                         and cost row carry the choice), + 22 Credit card authorization (last four + expiry only) last — signed by
//                         the lead when the card is theirs, or by the card's owner on a link of their own when it is someone else's
//   the group organizer   09 group travel contract (the agent's countersignature is a later dashboard step)
//   only with fees on file 02 travel planning agreement, 03 service fee agreement
//   never signed          16 passport and travel document checklist (Mark 2026-10-31): prepared from the file — the passport on
//                         file, each itinerary country's visa and vaccination requirements, the insurance choice — and emailed
//                         on its own once the paperwork is complete, or from the group file
//   in no packet          04 cancellation policy, 06 card authorization (clients pay the line directly), 13 and 14 questionnaires,
//                         20 and 21 (the two-document packet of 10/29, kept so copies signed under it still render)
//
// The language is English only in v1; templates are keyed by document, and docSource() prefers
// "<key>.es" when Cornerstone sends Spanish versions.

import {
  amountText, bookingReference, cabinTotal, cleanValue, depositPerPerson, destinationText, fee, finalPaymentDays,
  fmtLong, fmtMoney, fullName, isAdultOn, mapTable, perPersonPrice, TEMPLATE_VERSION_DATE,
  type Answers, type Block, type DocCtx, type DocSpec, type EntryRequirement, type FieldSpec, type Option, type Row, type VaccineLine,
} from "./group-document-kit";
import { displayName, guestGroupName } from "./group-marketing";
import { noCruise } from "./no-cruise";
import { planLabel, plansFromText } from "./allianz-quote";
import { STATE_COUNTRY_INDEX, countriesOf } from "./entry-requirements";
import { itineraryPorts } from "./travel-advisories";
import { describeVisa, visaSourceLabel, type VisaRow } from "./visa-requirements";

// ── small lookups ─────────────────────────────────────────────────────────────

const formText = (ctx: DocCtx, path: string): string => {
  let node: unknown = ctx.traveler?.form_data;
  for (const p of path.split(".")) node = node && typeof node === "object" ? (node as Row)[p] : undefined;
  return typeof node === "string" ? cleanValue(node) : "";
};

/** The name as the traveler wrote it on form 15, else the name on the file. */
const legalName = (ctx: DocCtx): string => formText(ctx, "legal_name") || fullName(ctx.traveler);

const dobText = (ctx: DocCtx) => fmtLong(ctx.traveler?.dob);

/** Drop the paragraphs matching any pattern, and never leave two rules in a row behind. */
function dropLines(blocks: Block[], patterns: RegExp[]): Block[] {
  const kept = blocks.filter((b) => !(b.t === "p" && patterns.some((p) => p.test(b.text))));
  return kept.filter((b, i) => !(b.t === "hr" && kept[i - 1]?.t === "hr"));
}

/** The highest State Department level among the itinerary's countries, as the waiver's box value; "unknown" when none could be read. */
function highestAdvisory(ctx: DocCtx): string {
  const levels = ctx.advisories.filter((a) => !a.privateIsland).map((a) => a.level).filter((l): l is 1 | 2 | 3 | 4 => l != null);
  return levels.length ? String(Math.max(...levels)) : "unknown";
}
const box = (on: boolean | null | undefined) => (on ? "☒" : "☐");
/** The waiver's advisory boxes, the highest level ticked by the file (Mark 2026-10-31: filled on the document, never asked). */
function advisoryBoxes(ctx: DocCtx): string {
  const top = highestAdvisory(ctx);
  return `**Current Advisory Level:** ${["1", "2", "3", "4", "unknown"].map((l, i) => `${box(top === l)} ${i < 4 ? `Level ${l}` : "Unknown"}`).join(" ")}`;
}

/** One line per country of the itinerary, with its ports, as the waiver prints them. */
function advisoryLines(ctx: DocCtx): string {
  const byCountry = new Map<string, { title: string; ports: string[] }>();
  const islands = ctx.advisories.filter((a) => a.privateIsland).map((a) => a.port);
  for (const a of ctx.advisories.filter((x) => !x.privateIsland)) {
    const row = byCountry.get(a.country) ?? { title: a.title, ports: [] };
    if (!row.ports.includes(a.port)) row.ports.push(a.port);
    byCountry.set(a.country, row);
  }
  // {{today}} keeps the hashed text stable from day to day: the signing date is written in when the copy is made.
  const island = islands.length ? ` ${islands.join(", ")} ${islands.length > 1 ? "are the cruise line's own private islands and carry" : "is the cruise line's own private island and carries"} no advisory of its own: the State Department rates countries, and the ratings above are for the towns this itinerary visits.` : "";
  if (!byCountry.size) return "The advisory levels for this itinerary could not be read from travel.state.gov on {{today}}; please check them there before you go.";
  const list = [...byCountry.entries()].map(([country, r]) => `${country}: ${r.title} (${r.ports.join(", ")})`).join("; ");
  return `Advisory levels for this itinerary on {{today}}, from the U.S. Department of State (travel.state.gov): ${list}.${island}`;
}

/** The cabin's dining on the file, as the booking agreement's box value; a cabin with none takes the group's dining from the cruise line's quote. */
function diningFromFile(ctx: DocCtx): string | undefined {
  const d = (cleanValue(ctx.cabin?.dining) || cleanValue(ctx.group.terms?.dining)).toLowerCase();
  // Mark 2026-11-14: "if it is blank, the no preference should be selected"
  if (!d) return "none";
  if (/early|first|main/.test(d)) return "early";
  if (/late|second/.test(d)) return "late";
  if (/any|my ?time|flex|open/.test(d)) return "anytime";
  return undefined;
}

/** The group's occasion, as Mark wrote it on the file (the sign-up's "What is the occasion?"). */
function occasionFromFile(ctx: DocCtx): string | undefined {
  const m = ctx.group.marketing;
  const o = m && typeof m === "object" ? cleanValue((m as Record<string, unknown>)["occasion"]) : "";
  return o || undefined;
}
const mateNames = (ctx: DocCtx) => ctx.mates.map(fullName).filter(Boolean);

function nights(group: Row): number | null {
  const n = Number(group.nights);
  if (Number.isInteger(n) && n > 0) return n;
  const a = Date.parse(`${String(group.sail_date ?? "").slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(group.return_date ?? "").slice(0, 10)}T00:00:00Z`);
  return Number.isFinite(a) && Number.isFinite(b) && b > a ? Math.round((b - a) / 86_400_000) : null;
}

const opt = (value: string, label: string, match?: string): Option => ({ value, label, ...(match ? { match } : {}) });

const text = (name: string, label: string, extra: Partial<FieldSpec> = {}): FieldSpec => ({ name, label, kind: "text", ...extra });

/** The common top lines of the client-information blocks (05, 12): name, birth date, address, phone, email. */
const CLIENT_LINES = (nameAnchor: string) => [
  { after: nameAnchor, fill: legalName, label: "Full legal name" },
  { after: "Date of Birth:", fill: dobText, label: "Date of birth" },
  { after: "Address:", fill: (c: DocCtx) => formText(c, "address"), label: "Address" },
  { after: "City, State, ZIP:", fill: (c: DocCtx) => formText(c, "city_state_zip"), label: "City, state, ZIP" },
  { after: "Phone:", fill: (c: DocCtx) => cleanValue(c.traveler?.phone), label: "Phone" },
  { after: "Email:", fill: (c: DocCtx) => cleanValue(c.traveler?.email), label: "Email" },
];

const TRIP_LINES = [
  { after: "Destination(s):", fill: (c: DocCtx) => destinationText(c.group), label: "Destination" },
  { after: "Travel Dates:** From", fill: (c: DocCtx) => fmtLong(c.group.sail_date), label: "Sail date" },
  { after: " To ", fill: (c: DocCtx) => fmtLong(c.group.return_date), label: "Return date" },
];

/** A trip with no cruise (lib/no-cruise.ts): its pieces, on the lead's file. A companion signs for the trip they share with the lead. */
const piecesOn = (c: DocCtx): Array<Record<string, any>> => {
  const t = (c.traveler?.is_lead ? c.traveler : c.mates.find((m) => m["is_lead"]) ?? c.traveler)?.["form_data"]?.["trip"]?.["chosen"];
  return Array.isArray(t) ? t : [];
};
const onThisTrip = (c: DocCtx): string => piecesOn(c).map((r) => [cleanValue(r["label"]), r["confirmation"] ? `(confirmation ${cleanValue(r["confirmation"])})` : ""].filter(Boolean).join(" ")).join("; ") || "As quoted";

/** The cruise lines of the booking documents (12, 21, 22, 23): group, ship, sailing and return from the file. */
const CRUISE_LINES: DocSpec["rules"] = [
  // Mark 2026-11-14 ("nothing should be labeled Millham F/F"): the name guests see (the page label), never the cruise line's own name for the group on the file
  { after: "**Group:**", fill: (c) => cleanValue(displayName(guestGroupName(c.group))), label: "Group name" },
  { after: "**Ship:**", fill: (c) => [displayName(c.group.cruise_line), displayName(c.group.ship_name)].map(cleanValue).filter(Boolean).join(" · "), label: "Ship" },
  { after: "**Sailing:**", fill: (c) => fmtLong(c.group.sail_date), label: "Sail date" },
  { after: "**Returning:**", fill: (c) => fmtLong(c.group.return_date), label: "Return date" },
];

/** Rewrite a table whose rows are empty (the Google tables arrive with blank rows to fill by hand). */
const withRows = (headerFirstCell: string, rows: (ctx: DocCtx) => string[][]) =>
  (blocks: Block[], ctx: DocCtx): Block[] =>
    mapTable(blocks, (t) => t.header[0] === headerFirstCell, (t) => [{ ...t, rows: rows(ctx) }]);

// ── 15 — emergency contact and traveler information ───────────────────────────

const GENDER = [opt("male", "Male"), opt("female", "Female"), opt("nonbinary", "Non-binary / Other"), opt("na", "Prefer not to say")];
const PROGRAMS = [opt("none", "No", "No"), opt("tsa", "TSA PreCheck"), opt("global", "Global Entry"), opt("nexus", "NEXUS"), opt("clear", "CLEAR")];

// Mark 2026-10-26: one emergency contact, asked for a cell phone only; no second contact, no power-of-attorney question.
const CONTACT_FIELDS: FieldSpec[] = [
  text("ec1_name", "Emergency contact: full name", { required: true, form: "emergency.primary.name", col: "emergency_name" }),
  text("ec1_relationship", "Relationship to you", { required: true, form: "emergency.primary.relationship" }),
  { name: "ec1_cell_phone", label: "Cell phone", kind: "tel", required: true, form: "emergency.primary.cell_phone" },
  { name: "ec1_email", label: "Email", kind: "email", form: "emergency.primary.email" },
  text("ec1_address", "Address", { form: "emergency.primary.address" }),
  text("ec1_city_state_zip", "City, state, ZIP", { form: "emergency.primary.city_state_zip" }),
];

const LOYALTY = [1, 2, 3].flatMap((i) => [
  text(`loyalty_${i}_program`, `Loyalty program ${i}`, { form: `loyalty.${i}.program` }),
  text(`loyalty_${i}_number`, `Membership number ${i}`, { form: `loyalty.${i}.number` }),
]);
// Rules run in document order (the cursor in applyRules moves forward only), so this list reads top to bottom like the form.
const RULES_15: DocSpec["rules"] = [
  { after: "Date Completed:", today: true },
  { after: "**Full Legal Name:**", slot: "legal_name" },
  { after: "**Date of Birth:**", slot: "dob" },
  { after: "**Gender:**", choice: "gender" },
  { after: "**U.S. Citizen?**", choice: "us_citizen" },
  { after: "Citizenship:", slot: "citizenship" },
  { after: "**Home Address:**", slot: "address" },
  { after: "**City, State, ZIP:**", slot: "city_state_zip" },
  { after: "**Personal Cell Phone:**", slot: "phone" },
  { after: "**Email Address:**", slot: "email" },
  { after: "**Passport Number:**", slot: "passport_number" },
  { after: "**Country of Issue:**", slot: "passport_country" },
  { after: "**Issue Date:**", slot: "passport_issue" },
  { after: "**Expiration Date:**", slot: "passport_expiry" },
  { after: "Do you have Global Entry / TSA PreCheck?", choice: "trusted_programs" },
  { after: "(KTN):", slot: "ktn" },
  { after: "Membership Number:", slot: "global_entry_number" },
  // Mark 2026-10-26: the loyalty heading reads as a question
  { sub: "FREQUENT FLYER / LOYALTY PROGRAMS", with: () => "Do you belong to any Loyalty Programs?" },
  { sub: "*Please list at least two individuals who can be reached in case of emergency during your travels. These individuals are NOT traveling with you.*",
    with: () => "*Please list one person who can be reached in case of emergency during your travels. This person is NOT traveling with you.*" },
  { after: "**Full Name:**", slot: "ec1_name" },
  { after: "**Relationship to Traveler:**", slot: "ec1_relationship" },
  { sub: /\*\*Home Phone:\*\*[^\n]*\n+/, with: () => "" },
  { after: "**Cell Phone:**", slot: "ec1_cell_phone" },
  { sub: /\*\*Work Phone:\*\*[^\n]*\n+/, with: () => "" },
  { after: "**Email Address:**", slot: "ec1_email" },
  { after: "**Address:**", slot: "ec1_address" },
  { after: "**City, State, ZIP:**", slot: "ec1_city_state_zip" },
  { sub: /\*\*Does this person have your power of attorney[\s\S]*?☐ Yes ☐ No\n*/, with: () => "" },
  // Mark 2026-10-26: no second contact, and nothing medical, no health or travel insurance, prescriptions, EpiPen, medical alert
  // card or dietary questions (the cruise line's booking covers what it needs): all of it, up to ADDITIONAL NOTES, is left out.
  { sub: /### Secondary Emergency Contact[\s\S]*?(?=## ADDITIONAL NOTES)/, with: () => "" },
];

/** Mark 2026-11-03: "lead fills it in". The cabin's other travelers (up to three) are asked on the lead's traveler-information form, a block each,
 *  prefilled from the booking; what is given goes on THEIR row (see mateDerive), never the lead's. */
const MATE_SLOTS = [1, 2, 3] as const;
// only the lead is asked: a cabin-mate who signs their own paperwork is never asked for (or shown) the lead's details
const mateOf = (c: DocCtx, i: number): Row | undefined => (c.traveler?.is_lead ? c.mates[i - 1] : undefined);
// Mark 2026-11-07: "the lead shouldn't have to retype anything for the second traveler": every line reads their row first
const mateFields = (i: number): FieldSpec[] => {
  const n = `Traveler ${i + 1}`;
  const m = (c: DocCtx) => mateOf(c, i);
  const name = (c: DocCtx) => (m(c) ? fullName(m(c)!) || undefined : undefined);
  const dob = (c: DocCtx) => (typeof m(c)?.dob === "string" ? String(m(c)!.dob).slice(0, 10) : undefined);
  const gender = (c: DocCtx) => GENDER.find((o) => o.label === m(c)?.gender || o.value === m(c)?.gender)?.value;
  const citizenship = (c: DocCtx) => cleanValue(m(c)?.citizenship) || undefined;
  const country = (c: DocCtx) => cleanValue(m(c)?.passport_country) || undefined;
  const expiry = (c: DocCtx) => (typeof m(c)?.passport_expiry === "string" ? String(m(c)!.passport_expiry).slice(0, 10) : undefined);
  // Mark 2026-11-14 ("it's missing the issue date"): kept on their own file, where the lead's own issue date is kept (form_data.passport.issue_date)
  const issue = (c: DocCtx) => { const v = m(c)?.form_data?.passport?.issue_date; return typeof v === "string" ? v.slice(0, 10) : undefined; };
  const email = (c: DocCtx) => cleanValue(m(c)?.email).toLowerCase() || undefined;
  return [
    text(`m${i}_legal_name`, `${n}: full legal name (as on their passport or ID)`, { required: true, prefill: name, fileValue: name }),
    { name: `m${i}_dob`, label: `${n}: date of birth`, kind: "date", required: true, date: "dob", prefill: dob, fileValue: dob },
    { name: `m${i}_gender`, label: `${n}: gender`, kind: "choice", required: true, options: GENDER, prefill: gender, fileValue: gender },
    text(`m${i}_citizenship`, `${n}: citizenship`, { required: true, prefill: (c) => citizenship(c) || "United States", fileValue: citizenship }),
    { name: `m${i}_passport_number`, label: `${n}: passport number`, kind: "passport" },
    text(`m${i}_passport_country`, `${n}: passport country of issue`, { required: (a) => typeof a[`m${i}_passport_number`] === "string", prefill: country, fileValue: country }),
    { name: `m${i}_passport_issue`, label: `${n}: passport issue date`, kind: "date", date: "past", prefill: issue, fileValue: issue },
    { name: `m${i}_passport_expiry`, label: `${n}: passport expiration date`, kind: "date", date: "future", required: (a) => typeof a[`m${i}_passport_number`] === "string", prefill: expiry, fileValue: expiry },
    // Mark 2026-11-14 ("the cornerstone document requires the second adult traveler to sign"): another adult on the cabin signs their own
    // terms, insurance document and waiver on a link of their own, emailed to the address the lead gives here
    { name: `m${i}_email`, label: `${n}: email address. We send them their own link to sign their documents`, kind: "email", required: (a) => isAdultOn(a[`m${i}_dob`]), prefill: email, fileValue: email },
  ];
};
const MATE_FIELDS_15 = MATE_SLOTS.flatMap(mateFields);

/** One block per other traveler on the cabin, before the loyalty programs. */
const mateBlocks15 = (blocks: Block[], ctx: DocCtx): Block[] => {
  const extra: Block[] = [];
  for (const i of MATE_SLOTS) {
    if (!mateOf(ctx, i)) continue;
    extra.push({ t: "hr" }, { t: "h", level: 2, text: `ADDITIONAL TRAVELER ${i + 1}` });
    extra.push({ t: "p", text: `**Full Legal Name:** {{in:m${i}_legal_name}}` }, { t: "p", text: `**Date of Birth:** {{in:m${i}_dob}}` });
    extra.push({ t: "p", text: `**Gender:** ${GENDER.map((o) => `{{ch:m${i}_gender:${o.value}}} ${o.label}`).join(" ")}` });
    extra.push({ t: "p", text: `**Citizenship:** {{in:m${i}_citizenship}}` });
    extra.push({ t: "p", text: `**Passport Number:** {{in:m${i}_passport_number}}` }, { t: "p", text: `**Country of Issue:** {{in:m${i}_passport_country}}` }, { t: "p", text: `**Issue Date:** {{in:m${i}_passport_issue}} **Expiration Date:** {{in:m${i}_passport_expiry}}` });
    // only an adult signs for themselves: a minor's block has no email line
    if (isAdultOn(mateOf(ctx, i)?.dob, ctx.group.sail_date)) extra.push({ t: "p", text: `**Email:** {{in:m${i}_email}}` });
  }
  if (!extra.length) return blocks;
  const at = blocks.findIndex((b) => b.t === "h" && /loyalty/i.test(b.text));
  if (at < 0) throw new Error("client document 15 no longer matches its spec: the loyalty heading not found");
  const cut = blocks[at - 1]?.t === "hr" ? at - 1 : at; // goes before the rule above the loyalty heading
  return [...blocks.slice(0, cut), ...extra, ...blocks.slice(cut)];
};

const MATE_DERIVE_15: NonNullable<DocSpec["mateDerive"]> = (a, ctx) => MATE_SLOTS.flatMap((i) => {
  const m = mateOf(ctx, i);
  if (!m || typeof a[`m${i}_legal_name`] !== "string") return [];
  const patch: Row = {};
  const legal = String(a[`m${i}_legal_name`]);
  // the file's name columns are Mark's to edit: filled from the form only when empty
  if (!m.first_name && !m.last_name) {
    const parts = legal.split(/\s+/);
    patch["first_name"] = parts[0];
    if (parts.length > 1) patch["last_name"] = parts[parts.length - 1];
    if (parts.length > 2) patch["middle_name"] = parts.slice(1, -1).join(" ");
  }
  if (!m.dob && typeof a[`m${i}_dob`] === "string") patch["dob"] = a[`m${i}_dob`];
  const g = GENDER.find((o) => o.value === a[`m${i}_gender`]);
  if (g) patch["gender"] = g.label;
  if (typeof a[`m${i}_citizenship`] === "string") patch["citizenship"] = a[`m${i}_citizenship`];
  if (typeof a[`m${i}_passport_country`] === "string") patch["passport_country"] = a[`m${i}_passport_country`];
  if (typeof a[`m${i}_passport_expiry`] === "string") patch["passport_expiry"] = a[`m${i}_passport_expiry`];
  if (!cleanValue(m.email) && typeof a[`m${i}_email`] === "string" && a[`m${i}_email`]) patch["email"] = String(a[`m${i}_email`]).trim().toLowerCase();
  if (typeof a[`m${i}_passport_issue`] === "string") {
    const fd = (m.form_data && typeof m.form_data === "object" ? m.form_data : {}) as Record<string, any>;
    patch["form_data"] = { ...fd, passport: { ...(fd["passport"] ?? {}), issue_date: a[`m${i}_passport_issue`] } };
  }
  return [{ index: i, patch }];
});

// Mark 2026-11-14 ("this question is answered earlier and should be pre-populated"): the citizenship given on the details page answers
// "U.S. citizen?" here; the guest can still change it.
const US_NAMES = /^(united states( of america)?|usa?|u\.s\.(a\.)?)$/i;
const usCitizenFromFile = (c: DocCtx): string | undefined => { const v = cleanValue(c.traveler?.citizenship); return v ? (US_NAMES.test(v) ? "yes" : "no") : undefined; };

const FIELDS_15: FieldSpec[] = [
  text("legal_name", "Full legal name (as on your passport or ID)", { required: true, form: "legal_name", prefill: (c) => fullName(c.traveler) || undefined, fileValue: (c) => fullName(c.traveler) || undefined }),
  { name: "dob", label: "Date of birth", kind: "date", required: true, date: "dob", col: "dob" },
  { name: "gender", label: "Gender", kind: "choice", required: true, options: GENDER, col: "gender" },
  { name: "us_citizen", label: "U.S. citizen?", kind: "choice", required: true, options: [opt("yes", "Yes"), opt("no", "No", "No")], form: "us_citizen", prefill: usCitizenFromFile },
  text("citizenship", "Citizenship", { required: (a) => a["us_citizen"] === "no", col: "citizenship" }),
  text("address", "Home address", { required: true, form: "address" }),
  text("city_state_zip", "City, state, ZIP", { required: true, form: "city_state_zip" }),
  { name: "phone", label: "Personal cell phone", kind: "tel", required: true, col: "phone" },
  { name: "email", label: "Email address", kind: "email", required: true, col: "email" },
  // The passport is optional (a closed-loop cruise may not need one); if a number is given, its country and expiry are required.
  { name: "passport_number", label: "Passport number", kind: "passport" },
  text("passport_country", "Passport country of issue", { required: (a) => typeof a["passport_number"] === "string", col: "passport_country" }),
  { name: "passport_issue", label: "Passport issue date", kind: "date", date: "past", form: "passport.issue_date" },
  { name: "passport_expiry", label: "Passport expiration date", kind: "date", date: "future", required: (a) => typeof a["passport_number"] === "string", col: "passport_expiry" },
  { name: "trusted_programs", label: "Global Entry / TSA PreCheck", kind: "multi", options: PROGRAMS, form: "trusted.programs" },
  text("ktn", "Known Traveler Number (KTN)", { form: "trusted.ktn" }),
  text("global_entry_number", "Global Entry membership number", { form: "trusted.global_entry_number" }),
  ...LOYALTY,
  ...MATE_FIELDS_15,
  ...CONTACT_FIELDS,
  { name: "notes", label: "Anything else your agent or emergency contacts should know", kind: "textarea", form: "notes" },
];

const EDITS_15: NonNullable<DocSpec["edits"]> = [
  mateBlocks15,
  // Mark 2026-10-30: no passport place-of-issue question, and the agent-only lines at the foot are not the client's to see.
  (blocks) => dropLines(blocks, [/^\*\*Place of Issue \(City\):\*\*/, /^\*For Agent Use Only:\*/, /^Entered into Client File:/]),
  withRows("Program", () => [1, 2, 3].map((i) => [`{{in:loyalty_${i}_program}}`, `{{in:loyalty_${i}_number}}`])),
  // "ADDITIONAL NOTES" was four rules to write between: one box instead
  (blocks) => {
    const h = blocks.findIndex((b) => b.t === "h" && b.text === "ADDITIONAL NOTES");
    if (h < 0) throw new Error("client document 15 no longer matches its spec: ADDITIONAL NOTES not found");
    let j = h + 2; // heading, the italic prompt
    while (blocks[j]?.t === "hr" && blocks[j + 1]?.t === "hr") j++;
    return [...blocks.slice(0, h + 2), { t: "p", text: "{{ta:notes}}" }, ...blocks.slice(j)];
  },
];

const DERIVE_15: NonNullable<DocSpec["derive"]> = (a, ctx) => {
  const patch: Row = {};
  const phone = typeof a["ec1_cell_phone"] === "string" ? a["ec1_cell_phone"] : undefined;
  if (phone) patch["emergency_phone"] = phone;
  if (a["us_citizen"] === "yes") patch["citizenship"] = "United States"; // "Yes" wins over a country left typed in the hidden line below it
  // The file's name columns are Mark's to edit: fill them from the form only when they are empty.
  const t = ctx.traveler;
  const legal = typeof a["legal_name"] === "string" ? a["legal_name"] : "";
  if (legal && !t?.first_name && !t?.last_name) {
    const parts = legal.split(/\s+/);
    patch["first_name"] = parts[0];
    if (parts.length > 1) patch["last_name"] = parts[parts.length - 1];
    if (parts.length > 2) patch["middle_name"] = parts.slice(1, -1).join(" ");
  }
  return patch;
};

const FORM_15: DocSpec = {
  key: "15-emergency-contact-form",
  title: "Traveler information and emergency contacts",
  signerRole: "traveler",
  sigStart: /^\*\*Traveler Signature:\*\*/,
  rules: RULES_15,
  fields: FIELDS_15,
  edits: EDITS_15,
  // "Yes" to U.S. citizen: the form reads "United States", whatever was left typed in the line under "No"
  complete: (a) => (a["us_citizen"] === "yes" ? { ...a, citizenship: "United States" } : a),
  derive: DERIVE_15,
  mateDerive: MATE_DERIVE_15,
};

// ── 01 — terms and conditions ─────────────────────────────────────────────────

const TERMS_01: DocSpec = {
  key: "01-terms-and-conditions",
  title: "Terms and Conditions of Travel Services",
  signerRole: "traveler",
  sigStart: /^\*\*Client Signature:\*\*/,
  feesAfter: /^\*\*3\.4 Service Fees\*\*/,
  rules: [
    { after: "Last Updated:", fill: () => fmtLong(TEMPLATE_VERSION_DATE), label: "Last updated" },
    // Mark 2026-11-03: "this says at time of booking; it should reflect the contract / quote requirements": the deposit and the final
    // payment date of this group's own file, in place of the template's general wording (which stays when the file has no figure).
    {
      sub: "A non-refundable deposit is required at the time of booking to confirm your reservation. Final payment is due no later than the date specified in your booking confirmation.",
      with: (c) => {
        const dep = depositPerPerson(c);
        const due = fmtLong(c.group.deposit_due) || (c.group.terms?.deposit_timing === "at_booking" ? "when you book" : "");
        const fin = fmtLong(c.group.final_payment_due);
        if (!dep && !due && !fin) return "A non-refundable deposit is required at the time of booking to confirm your reservation. Final payment is due no later than the date specified in your booking confirmation.";
        const first = `A non-refundable deposit${dep ? ` of $${amountText(dep)} per person` : ""} is required${due ? ` ${/^\d|^[A-Z][a-z]+ \d/.test(due) ? "by " : ""}${due}` : ""} to confirm your reservation.`;
        return `${first} Final payment is due no later than ${fin || "the date specified in your booking confirmation"}.`;
      },
    },
  ],
  fields: [],
};

// ── 04 — cancellation policy (in no packet; renders for the day it is switched on) ────

const CANCELLATION_04: DocSpec = {
  key: "04-cancellation-policy",
  title: "Cancellation Policy",
  signerRole: "traveler",
  sigStart: /^\*\*Client Signature:\*\*/,
  cancellationHeading: /^CRUISE LINES$/,
  rules: [{ after: "Effective Date:", fill: () => fmtLong(TEMPLATE_VERSION_DATE), label: "Effective date" }],
  fields: [],
};

// ── 05 — liability waiver ─────────────────────────────────────────────────────

// Mark 2026-10-31: "page 3 of the liability waiver didn't populate the choices on the insurance document": the waiver's insurance
// lines follow the choice made on the page, written by the file, never asked again.
const hasInsurance = (c: DocCtx) => ["quote", "line", "own"].includes(insuranceChoice(c));
function insuranceProvider(c: DocCtx): string {
  switch (insuranceChoice(c)) {
    case "quote": return "Allianz Global Assistance";
    case "line": return `${cleanValue(displayName(c.group.cruise_line)) || "The cruise line"} (the line's own protection plan)`;
    case "own": return formText(c, "insurance.provider");
    case "decline": return "N/A";
    default: return "";
  }
}
function insurancePolicyNumber(c: DocCtx): string {
  switch (insuranceChoice(c)) {
    case "quote": case "line": return "Assigned when the policy is issued";
    case "own": return formText(c, "insurance.policy_number");
    case "decline": return "N/A";
    default: return "";
  }
}

const WAIVER_05: DocSpec = {
  key: "05-liability-waiver",
  title: "Liability Waiver and Release",
  signerRole: "traveler",
  sigStart: /^\*\*Primary Traveler:\*\*$/,
  rules: [
    { after: "Date:", today: true },
    ...CLIENT_LINES("**Full Name:**"),
    ...TRIP_LINES,
    { after: "Booking Reference Number:", fill: bookingReference, label: "Booking reference" },
    // Mark 2026-10-30: "we are supposed to be pulling the travel advisory levels for each port in the itinerary": the highest level
    // among the itinerary's countries (travel.state.gov, read when the page opens), ticked by the file, never a question.
    { sub: "**Current Advisory Level:** ☐ Level 1 ☐ Level 2 ☐ Level 3 ☐ Level 4 ☐ Unknown", with: advisoryBoxes },
    { sub: "☐ **I/We HAVE purchased travel insurance.**", with: (c) => `${box(hasInsurance(c))} **I/We HAVE purchased travel insurance.**` },
    { after: "Policy Provider:", fill: insuranceProvider, label: "Insurance provider" },
    { after: "Policy Number:", fill: insurancePolicyNumber, label: "Policy number" },
    { sub: "☐ **I/We have DECLINED travel insurance.**", with: (c) => `${box(insuranceChoice(c) === "decline")} **I/We have DECLINED travel insurance.**` },
    { after: "HEALTH DECLARATION", choice: "health_ack" },
  ],
  fields: [
    // Mark 2026-10-30: "we haven't shown them a health declaration … this should show in the signing stage on the actual document":
    // ticked on the waiver itself, in its place under Cornerstone's Health Declaration (Mark 2026-10-31: in document order).
    {
      name: "health_ack", label: "I am aware of and accept the health-related risks associated with my intended destination.", kind: "check", required: true,
      onDocument: {
        heading: "Health declaration",
        text: "I/We confirm that to the best of our knowledge, there are no known medical conditions that would prevent us from traveling to our intended destination(s). I/We have consulted or will consult with a qualified healthcare provider regarding any necessary vaccinations, medications, or health precautions for my/our destination.",
      },
    },
  ],
  edits: [
    // The advisory level of every country on the itinerary, written under the acknowledgment (Mark 2026-10-30).
    (blocks, ctx) => {
      const at = blocks.findIndex((b) => b.t === "p" && b.text.startsWith("I/We acknowledge that I/we have been advised"));
      if (at < 0) throw new Error("client document 05 no longer matches its spec: the advisory acknowledgment not found");
      return [...blocks.slice(0, at + 1), { t: "p", text: advisoryLines(ctx) }, ...blocks.slice(at + 1)];
    },
    // The traveler's cabin-mates, by name and birth date from the file (Mark 2026-11-03: "the liability waiver does not populate the second traveller information").
    (blocks, ctx) => mapTable(blocks, (t) => t.header[0] === "Name" && t.header[1] === "Date of Birth", (t) => [{
      ...t,
      rows: ctx.mates.map((m) => [fullName(m), fmtLong(m.dob) || "—", "—"]).filter((r) => r[0]).length
        ? ctx.mates.map((m) => [fullName(m), fmtLong(m.dob) || "—", "—"]).filter((r) => r[0])
        : [["No other travelers are listed on this cabin", "—", "—"]],
    }]),
  ],
};

// ── 07 — Cornerstone's travel insurance declination ───────────────────────────
//
// Mark 2026-10-30: "the quotes should show up right after viewing the insurance video and they make a decision there. then that
// opens the logic chain of what is presented in the documents, either a declination or the approval with the quote." The choice
// is made on the page's insurance step and kept on the file (form_data.insurance.choice / .plan); the packet then carries ONE
// insurance document: 23 (the plan) for Allianz or the line's own plan, 07 (this one) for "no insurance" or "my own policy".
// No plan is picked here ("the quotes should not be on a declination page"): Cornerstone's own "quote offered" boxes record that
// quotes were shown, the provider is named, and the premium line carries the prices that were offered, as the page showed them
// (Mark 2026-10-31: "Show the price").

/** The choice fields the page asks on the insurance step (not a document's own inputs): kept on the file by chooseInsurance. */
export const INSURANCE_CHOICE_FIELDS: FieldSpec[] = [
  {
    name: "insurance_choice", label: "Your travel insurance choice", kind: "choice", required: true, form: "insurance.choice",
    options: [
      opt("quote", "Yes: Allianz travel insurance through Mark, at the quoted price"),
      opt("line", "The cruise line's own protection plan"),
      opt("own", "I have my own travel insurance policy"),
      opt("decline", "No, I decline travel insurance for this trip"),
    ],
  },
  // "they should be able to select the policy/price here": the Allianz plan picked on the insurance step, with its price
  text("insurance_plan", "The Allianz plan you chose", { maxLength: 160, form: "insurance.plan", required: (a) => a["insurance_choice"] === "quote" }),
  // a policy of their own: its company and number go on the waiver's insurance line (Mark 2026-10-31)
  text("ins_provider", "Your own policy: the insurance company", { maxLength: 120, form: "insurance.provider", required: (a) => a["insurance_choice"] === "own" }),
  text("ins_policy", "Your own policy: the policy number", { maxLength: 60, form: "insurance.policy_number", required: (a) => a["insurance_choice"] === "own" }),
];
export const INSURANCE_CHOICES = ["quote", "line", "own", "decline"] as const;
export const INSURANCE_DOCUMENTS = ["23-insurance-plan", "07-travel-insurance-declination"] as const;

const insuranceChoice = (c: DocCtx) => formText(c, "insurance.choice");
const insurancePlan = (c: DocCtx) => formText(c, "insurance.plan");
const quoteOnFile = (c: DocCtx): Row | null => {
  const q = c.traveler?.form_data?.insurance?.quote;
  return q && typeof q === "object" ? (q as Row) : null;
};
/** The plans the page offered, in the page's own order of preference: the box's own Allianz quote when it came back, else the
 *  sailing's plans on the group file. [] when no price was shown. */
function plansOffered(c: DocCtx): Array<{ name: string; price_per_person: number }> {
  const q = quoteOnFile(c);
  if (q?.status === "ready" && Array.isArray(q.plans) && q.plans.length) return q.plans as Array<{ name: string; price_per_person: number }>;
  return plansFromText(c.group.insurance_plans);
}
/** Prices were shown on the page: the group file carries the sailing's plans, or the box's own quote came back. */
function plansShown(c: DocCtx): boolean {
  return plansOffered(c).length > 0;
}
/** "89 per person for OneTrip Basic; $129 per person for OneTrip Prime" — after the template's own "$". */
function premiumsOffered(c: DocCtx): string {
  return plansOffered(c).map((p, i) => `${i ? "$" : ""}${amountText(Number(p.price_per_person))} per person for ${cleanValue(p.name)}`).join("; ");
}
/** Which insurance document a traveler's packet carries, from the choice on their file. */
export function insuranceDocFor(traveler: Row | null | undefined): (typeof INSURANCE_DOCUMENTS)[number] {
  const c = traveler?.form_data?.insurance?.choice;
  return c === "quote" || c === "line" ? "23-insurance-plan" : "07-travel-insurance-declination";
}

/** The whole trip's amount for this booking, as the booking agreement's cost table ends: the cabin's total (cruise fare and the line's add-ons),
 *  each flight, hotel, transfer or package Mark priced, and the travel protection plan chosen on the quote. null with no cabin total. */
function piecesTotal(ctx: DocCtx): number | null {
  const n = piecesOn(ctx).reduce((sum, r) => sum + (typeof r["price"] === "number" ? r["price"] : 0), 0);
  return n > 0 ? Math.round(n * 100) / 100 : null;
}
export function fullTripTotal(ctx: DocCtx): number | null {
  const none = noCruise(ctx.group), total = none ? piecesTotal(ctx) ?? 0 : cabinTotal(ctx);
  if (!total) return null;
  const trip = none ? null : ctx.traveler?.form_data?.trip;   // with no cruise the pieces are the total already
  const travel: Array<Record<string, any>> = (Array.isArray(trip?.chosen) ? trip.chosen : []).filter((r: Record<string, any>) => typeof r?.["price"] === "number" && r["price"] > 0);
  const made = (ctx.traveler?.form_data?.insurance ?? {}) as Record<string, any>;
  const plan = made["from_quote"] === true && typeof made["amount"] === "number" && made["amount"] > 0 ? (made["amount"] as number) : 0;
  return Math.round((total + travel.reduce((n, r) => n + r["price"], 0) + plan) * 100) / 100;
}

const INSURANCE_07: DocSpec = {
  key: "07-travel-insurance-declination",
  title: "Travel insurance declination",
  signerRole: "traveler",
  sigStart: /^\*\*Primary Traveler:\*\*$/,
  rules: [
    { after: "Date:", today: true },
    { after: "Primary Traveler Name:", fill: legalName, label: "Traveler name" },
    { sub: "**Additional Traveler(s):**", with: (c) => `**Additional Traveler(s):** ${mateNames(c).join(", ") || "None on this cabin"}` },
    ...TRIP_LINES,
    { after: "**Total Trip Cost (approximate):**", fill: (c) => { const n = noCruise(c.group) ? piecesTotal(c) : cabinTotal(c); return n ? amountText(n) : ""; }, label: "Trip cost" },
    { after: "Booking Reference Number:", fill: bookingReference, label: "Booking reference" },
    // Cornerstone's own record of the offer: the boxes say what happened on the page; no price is printed on a declination
    { sub: "☐ Client has been provided with travel insurance quote(s).", with: (c) => `${plansShown(c) ? "☒" : "☐"} Client has been provided with travel insurance quote(s).` },
    { sub: "☐ Client has reviewed insurance options and is declining all coverage.", with: (c) => `${insuranceChoice(c) === "decline" ? "☒" : "☐"} Client has reviewed insurance options and is declining all coverage.` },
    { after: "Quoted Policy Provider (if applicable):**", fill: (c) => (plansShown(c) ? "Allianz Global Assistance" : ""), label: "Quoted policy provider" },
    { after: "Quoted Premium Amount (if applicable):** $", fill: premiumsOffered, label: "Quoted premium amount" },
    { after: "REASONS FOR DECLINATION", choice: "decline_reasons" },
    { after: "Other:", slot: "decline_other" },
  ],
  fields: [
    {
      name: "decline_reasons", label: "Reasons for declining", kind: "multi", form: "insurance.reasons",
      // a traveler with a policy of their own is declining ours for Cornerstone's first reason; the box comes pre-ticked
      prefill: (c) => (insuranceChoice(c) === "own" ? ["existing"] : undefined),
      options: [
        opt("existing", "I have existing coverage through another policy", "I have existing coverage"),
        opt("not_concerned", "I am not concerned about the financial risks", "I am not concerned"),
        opt("premium", "The insurance premium cost is a concern", "The insurance premium"),
        opt("traveled", "I have traveled without insurance before", "I have traveled without"),
        opt("refundable", "My trip is fully refundable", "My trip is fully refundable"),
        opt("other", "Other", "Other:"),
      ],
    },
    text("decline_other", "Other reason", { form: "insurance.other_reason" }),
  ],
};

// ── 23 — Travel insurance: your plan (our own form; the approval with the quote, Mark 2026-10-30) ──
// Printed only once the choice on the file is Allianz (the plan picked on the page, at its price) or the line's own plan (the
// line's rate as Mark entered it on the group file). Every price is the file's; nothing is worked out here.

function quotedText(c: DocCtx): string {
  if (insuranceChoice(c) === "line") return "The cruise line's own protection plan, at the line's rate on file";
  const q = quoteOnFile(c);
  const fromPortal = q?.status === "ready" && Array.isArray(q.plans) && q.plans.some((p: Row) => planLabel(p) === insurancePlan(c));
  const when = fromPortal ? fmtLong(q!.quoted_at) : "";
  return when ? `By Allianz on ${when}, for this traveler and this trip` : `By ${c.business.agentName} for this sailing, from Allianz's rates`;
}

const PLAN_23: DocSpec = {
  key: "23-insurance-plan",
  title: "Travel insurance: your plan",
  signerRole: "traveler",
  sigStart: /^\*\*Traveler Signature:\*\*/,
  rules: [
    { after: "**Traveler:**", fill: legalName, label: "Traveler" },
    { after: "**Also on this cabin:**", fill: (c) => mateNames(c).join(", ") || "No one else", label: "Cabin mates" },
    ...CRUISE_LINES,
    { after: "**Cruise fare per person, as quoted:** $", fill: (c) => { const n = noCruise(c.group) ? piecesTotal(c) : perPersonPrice(c); return n ? amountText(n) : ""; }, label: "Fare per person" },
    { after: "**Booking number:**", fill: (c) => (noCruise(c.group) ? onThisTrip(c) : bookingReference(c) || "Assigned when the line confirms"), label: "Booking number" },
    { after: "**Date:**", today: true },
    { after: "**Provider:**", fill: (c) => (insuranceChoice(c) === "line" ? cleanValue(displayName(c.group.cruise_line)) || "The cruise line" : "Allianz Global Assistance"), label: "Provider" },
    { after: "**Plan and price:**", fill: (c) => (insuranceChoice(c) === "line" ? cleanValue(c.group.line_protection) : insurancePlan(c)), label: "Plan and price" },
    { after: "**Covered traveler:**", fill: legalName, label: "Covered traveler" },
    { after: "**Quoted:**", fill: quotedText, label: "Quoted" },
  ],
  fields: [],
};

// ── 16 — passport and travel document checklist: prepared from the file, emailed on its own, never signed (Mark 2026-10-31) ──
//
// "the passport section is not pre-populated from the data collected … we need to do a visa/vaccination requirements check for
// every country on the itinerary … it should be separate / pre-populated with the info we have, and sent separately". Every box
// the file can answer is ticked and its note written; the traveler's own to-dos (the photocopy, the e-docs) stay theirs to tick.
// The visa and vaccination lines come from ctx.entry (lib/entry-requirements.ts: the CDC's page per country, and the State
// Department's when it answers); a line that could not be read says so and names the page to check. Nothing is guessed.

type TableBlock = Extract<Block, { t: "table" }>;
/** Rewrite the rows of the table whose first row starts with `firstRow` (the checklist's tables all share the header "Item"). */
function editTable(blocks: Block[], firstRow: string, fn: (rows: string[][]) => string[][]): Block[] {
  const i = blocks.findIndex((b) => b.t === "table" && (b.rows[0]?.[0] ?? "").startsWith(firstRow));
  if (i < 0) throw new Error(`client document 16 no longer matches its spec: table "${firstRow}" not found`);
  const t = blocks[i] as TableBlock;
  return [...blocks.slice(0, i), { ...t, rows: fn(t.rows) }, ...blocks.slice(i + 1)];
}
/** One row of a checklist table, by the start of its item: the box ticked or not, the note replaced. Columns: Item, [Required?,] Completed, Notes. */
function rowSet(rows: string[][], item: string, patch: { required?: boolean | null; done?: boolean; notes?: string }): string[][] {
  return rows.map((r) => {
    if (!(r[0] ?? "").startsWith(item)) return r;
    const out = [...r];
    const four = out.length === 4;
    if (patch.required !== undefined) out[1] = yesNo(patch.required);
    if (patch.done !== undefined) out[four ? 2 : 1] = box(patch.done);
    if (patch.notes !== undefined) out[four ? 3 : 2] = patch.notes;
    return out;
  });
}
const yesNo = (v: boolean | null) => (v === null ? "☐ Yes ☐ No" : v ? "☒ Yes ☐ No" : "☐ Yes ☒ No");
const readOn = (iso: string | undefined) => (iso ? `read ${fmtLong(iso)}` : "");

/** Six months past the return date, as YYYY-MM-DD; "" when the file has no return date. */
function sixMonthsPastReturn(c: DocCtx): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(c.group.return_date ?? ""));
  if (!m) return "";
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + 6, Number(m[3]))).toISOString().slice(0, 10);
}
const passportOnFile = (c: DocCtx) => !!cleanValue(c.traveler?.passport_last4);
const passportExpiry = (c: DocCtx) => String(c.traveler?.passport_expiry ?? "").slice(0, 10);
/** Valid six months past the return date (Cornerstone's rule); null when the file lacks a date. */
function passportSixMonths(c: DocCtx): boolean | null {
  const exp = passportExpiry(c), need = sixMonthsPastReturn(c);
  return /^\d{4}-\d{2}-\d{2}$/.test(exp) && need ? exp >= need : null;
}
function passportNote(c: DocCtx): string {
  if (!passportOnFile(c)) return "No passport on file with us";
  const bits = [`On file: ending ${cleanValue(c.traveler?.passport_last4)}`, cleanValue(c.traveler?.passport_country) ? `issued by ${cleanValue(c.traveler?.passport_country)}` : "", fmtLong(c.traveler?.passport_expiry) ? `expires ${fmtLong(c.traveler?.passport_expiry)}` : ""];
  return bits.filter(Boolean).join(", ");
}
function expiryNote(c: DocCtx): string {
  const exp = fmtLong(c.traveler?.passport_expiry);
  if (!exp) return "Expiration: —";
  const ok = passportSixMonths(c);
  return ok === false ? `Expiration: ${exp}. Renew before ${fmtLong(sixMonthsPastReturn(c))}: many countries ask for six months past your return` : `Expiration: ${exp}`;
}
/** Closed loop: the itinerary on file starts and ends in the same U.S. port (the last stop named, not the deduplicated port list). */
function closedLoop(c: DocCtx): boolean {
  const stops = (Array.isArray(c.group.itinerary) ? (c.group.itinerary as Row[]) : []).map((s) => (typeof s?.port === "string" ? s.port.trim() : "")).filter((p) => p && !/^(at sea|cruising|sea day|scenic cruising)/i.test(p));
  const first = cleanValue(c.group.embark_port) || stops[0] || "", last = stops[stops.length - 1] || "";
  return !!first && !!last && stops.length > 1 && first.toLowerCase() === last.toLowerCase() && countriesOf([first]).length === 0;
}
const entryFor = (c: DocCtx) => c.entry;
const vaccineLine = (e: EntryRequirement, re: RegExp): VaccineLine | undefined => e.vaccines?.lines.find((l) => re.test(l.name));
/** The visa line per country: the State Department's page when it answered, else our own table (Mark 2026-10-31: the Passport
 *  Index dataset, reviewed every 90 days) with its date, else "could not be read"; the department's page is named every time. */
function visaRows(c: DocCtx): string[][] {
  const countries = countriesOf(itineraryPorts(c.group));
  if (!countries.length) return [["No foreign port on this itinerary", "☐ Yes ☒ No", "Not needed", "☐", "☐", "—"]];
  return countries.map(({ country, ports }) => {
    const e = entryFor(c).find((x) => x.country === country);
    const where = `${country} (${ports.map(cleanValue).join(", ")})`;
    const page = e?.visa_url ?? STATE_COUNTRY_INDEX;
    if (!e?.visa && e?.table) {
      const d = describeVisa({ passport: "US", destination_iso2: "", destination_name: country, requirement: e.table.requirement as VisaRow["requirement"], stay_days: e.table.stay_days, raw: e.table.raw, source: e.table.source, source_url: e.table.source_url, checked_at: e.table.checked_at, next_check_at: "" });
      return [where, yesNo(d.required), `${d.type} (${visaSourceLabel(e.table.source)}, checked ${fmtLong(e.table.checked_at)}). Verify at travel.state.gov before you go: ${page}`, "☐", "☐", d.required ? "—" : "N/A"];
    }
    if (!e?.visa) return [where, "☐ Yes ☐ No", `Could not be read from travel.state.gov on {{today}}. Check: ${page}`, "☐", "☐", "—"];
    const v = e.visa;
    const type = v.tourist_visa_required === false ? `Visa-free for U.S. passport holders${v.passport_validity ? `. Passport validity: ${cleanValue(v.passport_validity)}` : ""} (travel.state.gov, ${readOn(v.read_at)})`
      : v.tourist_visa_required === true ? `Visa required${v.passport_validity ? `. Passport validity: ${cleanValue(v.passport_validity)}` : ""} (travel.state.gov, ${readOn(v.read_at)}): ${v.url}`
        : `See ${v.url} (travel.state.gov, ${readOn(v.read_at)})`;
    return [where, yesNo(v.tourist_visa_required), type, "☐", "☐", v.tourist_visa_required ? "—" : "N/A"];
  });
}
function visaIntro(c: DocCtx): string {
  const countries = countriesOf(itineraryPorts(c.group));
  if (!countries.length) return "This cruise calls at no foreign port, so no visa applies.";
  const entries = countries.map(({ country }) => entryFor(c).find((x) => x.country === country));
  const read = entries.filter((e) => e?.visa).length, tabled = entries.filter((e) => !e?.visa && e?.table).length;
  if (read === countries.length) return "For a U.S. passport holder, from the U.S. Department of State's country information (travel.state.gov) for every country on this itinerary.";
  if (read + tabled === countries.length) return "For a U.S. passport holder, from our visa table (Passport Index and Orizn visa data, reviewed every 90 days). Requirements can change: verify at travel.state.gov 30–60 days before travel; the page for each country is in the table.";
  return `For a U.S. passport holder. The U.S. Department of State's country information (travel.state.gov) could not be read for ${read + tabled ? "every country" : "this itinerary"} on {{today}}; the page to check is in the table.`;
}
/** Yellow fever at entry, across the itinerary: required anywhere → yes; read everywhere and required nowhere → no; else unknown. */
function yellowFever(c: DocCtx): { required: boolean | null; notes: string } {
  const countries = countriesOf(itineraryPorts(c.group));
  if (!countries.length) return { required: false, notes: noCruise(c.group) ? "No other country on this trip" : "No foreign port on this itinerary" };
  const notes: string[] = []; let required: boolean | null = false;
  for (const { country } of countries) {
    const e = entryFor(c).find((x) => x.country === country);
    const yf = e ? vaccineLine(e, /yellow fever/i) : undefined;
    if (!e?.vaccines) { required = required === true ? true : null; notes.push(`${country}: could not be read from the CDC on {{today}}`); continue; }
    if (yf?.advice === "required") { required = true; notes.push(`${country}: required (CDC, ${readOn(e.vaccines.read_at)})`); }
    else if (yf?.advice === "not-required" || !yf) notes.push(`${country}: not required for travel from the United States (CDC, ${readOn(e.vaccines.read_at)})`);
    else { if (required !== true) required = null; notes.push(`${country}: ${cleanValue(yf.text)} (CDC, ${readOn(e.vaccines.read_at)})`); }
  }
  return { required, notes: notes.join("; ") };
}
/** What the CDC recommends per country, in one line: "The Bahamas: Hepatitis A, Hepatitis B, Measles; consider Typhoid, Rabies". */
function cdcRecommended(c: DocCtx): string {
  const out: string[] = [];
  for (const { country } of countriesOf(itineraryPorts(c.group))) {
    const e = entryFor(c).find((x) => x.country === country);
    if (!e?.vaccines) { out.push(`${country}: could not be read from the CDC on {{today}}`); continue; }
    const rec = e.vaccines.lines.filter((l) => l.advice === "recommended").map((l) => cleanValue(l.name));
    const con = e.vaccines.lines.filter((l) => l.advice === "consider").map((l) => cleanValue(l.name));
    out.push(`${country}: ${[rec.length ? rec.join(", ") : "nothing beyond routine vaccines", con.length ? `consider ${con.join(", ")}` : ""].filter(Boolean).join("; ")} (CDC, ${readOn(e.vaccines.read_at)}: ${e.vaccines.url})`);
  }
  return out.join(". ") || "—";
}
function malariaNote(c: DocCtx): string {
  const out: string[] = [];
  for (const { country } of countriesOf(itineraryPorts(c.group))) {
    const e = entryFor(c).find((x) => x.country === country);
    const m = e ? vaccineLine(e, /malaria/i) : undefined;
    if (m) out.push(`${country}: ${cleanValue(m.text)} (CDC)`);
  }
  return out.join("; ") || "Consult physician";
}
/** The insurance choice on the file, in the checklist's words. */
function insuranceNote(c: DocCtx): string {
  switch (insuranceChoice(c)) {
    case "quote": return `Allianz, ${cleanValue(insurancePlan(c)) || "the plan chosen"} (chosen on your paperwork): the policy documents come from Allianz once it is issued`;
    case "line": return `The cruise line's own protection plan${cleanValue(c.group.line_protection) ? `: ${cleanValue(c.group.line_protection)}` : ""} (chosen on your paperwork)`;
    case "own": return `Your own policy${formText(c, "insurance.provider") ? `: ${formText(c, "insurance.provider")}` : ""}${formText(c, "insurance.policy_number") ? `, policy ${formText(c, "insurance.policy_number")}` : ""}`;
    case "decline": return "Declined on your paperwork";
    default: return "Not chosen yet";
  }
}
function advisoryNote(c: DocCtx): string {
  const byCountry = new Map<string, string>();
  for (const a of c.advisories) if (a.level != null) byCountry.set(a.country, a.title);
  return byCountry.size ? `${[...byCountry.entries()].map(([k, v]) => `${k}: ${v}`).join("; ")} (travel.state.gov, {{today}})` : "travel.state.gov";
}
const trustedPrograms = (c: DocCtx) => {
  const p = c.traveler?.form_data?.trusted?.programs;
  return Array.isArray(p) ? p.filter((x: unknown): x is string => typeof x === "string" && x !== "none") : [];
};

const CHECKLIST_16: DocSpec = {
  key: "16-passport-document-checklist",
  title: "Passport and Travel Document Checklist",
  signerRole: "traveler",
  rules: [
    { after: "Client Name:", fill: legalName, label: "Traveler name" },
    { after: "Destination(s):", fill: (c) => destinationText(c.group), label: "Destination" },
    { after: "Travel Dates:** From", fill: (c) => fmtLong(c.group.sail_date), label: "Sail date" },
    { after: " To ", fill: (c) => fmtLong(c.group.return_date), label: "Return date" },
    { after: "Date Checklist Completed:", today: true },
    { sub: "Visa requirements depend on your citizenship and your destination(s). Your agent will advise you on requirements specific to your trip.", with: visaIntro },
  ],
  fields: [],
  edits: [
    (blocks, c) => editTable(blocks, "I have a valid U.S. passport", (rows) => {
      const us = passportOnFile(c) && /united states/i.test(cleanValue(c.traveler?.passport_country) || "United States");
      rows = rowSet(rows, "I have a valid U.S. passport", { done: us, notes: passportNote(c) });
      rows = rowSet(rows, "Passport does NOT expire within 6 months", { done: passportSixMonths(c) === true, notes: expiryNote(c) });
      return rows;
    }),
    (blocks, c) => mapTable(blocks, (t) => t.header[0] === "Destination", (t) => [{ ...t, rows: visaRows(c) }]),
    (blocks, c) => editTable(blocks, "COVID-19 vaccination record", (rows) => {
      const yf = yellowFever(c);
      rows = rowSet(rows, "COVID-19 vaccination record", { notes: "Not an entry requirement on this itinerary as far as the CDC's pages say; the CDC asks every traveler to be up to date" });
      rows = rowSet(rows, "Yellow fever vaccination certificate", { required: yf.required, notes: yf.notes });
      rows = rowSet(rows, "Malaria prophylaxis", { notes: malariaNote(c) });
      rows = rowSet(rows, "Required vaccinations documentation", { required: yf.required, notes: cdcRecommended(c) });
      rows = rowSet(rows, "International Certificate of Vaccination", { required: yf.required, notes: yf.required ? "Needed: yellow fever is required on this itinerary" : yf.required === false ? "Not needed on this itinerary" : "" });
      rows = rowSet(rows, "Travel health insurance", { done: hasInsurance(c), notes: insuranceNote(c) });
      return rows;
    }),
    (blocks, c) => editTable(blocks, "Passport (preferred even", (rows) => {
      rows = rowSet(rows, "Passport (preferred even", { done: passportOnFile(c), notes: passportOnFile(c) ? passportNote(c) : "No passport on file with us" });
      rows = rowSet(rows, "Birth certificate + government photo ID", { notes: passportOnFile(c) ? "Not needed: your passport is on file" : closedLoop(c) ? "Needed if you sail without a passport: this cruise starts and ends in the same U.S. port. Must be a certified/official copy" : "A passport is required unless the cruise starts and ends in the same U.S. port; ask us if you are not sure" });
      const needs = [formText(c, "notes"), cleanValue(c.traveler?.special_needs)].filter(Boolean);
      if (needs.length) rows = rowSet(rows, "Dietary/special needs requests", { notes: `On file with us: ${needs.join("; ")}` });
      return rows;
    }),
    (blocks, c) => editTable(blocks, "Flight confirmation and e-ticket", (rows) => {
      const tp = trustedPrograms(c);
      return tp.length ? rowSet(rows, "TSA PreCheck / Global Entry number", { notes: `On file with us: ${tp.map((p) => ({ tsa: "TSA PreCheck", global: "Global Entry", nexus: "NEXUS", clear: "CLEAR" })[p] ?? p).join(", ")}` }) : rows;
    }),
    (blocks, c) => editTable(blocks, "Notify bank and credit cards", (rows) => {
      rows = rowSet(rows, "Travel insurance policy documents", { notes: insuranceNote(c) });
      const ec = cleanValue(c.traveler?.emergency_name) || formText(c, "emergency.primary.name");
      if (ec) rows = rowSet(rows, "Emergency contact list saved", { notes: `On file with us: ${ec}` });
      rows = rowSet(rows, "Agent contact information saved", { notes: c.business.contactLine });
      return rows;
    }),
    (blocks, c) => editTable(blocks, "Itinerary reviewed and understood", (rows) => rowSet(rows, "Current U.S. State Department travel advisory reviewed", { notes: advisoryNote(c) })),
  ],
};

// ── 12 — cruise booking agreement (the cabin's lead signs) ────────────────────

/** The group file's inclusions and amenities, as one lower-case text, for the scope-of-services boxes. */
function offersText(c: DocCtx): string {
  const parts: unknown[] = [c.group.inclusions, c.group.amenities];
  return parts.flatMap((p) => (Array.isArray(p) ? p : [p])).filter((x): x is string => typeof x === "string").join(" ").toLowerCase();
}
const offers = (re: RegExp) => (c: DocCtx) => re.test(offersText(c));
const always = () => true;
const tick = (phrase: string, when: (c: DocCtx) => boolean): DocSpec["rules"][number] => ({ sub: `☐ ${phrase}`, with: (c) => `${box(when(c))} ${phrase}` });
/** The scope-of-services line, in the template's order (the cursor moves forward only). */
const SCOPE_LINES: DocSpec["rules"] = [
  tick("Cruise research and cabin selection", always),
  tick("Cruise booking and cabin assignment", always),
  tick("Dining reservations and special seating requests", (c) => !!cleanValue(c.cabin?.dining)),
  tick("Pre/post cruise hotel arrangements", offers(/hotel/)),
  tick("Air travel coordination", offers(/\bair\b|airfare|flight/)),
  tick("Transfer arrangements (hotel to port, port to hotel)", offers(/transfer|shuttle/)),
  tick("Excursion research and booking", offers(/excursion|shore/)),
  tick("Travel insurance consultation", always),
  tick("Passport and documentation guidance", always),
  tick("Pre-departure documents and final booking summary", always),
  tick("Emergency contact during sailing", always),
];
/** The per-person price of the protection chosen on the page, as the page showed it; "" when none was chosen or no price is on file. */
function chosenPremium(c: DocCtx): string {
  const choice = insuranceChoice(c);
  if (choice === "quote") { const p = plansFromText(insurancePlan(c))[0]; return p ? fmtMoney(p.price_per_person) : cleanValue(insurancePlan(c)); }
  if (choice === "line") { const p = plansFromText(c.group.line_protection)[0]; return p ? fmtMoney(p.price_per_person) : cleanValue(c.group.line_protection); }
  if (choice === "own") return "Own policy";
  if (choice === "decline") return "Declined";
  return "";
}

// ── 12 — the pre/post-cruise lines, from what the guest chose on the quote (Mark 2026-11-03: "all of this is blank; it should be
// pre-filled"). The lead's file carries the chosen offers (form_data.trip, written when the quote is agreed). Nothing chosen and
// nothing asked of Mark: the template's own lines stay. Dates and hotel names Mark adds once he has booked.
const tripOf = (c: DocCtx): { chosen: Array<Record<string, any>>; needs: Record<string, boolean> } => {
  const t = c.traveler?.form_data?.trip;
  return { chosen: Array.isArray(t?.chosen) ? t.chosen : [], needs: t?.needs && typeof t.needs === "object" ? t.needs : {} };
};
const hasTrip = (c: DocCtx) => !!c.traveler?.form_data?.trip;
const stayDates = (r: Record<string, any>) => [fmtLong(r["starts_at"]), fmtLong(r["ends_at"])].filter(Boolean).join(" to ");
// Mark 2026-11-14 ("the pre hotel / air and transfers didn't roll into the booking agreement"): air and a hotel booked as ONE package
// (one price, kind "package", the parts under pkg) fill the hotel and air lines the same as a hotel or a flight booked on its own.
const pkgHotel = (r: Record<string, any>) => r["kind"] === "package" && !!cleanValue(r["pkg"]?.["hotel"]);
const pkgAir = (r: Record<string, any>) => r["kind"] === "package" && !!(cleanValue(r["pkg"]?.["flights"]) || cleanValue(r["pkg"]?.["return_flights"]));
const hotelBlock = (title: "Pre-Cruise Hotel" | "Post-Cruise Hotel", post: boolean) => (c: DocCtx, was: string): string => {
  if (!hasTrip(c)) return was;
  const { chosen, needs } = tripOf(c);
  const h = chosen.find((r) => r["kind"] === "hotel" && (r["direction"] === "post") === post);
  const p = h ? undefined : chosen.find((r) => pkgHotel(r) && (r["direction"] === "post") === post);
  if (p) {
    const k = p["pkg"] as Record<string, any>;
    const dates = [fmtLong(k["check_in"]), fmtLong(k["check_out"])].filter(Boolean).join(" to ");
    return `**${title}:** ☒ Yes — Destination: ${cleanValue(k["hotel_city"]) || "As quoted"}\n\nHotel: ${cleanValue(k["hotel"])} Dates: ${dates || "To be confirmed with Mark"} ☐ No`;
  }
  const asked = needs["hotel"] === true && !chosen.some((r) => r["kind"] === "hotel" || pkgHotel(r));
  if (!h && !asked) return was.replace(/☐ No$/, "☒ No").replace(/☐ Yes/, "☐ Yes");
  if (!h) return `**${title}:** ☒ Yes — Destination: To be confirmed with Mark\n\nHotel: To be confirmed with Mark Dates: To be confirmed with Mark ☐ No`;
  return `**${title}:** ☒ Yes — Destination: ${cleanValue(h["from_place"]) || cleanValue(h["to_place"]) || "As quoted"}\n\nHotel: ${cleanValue(h["provider"]) || "To be confirmed with Mark"} Dates: ${stayDates(h) || "To be confirmed with Mark"} ☐ No`;
};
const TRIP_RULES: DocSpec["rules"] = [
  { sub: /\*\*Pre-Cruise Hotel:\*\*\s*☐ Yes — Destination:[^\n]*\n+Hotel:[^\n]*☐ No/, with: hotelBlock("Pre-Cruise Hotel", false) },
  { sub: /\*\*Post-Cruise Hotel:\*\*\s*☐ Yes — Destination:[^\n]*\n+Hotel:[^\n]*☐ No/, with: hotelBlock("Post-Cruise Hotel", true) },
  {
    sub: /\*\*Air Travel:\*\*\s*☐ Included through cruise line ☐ Agent to book independently\n+☐ Client handling independently Departure Airport:[^\n]*\n+Destination Airport:[^\n]*/,
    with: (c, was) => {
      if (!hasTrip(c)) return was;
      const { chosen, needs } = tripOf(c);
      const fl = chosen.filter((r) => r["kind"] === "flight" || pkgAir(r));
      if (!fl.length && needs["flight"] !== true) return was.replace("☐ Client handling independently", "☒ Client handling independently");
      const out = fl.find((r) => r["direction"] !== "post") ?? fl[0];
      return `**Air Travel:** ☐ Included through cruise line ☒ Agent to book independently\n\n☐ Client handling independently Departure Airport: ${cleanValue(out?.["from_place"]) || "To be confirmed with Mark"}\n\nDestination Airport: ${cleanValue(out?.["to_place"]) || "To be confirmed with Mark"}`;
    },
  },
  {
    sub: /\*\*Cruise Line Transfer:\*\*\s*☐ Yes ☐ No ☐ Independent Transfer Arranged/,
    with: (c, was) => {
      if (!hasTrip(c)) return was;
      const { chosen, needs } = tripOf(c);
      const tr = chosen.filter((r) => r["kind"] === "transfer");
      if (!tr.length) return needs["transfer"] === true ? "**Cruise Line Transfer:** ☒ Yes ☐ No ☐ Independent Transfer Arranged" : "**Cruise Line Transfer:** ☐ Yes ☒ No ☐ Independent Transfer Arranged";
      // a transfer the cruise line runs ticks "Yes"; one booked with another company is an independent transfer; each is listed with its day
      const line = (cleanValue(displayName(c.group.cruise_line)) || "").toLowerCase().split(" ")[0] ?? "";
      const own = !!line && tr.every((r) => (cleanValue(r["provider"]) || "").toLowerCase().includes(line));
      const list = tr.map((r) => [cleanValue(r["label"]) || "Transfer", fmtLong(r["starts_at"])].filter(Boolean).join(", ")).join("; ");
      return `**Cruise Line Transfer:** ${own ? "☒" : "☐"} Yes ☐ No ${own ? "☐" : "☒"} Independent Transfer Arranged: ${list}`;
    },
  },
];

const BOOKING_12: DocSpec = {
  key: "12-cruise-booking-agreement",
  title: "Cruise Booking Agreement",
  signerRole: "lead",
  sigStart: /^\*\*Primary Guest:\*\*$/,
  cancellationHeading: /^CRUISE LINE CANCELLATION POLICY$/,
  // TODO(group-signing): the pre/post-cruise hotel, air and transfer boxes and the scope-of-services boxes print as the
  // template has them (unticked): the group's own air / hotel / transfer offer is not wired into this document yet.
  rules: [
    { after: "Date:", today: true },
    ...CLIENT_LINES("Primary Guest (Full Legal Name as on Passport/ID):**"),
    { after: "Cruise Line:", fill: (c) => cleanValue(displayName(c.group.cruise_line)), label: "Cruise line" },
    { after: "Ship Name:", fill: (c) => cleanValue(displayName(c.group.ship_name)), label: "Ship" },
    { after: "Sailing Date:", fill: (c) => fmtLong(c.group.sail_date), label: "Sail date" },
    { after: "Return Date:", fill: (c) => fmtLong(c.group.return_date), label: "Return date" },
    { after: "Departure Port:", fill: (c) => cleanValue(c.group.embark_port), label: "Departure port" },
    { after: "Itinerary / Destination(s):", fill: (c) => destinationText(c.group), label: "Itinerary" },
    { after: "Cruise Line Booking Number:", fill: (c) => cleanValue(c.cabin?.booking_number) || cleanValue(c.group.group_number), label: "Booking number" },
    { after: "Cabin Category:", fill: (c) => [c.cabin?.category, c.cabin?.category_code ? `(${c.cabin.category_code})` : ""].map(cleanValue).filter(Boolean).join(" "), label: "Cabin category" },
    { after: "Cabin Number (if assigned):", fill: (c) => cleanValue(c.cabin?.cabin_num) || "To be assigned", label: "Cabin number" },
    { after: "Number of Nights:", fill: (c) => (nights(c.group) ? String(nights(c.group)) : ""), label: "Nights" },
    { after: "Dining Preference:", choice: "dining" },
    { after: "Special Occasions:", choice: "occasions" },
    { after: "Other:", slot: "occasion_other" },
    { after: "Date of Occasion:", slot: "occasion_date" },
    { after: "Special Needs / Accessibility Requirements:", area: "special_needs" },
    { after: "Dietary Restrictions:", area: "dietary" },
    // Mark 2026-10-31 ("not pre-populated"): the services every group booking gets from Still Afloat are ticked; air, hotels,
    // transfers and excursions only when the group file's inclusions or amenities say the group has them.
    ...TRIP_RULES,
    ...SCOPE_LINES,
    { after: "Final payment is due no later than", fill: (c) => (finalPaymentDays(c.group) ? String(finalPaymentDays(c.group)) : ""), label: "Final payment days" },
    {
      sub: "The following are typical cruise line cancellation penalties.",
      with: (c) => (c.group.terms?.cancellation_schedule?.length || c.group.cancellation_schedule?.length)
        ? "The following is the cruise line's own cancellation schedule for this sailing."
        : "The following are typical cruise line cancellation penalties.",
    },
    { after: "Agent Cancellation/Processing Fee:", fill: (c) => (fee(c, "cancellation_fee") ? amountText(fee(c, "cancellation_fee")!.amount) : ""), label: "Cancellation processing fee" },
    // Mark 2026-10-31: the protection boxes follow the insurance choice made on the page (the agreement comes after that step)
    { sub: "☐ Client is interested in travel insurance options.", with: (c) => `${box(["quote", "line"].includes(insuranceChoice(c)))} Client is interested in travel insurance options.` },
    { sub: "☐ Client declines travel insurance.", with: (c) => `${box(["decline", "own"].includes(insuranceChoice(c)))} Client declines travel insurance.` },
  ],
  fields: [
    { name: "dining", label: "Dining preference", kind: "choice", prefill: (c) => diningFromFile(c), options: [opt("early", "Early Seating"), opt("late", "Late Seating"), opt("anytime", "Anytime Dining"), opt("none", "No Preference")], form: "cabin_preferences.dining" },
    { name: "occasions", label: "Special occasions", kind: "multi", prefill: (c) => (occasionFromFile(c) ? ["other"] : undefined), options: [opt("honeymoon", "Honeymoon"), opt("anniversary", "Anniversary"), opt("birthday", "Birthday"), opt("other", "Other", "Other:")], form: "cabin_preferences.occasions" },
    text("occasion_other", "Other occasion", { form: "cabin_preferences.occasion_other", prefill: (c) => occasionFromFile(c) }),
    { name: "occasion_date", label: "Date of the occasion", kind: "date", form: "cabin_preferences.occasion_date" },
    { name: "special_needs", label: "Special needs and accessibility requirements", kind: "textarea", form: "cabin_preferences.special_needs" },
    { name: "dietary", label: "Dietary restrictions", kind: "textarea", form: "cabin_preferences.dietary" },
  ],
  edits: [
    // Additional guests: the cabin's other travelers from the file. Passport shows its LAST FOUR only, never the number.
    (blocks, ctx) => mapTable(blocks, (t) => t.header[0].startsWith("Full Legal Name"), (t) => [{
      ...t,
      rows: ctx.mates.length
        ? ctx.mates.map((m) => [
          fullName(m) || "—",
          fmtLong(m.dob) || "—",
          m.passport_last4 ? `ending ${cleanValue(m.passport_last4)}` : "—",
          fmtLong(m.passport_expiry) || "—",
          "—",
        ])
        : [["No other guests are listed on this cabin", "—", "—", "—", "—"]],
    }]),
    // Estimated cost: only the amounts the quote on the file gives; a row with no known amount is left out.
    (blocks, ctx) => mapTable(blocks, (t) => t.header[0] === "Component", (t) => {
      const rows: string[][] = [];
      const perPerson = perPersonPrice(ctx);
      if (perPerson) rows.push(["Cruise Fare (per person, taxes and fees as quoted)", fmtMoney(perPerson)]);
      // Mark 2026-11-09: the cruise line's paid extras on this booking (a dining or drink package), as Mark entered them from the line's quote;
      // they are part of the cabin's total below
      const trip = ctx.traveler?.form_data?.trip;
      const extras: Array<Record<string, any>> = Array.isArray(trip?.extras) ? trip.extras : [];
      for (const x of extras) if (typeof x?.["total"] === "number" && x["total"] > 0) rows.push([`${cleanValue(x["name"]) || "Cruise extra"} (cruise line add-on, in the total below)`, fmtMoney(x["total"])]);
      // Mark 2026-10-31: the protection chosen on the page, at the price the page showed; not added into the cabin's total below
      // Mark 2026-11-13: a plan chosen on the quote is part of the final quote here: its amount for the booking goes after the travel, with the
      // trip total including it (below). A choice made the older way, on the paperwork page itself, keeps its per-person line.
      const made = (ctx.traveler?.form_data?.insurance ?? {}) as Record<string, any>;
      const onQuote = made["from_quote"] === true;
      const planAmount = onQuote && typeof made["amount"] === "number" && made["amount"] > 0 ? (made["amount"] as number) : null;
      const premium = chosenPremium(ctx);
      if (premium && !onQuote) rows.push(["Travel Protection / Insurance (per person, as chosen on the paperwork; not in the total below)", premium]);
      const f = fee(ctx, "planning_fee") ?? fee(ctx, "service_fee");
      if (f) rows.push(["Agent Planning / Service Fee", fmtMoney(f.amount)]);
      const total = cabinTotal(ctx);
      if (total) rows.push(["**Total (this cabin)**", `**${fmtMoney(total)}**`]);
      // the flights, hotels and transfers Mark booked, each at its booked price, and the trip's total with them
      const travel: Array<Record<string, any>> = (Array.isArray(trip?.chosen) ? trip.chosen : []).filter((r: Record<string, any>) => typeof r?.["price"] === "number" && r["price"] > 0);
      for (const r of travel) rows.push([cleanValue(r["label"]) || "Travel", fmtMoney(r["price"])]);
      const tripSum = total ? Math.round((total + travel.reduce((n, r) => n + r["price"], 0)) * 100) / 100 : 0;
      if (travel.length && total) rows.push(["**Trip Total (cruise and travel)**", `**${fmtMoney(tripSum)}**`]);
      if (onQuote) {
        const what = cleanValue(made["name"]) || (insuranceChoice(ctx) === "own" ? "My own policy" : insuranceChoice(ctx) === "decline" ? "No travel insurance" : "Travel protection");
        rows.push([`Travel Protection, as chosen on your quote: ${what}`, planAmount ? fmtMoney(planAmount) : insuranceChoice(ctx) === "own" ? "Own policy" : insuranceChoice(ctx) === "decline" ? "Declined" : premium]);
        if (planAmount && total) rows.push(["**Trip Total with travel protection**", `**${fmtMoney(Math.round((tripSum + planAmount) * 100) / 100)}**`]);
      }
      if (!rows.length) return [{ t: "p", text: "*The amounts for this cabin are shown on your cruise line booking confirmation.*" }];
      return [{ ...t, rows }];
    }),
    // Mark 2026-11-14 ("these prices are not estimates"): the amounts are the final quote the guest approved, so the heading says so
    (blocks, ctx) => (cabinTotal(ctx) ? blocks.map((b) => (b.t === "p" && b.text.includes("5.1 Estimated Cruise Cost") ? { ...b, text: b.text.replace("5.1 Estimated Cruise Cost", "5.1 Cruise Cost") } : b)) : blocks),
    (blocks, ctx) => mapTable(blocks, (t) => t.header[0] === "Payment" && t.header[2] === "Due Date", (t) => {
      const deposit = depositPerPerson(ctx);
      const depositDue = fmtLong(ctx.group.deposit_due) || (ctx.group.terms?.deposit_timing === "at_booking" ? "At booking" : "—");
      return [{
        ...t,
        rows: [
          ["Cruise deposit (per person)", deposit ? fmtMoney(deposit) : "As shown on your quote", depositDue],
          ["Final payment", "The balance, as invoiced by the cruise line", fmtLong(ctx.group.final_payment_due) || "—"],
        ],
      }];
    }),
    // The two onboard-credit lines print only what the file's own amenity list says.
    (blocks, ctx) => {
      const amenities: unknown[] = Array.isArray(ctx.group.amenities) ? ctx.group.amenities : [];
      const credit = amenities.find((a): a is string => typeof a === "string" && /onboard credit|\bOBC\b/i.test(a));
      const kept = blocks.filter((b) => !(b.t === "p" && /^(\*\*Confirmed Onboard Credit|\(OBC from:)/.test(b.text)));
      if (!credit) return kept;
      const at = kept.findIndex((b) => b.t === "h" && /ONBOARD CREDITS AND PERKS/.test(b.text));
      const after = at < 0 ? kept.length : at + 2;
      return [...kept.slice(0, after), { t: "p", text: `**Confirmed on this group's file:** ${cleanValue(credit)}` }, ...kept.slice(after)];
    },
  ],
};

// ── 09 — group travel contract (the organizer signs; the agent countersigns later) ────

const CONTRACT_09: DocSpec = {
  key: "09-group-travel-contract",
  title: "Group Travel Contract",
  signerRole: "organizer",
  // TODO(group-signing): the agent's countersignature. The template's agent signature lines are not
  // rendered; recording Mark's countersignature on this contract is a later dashboard step
  // (group_signatures signer_role = 'agent', same doc_key and content hash).
  agentCountersign: true,
  // TODO(group-signing): "Full Group Cancellation" below is Cornerstone's own typical table for the ORGANIZER cancelling
  // the whole trip (percent of group total). Mark's ruling replaces the typical cruise-line tables in 04 and 12 with the
  // line's own schedule; this one is left as the template prints it until Mark / Cornerstone say whether it should follow.
  sigStart: /^\*\*Group Organizer:\*\*$/,
  feeLines: [/retainer fee/i, /substitution processing fee/i],
  rules: [
    { after: "Date:", today: true },
    { after: "Name:", fill: (c) => cleanValue(c.group.organizer_name), label: "Organizer name" },
    { after: "Organization / Group Name:", fill: (c) => cleanValue(guestGroupName(c.group)), label: "Group name" },
    { after: "Address:", slot: "org_address" },
    { after: "City, State, ZIP:", slot: "org_city_state_zip" },
    { after: "Phone:", slot: "org_phone" },
    { after: "Email:", slot: "org_email" },
    { after: "Name:", slot: "sec_name" },
    { after: "Phone:", slot: "sec_phone" },
    { after: "Email:", slot: "sec_email" },
    { after: "**Destination(s):**", fill: (c) => destinationText(c.group), label: "Destination" },
    { after: "Departure:", fill: (c) => fmtLong(c.group.sail_date), label: "Sail date" },
    { after: "Return:", fill: (c) => fmtLong(c.group.return_date), label: "Return date" },
    { after: "**Trip Duration:**", fill: (c) => (nights(c.group) ? String(nights(c.group)) : ""), label: "Nights" },
    { after: "nights / ", fill: (c) => (nights(c.group) ? String(nights(c.group)! + 1) : ""), label: "Days" },
    { after: "**Group Type:**", choice: "group_type" },
    { after: "Other:", slot: "group_type_other" },
    { after: "**Minimum Group Size for This Contract:**", fill: () => "", label: "Minimum group size" },
    { after: "**Current Confirmed Travelers:**", fill: (c) => (c.counts.travelers ? String(c.counts.travelers) : ""), label: "Confirmed travelers" },
    { after: "**Maximum Capacity:**", fill: (c) => (Number(c.group.cabins_held) > 0 ? String(Number(c.group.cabins_held) * 2) : ""), label: "Maximum capacity" },
    { after: "**Accommodation Preference:**", choice: "accommodation" },
    { after: "**Transportation Preference:**", choice: "transportation" },
    { after: "**Overall Group Budget (approximate per person):**", slot: "budget_pp" },
    { after: "a minimum of", fill: () => "", label: "Minimum group size" },
    { after: "**Group Booking Deadline:**", fill: (c) => fmtLong(c.group.deposit_due), label: "Group booking deadline" },
    {
      after: "**Per-Person Estimated Cost:**",
      fill: (c) => {
        const prices: number[] = (Array.isArray(c.group.terms?.cabin_categories) ? c.group.terms.cabin_categories : [])
          .map((l: Row) => Number(l.price_per_person)).filter((n: number) => Number.isFinite(n) && n > 0);
        return prices.length ? amountText(Math.min(...prices)) : "";
      },
      label: "Per-person estimated cost",
    },
    { after: "**4.3 Agent Planning Fee**", fill: (c) => (fee(c, "planning_fee") ? amountText(fee(c, "planning_fee")!.amount) : ""), label: "Planning fee" },
    { after: "one complimentary berth or accommodation for every", fill: () => "", label: "Complimentary berth ratio" },
    { after: "A substitution processing fee of", fill: (c) => (fee(c, "substitution_fee") ? amountText(fee(c, "substitution_fee")!.amount) : ""), label: "Substitution fee" },
  ],
  fields: [
    text("org_address", "Your address", { required: true }),
    text("org_city_state_zip", "City, state, ZIP", { required: true }),
    { name: "org_phone", label: "Your phone", kind: "tel", required: true, prefill: (c) => cleanValue(c.group.organizer_phone) || undefined },
    { name: "org_email", label: "Your email", kind: "email", required: true, prefill: (c) => cleanValue(c.group.organizer_email) || undefined },
    text("sec_name", "Secondary contact: name"),
    { name: "sec_phone", label: "Secondary contact: phone", kind: "tel" },
    { name: "sec_email", label: "Secondary contact: email", kind: "email" },
    {
      name: "group_type", label: "Group type", kind: "choice",
      options: [
        opt("family", "Family Reunion"), opt("faith", "Church / Faith Group"), opt("social", "Social Group / Club"), opt("corporate", "Corporate Retreat"),
        opt("celebration", "Birthday / Anniversary Celebration"), opt("sports", "Sports Team"), opt("school", "School / Educational"),
        opt("trip", "Girls’ / Guys’ Trip"), opt("incentive", "Incentive Travel"), opt("other", "Other", "Other:"),
      ],
    },
    text("group_type_other", "Other group type"),
    { name: "accommodation", label: "Accommodation preference", kind: "choice", options: [opt("resort", "All-Inclusive Resort"), opt("cruise", "Cruise"), opt("hotel", "Hotel"), opt("rentals", "Vacation Rentals"), opt("mix", "Mix"), opt("tbd", "TBD")], prefill: () => "cruise" },
    { name: "transportation", label: "Transportation preference", kind: "choice", options: [opt("flights", "Commercial Flights"), opt("charter", "Charter"), opt("self", "Self-Arranged"), opt("ground", "Ground Transport Only"), opt("tbd", "TBD")] },
    text("budget_pp", "Overall group budget, approximate per person ($)", { maxLength: 20 }),
  ],
  edits: [
    // 4.2: the amounts and dates the file holds; the second payment is not part of a group quote.
    (blocks, ctx) => mapTable(blocks, (t) => t.header[0] === "Payment" && t.header[2] === "Due Date", (t) => {
      const deposit = depositPerPerson(ctx);
      const depositDue = fmtLong(ctx.group.deposit_due) || (ctx.group.terms?.deposit_timing === "at_booking" ? "At booking" : "—");
      const retainer = fee(ctx, "retainer_fee");
      const rows: string[][] = [];
      if (retainer) rows.push(["Group organizer retainer fee", fmtMoney(retainer.amount), "Upon signing"]);
      rows.push(["Individual traveler deposits (per person)", deposit ? fmtMoney(deposit) : "As shown on the cruise line quote", depositDue]);
      rows.push(["Final payment (per person)", "The balance, as invoiced by the cruise line", fmtLong(ctx.group.final_payment_due) || "—"]);
      return [{ ...t, rows }];
    }),
  ],
};

// ── 06 — credit card authorization: kept working, in NO packet ────────────────
// Clients pay the cruise line or supplier directly (Mark 2026-10-03); whether Cornerstone's card form is ever
// needed is an open question for them. No route offers this document and no card number is ever an input.

const CARD_06: DocSpec = {
  key: "06-credit-card-authorization",
  title: "Credit Card Authorization",
  signerRole: "traveler",
  sigStart: /^\*\*Cardholder Signature:\*\*/,
  rules: [{ after: "Date:", today: true }],
  fields: [],
};

// ── 02 and 03 — only when Mark has entered a fee on the file ──────────────────
// TODO(group-signing): untested against a real fee arrangement (Mark: no fees by default). They render from the
// file's own fees; blanks the file cannot fill stay blank and are reported, and Cornerstone should confirm the wording.

const PLANNING_02: DocSpec = {
  key: "02-travel-planning-agreement",
  title: "Travel Planning Agreement",
  signerRole: "traveler",
  requiresFees: true,
  sigStart: /^\*\*CLIENT:\*\*$/,
  rules: [
    { after: "This agreement is entered into on:", today: true },
    { sub: "**Client:**", with: () => "**Client:**" },
    { after: "Name:", fill: legalName, label: "Client name" },
    { after: "Address:", fill: (c) => formText(c, "address"), label: "Address" },
    { after: "City, State, ZIP:", fill: (c) => formText(c, "city_state_zip"), label: "City, state, ZIP" },
    { after: "Phone:", fill: (c) => cleanValue(c.traveler?.phone), label: "Phone" },
    { after: "Email:", fill: (c) => cleanValue(c.traveler?.email), label: "Email" },
    { after: "**Destination(s):**", fill: (c) => destinationText(c.group), label: "Destination" },
    { after: "**Estimated Travel Dates:** From:", fill: (c) => fmtLong(c.group.sail_date), label: "Sail date" },
    { after: " To:", fill: (c) => fmtLong(c.group.return_date), label: "Return date" },
    { after: "**Number of Travelers:**", fill: (c) => String(1 + c.mates.length), label: "Number of travelers" },
    { after: "**6.1 Planning Fee**", fill: (c) => (fee(c, "planning_fee") ? amountText(fee(c, "planning_fee")!.amount) : ""), label: "Planning fee" },
    { after: "**6.3 Change/Rebooking Fees**", fill: (c) => (fee(c, "change_fee") ? amountText(fee(c, "change_fee")!.amount) : ""), label: "Change fee" },
  ],
  fields: [],
};

const FEE_03: DocSpec = {
  key: "03-service-fee-planning-fee-agreement",
  title: "Service Fee / Planning Fee Agreement",
  signerRole: "traveler",
  requiresFees: true,
  sigStart: /^\*\*Client:\*\*$/,
  rules: [
    { after: "Date:", today: true },
    { after: "**Client Name(s):**", fill: legalName, label: "Client name" },
    { after: "**Address:**", fill: (c) => formText(c, "address"), label: "Address" },
    { after: "**City, State, ZIP:**", fill: (c) => formText(c, "city_state_zip"), label: "City, state, ZIP" },
    { after: "**Phone:**", fill: (c) => cleanValue(c.traveler?.phone), label: "Phone" },
    { after: "**Email:**", fill: (c) => cleanValue(c.traveler?.email), label: "Email" },
    { after: "**Trip Destination(s):**", fill: (c) => destinationText(c.group), label: "Destination" },
    { after: "**Travel Dates:** From", fill: (c) => fmtLong(c.group.sail_date), label: "Sail date" },
    { after: " To ", fill: (c) => fmtLong(c.group.return_date), label: "Return date" },
    { after: "**Number of Travelers:**", fill: (c) => String(1 + c.mates.length), label: "Number of travelers" },
  ],
  fields: [],
  edits: [
    // The template's three blank fee tables become the fees Mark entered on the file.
    (blocks, ctx) => {
      const h = blocks.findIndex((b) => b.t === "h" && b.text === "FEE SCHEDULE");
      if (h < 0) throw new Error("client document 03 no longer matches its spec: FEE SCHEDULE not found");
      let j = h + 1;
      while (j < blocks.length && blocks[j]!.t !== "hr") j++;
      const table: Block = { t: "table", header: ["Fee", "Amount", "Applies to"], rows: ctx.fees.map((f) => [f.label, fmtMoney(f.amount), f.per ?? f.note ?? "—"]) };
      return [...blocks.slice(0, h + 1), table, ...blocks.slice(j)];
    },
    // Fee Type / Amount / Due Date / Payment Method are the schedule above; the bare lines would only print blanks.
    (blocks) => blocks.filter((b) => !(b.t === "p" && /^\*\*(Fee Type|Fee Amount|Payment Due Date|Payment Method):\*\*/.test(b.text))),
  ],
};

// ── 20 — About you (Mark 2026-10-29: "simplify the documents"; the data document, no legal wording) ──
// One screen per question on the page (like the form tools Mark compared), the whole record on one printed sheet.


const FIELDS_20: FieldSpec[] = [
  text("legal_name", "Full legal name, exactly as on your passport or ID", { required: true, form: "legal_name", prefill: (c) => fullName(c.traveler) || undefined, fileValue: (c) => fullName(c.traveler) || undefined }),
  { name: "dob", label: "Date of birth", kind: "date", required: true, date: "dob", col: "dob" },
  { name: "gender", label: "Gender", kind: "choice", required: true, options: GENDER, col: "gender" },
  { name: "us_citizen", label: "Are you a U.S. citizen?", kind: "choice", required: true, options: [opt("yes", "Yes"), opt("no", "No", "No")], form: "us_citizen", prefill: usCitizenFromFile },
  text("citizenship", "Your country of citizenship", { required: (a) => a["us_citizen"] === "no", col: "citizenship" }),
  text("address", "Home address", { required: true, form: "address" }),
  text("city_state_zip", "City, state, ZIP", { required: true, form: "city_state_zip" }),
  { name: "phone", label: "Mobile phone", kind: "tel", required: true, col: "phone" },
  { name: "email", label: "Email address", kind: "email", required: true, col: "email" },
  { name: "passport_number", label: "Passport number", kind: "passport" },
  text("passport_country", "Passport country of issue", { required: (a) => typeof a["passport_number"] === "string", col: "passport_country" }),
  { name: "passport_issue", label: "Passport issue date", kind: "date", date: "past", form: "passport.issue_date" },
  { name: "passport_expiry", label: "Passport expiration date", kind: "date", date: "future", required: (a) => typeof a["passport_number"] === "string", col: "passport_expiry" },
  ...[1, 2].flatMap((i) => [
    text(`loyalty_${i}_program`, `Loyalty program ${i}`, { form: `loyalty.${i}.program` }),
    text(`loyalty_${i}_number`, `Membership number ${i}`, { form: `loyalty.${i}.number` }),
  ]),
  text("ec1_name", "Emergency contact: full name", { required: true, form: "emergency.primary.name", col: "emergency_name" }),
  text("ec1_relationship", "Relationship to you", { required: true, form: "emergency.primary.relationship" }),
  { name: "ec1_cell_phone", label: "Emergency contact: mobile phone", kind: "tel", required: true, form: "emergency.primary.cell_phone" },
  { name: "notes", label: "Anything we should know: dietary needs, mobility, medical, a birthday or anniversary on board", kind: "textarea", form: "notes" },
];

const ABOUT_20: DocSpec = {
  key: "20-about-you",
  title: "About you",
  signerRole: "traveler",
  sigStart: /^\*\*Traveler Signature:\*\*/,
  rules: [...CRUISE_LINES, { after: "**Date completed:**", today: true }],
  fields: FIELDS_20,
  derive: (a, ctx) => {
    const patch = DERIVE_15(a, ctx);
    if (typeof a["notes"] === "string" && a["notes"].trim()) patch["special_needs"] = a["notes"].trim().slice(0, 1000);
    return patch;
  },
};

// ── 21 — Your booking (Mark 2026-10-29): the cabin and price from the file, then the terms, the risks, the documents and the
// insurance choice, condensed from Cornerstone's 01, 05, 07, 12 and 16, under ONE signature. Every traveler signs it.

const BOOKING_21: DocSpec = {
  key: "21-your-booking",
  title: "Your booking",
  signerRole: "traveler",
  sigStart: /^\*\*Traveler Signature:\*\*/,
  cancellationHeading: /^THE CRUISE LINE'S CANCELLATION SCHEDULE$/,
  rules: [
    { after: "**Traveler:**", fill: legalName, label: "Traveler name" },
    { after: "**Address:**", fill: (c) => [formText(c, "address"), formText(c, "city_state_zip")].filter(Boolean).join(", "), label: "Address" },
    ...CRUISE_LINES,
    { after: "**From:**", fill: (c) => cleanValue(c.group.embark_port), label: "Departure port" },
    { after: "**Ports:**", fill: (c) => destinationText(c.group), label: "Ports" },
    { after: "**Cabin category:**", fill: (c) => [c.cabin?.category, c.cabin?.category_code ? `(${c.cabin.category_code})` : ""].map(cleanValue).filter(Boolean).join(" "), label: "Cabin category" },
    { after: "**Cabin number:**", fill: (c) => cleanValue(c.cabin?.cabin_num) || "To be assigned", label: "Cabin number" },
    { after: "as quoted (taxes included):** $", fill: (c) => (perPersonPrice(c) ? amountText(perPersonPrice(c)!) : ""), label: "Cruise fare per person" },
    { after: "**Deposit per person:** $", fill: (c) => (depositPerPerson(c) ? amountText(depositPerPerson(c)!) : ""), label: "Deposit per person" },
    { after: "**Deposit due:**", fill: (c) => fmtLong(c.group.deposit_due) || (c.group.terms?.deposit_timing === "at_booking" ? "When you book" : ""), label: "Deposit due" },
    { after: "**Final payment due:**", fill: (c) => fmtLong(c.group.final_payment_due), label: "Final payment due" },
    { after: "**Booking number:**", fill: (c) => (noCruise(c.group) ? onThisTrip(c) : bookingReference(c) || "Assigned when the line confirms"), label: "Booking number" },
    { after: "**Date:**", today: true },
    { after: "valid at least six months past", fill: (c) => fmtLong(c.group.return_date), label: "Return date" },
    { after: "CDC notices for", fill: (c) => destinationText(c.group), label: "Destination" },
  ],
  fields: [
    {
      name: "insurance_choice", label: "Travel insurance: your choice", kind: "choice", required: true, form: "insurance.choice",
      options: [
        opt("quote", "Yes, quote me insurance through Mark"),
        opt("own", "I have my own policy"),
        opt("decline", "I decline travel insurance. I understand I am accepting those costs myself, and that Still Afloat Cruising and Cornerstone Collective are not liable for losses insurance would have covered."),
      ],
    },
    text("insurance_policy", "Your own policy: provider and policy number", { required: (a) => a["insurance_choice"] === "own", form: "insurance.policy" }),
  ],
};

// ── 22 — Credit card authorization (Mark 2026-10-29: "a credit card authorization every time"), modelled on Cornerstone's own
// e-signed form: the last four digits and the expiry only, never the number or the security code; the cabin's lead signs it.
// The driver's licence (Cornerstone's identity check) is taken too: the state in clear, the number encrypted (dl_enc, migration 0059).

// Mark 2026-10-30: "the driver's license is for the person who owns the credit card, not necessarily the traveller. we need a check box
// if it is the traveller, continue, if it is someone else we need the information requested on the form": the traveler's own card takes
// its cardholder lines from the file; someone else's card asks for that person's details. The licence is the cardholder's either way.
const otherCard = (a: Answers) => a["cardholder"] === "other";
// Mark 2026-10-30 (later): "build the link to be sent to the owner of the card if that choice is selected (that should include the
// email address of the owner to send the link to)": the lead gives the owner's name and email; the owner fills in the rest and
// signs on a link of their own (kind "cardholder"); the lead's own packet then has no card authorization in it.
const CARD_FIELDS: FieldSpec[] = [
  { name: "cardholder", label: "Is the card in your name?", kind: "choice", required: true, form: "card.holder", ask: "lead", options: [opt("me", "Yes, it is my card"), opt("other", "No, it belongs to someone else")] },
  text("card_name", "Cardholder's name, as it appears on the card", { required: otherCard, form: "card.name" }),
  { name: "card_email", label: "Cardholder's email: we send them their own link to fill in and sign this authorization", kind: "email", required: otherCard, form: "card.email", ask: "lead" },
  text("card_address", "Billing address", { required: otherCard, form: "card.address", ask: "cardholder" }),
  text("card_city_state_zip", "City, state, ZIP", { required: otherCard, form: "card.city_state_zip", ask: "cardholder" }),
  { name: "card_phone", label: "Phone", kind: "tel", required: otherCard, form: "card.phone", ask: "cardholder" },
  { name: "card_type", label: "Card type", kind: "choice", required: true, options: [opt("visa", "Visa"), opt("mastercard", "Mastercard"), opt("amex", "American Express"), opt("discover", "Discover")], form: "card.type" },
  text("card_last4", "Card ending in (last four digits only)", { required: true, maxLength: 4, form: "card.last4" }),
  text("card_expiry", "Expires (MM/YY)", { required: true, maxLength: 5, form: "card.expiry" }),
  // Mark 2026-10-30: the driver's licence, as on Cornerstone's form — to verify identity; the number is encrypted like the passport
  text("dl_state", "Cardholder's driver's licence: state", { required: true, maxLength: 2, col: "dl_state" }),
  { name: "dl_number", label: "Cardholder's driver's licence: number", kind: "license", required: true },
];
/** The traveler's own card: the cardholder is the traveler on file (name, address, city/state/ZIP, phone, email), nothing asked twice. */
function ownCard(a: Answers, c: DocCtx): Answers {
  if (a["cardholder"] !== "me") return a;
  const own: Answers = { ...a };
  const from: Array<[string, string]> = [["card_name", legalName(c)], ["card_address", formText(c, "address")], ["card_city_state_zip", formText(c, "city_state_zip")], ["card_phone", cleanValue(c.traveler?.phone)], ["card_email", cleanValue(c.traveler?.email)]];
  for (const [k, v] of from) if (v) own[k] = v; else delete own[k];
  return own;
}

const CARD_22: DocSpec = {
  key: "22-card-authorization",
  title: "Credit card authorization",
  signerRole: "lead",
  sigStart: /^\*\*Cardholder Signature:\*\*/,
  rules: [
    ...CRUISE_LINES,
    { after: "**Cabin category:**", fill: (c) => [c.cabin?.category, c.cabin?.category_code ? `(${c.cabin.category_code})` : ""].map(cleanValue).filter(Boolean).join(" "), label: "Cabin category" },
    { after: "**Booking number:**", fill: (c) => (noCruise(c.group) ? onThisTrip(c) : bookingReference(c) || "Assigned when the line confirms"), label: "Booking number" },
    // Mark 2026-11-13: "the card form should authorize the full $2,754.26": the cruise, the priced travel and the plan chosen on the quote
    { after: "**Total authorized:** $", fill: (c) => (fullTripTotal(c) ? amountText(fullTripTotal(c)!) : ""), label: "Total authorized" },
    { after: "**Date:**", today: true },
    // Mark 2026-11-03: on the card owner's own link the owner is the one signing, so "the card belongs to" reads "me" there
    { sub: "{{ch:cardholder:me}} me, the traveler named on this booking {{ch:cardholder:other}} someone else, named below", with: (c) => (c.cardholderSigner ? "☒ me, the cardholder signing this form ☐ someone else" : "{{ch:cardholder:me}} me, the traveler named on this booking {{ch:cardholder:other}} someone else, named below") },
  ],
  fields: CARD_FIELDS,
  complete: ownCard,
  validate: (a) => {
    const errors: Record<string, string> = {};
    if (typeof a["card_last4"] === "string" && !/^\d{4}$/.test(a["card_last4"])) errors["card_last4"] = "Just the last four digits of the card.";
    if (typeof a["card_expiry"] === "string") {
      const m = /^(\d{2})\/(\d{2})$/.exec(a["card_expiry"]);
      if (!m || Number(m[1]) < 1 || Number(m[1]) > 12) errors["card_expiry"] = "The expiry as MM/YY, for example 03/30.";
    }
    return errors;
  },
};

export const DOC_SPECS: Record<string, DocSpec> = Object.fromEntries(
  [ABOUT_20, BOOKING_21, CARD_22, PLAN_23, FORM_15, TERMS_01, PLANNING_02, FEE_03, CANCELLATION_04, WAIVER_05, CARD_06, INSURANCE_07, CONTRACT_09, BOOKING_12, CHECKLIST_16].map((s) => [s.key, s]),
);
