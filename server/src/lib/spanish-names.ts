// spanish-names.ts — names that stay in English when a commentary is put into Spanish.
//
// 2026-12-26 (site audit, confirmed on the live feed): three published Spanish headlines had translated a
// name or lost the headline's meaning —
//   "Princess Premier Is a Toll Booth…"        → "La Princesa Premier es una Caseta de Peaje…"
//   "Princess Calls It "Consistency."…"        → "La Princesa Lo Llama "Consistencia"…"
//   "Book a Cruise Far Out and Keep a Spare…"  → "Reserva un Crucero Extraordinario…" (and "…Increíble…")
// Causes: the translator had no rule about names, and a headline was translated alone, with nothing to say
// what "far out" meant. This file holds the rule (given to the model), the headline request (the headline
// travels with its article), and a check the code runs on what comes back. Pure: no I/O, no model call.

/** Given to the model with every commentary translation. */
export const KEEP_NAMES_RULE =
  "Names stay exactly as written in English and are never translated: cruise lines (Princess, Carnival, Norwegian, Celebrity, Royal Caribbean, Holland America, Virgin Voyages), ships, and the names of their products, packages, fare classes, loyalty programs, venues and private islands (for example Princess Premier, Princess Plus, The Haven, MSC Yacht Club, Free at Sea, VIFP Club, Celebration Key). Do not put an article in front of a cruise line or product name (\"Princess\", never \"La Princesa\"). Translate idioms by what they mean, never word for word: to book \"far out\" is to book well in advance (\"con mucha anticipación\").";

/** The same rule in Spanish, for the prompts that are themselves written in Spanish (the Spanish newsletter writer, the forecast synopsis). */
export const KEEP_NAMES_RULE_ES =
  "Los nombres se escriben exactamente como en inglés y nunca se traducen: navieras (Princess, Carnival, Norwegian, Celebrity, Royal Caribbean, Holland America, Virgin Voyages), barcos, y los nombres de sus productos, paquetes, tarifas, programas de lealtad, lugares a bordo e islas privadas (por ejemplo Princess Premier, Princess Plus, The Haven, MSC Yacht Club, Free at Sea, VIFP Club, Celebration Key, Half Moon Cay). No pongas artículo delante del nombre de una naviera o de un producto (\"Princess\", nunca \"La Princesa\"). Una expresión idiomática del inglés se dice por su sentido, nunca palabra por palabra: reservar \"far out\" es reservar con mucha anticipación.";

/** Names checked after a headline comes back. A cruise line whose name is also an ordinary word comes first: those are the ones a translator turns into Spanish. */
export const KEPT_NAMES: readonly string[] = [
  "Princess Premier", "Princess Plus", "Princess", "Carnival", "Norwegian", "Celebrity", "Royal Caribbean",
  "Holland America", "Virgin Voyages", "Viking", "Disney", "Cunard", "Margaritaville", "Oceania", "Seabourn",
  "The Haven", "Yacht Club", "Free at Sea", "VIFP", "Crown & Anchor", "Captain's Circle", "Celebration Key",
  "Perfect Day", "Great Stirrup Cay", "Half Moon Cay", "Ocean Cay", "Castaway Cay", "Lookout Cay",
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasName = (text: string, name: string) => new RegExp(`(^|[^\\p{L}])${escapeRe(name)}($|[^\\p{L}])`, "u").test(text);

/** Names written in the English text that the Spanish text no longer carries as written (capital letters matter: "a carnival mood" is not the cruise line). */
export function namesLostInSpanish(en: string, es: string): string[] {
  return KEPT_NAMES.filter((n) => hasName(String(en), n) && !hasName(String(es), n));
}

/** The words of an article without its markup, for context only. */
export function plainText(html: string, max = 1500): string {
  return String(html).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export const HEADLINE_SYSTEM =
  "You are a professional translator. Translate the HEADLINE of a cruise commentary from English to Latin American Spanish (es-419). The start of the article follows it so that you know what the headline means; do not translate or return the article. Keep the headline's tone and wit. Return only the Spanish headline, on one line, with no quotation marks around it and no explanation. " +
  KEEP_NAMES_RULE;

/** What the model is sent for a headline: the headline, then the opening of its article as context. */
export function headlineRequest(title: string, bodyHtml: string, mustKeep: string[] = []): string {
  const context = plainText(bodyHtml);
  return [
    `HEADLINE: ${String(title).trim()}`,
    ...(mustKeep.length ? [`These names must appear in the Spanish headline exactly as written here: ${mustKeep.join(", ")}.`] : []),
    ...(context ? [`ARTICLE (context only, do not translate): ${context}`] : []),
  ].join("\n\n");
}

/** The headline out of a model reply: first non-empty line, any "HEADLINE:"/"TITULAR:" label and wrapping quotes removed. */
export function headlineFromReply(reply: string): string {
  const line = String(reply).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
  return line.replace(/^(headline|titular|t[ií]tulo)\s*:\s*/i, "").replace(/^["“«]\s*(.*?)\s*["”»]$/, "$1").trim();
}
