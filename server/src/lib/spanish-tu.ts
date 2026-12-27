// spanish-tu.ts — house Spanish speaks to the visitor as "tú".
//
// 2026-12-27, the first walk of the Spanish Cruise Genie on dev: the room write-ups said "la paz que buscás",
// "podés pasar la tarde" and "encima o debajo de vos" beside a page that says "tú" everywhere. The writer had
// been told to write neutral Spanish and nothing more, and the stored Spanish write-ups carry the same
// forms (about 230 of them). The rule goes to the model; toTu() corrects what comes back and what is stored.
// Pure: no I/O, no model call.

/** Given to every model call that writes Spanish addressed to one visitor. */
export const TU_RULE =
  'Speak to one person as "tú" (tú tienes, puedes, quieres, buscas; para ti, contigo) and to their whole party as "ustedes". Never use "vos" or its verb forms (tenés, podés, querés, buscás, necesitás, sentás, sos) and never "vosotros".';

/** Forms whose "tú" form is not the same word without its accent, or whose ending also belongs to ordinary words (través, país, future verbs). */
const FORMS: Record<string, string> = {
  // -er
  tenés: "tienes", mantenés: "mantienes", obtenés: "obtienes", querés: "quieres", podés: "puedes", perdés: "pierdes", movés: "mueves",
  volvés: "vuelves", entendés: "entiendes", resolvés: "resuelves", encendés: "enciendes", sabés: "sabes", hacés: "haces", ponés: "pones",
  comés: "comes", leés: "lees", debés: "debes", creés: "crees", conocés: "conoces", corrés: "corres", recorrés: "recorres", traés: "traes",
  merecés: "mereces", escogés: "escoges", absorbés: "absorbes", aprendés: "aprendes", vendés: "vendes", respondés: "respondes", mantés: "mantienes",
  // -ir
  seguís: "sigues", conseguís: "consigues", sentís: "sientes", preferís: "prefieres", dormís: "duermes", pedís: "pides", elegís: "eliges",
  decís: "dices", venís: "vienes", salís: "sales", subís: "subes", vivís: "vives", abrís: "abres", recibís: "recibes", compartís: "compartes",
  escribís: "escribes", decidís: "decides", oís: "oyes", descubrís: "descubres", permitís: "permites",
  // -ar whose stem changes
  sentás: "sientas", despertás: "despiertas", pensás: "piensas", empezás: "empiezas", comenzás: "comienzas", cerrás: "cierras",
  encontrás: "encuentras", contás: "cuentas", acostás: "acuestas", probás: "pruebas", soñás: "sueñas", jugás: "juegas", recordás: "recuerdas",
  mostrás: "muestras", almorzás: "almuerzas", apostás: "apuestas", colgás: "cuelgas", podás: "puedas", querás: "quieras",
  // -rar: these look like a future ("verás"), so they are named one by one
  mirás: "miras", valorás: "valoras", estirás: "estiras", comprás: "compras", esperás: "esperas", entrás: "entras", tirás: "tiras",
  ahorrás: "ahorras", respirás: "respiras", disfrutás: "disfrutas", considerás: "consideras", preparás: "preparas", comparás: "comparas",
  // two misspellings in the stored write-ups
  ahorás: "ahorras", mantás: "mantienes",
  // orders ("elegí" and "pedí" are left alone: they are also "I chose" and "I asked for")
  mirá: "mira", dejá: "deja", tomá: "toma", llevá: "lleva", pensá: "piensa", buscá: "busca", reservá: "reserva", usá: "usa", probá: "prueba",
  tené: "ten", vení: "ven", hacé: "haz", poné: "pon", andá: "ve", fijate: "fíjate", sentate: "siéntate", quedate: "quédate",
  olvidate: "olvídate", imaginate: "imagínate", acordate: "acuérdate", preparate: "prepárate", dejame: "déjame", decime: "dime",
  sos: "eres",
};

/** Ordinary words ending in -ás that are not a "vos" verb. A future ("tendrás", "sentirás") ends in -rás and is left alone too. */
const KEEP_AS = new Set(["más", "estás", "atrás", "detrás", "además", "demás", "jamás", "quizás", "nomás", "compás", "plexiglás", "vas", "das"]);

const sameCase = (from: string, to: string): string =>
  from[0] !== from[0]!.toLowerCase() ? to[0]!.toUpperCase() + to.slice(1) : to;

const tuWord = (word: string): string => {
  const low = word.toLowerCase();
  if (word.length > 1 && word === word.toUpperCase()) return word;   // SOS, a name in capitals
  const known = FORMS[low];
  if (known) return sameCase(word, known);
  // Any other lowercase -ás verb: "buscás" → "buscas". Capitals are left alone (Tomás, Nicolás).
  if (word === low && low.length > 3 && low.endsWith("ás") && !low.endsWith("rás") && !KEEP_AS.has(low)) return `${low.slice(0, -2)}as`;
  return word;
};

/** The text with every "vos" form put into "tú". Text that already says "tú" comes back unchanged. */
export function toTu(text: string): string {
  return text
    .replace(/(?<!\p{L})(con) vos(?!\p{L})/giu, (_m, con: string) => sameCase(con, "contigo"))
    .replace(/(?<!\p{L})(a|ante|contra|de|desde|en|hacia|para|por|sin|sobre) vos(?!\p{L})/giu, "$1 ti")
    .replace(/(?<!\p{L})vos(?!\p{L})/gu, "tú")
    .replace(/(?<!\p{L})Vos(?!\p{L})/gu, "Tú")
    .replace(/\p{L}+/gu, tuWord);
}

/** The same, through a stored list of write-ups ({cabin, reason, …}): only its "reason" and "hook" words are touched. */
export function rowsToTu<T>(rows: T): T {
  if (!Array.isArray(rows)) return rows;
  return rows.map((r) => {
    if (!r || typeof r !== "object") return r;
    const out = { ...(r as Record<string, unknown>) };
    for (const k of ["reason", "hook"]) if (typeof out[k] === "string") out[k] = toTu(out[k] as string);
    return out;
  }) as T;
}
