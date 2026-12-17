// group-details.ts — what happens after "Save my spot!" on a group page (Mark 2026-10-23, reshaped 2026-10-24 into two roads).
//
// "I want to give them the ability to just complete the forms rather than have me call them, so it becomes a choice giving them some control."
// Then (2026-10-24): the client gets ONE message, never two. Road A, "Walk me through it, Mark!": a drop-down for the time, one line, ONE email, one item for
// Mark. Road B, "I've got this… let me fill it in!": a details page in three short parts, "Build my quote!", one line, ONE email, one item for Mark.
// Then (2026-11-01): nothing is held at the end of Part 3 ("i do not have the information needed to reserve the cabin"): the email's button says
// "Let's begin!" and opens Part 4, the quote step (lib/group-quote.ts: which cabin, FlexPay, a drink package when the fare has none, insurance,
// hotel / air / transfers), the guest agrees to the quote, and only then do the travelers go on the file and the paperwork go out.
// No prices after the group page until the quote step: the guest has seen them. This file holds every rule the two roads need, as pure functions (no database, no mailer, no
// clock unless it is passed in), so each one is unit-tested in group-details.test.ts; routes/group-details.ts and routes/group-marketing.ts only wire
// them to Supabase and the mailer.
//
//   * pickCabin       the cabin we suggest from the four Room Concierge answers and the group's own cabin categories, with the upgrade hook;
//   * validateDetails the names, birthdays, address and answers the page sends, refused in plain words (English and Spanish);
//   * callEmail       Road A's ONE email ("Good call… literally!");
//   * holdEmail       Road B's ONE email ("Nicely done… now let's build your quote!", button "Let's begin!");
//   * detailsUrl / callUrl   the guest's private links.
//
// THE RULES (Mark 2026-10-23/24):
//   * the link is a credential: a random token whose sha256 alone is stored (group-secure.ts), good for 90 days;
//   * nothing here charges, books or signs anything: "Build my quote!" sends the names in; the cabin is Mark's to book with the cruise line once the quote is agreed;
//   * what we say about a cabin is true of the group's own cabin categories, never a promise the file cannot back (see pickCabin);
//   * no cabin name and no price in Road A's email, no price in Road B before the quote step (whose every figure comes from the group file).

import { BUSINESS } from "./group-secure";
import { ROOM_CLAUSE, ROOM_SENTENCE } from "./room-reasons";
import { buildFacts, cabinPrices, formatDate, formatMoney, normalizeAnswers, pageLook, type Lang } from "./group-marketing";
import { US_STATES } from "./address-lookup";
import { noCruise, whereText } from "./no-cruise";

export type { Lang };

// ── The four Room Concierge answers (the same values as lib/concierge-interview.ts; details-page.test.ts holds the page to them) ──

export const ROOMS = ["inside", "oceanview", "balcony", "suite"] as const;
export const PRIORITIES = ["ocean", "quiet", "action", "space"] as const;
export const BUDGETS = ["lean", "middle", "treat", "sky"] as const;
export const MOTIONS = ["yes", "no"] as const;
/** The four answers to "When's a good time to catch you?" (Road A's drop-down). */
export const CALL_WHENS = ["morning", "afternoon", "evening", "anytime"] as const;
export type CallWhen = (typeof CALL_WHENS)[number];

export interface Concierge {
  room: (typeof ROOMS)[number];
  priority: (typeof PRIORITIES)[number];
  budget: (typeof BUDGETS)[number];
  motion: (typeof MOTIONS)[number];
}

/** One traveler as the guest typed them: the name as on the passport, and the birthday as yyyy-mm-dd. */
export interface Traveler { legal_name: string; dob: string }

/** The one home address for the cabin. `tidied` is true when the post office's lookup corrected it and the guest accepted the correction. */
export interface Address { street: string; city: string; state: string; zip: string; tidied: boolean }

/** A cabin category the group holds, with what it starts at per person (the same pair the group page shows under "Your cabin"). The price only orders the categories: it is never said after the group page. */
export interface Held { category: string; perPersonText: string | null }

/** The higher category as a hook: its short name ("Aurea") and the sentence of what it adds, built from the group's own `upgrade_perks`. */
export interface Upgrade { category: string; hook: string }

/** Our pick: the category, where on the ship, why in a sentence, and the upgrade hook when the file gives one. */
export interface Pick { category: string; where: string; why: string; upgrade: Upgrade | null }

/** How long a details link works after it was made (days). */
export const DETAILS_TOKEN_DAYS = 90;
/** Most travelers on one cabin (the cruise line's limit for these cabins). A bigger party gets a second cabin from Mark, on the call. */
export const MAX_TRAVELERS = 4;

/** Whether a link made at `issuedAt` still works at `now`. A missing or unreadable time never works. */
export function detailsTokenFresh(issuedAt: unknown, now: Date): boolean {
  if (typeof issuedAt !== "string" && !(issuedAt instanceof Date)) return false;
  const t = new Date(issuedAt as string).getTime();
  if (!Number.isFinite(t)) return false;
  const age = now.getTime() - t;
  return age >= -60_000 && age <= DETAILS_TOKEN_DAYS * 24 * 60 * 60 * 1000;
}

// ── What the file says about the sailing, for the page and the emails ─────────────────────────────────────────

type Row = Record<string, unknown>;

export interface DetailsFacts {
  /** What the guest knows the group as: the interview's page name, else the group's own. */
  label: string;
  ship: string;
  sailDateText: string | null;
  returnDateText: string | null;
  /** The cabin categories and what each starts at per person: the group page's own list (empty when the interview hides the prices). Used to ORDER the categories, never said. */
  held: Array<{ category: string; perPersonText: string }>;
  taxesIncluded: boolean;
  /** What holds a spot per person ("$50"): the group's own deposit, else the lowest deposit on its cabins; null when the file has none. */
  depositPerPersonText: string | null;
  /** One perk of the higher category per entry, from the interview's `upgrade_perks` (one per line). Empty when Mark has not written them. */
  upgradePerks: string[];
  heroUrl: string | null;
  hostNames: string;
}

/** The lines of the interview's `upgrade_perks` answer: trimmed, no bullets, no blanks. */
export function upgradePerkLines(v: unknown): string[] {
  return (typeof v === "string" ? v : "").split(/\r?\n/).map((l) => l.replace(/^[\s\-*•·]+/, "").replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 8);
}

/** Everything the details page and the emails say about the sailing, read from the group file (never typed here). */
export function detailsFacts(file: { group: Row; cabins: Row[] }, lang: Lang): DetailsFacts {
  const g = file.group;
  const answers = normalizeAnswers(g["marketing"]);
  const look = pageLook(answers);
  const facts = buildFacts({ group: g, cabins: file.cabins, travel: [] }, null, lang);
  const own = g["deposit_per_person"] === null || g["deposit_per_person"] === undefined || g["deposit_per_person"] === "" ? NaN : Number(g["deposit_per_person"]);
  const lowest = facts.cabins.map((c) => c.depositPerPerson).filter((x): x is number => x !== null && x > 0).sort((a, b) => a - b)[0];
  const deposit = Number.isFinite(own) && own > 0 ? own : lowest ?? null;
  return {
    // an individual booking has no group name for the client to read (its file name is Mark's own): it is called by its trip
    label: noCruise(g) ? [whereText(g, lang), facts.sailDateText].filter(Boolean).join(", ") || (lang === "es" ? "su viaje" : "your trip") : g["booking_kind"] === "individual" ? [facts.ship, facts.sailDateText].filter(Boolean).join(", ") || (lang === "es" ? "su crucero" : "your cruise") : look.label || String(g["name"] ?? ""),
    ship: facts.ship,
    sailDateText: facts.sailDateText,
    returnDateText: facts.returnDateText,
    held: answers["show_prices"] === false ? [] : cabinPrices(facts.cabins),
    taxesIncluded: look.taxesIncluded,
    depositPerPersonText: deposit === null ? null : formatMoney(deposit),
    upgradePerks: upgradePerkLines(answers["upgrade_perks"]),
    heroUrl: look.heroUrl,
    hostNames: look.hostNames,
  };
}

/** The first number that looks like a phone number in a line ("Questions? Call or text Mark at 919-346-6127." → "919-346-6127"); null when there is none. */
export function phoneFromBlurb(text: unknown): string | null {
  const m = typeof text === "string" ? /\(?\b\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b/.exec(text) : null;
  return m ? m[0] : null;
}

/** The number Mark rings from, as the guest reads it: the number in the group's own "line beside the button", else the business number. */
export function callerPhone(blurb: unknown): string {
  return phoneFromBlurb(blurb) ?? BUSINESS.phone;
}

/** "919-346-6127" → "919". */
function areaCode(phone: string): string | null {
  const d = phone.replace(/\D/g, "");
  const ten = d.length >= 10 ? d.slice(-10) : "";
  return ten ? ten.slice(0, 3) : null;
}

/** The first word of a name ("Mary Ann van der Berg" → "Mary"); what the page and the emails call the guest. */
export function firstWord(name: unknown): string {
  return (typeof name === "string" ? name : "").trim().split(/\s+/)[0] ?? "";
}

// ── The links ─────────────────────────────────────────────────────────────────

const site = (s: string) => s.replace(/\/$/, "");
const pageFor = (lang: Lang) => (lang === "es" ? "/es/details.html" : "/details.html");

/** The guest's private "Your details" link. The Spanish page is /es/details.html (the same token opens both). */
export function detailsUrl(publicSite: string, token: string, lang: Lang = "en"): string {
  return `${site(publicSite)}${pageFor(lang)}?t=${token}`;
}

/** The same page, with `&choice=call` (the earlier design's "Mark, call me" link; the page no longer reads it, and the group page now carries the call road itself). */
export function callUrl(publicSite: string, token: string, lang: Lang = "en"): string {
  return `${detailsUrl(publicSite, token, lang)}&choice=call`;
}

// ── Numbers and lists in words ────────────────────────────────────────────────

const NUM = {
  en: ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"],
  es: ["cero", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce"],
} as const;

/** 3 → "three" / "tres" (0 to 12; anything else stays digits). */
export function numberWord(n: number, lang: Lang): string {
  return Number.isInteger(n) && n >= 0 && n <= 12 ? NUM[lang][n]! : String(n);
}

/** "Mark" / "Mark and Ceci" / "Mark, Ceci and Pat" (English) / "Mark y Ceci" / "Mark, Ceci y Pat" (Spanish): the email's way, with no comma before the last. */
function joinNames(names: readonly string[], lang: Lang): string {
  if (names.length <= 1) return names[0] ?? "";
  const and = lang === "es" ? "y" : "and";
  return `${names.slice(0, -1).join(", ")} ${and} ${names[names.length - 1]}`;
}

/** "A", "A and B", "A, B, and C" (English, the Oxford comma the hook is written with) / "A y B", "A, B y C" (Spanish). */
function joinSerial(parts: readonly string[], lang: Lang): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return lang === "es" ? `${parts[0]} y ${parts[1]}` : `${parts[0]} and ${parts[1]}`;
  const head = parts.slice(0, -1).join(", ");
  return lang === "es" ? `${head} y ${parts[parts.length - 1]}` : `${head}, and ${parts[parts.length - 1]}`;
}

/** "A", "A and B", "A, B, and C" for the pick's why clauses (the original rule: no serial comma before "and" for two, one for three or more). */
function joinClauses(parts: string[], lang: Lang): string { return joinSerial(parts, lang); }

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** Lower-case the first letter of a perk so it reads in the middle of a sentence, unless it starts an acronym written in capitals ("MSC Yacht Club" stays as it is). */
const lowerFirst = (s: string) => (/^[A-Z](?![A-Z])/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

// ── pickCabin ─────────────────────────────────────────────────────────────────

/** A price as a number from its text ("$1,249.50" → 1249.5); null when there is none. */
function priceOf(text: string | null | undefined): number | null {
  if (typeof text !== "string") return null;
  const n = Number(text.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && /\d/.test(text) ? n : null;
}

const HAS_BALCONY = /balcon|balc[oó]n|suite|veranda|terrace|terraza/i;

/** The category names a room request falls back to when the group lists none (a page with the prices hidden). */
const GENERIC_CATEGORY: Record<Concierge["room"], Record<Lang, string>> = {
  inside: { en: "Interior", es: "Interior" },
  oceanview: { en: "Oceanview", es: "Vista al mar" },
  balcony: { en: "Balcony", es: "Balcón" },
  suite: { en: "Suite", es: "Suite" },
};

const WHERE: Record<"lowerMid" | "mid" | "high", Record<Lang, string>> = {
  lowerMid: { en: "midship, a lower deck", es: "en el centro del barco, en una cubierta baja" },
  mid: { en: "midship", es: "en el centro del barco" },
  high: { en: "a higher deck", es: "en una cubierta alta" },
};

// The words for why a cabin is suggested live in lib/room-reasons.ts, shared with the Cruise Genie and the Room Concierge.
const CLAUSE = { ...ROOM_CLAUSE, fallback: ROOM_SENTENCE.fits } as const;

/**
 * The name the upgrade goes by: the higher category without the words it shares at the front with the pick ("Balcony Aurea" over "Balcony Bella" is
 * "Aurea"; "Balcony" over "Interior" stays "Balcony"). Never empty: when nothing is left, the full name.
 */
export function upgradeName(pickCategory: string, higherCategory: string): string {
  const a = pickCategory.trim().split(/\s+/), b = higherCategory.trim().split(/\s+/);
  let k = 0;
  while (k < a.length && k < b.length - 1 && a[k]!.toLowerCase() === b[k]!.toLowerCase()) k++;
  return b.slice(k).join(" ") || higherCategory.trim();
}

/** The perks as one sentence: the first three, the first letter of each lower-cased, joined with commas and "and" before the last; capitalised, with a full stop. "" for no perks. */
export function upgradeHook(perks: readonly string[], lang: Lang): string {
  const three = perks.map((p) => p.trim().replace(/[.;]+$/, "")).filter(Boolean).slice(0, 3).map(lowerFirst);
  return three.length ? `${cap(joinSerial(three, lang))}.` : "";
}

/**
 * The cabin we suggest, from the four answers and the group's own cabin categories (`held`: category and per-person price text, the price used ONLY
 * to put the categories in order: it is never said after the group page).
 *
 *   category  a treat or sky budget takes the higher-priced category, anything else the lower-priced one (prices are read from the text; one category is
 *             both). With no categories to choose from (the page's prices are hidden) it names the kind of cabin they asked for.
 *   where     "midship, a lower deck" when anyone feels the motion, else "midship" for a quiet priority, "a higher deck" for the ocean, else "midship".
 *   why       one or two sentences in Mark's voice, built only from what they told us: steady for the motion, quiet away from the pool deck, a balcony for
 *             that coffee (or, for an inside request, that the group's cabins are all balconies). A claim about balconies is made only when it is true of
 *             the cabin picked (an Interior pick never promises one). No price.
 *   upgrade   the NEXT category up, as a hook from `perks` (the group's `upgrade_perks`); null when there are no perks, no higher category, or the pick is the top.
 */
export function pickCabin(answers: Concierge, held: readonly Held[], lang: Lang = "en", perks: readonly string[] = []): Pick {
  const cats: Held[] = [];
  for (const h of held) if (h && typeof h.category === "string" && h.category.trim() && !cats.some((c) => c.category === h.category)) cats.push(h);
  // lowest price first; a category with no readable price keeps its place after the priced ones
  const ranked = cats.map((c, i) => ({ c, i, p: priceOf(c.perPersonText) })).sort((a, b) => (a.p ?? Infinity) - (b.p ?? Infinity) || a.i - b.i).map((x) => x.c);
  const higher = answers.budget === "treat" || answers.budget === "sky";
  const at = ranked.length ? (higher ? ranked.length - 1 : 0) : -1;
  const chosen: Held | null = at >= 0 ? ranked[at]! : null;
  const category = chosen ? chosen.category : GENERIC_CATEGORY[answers.room][lang];

  const where = (answers.motion === "yes" ? WHERE.lowerMid : answers.priority === "ocean" ? WHERE.high : WHERE.mid)[lang];

  const parts: string[] = [];
  if (answers.motion === "yes") parts.push(CLAUSE.steady[lang]);
  if (answers.priority === "quiet") parts.push(CLAUSE.quiet[lang]);
  const pickedBalcony = !!chosen && HAS_BALCONY.test(chosen.category);
  if ((answers.room === "balcony" || answers.room === "suite") && pickedBalcony) parts.push(CLAUSE.balcony[lang]);
  else if (answers.room === "inside" && cats.length > 0 && cats.every((c) => HAS_BALCONY.test(c.category))) parts.push(CLAUSE.allBalconies[lang]);
  const why = `${cap(joinClauses(parts.length ? parts : [CLAUSE.fallback[lang]], lang))}.`;

  const next = chosen && at + 1 < ranked.length ? ranked[at + 1]! : null;
  const hook = upgradeHook(perks, lang);
  const upgrade: Upgrade | null = next && hook ? { category: upgradeName(chosen!.category, next.category), hook } : null;
  return { category, where, why, upgrade };
}

/** The reasons behind a pick in words, for Mark's list: "feels the motion, wants quiet, balcony". */
export function reasonsInWords(c: Concierge): string {
  const priority = { ocean: "wants the ocean", quiet: "wants quiet", action: "wants the action", space: "wants room to spread out" }[c.priority];
  const room = { inside: "inside cabin", oceanview: "oceanview", balcony: "balcony", suite: "suite" }[c.room];
  return [c.motion === "yes" ? "feels the motion" : null, priority, room].filter(Boolean).join(", ");
}

// ── validateDetails ───────────────────────────────────────────────────────────

export type Validated =
  | { ok: true; travelers: Traveler[]; address: Address; concierge: Concierge; count: number }
  | { ok: false; error: string; field: string };

/** The words of the red notes, the same on the page and here (Road B design, row 5). */
export const MSG = {
  noTravelers: { en: "Please add at least one traveler.", es: "Agregue al menos un viajero." },
  tooMany: {
    en: "More than four? Mark will set up a second cabin on the call… tap Walk me through it, Mark! on the group page.",
    es: "¿Más de cuatro? Mark arma una segunda cabina en la llamada… toque ¡Guíeme paso a paso, Mark! en la página del grupo.",
  },
  name: { en: "First AND last name, please… the way the passport has it.", es: "Nombre Y apellido, por favor… tal como aparecen en el pasaporte." },
  dob: { en: "Month, day and a four-digit year: 03 / 04 / 1965.", es: "Mes, día y año de cuatro dígitos (el mes primero): 03 / 04 / 1965." },
  street: { en: "A street and number, please… like 123 Main St.", es: "Una calle y un número, por favor… como 123 Main St." },
  city: { en: "Which city, please?", es: "¿En qué ciudad, por favor?" },
  state: { en: "The state's two letters, please… like NC.", es: "Las dos letras del estado, por favor… como NC." },
  zip: { en: "Five digits for the ZIP, please… like 27601.", es: "Cinco dígitos para el código postal, por favor… como 27601." },
  concierge: { en: "Please tap one answer for each of the four room questions.", es: "Toque una respuesta en cada una de las cuatro preguntas sobre la cabina." },
  body: { en: "Something went wrong with that form. Please reload the page.", es: "Algo salió mal con ese formulario. Recargue la página." },
} as const;

/** Letters (any language), marks, apostrophes, hyphens and spaces: nothing else is a name. */
const NAME_CHARS = /^[\p{L}\p{M}'’\- ]+$/u;

/** A legal name as typed → the tidy name, or null when it is not a first AND last name made of letters, spaces, hyphens and apostrophes (2 to 80 characters). */
export function tidyLegalName(raw: unknown): string | null {
  const name = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (name.length < 3 || name.length > 80 || !NAME_CHARS.test(name)) return null;
  const words = name.split(" ");
  if (words.length < 2 || words.some((w) => !/\p{L}/u.test(w))) return null;
  return name;
}

/** A date as yyyy-mm-dd that is a real calendar day; null otherwise. */
function realDate(iso: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d ? date : null;
}

/** The address as typed → the tidy address, or the field and the words that refuse it. */
export function validateAddress(raw: unknown, lang: Lang): { ok: true; address: Address } | { ok: false; error: string; field: string } {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const text = (k: string, max: number) => (typeof o[k] === "string" ? (o[k] as string).replace(/\s+/g, " ").trim().slice(0, max + 1) : "");
  const bad = (key: "street" | "city" | "state" | "zip") => ({ ok: false as const, error: MSG[key][lang], field: `address.${key}` });
  const street = text("street", 100);
  if (street.length < 5 || street.length > 100 || !/\p{L}/u.test(street) || !/^[\p{L}\p{M}\d .,#'’\/&\-]+$/u.test(street)) return bad("street");
  const city = text("city", 60);
  if (city.length < 2 || city.length > 60 || !/^[\p{L}\p{M}][\p{L}\p{M} .'’\-]*$/u.test(city)) return bad("city");
  const state = text("state", 2).toUpperCase();
  if (!US_STATES.has(state)) return bad("state");
  const zip = text("zip", 10);
  if (!/^\d{5}(-\d{4})?$/.test(zip)) return bad("zip");
  return { ok: true, address: { street, city, state, zip, tidied: o["tidied"] === true } };
}

/**
 * What the details page sends: `travelers` (1 to 4 of {legal_name, dob}), `address` ({street, city, state, zip, tidied}) and `concierge` ({room, priority,
 * budget, motion}). Every refusal carries the same words as the page's red note and the `field` it belongs to. The names are tidied (extra spaces dropped)
 * and must be a first AND last name of letters, spaces, hyphens and apostrophes; a birthday is a real date, not in the future, and under 120 years ago.
 * The number of travelers may differ from `guests` (people change their minds): any 1 to 4 is accepted, and `count` says how many came.
 */
export function validateDetails(body: unknown, guests: number | null | undefined, lang: Lang = "en", now: Date = new Date()): Validated {
  void guests;
  const bad = (error: string, field: string): Validated => ({ ok: false, error, field });
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad(MSG.body[lang], "body");
  const raw = body as Record<string, unknown>;
  const list = raw["travelers"];
  if (!Array.isArray(list) || list.length < 1) return bad(MSG.noTravelers[lang], "travelers");
  if (list.length > MAX_TRAVELERS) return bad(MSG.tooMany[lang], "travelers");

  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const oldest = Date.UTC(now.getUTCFullYear() - 120, now.getUTCMonth(), now.getUTCDate());
  const travelers: Traveler[] = [];
  for (let i = 0; i < list.length; i++) {
    const one = list[i];
    const o = one && typeof one === "object" && !Array.isArray(one) ? (one as Record<string, unknown>) : {};
    const name = tidyLegalName(o["legal_name"]);
    if (!name) return bad(MSG.name[lang], `travelers.${i}.legal_name`);
    const dobText = typeof o["dob"] === "string" ? o["dob"].trim() : "";
    const dob = dobText ? realDate(dobText) : null;
    if (!dob || dob.getTime() > today || dob.getTime() <= oldest) return bad(MSG.dob[lang], `travelers.${i}.dob`);
    travelers.push({ legal_name: name, dob: dobText });
  }

  const a = validateAddress(raw["address"], lang);
  if (!a.ok) return bad(a.error, a.field);

  const c = raw["concierge"];
  const ans = c && typeof c === "object" && !Array.isArray(c) ? (c as Record<string, unknown>) : {};
  const within = <T extends string>(v: unknown, set: readonly T[]): T | null => (typeof v === "string" && (set as readonly string[]).includes(v) ? (v as T) : null);
  const room = within(ans["room"], ROOMS), priority = within(ans["priority"], PRIORITIES), budget = within(ans["budget"], BUDGETS), motion = within(ans["motion"], MOTIONS);
  if (!room) return bad(MSG.concierge[lang], "concierge.room");
  if (!priority) return bad(MSG.concierge[lang], "concierge.priority");
  if (!budget) return bad(MSG.concierge[lang], "concierge.budget");
  if (!motion) return bad(MSG.concierge[lang], "concierge.motion");
  return { ok: true, travelers, address: a.address, concierge: { room, priority, budget, motion }, count: travelers.length };
}

/** Just the four answers (the pick route asks for them alone): the Concierge, or the plain refusal. */
export function validateConcierge(body: unknown, lang: Lang = "en"): { ok: true; concierge: Concierge } | { ok: false; error: string; field: string } {
  const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const stored = storedConcierge(raw["concierge"]);
  return stored ? { ok: true, concierge: stored } : { ok: false, error: MSG.concierge[lang], field: "concierge" };
}

/** Road A's "when": one of the four answers, or null. */
export function validCallWhen(v: unknown): CallWhen | null {
  return typeof v === "string" && (CALL_WHENS as readonly string[]).includes(v) ? (v as CallWhen) : null;
}

/**
 * Read back what was stored (the database holds JSON): the same shape, or null for anything that is not a list of named travelers / four known answers.
 * Never throws, so a half-saved or hand-edited row cannot break the page.
 */
export function storedTravelers(v: unknown): Traveler[] | null {
  if (!Array.isArray(v) || v.length < 1) return null;
  const out: Traveler[] = [];
  for (const t of v) {
    const o = t && typeof t === "object" ? (t as Record<string, unknown>) : {};
    if (typeof o["legal_name"] !== "string" || !o["legal_name"].trim() || typeof o["dob"] !== "string") return null;
    out.push({ legal_name: o["legal_name"], dob: o["dob"] });
  }
  return out;
}

export function storedConcierge(v: unknown): Concierge | null {
  const a = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const within = <T extends string>(x: unknown, set: readonly T[]): T | null => (typeof x === "string" && (set as readonly string[]).includes(x) ? (x as T) : null);
  const room = within(a["room"], ROOMS), priority = within(a["priority"], PRIORITIES), budget = within(a["budget"], BUDGETS), motion = within(a["motion"], MOTIONS);
  return room && priority && budget && motion ? { room, priority, budget, motion } : null;
}

export function storedPick(v: unknown): Pick | null {
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  if (typeof o["category"] !== "string" || typeof o["where"] !== "string" || typeof o["why"] !== "string") return null;
  const u = o["upgrade"] && typeof o["upgrade"] === "object" ? (o["upgrade"] as Record<string, unknown>) : null;
  const upgrade = u && typeof u["category"] === "string" && typeof u["hook"] === "string" ? { category: u["category"], hook: u["hook"] } : null;
  return { category: o["category"], where: o["where"], why: o["why"], upgrade };
}

/** The address a reply holds, or null for anything that is not a full one. */
export function storedAddress(v: unknown): Address | null {
  const o = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const s = (k: string) => (typeof o[k] === "string" ? (o[k] as string).trim() : "");
  return s("street") && s("city") && s("state") && s("zip") ? { street: s("street"), city: s("city"), state: s("state"), zip: s("zip"), tidied: o["tidied"] === true } : null;
}

/** The legal name split the way the group file keeps it: the LAST space divides first from last ("Mary Ann Smith" → "Mary Ann", "Smith"); one word is a first name only. */
export function splitLegalName(name: string): { first: string; last: string | null } {
  const clean = name.replace(/\s+/g, " ").trim();
  const cut = clean.lastIndexOf(" ");
  return cut < 0 ? { first: clean, last: null } : { first: clean.slice(0, cut), last: clean.slice(cut + 1) };
}

// ── The two emails ────────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** What both emails share: the guest, the group as they know it, who signs, and where the logos are served from. */
interface MailBase {
  firstName: string;
  /** What the guest knows the group as (the page's name, else the group's). */
  groupLabel: string;
  /** Who signs: "Mark & Ceci", else "Mark". */
  hostNames: string;
  lang: Lang;
  /** The site the logos are loaded from (the box's own, so the email works on dev and on prod). */
  publicSite: string;
}

/** The yellow, card-on-navy frame of the group emails (the approved designs): logo, label, title, the paragraphs, the signature, the footer line.
 * Mark 2026-11-09: no Cornerstone logo on these emails (it stays on the pages, with the Seller of Travel numbers under it). `body` is already escaped html. */
/** The Seller of Travel registrations: printed under the Cornerstone logo wherever it shows (Mark 2026-11-09). */
export const SELLER_OF_TRAVEL = "Seller of Travel: CA #2158353-50 | FL #ST44927 | WA #605824620";
function mailFrame(i: MailBase, title: string, body: string, footer: string, o: { sign?: string; cornerstone?: boolean } = {}): string {
  const logo = `${site(i.publicSite)}${BUSINESS.logoPath}`;
  const sign = o.sign ?? (i.hostNames.trim() || "Mark");
  // Mark 2026-11-10: a QUOTE is Mark's own business letter: it carries the Cornerstone logo with the Seller of Travel numbers under it. The group's
  // friendly emails (a call is set, a time is picked) carry neither (Mark 2026-11-09).
  const cornerstone = o.cornerstone ? `<tr><td align="right" style="padding-top:12px"><img src="${esc(`${site(i.publicSite)}/assets/images/cornerstone-white.png`)}" alt="Cornerstone" width="56" style="display:inline-block;width:56px;height:auto"></td></tr>
  <tr><td align="right" style="padding-top:6px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.4;color:#c9d3e8">${esc(SELLER_OF_TRAVEL)}</td></tr>` : "";
  return `<div style="margin:0;padding:0;background:#07183f">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#07183f"><tr><td align="center" style="padding:22px 16px 10px">
  <img src="${esc(logo)}" alt="Still Afloat" width="150" style="display:block;width:150px;height:auto"></td></tr>
<tr><td align="center" style="padding:6px 16px 24px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#f7fbff;border-radius:18px"><tr><td style="padding:26px 26px 18px">
    <p style="margin:0 0 4px;font-family:Arial,Helvetica,sans-serif;font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:#9a6b00;font-weight:bold">${esc(i.groupLabel.trim())}</p>
    <h1 style="margin:0 0 14px;font-family:Georgia,'Times New Roman',serif;font-weight:normal;font-size:30px;line-height:1.15;color:#07183f">${esc(title)}</h1>
    ${body}
    <p style="margin:0 0 18px;font-family:Georgia,'Times New Roman',serif;font-size:24px;color:#9a6b00">${esc(sign)}</p>
  </td></tr></table></td></tr>
<tr><td align="center" style="padding:0 16px 26px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px"><tr>
    <td style="font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#c9d3e8">${esc(BUSINESS.legalName)}<br>${esc(footer)}</td>
  </tr>${cornerstone}</table></td></tr></table></div>`;
}

const para = (html: string) => `<p style="margin:0 0 14px;font-family:Arial,Helvetica,sans-serif;font-size:18px;line-height:1.5;color:#07183f">${html}</p>`;

// ── The price, for the guest to approve (Mark 2026-11-09) ─────────────────────
// "we need to send an email to confirm the pricing before we send the paperwork. the email should have cta's one 'Book It' and one 'I need changes'".
// Mark sends it from the booking card once his re-quote is entered. Both buttons open the guest's own price page: "Book It" tells Mark to go ahead (the
// paperwork follows from him), "I need changes" opens a box for what they want changed. The wording is a first draft for Mark to read.

/** The quote as the guest reads it (Mark 2026-11-10: "this email is a mess. it's hard to read and confusing"). ONE matrix for the cruise (a column
 *  per guest, a row per printed line: fare, add-ons, taxes, total), the add-ons named once under it, then each piece of travel as its own block with
 *  its details on separate lines, then the trip total. Every figure is one Mark saved; nothing is worked out in the email. */
export interface QuoteDoc {
  heads: { cruise: string; travel: string };
  /** the cabin as booked, beside the cruise heading */
  cabin: string | null;
  /** a column per guest; null when the quote does not price the guests apart */
  matrix: null | { names: string[]; rows: Array<{ label: string; values: string[]; strong?: boolean }>; addons: Array<{ title: string; items: string[] }> };
  /** the cruise in plain lines when there is no matrix */
  cruise: Array<{ label: string; value: string }>;
  cruiseTotal: { label: string; value: string } | null;
  /** id: the piece of an individual client's proposal (lib/trip-proposal.ts) */
  travel: Array<{ id?: string; title: string; value: string; details: string[] }>;
  /** an individual client's cruise with other items beside it: called a proposal, not a quote */
  proposal?: boolean;
  /** a trip with no cruise (lib/no-cruise.ts): nothing about a ship or a cabin is printed */
  noCruise?: boolean;
  tripTotal: { label: string; value: string } | null;
  /** travel protection Mark priced for this booking (Mark 2026-11-10); the guest picks one on the quote page. null when none is offered. */
  protection?: null | { head: string; lede: string; plans: Array<{ key: string; name: string; price: string; note: string | null; withTotal: { label: string; value: string } | null;
    /** what the plan covers, as Allianz's site lists it for this trip (Mark 2026-11-13); absent when it was not read */
    covers?: Array<{ name: string; coverage: string; limits: Array<{ name: string; value: string }> }>; about?: string;
    /** whose list the coverages are, said under the table */
    source?: string }>; own: string; none: string };
}
/** Mark 2026-11-12: "the email tells them the quote is ready and provide a link to the secured page." The email carries no figure and no Book It
 *  button: the quote, the travel protection choice, the PDF and the two answers are all on the guest's own private page (pageUrl). */
/** individual: the client asked Mark himself for the quote; there was no group page and no list of choices to speak of (Mark 2026-12-16). */
export interface PriceInput extends MailBase { pageUrl: string; individual?: boolean; proposal?: boolean; noCruise?: boolean; news?: { updated: Array<{ title: string }>; removed: string[] } | null }
/** The same letter for a trip in several pieces (Mark 2026-12-16: "present a proposal"), and for one he has changed. First drafts for Mark to read. */
const PRICE_PROPOSAL = {
  en: { subject: (label: string) => `Your trip proposal from Mark… ${label}`, title: "Your trip proposal is ready!", open: "See my proposal",
    p1: "I put your whole trip together in one proposal: the cruise and everything that goes with it. It is ready on your private page.",
    p2: "On that page you can read every piece and its price, choose your travel protection, download the whole proposal as a PDF, and tap Book It or I need changes. Changes go piece by piece: tick the one you want changed and say how.",
    footer: (label: string) => `This email is about the trip proposal Mark prepared for you: ${label}. Not you? Reply and we will take you off the list.` },
  es: { subject: (label: string) => `Su propuesta de viaje de Mark… ${label}`, title: "¡Su propuesta de viaje está lista!", open: "Ver mi propuesta",
    p1: "Reuní todo su viaje en una sola propuesta: el crucero y todo lo que lo acompaña. Está lista en su página privada.",
    p2: "En esa página puede ver cada parte y su precio, elegir su protección de viaje, descargar la propuesta completa en PDF y tocar Reservar o Necesito cambios. Los cambios van parte por parte: marque la que quiere cambiar y diga cómo.",
    footer: (label: string) => `Este correo es sobre la propuesta de viaje que Mark le preparó: ${label}. ¿No fue usted? Responda y le quitamos de la lista.` },
} as const;
/** A trip with no cruise on it (Mark 2026-12-16). First drafts for Mark to read. */
const PRICE_TRIP = {
  en: { p1: "I put your whole trip together in one proposal, and it is ready on your private page.", close: "Travel smarter, laugh more!" },
  es: { p1: "Reuní todo su viaje en una sola propuesta, y está lista en su página privada.", close: "Viaje con inteligencia, ¡y ría más!" },
} as const;
const PRICE_NEWS = {
  en: { subject: (p: boolean, label: string) => `Your updated ${p ? "proposal" : "quote"} from Mark… ${label}`, title: (p: boolean) => `Your updated ${p ? "proposal" : "quote"} is ready!`, p1: (p: boolean) => `I updated your ${p ? "proposal" : "quote"}, and the new one is ready on your private page.`, changed: "What changed", out: "Taken out" },
  es: { subject: (p: boolean, label: string) => `Su ${p ? "propuesta actualizada" : "cotización actualizada"} de Mark… ${label}`, title: (p: boolean) => `¡Su ${p ? "propuesta actualizada" : "cotización actualizada"} está lista!`, p1: (p: boolean) => `Actualicé su ${p ? "propuesta" : "cotización"}, y la nueva está lista en su página privada.`, changed: "Lo que cambió", out: "Ya no incluye" },
} as const;
const PRICE_INDIVIDUAL = {
  en: { p1: "I priced your cruise with the cruise line, and your quote is ready on your private page.", footer: (label: string) => `This email is about the quote Mark prepared for you: ${label}. Not you? Reply and we will take you off the list.` },
  es: { p1: "Coticé su crucero con la naviera, y su cotización está lista en su página privada.", footer: (label: string) => `Este correo es sobre la cotización que Mark le preparó: ${label}. ¿No fue usted? Responda y le quitamos de la lista.` },
} as const;
const PRICE = {
  en: {
    subject: (label: string) => `Your quote from Mark… ${label}`,
    title: "Your quote is ready!",
    hi: (first: string) => `Hi ${first},`,
    p1: "I priced your choices with the cruise line, and your quote is ready on your private page.",
    open: "See my quote",
    p2: "On that page you can choose your travel protection, download the whole quote as a PDF, and tap Book It or I need changes.",
    note: "The page is yours alone: please do not forward this email. Opening it charges nothing and books nothing.",
    close: "Cruise smarter, laugh more… see you at the muster drill!",
    footer: (label: string) => `You are receiving this because you sent your choices for your ${label} booking. Not you? Reply and we will take you off the list.`,
  },
  es: {
    subject: (label: string) => `Su cotización de Mark… ${label}`,
    title: "¡Su cotización está lista!",
    hi: (first: string) => `Hola ${first}:`,
    p1: "Coticé sus decisiones con la naviera, y su cotización está lista en su página privada.",
    open: "Ver mi cotización",
    p2: "En esa página puede elegir su protección de viaje, descargar la cotización completa en PDF y tocar Reservar o Necesito cambios.",
    note: "La página es solo suya: por favor no reenvíe este correo. Abrirla no cobra ni reserva nada.",
    close: "Navegue con inteligencia, ría más… ¡nos vemos en el simulacro de seguridad!",
    footer: (label: string) => `Recibió este correo porque envió sus decisiones para su reservación de ${label}. ¿No fue usted? Responda y le quitamos de la lista.`,
  },
} as const;

const Q_FONT = "font-family:Arial,Helvetica,sans-serif;color:#07183f";
/** The quote's own block of the email: section bars, the per-guest matrix, the travel blocks, the totals. */
function quoteHtml(d: QuoteDoc): string {
  const bar = (text: string, extra = "") => `<tr><td colspan="9" style="padding:10px 12px;background:#07183f;color:#ffca4f;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;letter-spacing:.08em;text-transform:uppercase">${esc(text)}${extra ? `<span style="color:#f7fbff;font-weight:normal;letter-spacing:0;text-transform:none"> · ${esc(extra)}</span>` : ""}</td></tr>`;
  const total = (t: { label: string; value: string }, big = false) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 ${big ? 18 : 22}px;background:${big ? "#f5c33b" : "#e9f0fa"};border-radius:10px"><tr>
      <td style="padding:${big ? 14 : 11}px 12px;${Q_FONT};font-size:${big ? 20 : 18}px;font-weight:bold">${esc(t.label)}</td>
      <td align="right" style="padding:${big ? 14 : 11}px 12px;${Q_FONT};font-size:${big ? 22 : 18}px;font-weight:bold;white-space:nowrap">${esc(t.value)}</td></tr></table>`;
  const cell = `padding:9px 12px;border-bottom:1px solid #d5dfee;${Q_FONT};font-size:18px;line-height:1.35`;
  const parts: string[] = [];
  let cruise = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 10px;border:1px solid #d5dfee;border-radius:10px;border-collapse:separate;overflow:hidden">${bar(d.heads.cruise, d.cabin ?? "")}`;
  if (d.matrix) {
    cruise += `<tr><td style="${cell}"></td>${d.matrix.names.map((n) => `<td align="right" style="${cell};font-weight:bold">${esc(n)}</td>`).join("")}</tr>`;
    cruise += d.matrix.rows.map((r) => `<tr><td style="${cell}${r.strong ? ";font-weight:bold" : ""}">${esc(r.label)}</td>${r.values.map((v) => `<td align="right" style="${cell};white-space:nowrap${r.strong ? ";font-weight:bold" : ""}">${esc(v)}</td>`).join("")}</tr>`).join("");
  } else {
    cruise += d.cruise.map((l) => `<tr><td style="${cell}">${esc(l.label)}</td><td align="right" style="${cell};white-space:nowrap">${esc(l.value)}</td></tr>`).join("");
  }
  parts.push(cruise + "</table>");
  for (const a of d.matrix?.addons ?? []) {
    parts.push(`<p style="margin:0 0 4px;${Q_FONT};font-size:18px;font-weight:bold">${esc(a.title)}</p><ul style="margin:0 0 12px;padding-left:22px;${Q_FONT};font-size:18px;line-height:1.5">${a.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`);
  }
  if (d.cruiseTotal) parts.push(total(d.cruiseTotal));
  if (d.travel.length) {
    parts.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 10px;border:1px solid #d5dfee;border-radius:10px;border-collapse:separate;overflow:hidden">${bar(d.heads.travel)}` + d.travel.map((t) =>
      `<tr><td style="${cell}"><b>${esc(t.title)}</b>${t.details.map((x) => `<br><span style="font-size:18px">${esc(x)}</span>`).join("")}</td><td align="right" valign="top" style="${cell};white-space:nowrap;font-weight:bold">${esc(t.value)}</td></tr>`).join("") + "</table>");
  }
  if (d.tripTotal) parts.push(total(d.tripTotal, true));
  if (d.protection) {
    parts.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 10px;border:1px solid #d5dfee;border-radius:10px;border-collapse:separate;overflow:hidden">${bar(d.protection.head)}` + d.protection.plans.map((p) =>
      `<tr><td style="${cell}"><b>${esc(p.name)}</b>${p.note ? `<br><span style="font-size:18px">${esc(p.note)}</span>` : ""}</td><td align="right" valign="top" style="${cell};white-space:nowrap;font-weight:bold">${esc(p.price)}</td></tr>`).join("")
      + `<tr><td colspan="2" style="${cell}">${esc(d.protection.own)}</td></tr><tr><td colspan="2" style="${cell};border-bottom:0">${esc(d.protection.none)}</td></tr></table>`
      + `<p style="margin:0 0 18px;${Q_FONT};font-size:18px;line-height:1.45">${esc(d.protection.lede)}</p>`);
  }
  return parts.join("\n    ");
}
function quoteText(d: QuoteDoc): string {
  const out: string[] = [[d.heads.cruise.toUpperCase(), d.cabin].filter(Boolean).join(" · ")];
  if (d.matrix) for (const [gi, name] of d.matrix.names.entries()) out.push(`${name}: ${d.matrix.rows.map((r) => `${r.label} ${r.values[gi] ?? ""}`).join(", ")}`);
  else for (const l of d.cruise) out.push(`${l.label}: ${l.value}`);
  for (const a of d.matrix?.addons ?? []) out.push(`${a.title}: ${a.items.join("; ")}`);
  if (d.cruiseTotal) out.push(`${d.cruiseTotal.label}: ${d.cruiseTotal.value}`);
  if (d.travel.length) out.push("", d.heads.travel.toUpperCase());
  for (const t of d.travel) out.push(`${t.title}: ${t.value}`, ...t.details.map((x) => `  ${x}`));
  if (d.tripTotal) out.push("", `${d.tripTotal.label}: ${d.tripTotal.value}`);
  if (d.protection) out.push("", d.protection.head.toUpperCase(), ...d.protection.plans.map((p) => `${p.name}: ${p.price}${p.note ? ` (${p.note})` : ""}`), d.protection.own, d.protection.none, d.protection.lede);
  return out.join("\n");
}

export function priceEmail(i: PriceInput): { subject: string; html: string; text: string } {
  const base = i.individual ? { ...PRICE[i.lang], ...PRICE_INDIVIDUAL[i.lang], ...(i.proposal ? PRICE_PROPOSAL[i.lang] : {}), ...(i.noCruise ? PRICE_TRIP[i.lang] : {}) } : PRICE[i.lang];
  const N = PRICE_NEWS[i.lang], own = !!i.proposal;
  const T = i.individual && i.news ? { ...base, subject: (label: string) => N.subject(own, label), title: N.title(own), p1: N.p1(own) } : base;
  // what is new, by name and never by price (the email carries no figure)
  const news = i.individual && i.news ? [i.news.updated.length ? `${N.changed}: ${i.news.updated.map((x) => x.title).join("; ")}.` : "", i.news.removed.length ? `${N.out}: ${i.news.removed.join("; ")}.` : ""].filter(Boolean) : [];
  const first = i.firstName.trim(), label = i.groupLabel.trim();
  const sign = "Mark";   // Mark 2026-11-10: "this is a quote from me, not Mark and Ceci"
  const text = [T.hi(first), T.p1, ...news, `${T.open}: ${i.pageUrl}`, T.p2, T.note, T.close, sign, `${BUSINESS.legalName}\n${T.footer(label)}\n${SELLER_OF_TRAVEL}`].join("\n\n") + "\n";
  const pill = "display:inline-block;font-weight:bold;border-radius:999px;padding:14px 28px;text-decoration:none;font-size:20px;font-family:Arial,Helvetica,sans-serif";
  const button = `<a href="${esc(i.pageUrl)}" style="${pill};background:#f5c33b;color:#07183f;border:2px solid #f5c33b">${esc(T.open)}</a>`;
  const body = [para(esc(T.hi(first))), para(esc(T.p1)), ...news.map((x) => para(esc(x))), para(button), para(esc(T.p2)), para(esc(T.note)), para(esc(T.close))].join("\n    ");
  return { subject: T.subject(label), html: mailFrame(i, T.title, body, T.footer(label), { sign, cornerstone: true }), text };
}

// ── "Book It" received (Mark 2026-11-11) ──────────────────────────────────────
// "a confirmation email needs to go to the client once they hit 'book it' telling them I have their decision and that the paperwork will arrive
// within 24 hours." From Mark alone, with the Cornerstone logo and the Seller of Travel numbers (a business letter, like the quote). It names the
// travel protection they picked when the quote offered one. The wording is a first draft for Mark to read.
export interface DecisionInput extends MailBase { groupLabel: string; protection: string | null; noCruise?: boolean }
const DECISION = {
  en: {
    subject: (label: string) => `I have your decision… ${label}`,
    title: "I have your decision!",
    hi: (first: string) => `Hi ${first},`,
    p1: "Thank you! I have your decision to book.",
    protect: (pick: string) => `The travel protection that's the best fit: ${pick}.`,
    p2: "Your paperwork will arrive by email within 24 hours.",
    p3: (phone: string) => `Questions before then? Call or text me at ${phone}.`,
    close: "Cruise smarter, laugh more… see you at the muster drill!",
    footer: (label: string) => `You are receiving this because you tapped Book It on your ${label} quote. Not you? Reply and we will take you off the list.`,
  },
  es: {
    subject: (label: string) => `Ya tengo su decisión… ${label}`,
    title: "¡Ya tengo su decisión!",
    hi: (first: string) => `Hola ${first}:`,
    p1: "¡Gracias! Ya tengo su decisión de reservar.",
    protect: (pick: string) => `La protección de viaje que mejor se ajusta: ${pick}.`,
    p2: "Sus documentos le llegarán por correo dentro de 24 horas.",
    p3: (phone: string) => `¿Preguntas antes de eso? Llámeme o escríbame al ${phone}.`,
    close: "Navegue con inteligencia, ría más… ¡nos vemos en el simulacro de seguridad!",
    footer: (label: string) => `Recibió este correo porque tocó Reservar en su cotización de ${label}. ¿No fue usted? Responda y le quitamos de la lista.`,
  },
} as const;
export function decisionEmail(i: DecisionInput): { subject: string; html: string; text: string } {
  const T = DECISION[i.lang];
  const first = i.firstName.trim(), label = i.groupLabel.trim(), sign = "Mark";
  const parts = [T.hi(first), T.p1, ...(i.protection ? [T.protect(i.protection)] : []), T.p2, T.p3(BUSINESS.phone), i.noCruise ? PRICE_TRIP[i.lang].close : T.close];
  const text = [...parts, sign, `${BUSINESS.legalName}\n${T.footer(label)}\n${SELLER_OF_TRAVEL}`].join("\n\n") + "\n";
  return { subject: T.subject(label), html: mailFrame(i, T.title, parts.map((x) => para(esc(x))).join("\n    "), T.footer(label), { sign, cornerstone: true }), text };
}

// ── FlexPay: the time is picked (Mark 2026-11-05) ─────────────────────────────
// The guest picked a time on our own scheduler: this is the one email that confirms it, with the video link. The wording is a first draft for Mark to read.

export interface CallBookedInput extends MailBase { groupLabel: string; whenText: string; meetLink: string | null }
const CALL_BOOKED = {
  en: {
    subject: (when: string) => `Your FlexPay video call: ${when}`,
    title: "Your video call is set!",
    hi: (first: string) => `Hi ${first},`,
    p1: (when: string) => `You and Mark are set for ${when}. Plan on about half an hour.`,
    join: "Join the video call",
    p2: "The button opens Google Meet in your browser or the Meet app. Nothing to install on a computer.",
    noLink: "Mark will send your video link before the call.",
    p3: (phone: string) => `Need a different time? Call or text Mark at ${phone}.`,
    close: "Cruise smarter, laugh more… see you on the call!",
    footer: (label: string) => `You are receiving this because you picked a time for your FlexPay call on your ${label} booking. Not you? Reply and we will take you off the list.`,
  },
  es: {
    subject: (when: string) => `Su videollamada de FlexPay: ${when}`,
    title: "¡Su videollamada está lista!",
    hi: (first: string) => `Hola ${first}:`,
    p1: (when: string) => `Usted y Mark quedaron para el ${when}. Reserve una media hora.`,
    join: "Entrar a la videollamada",
    p2: "El botón abre Google Meet en su navegador o en la aplicación de Meet. En una computadora no hay nada que instalar.",
    noLink: "Mark le enviará el enlace de video antes de la llamada.",
    p3: (phone: string) => `¿Necesita otra hora? Llame o escriba a Mark al ${phone}.`,
    close: "Navegue con inteligencia, ría más… ¡nos vemos en la llamada!",
    footer: (label: string) => `Recibió este correo porque eligió una hora para su llamada de FlexPay en su reservación de ${label}. ¿No fue usted? Responda y le quitamos de la lista.`,
  },
} as const;

// ── The planning call: the time is picked (Mark 2026-11-09) ───────────────────
// "if they want a phone meeting to plan, they should be able to schedule the meeting through a pop up like flexpay." The guest picked the time on our
// own scheduler: this is the one email that confirms it. A phone call: Mark rings the number they gave. The wording is a first draft for Mark to read.
export interface PlanBookedInput extends MailBase { groupLabel: string; whenText: string; phone: string | null }
const PLAN_BOOKED = {
  en: {
    subject: (when: string) => `Your planning call with Mark: ${when}`,
    title: "Your call with Mark is set!",
    hi: (first: string) => `Hi ${first},`,
    p1: (when: string) => `You and Mark are set for ${when}. Plan on about half an hour.`,
    p2: (phone: string | null) => (phone ? `It is a phone call: Mark rings you at ${phone}.` : "It is a phone call: Mark rings you at the number you gave."),
    p3: (phone: string) => `Need a different time? Call or text Mark at ${phone}.`,
    close: "Cruise smarter, laugh more… talk soon!",
    footer: (label: string) => `You are receiving this because you picked a time for a planning call on our ${label} page. Not you? Reply and we will take you off the list.`,
  },
  es: {
    subject: (when: string) => `Su llamada de planeación con Mark: ${when}`,
    title: "¡Su llamada con Mark está lista!",
    hi: (first: string) => `Hola ${first}:`,
    p1: (when: string) => `Usted y Mark quedaron para el ${when}. Reserve una media hora.`,
    p2: (phone: string | null) => (phone ? `Es una llamada telefónica: Mark le llama al ${phone}.` : "Es una llamada telefónica: Mark le llama al número que nos dio."),
    p3: (phone: string) => `¿Necesita otra hora? Llame o escriba a Mark al ${phone}.`,
    close: "Navegue con inteligencia, ría más… ¡hablamos pronto!",
    footer: (label: string) => `Recibió este correo porque eligió una hora para una llamada de planeación en nuestra página de ${label}. ¿No fue usted? Responda y le quitamos de la lista.`,
  },
} as const;
export function planBookedEmail(i: PlanBookedInput): { subject: string; html: string; text: string } {
  const T = PLAN_BOOKED[i.lang];
  const first = i.firstName.trim(), label = i.groupLabel.trim(), sign = i.hostNames.trim() || "Mark";
  const parts = [T.hi(first), T.p1(i.whenText), T.p2(i.phone), T.p3(BUSINESS.phone), T.close];
  const text = [...parts, sign, `${BUSINESS.legalName}\n${T.footer(label)}`].join("\n\n") + "\n";
  return { subject: T.subject(i.whenText), html: mailFrame(i, T.title, parts.map((x) => para(esc(x))).join("\n    "), T.footer(label)), text };
}

export function callBookedEmail(i: CallBookedInput): { subject: string; html: string; text: string } {
  const T = CALL_BOOKED[i.lang];
  const first = i.firstName.trim(), label = i.groupLabel.trim(), sign = i.hostNames.trim() || "Mark";
  const linkText = i.meetLink ? [`${T.join}: ${i.meetLink}`, T.p2] : [T.noLink];
  const text = [T.hi(first), T.p1(i.whenText), ...linkText, T.p3(BUSINESS.phone), T.close, sign, `${BUSINESS.legalName}\n${T.footer(label)}`].join("\n\n") + "\n";
  const button = i.meetLink ? `<a href="${esc(i.meetLink)}" style="display:inline-block;background:#f5c33b;color:#07183f;font-weight:bold;border-radius:999px;padding:10px 18px;text-decoration:none;font-size:16px">${esc(T.join)}</a>` : "";
  const linkHtml = i.meetLink ? [para(button), para(esc(T.p2))] : [para(esc(T.noLink))];
  const body = [para(esc(T.hi(first))), para(esc(T.p1(i.whenText))), ...linkHtml, para(esc(T.p3(BUSINESS.phone))), para(esc(T.close))].join("\n    ");
  return { subject: T.subject(i.whenText), html: mailFrame(i, T.title, body, T.footer(label)), text };
}

// ── Road A: "Good call… literally!" ───────────────────────────────────────────

export interface CallInput extends MailBase {
  /** When the guest said Mark can catch them. */
  when: CallWhen;
  /** The number Mark rings from (callerPhone). */
  phone: string;
}

/** "mornings" … "whenever works": how the email repeats the guest's answer back ("… {this}, as planned."). */
const WHEN_PHRASE: Record<CallWhen, Record<Lang, string>> = {
  morning: { en: "mornings", es: "por la mañana" },
  afternoon: { en: "afternoons", es: "por la tarde" },
  evening: { en: "evenings", es: "por la noche" },
  anytime: { en: "whenever works", es: "cuando le quede bien" },
};
/** The same answer for Mark's list: "Ring Mark Millham · party of 2 · evenings". */
export const WHEN_WORD: Record<CallWhen, string> = { morning: "mornings", afternoon: "afternoons", evening: "evenings", anytime: "whenever" };

const CALL = {
  en: {
    subject: (label: string) => `Good call… literally! ${label}`,
    title: "Good call… literally!",
    hi: (first: string) => `Hi ${first},`,
    p1: (phone: string, when: string) => `Smart move… the best cruise decisions happen over a phone call, not a scroll bar! Mark will ring you within a day from [[${phone}]]… ${when}, as planned. Save the number now, or you'll send him to voicemail like everyone does… twice.`,
    p2: "No homework. Bring your questions and your maybes. He'll go over your choices, jot down the names and birthdays, and hold your spot before you hang up. Nothing is charged until you say the word. The only thing to decide tonight: coffee on the balcony, or coffee on the balcony.",
    p3: "One smart-cruiser move while you wait: dig out everyone's passport and check the expiry date. Renewals take weeks, and your paperwork page will ask for the number later.",
    p4: "Can't wait? Call or text him first… he'll pretend he wasn't sitting by the phone.",
    p5: (area: string | null) => `Cruise smarter, laugh more… and pick up when the ${area ? `${area} number` : "number"} rings!`,
    footer: (label: string) => `You got this email because you saved your spot on our ${label} page and asked Mark to talk you into it. Not you? Reply and we'll take you off.`,
  },
  es: {
    subject: (label: string) => `Buena decisión… ¡la llamada va en camino! ${label}`,
    title: "Buena decisión… ¡y la llamada va en camino!",
    hi: (first: string) => `Hola ${first}:`,
    p1: (phone: string, when: string) => `Qué buena idea… ¡las mejores decisiones de un crucero se toman por teléfono, no con el dedo en la pantalla! Mark le llamará en un día desde el [[${phone}]]… ${when}, como quedamos. Guarde el número ahora, o lo mandará al buzón de voz como todo el mundo… dos veces.`,
    p2: "Nada de tarea. Traiga sus preguntas y sus dudas. Mark repasará con usted sus opciones, anotará los nombres y las fechas de nacimiento, y apartará su lugar antes de colgar. No se cobra nada hasta que usted diga la palabra. Lo único que hay que decidir esta noche: café en el balcón, o café en el balcón.",
    p3: "Una jugada inteligente mientras espera: saque el pasaporte de cada quien y revise la fecha de vencimiento. Las renovaciones tardan semanas, y su página de documentos le pedirá el número más adelante.",
    p4: "¿No puede esperar? Llámelo o escríbale primero… él hará como que no estaba sentado junto al teléfono.",
    p5: (area: string | null) => `Navegue con inteligencia, ría más… ¡y conteste cuando suene el ${area ? `número ${area}` : "teléfono"}!`,
    footer: (label: string) => `Recibió este correo porque apartó su lugar en nuestra página de ${label} y pidió que Mark lo convenciera. ¿No fue usted? Responda y le quitamos de la lista.`,
  },
} as const;

/**
 * Road A's ONE email (approved design, go-packets "Road A · Walk me through it", cell 3, 2026-10-24): "Good call… literally!", who rings, from what number, when
 * (in the guest's own answer), the no-homework promise, the one smart-cruiser move (the passports), the brand line and the signature, and the footer with
 * "Not you? Reply and we'll take you off." No cabin names and no prices, ever: the guest saw them on the page. Every value that came from a person or
 * a file is escaped; there is no link in it (nothing to open: the next move is Mark's call).
 */
export function callEmail(i: CallInput): { subject: string; html: string; text: string } {
  const T = CALL[i.lang];
  const first = i.firstName.trim();
  const label = i.groupLabel.trim();
  const when = WHEN_PHRASE[i.when][i.lang];
  const area = areaCode(i.phone);
  const p1 = T.p1(i.phone, when);
  const sign = i.hostNames.trim() || "Mark";
  const text = [T.hi(first), p1.replace(/\[\[|\]\]/g, ""), T.p2, T.p3, T.p4, T.p5(area), sign, `${BUSINESS.legalName}\n${T.footer(label)}`].join("\n\n") + "\n";
  const p1Html = esc(p1).replace(/\[\[(.*?)\]\]/, (_m, n: string) => `<b>${n}</b>`);
  const body = [para(esc(T.hi(first))), para(p1Html), para(esc(T.p2)), para(esc(T.p3)), para(esc(T.p4)), para(esc(T.p5(area)))].join("\n    ");
  return { subject: T.subject(label), html: mailFrame(i, T.title, body, T.footer(label)), text };
}

// ── Road B: "Nicely done… now let's build your quote!" (Mark 2026-11-01: the button says "Let's begin!" and opens the quote step) ──

export interface HoldInput extends MailBase {
  /** The pick: the category and where on the ship, as the page showed them. */
  category: string;
  where: string;
  /** The first name of each traveler, in the order they were listed. */
  travelerFirstNames: readonly string[];
  /** The guest's private link: the "Let's begin!" button, which opens the quote step. */
  detailsUrl: string;
}

const HOLD = {
  en: {
    subject: (label: string) => `Nicely done… now let's build your quote! ${label}`,
    title: "Nicely done… now let's build your quote!",
    hi: (first: string) => `Hi ${first},`,
    p1: "You planned a cruise in three minutes. Some people take three months and still end up next to the elevator.",
    p2: (cabin: string, names: string) => `Here's what you did: our pick is [[${cabin}]], for ${names}. Next comes the fun part: which cabin, insurance, drinks, and a hotel, flights or transfers if you want them… then your quote. Once you agree to it, your paperwork follows. Nothing is charged tonight.`,
    passports: (n: number) => (n <= 1
      ? "One smart-cruiser move while you wait: dig out your passport and check the expiry date. Renewals take weeks, and your paperwork page will ask for the number."
      : `One smart-cruiser move while you wait: dig out ${n === 2 ? "both passports" : "everyone's passport"} and check the expiry dates. Renewals take weeks, and your paperwork page will ask for the numbers.`),
    change: "Ready when you are.",
    open: "Let's begin!",
    close: "Cruise smarter, laugh more… see you at the muster drill!",
    footer: (label: string) => `You got this email because you gave us your names on our ${label} page. Not you? Reply and we'll take you off.`,
  },
  es: {
    subject: (label: string) => `Bien hecho… ¡ahora armemos su cotización! ${label}`,
    title: "Bien hecho… ¡ahora armemos su cotización!",
    hi: (first: string) => `Hola ${first}:`,
    p1: "Usted planeó un crucero en tres minutos. Hay quien tarda tres meses y aun así termina junto al elevador.",
    p2: (cabin: string, names: string) => `Esto es lo que hizo: nuestra sugerencia es [[${cabin}]], para ${names}. Ahora viene lo bueno: qué cabina, seguro, bebidas, y hotel, vuelos o traslados si los quiere… y después su cotización. Cuando la acepte, le llegan sus documentos. No se cobra nada esta noche.`,
    passports: (n: number) => (n <= 1
      ? "Una jugada inteligente mientras espera: saque su pasaporte y revise la fecha de vencimiento. Las renovaciones tardan semanas, y su página de documentos le pedirá el número."
      : `Una jugada inteligente mientras espera: saque ${n === 2 ? "los dos pasaportes" : "el pasaporte de cada quien"} y revise las fechas de vencimiento. Las renovaciones tardan semanas, y su página de documentos le pedirá los números.`),
    change: "Cuando usted quiera.",
    open: "¡Empecemos!",
    close: "Navegue con inteligencia, ría más… ¡nos vemos en el simulacro de seguridad!",
    footer: (label: string) => `Recibió este correo porque nos dio sus nombres en nuestra página de ${label}. ¿No fue usted? Responda y le quitamos de la lista.`,
  },
} as const;

/**
 * Road B's ONE email (approved design, go-packets "Road B · I've got this", cell 4, 2026-10-24): a laugh about how fast they were, what they did (the
 * category and where, for the travelers by first name), what Mark does next, the passport move ("both passports", "everyone's passport" for more than two),
 * the way on to the quote step (the yellow "Let's begin!" button, Mark 2026-11-01), the brand line, the signature and the footer. No prices: the figures are
 * on the quote step it opens. Every value is escaped; the link appears only in the body it is sent to.
 */
export function holdEmail(i: HoldInput): { subject: string; html: string; text: string } {
  const T = HOLD[i.lang];
  const first = i.firstName.trim();
  const label = i.groupLabel.trim();
  const cabin = `${i.category}, ${i.where}`;
  const names = joinNames(i.travelerFirstNames.map((n) => n.trim()).filter(Boolean), i.lang);
  const n = Math.max(i.travelerFirstNames.length, 1);
  const p2 = T.p2(cabin, names);
  const sign = i.hostNames.trim() || "Mark";
  const text = [T.hi(first), T.p1, p2.replace(/\[\[|\]\]/g, ""), T.passports(n), `${T.change} ${T.open}: ${i.detailsUrl}`, T.close, sign, `${BUSINESS.legalName}\n${T.footer(label)}`].join("\n\n") + "\n";
  const button = `<a href="${esc(i.detailsUrl)}" style="display:inline-block;margin-left:6px;background:#f5c33b;color:#07183f;font-weight:bold;border-radius:999px;padding:10px 18px;text-decoration:none;font-size:16px">${esc(T.open)}</a>`;
  const body = [
    para(esc(T.hi(first))), para(esc(T.p1)),
    para(esc(p2).replace(/\[\[(.*?)\]\]/, (_m, c: string) => `<b>${c}</b>`)),
    para(esc(T.passports(n))),
    para(`${esc(T.change)} ${button}`),
    para(esc(T.close)),
  ].join("\n    ");
  return { subject: T.subject(label), html: mailFrame(i, T.title, body, T.footer(label)), text };
}
