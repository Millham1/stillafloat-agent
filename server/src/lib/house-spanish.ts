// house-spanish.ts — a write-up for a Spanish visitor says "tú" and is in Spanish from end to end.
//
// 2026-12-27, the first walk of the Spanish Cruise Genie on dev: the room write-ups said "la paz que buscás",
// "podés pasar la tarde" and "encima o debajo de vos" beside a page that says "tú" everywhere. The writer had
// been told to write neutral Spanish and nothing more, and the stored Spanish write-ups carry the same
// forms (about 230 of them). Reading eight ships the same day found English in them too: "Deck 10", "la steadiness",
// "el trade-off", and one ship whose five headlines were English whole. The rule goes to the model; houseSpanish()
// corrects what comes back and what is stored; a text that is English whole is refused (isEnglish), so the caller
// uses its stored Spanish.
// Pure: no I/O, no model call.

/** Given to every model call that writes Spanish addressed to one visitor. */
export const TU_RULE =
  'Speak to one person as "tú" (tú tienes, puedes, quieres, buscas; para ti, contigo) and to their whole party as "ustedes". Never use "vos" or its verb forms (tenés, podés, querés, buscás, necesitás, sentás, sos) and never "vosotros".';

/** The whole rule for a room write-up. */
export const HOUSE_SPANISH_RULE =
  `${TU_RULE} Not one English word in the headlines or the sentences, apart from names: any English example above shows the idea, never the language. Say "camarote" (not cabin or cabina), "cubierta" (not deck), "a mitad del barco" (not midship), "proa", "popa", "babor", "estribor", "estabilidad", "movimiento", "bote salvavidas".`;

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

/** Ship words the writer leaves in English, with the article where its gender changes. Lowercase only: "Midship Balcony" is a name. */
const SHIP_WORDS: [RegExp, string][] = [
  [/(?<!\p{L})del deck (?=\d)/giu, "de la Cubierta "], [/(?<!\p{L})al deck (?=\d)/giu, "a la Cubierta "],
  [/(?<!\p{L})El deck (?=\d)/gu, "La Cubierta "], [/(?<!\p{L})el deck (?=\d)/giu, "la Cubierta "], [/(?<!\p{L})deck (?=\d)/giu, "Cubierta "],
  [/(?<!\p{L})cabin (?=\d)/giu, "Camarote "],
  [/(?<!\p{L})(?:el|la) steadiness(?!\p{L})/gu, "la estabilidad"], [/(?<!\p{L})steadiness(?!\p{L})/gu, "estabilidad"],
  [/(?<!\p{L})(?:el|la) motion(?!\p{L})/gu, "el movimiento"], [/(?<!\p{L})motion(?!\p{L})/gu, "movimiento"],
  [/(?<!\p{L})(?:(?:en|a) )?midship(?!\p{L})/gu, "a mitad del barco"],
  [/(?<!\p{L})starboard(?: side)?(?!\p{L})/gu, "estribor"], [/(?<!\p{L})aft(?!\p{L})/gu, "popa"], [/(?<!\p{L})forward(?!\p{L})/gu, "proa"],
  [/(?<!\p{L})lifeboats(?!\p{L})/gu, "botes salvavidas"], [/(?<!\p{L})lifeboat(?!\p{L})/gu, "bote salvavidas"],
  [/(?<!\p{L})trade-?off(?!\p{L})/gu, "intercambio"], [/(?<!\p{L})tie-?breaker(?!\p{L})/gu, "desempate"],
  [/(?<!\p{L})buffer(?!\p{L})/gu, "colchón"], [/(?<!\p{L})queasy(?!\p{L})/gu, "con mareo"],
];

const EN_WORDS = new Set("the and your you where with of from above below is are to on one this that its it without higher lower for go goes right side deck cabin cabins".split(" "));
const ES_WORDS = new Set("el la los las de del en que un una tu tus y con sin para por donde es está más al se su sus lo te".split(" "));

/** Is this text English as a whole (names of rooms and venues inside a Spanish sentence do not count)? */
export function isEnglish(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const en = words.filter((w) => EN_WORDS.has(w)).length;
  return en > 0 && en > words.filter((w) => ES_WORDS.has(w)).length;
}

/** The text in house Spanish: "tú", and the ship's words in Spanish. Text that is English whole comes back "", for the caller's own fallback. */
export function houseSpanish(text: string): string {
  if (isEnglish(text)) return "";
  return SHIP_WORDS.reduce((t, [re, to]) => t.replace(re, to), toTu(text));
}

/** The same through a list of write-ups ({cabin, reason, …}): only its "reason" and "hook" words are touched. */
export function rowsInHouseSpanish<T>(rows: T): T {
  if (!Array.isArray(rows)) return rows;
  return rows.map((r) => {
    if (!r || typeof r !== "object") return r;
    const out = { ...(r as Record<string, unknown>) };
    for (const k of ["reason", "hook"]) if (typeof out[k] === "string") out[k] = houseSpanish(out[k] as string);
    return out;
  }) as T;
}
