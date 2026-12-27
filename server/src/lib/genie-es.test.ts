// genie-es.test.ts — the Spanish Cruise Genie says everything the English one says, in Spanish, by the copy rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { genieLine, ofTheShip, hasSpanish, spanishLines, fitIn, faresIn, sailingIn, spanishDay } from "./genie-es";
import { genieClientEmail } from "./genie-email";
import { GENIE_PERSONALITY_QS, roomFor, shipFit, varyFits, genieProfile, parseTrip, ROOM_CHOICES, PRIORITY_CHOICES, BUDGET_CHOICES, OCCASION_CHOICES, VIRTUES } from "./genie-interview";
import { saysYouSaid } from "./no-you-said";
// @ts-expect-error a plain script beside the server, with no types
import { buildSpanish, readStrings } from "../../scripts/genie-es/build.mjs";

const src = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
/** English a Spanish sentence never holds. "a" and "no" are words in both, so they are not here. */
const ENGLISH = /\b(the|her|she|with|and|your|you|than|this|that|from|aboard|room|rooms|ship|price|sailing|deck|cabin|nights|guest|guests|pick)\b/i;

test("the Spanish page on disk is the one the English page and strings.txt make", () => {
  const made = buildSpanish(src("public/vacation-genie.html"), src("scripts/genie-es/strings.txt")) as string;
  assert.ok(made === src("public/es/vacation-genie.html"), "run: node scripts/genie-es/build.mjs (in server/)");
});

test("every line of the English page a visitor reads was given Spanish words", () => {
  // What the two pages still share, line for line, holds no English sentence.
  const strip = (h: string) => h.slice(h.indexOf("</style>")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "");
  const es = strip(src("public/es/vacation-genie.html"));
  const seen: string[] = [];
  for (const m of es.matchAll(/>([^<>`${}=;()&]{3,})</g)) seen.push(m[1]!);
  for (const m of es.matchAll(/(?:aria-label|title|placeholder|alt)="([^"$]{3,})"/g)) seen.push(m[1]!);
  for (const m of es.matchAll(/this\.(?:err|busy)\("([^"]+)"/g)) seen.push(m[1]!);
  const left = seen.filter((s) => ENGLISH.test(s) && !/Cornerstone|Stay Afloat|Cruise Smarter/.test(s));
  assert.deepEqual(left, []);
});

test("each question on the Spanish page keeps its key and the number of its answers (an answer is sent by its place)", () => {
  const pool = src("public/es/vacation-genie.html").match(/const GENIE_PERSONALITY_QS = \[([\s\S]*?)\n\];/)![1]!;
  const qs = new Function(`return [${pool}]`)() as { key: string; q: string; opts: string[][] }[];
  assert.deepEqual(qs.map((q) => [q.key, q.opts.length]), GENIE_PERSONALITY_QS.map((q) => [q.key, q.options.length]));
  for (const q of qs) for (const line of [q.q, ...q.opts.map((o) => o[0]!)]) assert.doesNotMatch(line, ENGLISH, line);
  const values = (page: string, name: string) => [...src(page).match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\n\\];`))![1]!.matchAll(/,"([a-z_]+)"\]/g)].map((m) => m[1]);
  for (const name of ["TRIP_QS", "ROOM_QS"]) assert.deepEqual(values("public/es/vacation-genie.html", name), values("public/vacation-genie.html", name), `${name}: an answer would reach the server under another value`);
});

test("every refusal the Genie's routes and the trip reader can send has a Spanish line", () => {
  const route = src("src/routes/genie.ts");
  const lines = [...route.matchAll(/refused\(req, res, \d+, "([^"]+)"\)/g)].map((m) => m[1]!);
  assert.ok(lines.length > 15, `only ${lines.length} refusals read from the routes`);
  for (const m of route.matchAll(/return \{ error: "([^"]+)" \}/g)) lines.push(m[1]!);
  const interview = src("src/lib/genie-interview.ts");
  const trip = [...interview.slice(interview.indexOf("export function parseTrip")).matchAll(/error: "([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(trip.length > 8, `only ${trip.length} errors read from the trip reader`);
  for (const l of [...lines, ...trip]) assert.ok(hasSpanish(l), `no Spanish for: ${l}`);
  // The only answers to a visitor that skip the Spanish are Mark's own (behind his token, "success: false").
  const visitors = route.slice(0, route.indexOf("// ── How far visitors get"));
  assert.equal((visitors.match(/\.json\(\{ error:/g) ?? []).length, 1, "a visitor's refusal is sent without refused()");
});

test("every reason a ship card can give has a Spanish line, both wordings of it", () => {
  const good = { adults: 2, childAges: [] as number[], rooms: 1, earliest: "2027-02-01", latest: "2027-03-15", nightsMin: 6, nightsMax: 8, destination: "w_caribbean",
    room: "unsure", priority: "quiet", budget: "middle", seasick: false, firstCruise: false, occasion: "none", mobility: false, notes: "" };
  const seen = new Set<string>();
  const levels = [0, 0.5, 1, 1.5, 2];
  for (let shift = 0; shift < 40; shift++) for (const kids of [[], [7]]) for (const budget of BUDGET_CHOICES.map((b) => b.value)) {
    const parsed = parseTrip({ ...good, childAges: kids, budget }, "2026-11-24");
    assert.ok(!("error" in parsed));
    const profile = genieProfile(GENIE_PERSONALITY_QS.map((q, i) => (i * (shift % 5) + shift) % q.options.length), kids.length > 0)!;
    for (const level of levels) for (const v of [null, ...VIRTUES]) {
      const ship = Object.fromEntries(VIRTUES.map((k, i) => [k, k === v ? level : level === 1 ? profile.target[k] : levels[(i + shift) % 5]!]));
      const fit = shipFit(profile, parsed.trip, ship);
      for (const { fit: f } of varyFits([{ fit }, { fit: shipFit(profile, parsed.trip, ship) }])) { f.fits.forEach((l) => seen.add(l)); if (f.miss) seen.add(f.miss); }
    }
  }
  assert.ok(seen.size > 25, `only ${seen.size} reasons came up`);
  for (const l of seen) assert.ok(hasSpanish(l), `no Spanish for: ${l}`);
});

test("the Spanish lines keep the copy rules: no English, no 'you said', no two alike", () => {
  const all = spanishLines();
  assert.equal(new Set(all).size, all.length, "two English lines share one Spanish line");
  for (const l of all) {
    assert.doesNotMatch(l.replace(/mark@stillafloatcruising\.com/g, ""), ENGLISH, l);
    assert.ok(!saysYouSaid(l), `tells the traveler what they said: ${l}`);
    assert.doesNotMatch(l, /^Tú\b/, `opens with "Tú": ${l}`);
  }
  for (const { es } of readStrings(src("scripts/genie-es/strings.txt")) as { es: string }[]) assert.ok(!saysYouSaid(es), `tells the traveler what they said: ${es.slice(0, 120)}`);
});

test("the room and why, in Spanish, for every way the room can be decided", () => {
  const base = { adults: 2, childAges: [], rooms: 1, earliest: "2027-02-01", latest: "2027-03-15", nightsMin: 6, nightsMax: 8, destination: "surprise", firstCruise: false, mobility: false, notes: "" };
  for (const room of ROOM_CHOICES.map((c) => c.value)) for (const priority of PRIORITY_CHOICES.map((c) => c.value)) for (const budget of BUDGET_CHOICES.map((c) => c.value))
    for (const occasion of OCCASION_CHOICES.map((c) => c.value)) for (const seasick of [true, false]) for (const adults of [2, 4]) for (const pick of [0, 1, 2, 3]) {
      const parsed = parseTrip({ ...base, adults, room, priority, budget, occasion, seasick }, "2026-11-24");
      assert.ok(!("error" in parsed), "error" in parsed ? parsed.error : "");
      const v = roomFor(parsed.trip, GENIE_PERSONALITY_QS.map(() => pick));
      assert.ok(v.toThemEs.length > 20 && !ENGLISH.test(v.toThemEs) && !saysYouSaid(v.toThemEs), v.toThemEs);
    }
});

test("English passes through untouched, and a fare with no figure is worded in the page's language", () => {
  assert.equal(genieLine("Pick a ship first.", "en"), "Pick a ship first.");
  assert.equal(genieLine("Pick a ship first.", "es"), "Primero elige un barco.");
  const fit = { fits: ["A calm ship. Her idea of a wild night is a second dessert."], miss: null };
  assert.equal(fitIn(fit, "en"), fit);
  assert.match(fitIn(fit, "es").fits[0]!, /segundo postre/);
  const fares = [{ said: "Sold Out." }, { said: "This price is currently unavailable." }, { said: null }];
  assert.deepEqual(faresIn(fares, "es").map((f) => f.said), ["Agotado.", "Este precio no está disponible por ahora.", null]);
  assert.deepEqual(faresIn(fares, "en"), fares);
  assert.deepEqual(sailingIn({ start: "2027-05-01", wantedSaid: "Sold Out.", fares }, "es").wantedSaid, "Agotado.");
  assert.equal(fares[0]!.said, "Sold Out.", "the saved fare was changed: Mark's file reads it in English");
});

test("the ship picker's Spanish speaks of the ship on the Genie", () => {
  // The words as routes/cabins.ts writes them: when they change there, this says so.
  const cabins = src("src/routes/cabins.ts");
  for (const w of ["Las elegí", "La elegí", "no la tenías en el radar", "reseña la pone"]) assert.ok(cabins.includes(w), `cabins.ts no longer says "${w}"`);
  assert.equal(ofTheShip("Las elegí para encajar con lo que es importante para ti.", "es"), "Los elegí para encajar con lo que es importante para ti.");
  assert.equal(ofTheShip("La elegí porque navega hacia donde tú vas.", "es"), "Lo elegí porque navega hacia donde tú vas.");
  assert.equal(ofTheShip("I picked them to fit.", "en"), "I picked them to fit.");
});

test("a port's name is translated whole or left alone, never half of it", () => {
  const page = src("public/es/vacation-genie.html");
  const from = page.indexOf("const PLACE_ES"), to = page.indexOf("\n", page.indexOf("function portName"));
  const portName = new Function(`${page.slice(from, to)};return portName`)() as (p: string) => string;
  // Names as the schedule has them (read 2026-12-27).
  for (const [en, es] of [
    ["Belize City, Belize", "Ciudad de Belice, Belice"], ["Busan, South Korea", "Busan, Corea del Sur"], ["Belfast, Northern Ireland", "Belfast, Irlanda del Norte"],
    ["Fort-de-France, Martinique", "Fort-de-France, Martinica"], ["Victoria BC, Vancouver Island Canada", "Victoria BC, isla de Vancouver, Canadá"],
    ["Honolulu, Oahu Island Hawaii", "Honolulu, Oahu, Hawái"], ["Corfu Island, Kerkyra, Greece", "Corfú, Kerkyra, Grecia"], ["Hilo, Hawaii Island", "Hilo, isla de Hawái"],
    ["Mystery Island, Aneityum, Vanuatu", "Mystery Island, Aneityum, Vanuatu"], ["Grand Cayman", "Gran Caimán"], ["Miami, Florida", "Miami, Florida"],
  ]) assert.equal(portName(en!), es);
});

test("the email after the Genie, in both languages", () => {
  const facts = { firstName: "Ana <b>", shipName: "Carnival Celebration", sailingStart: "2027-05-01", callStart: "2027-01-04T18:00:00.000Z", phone: "919-555-0100" };
  const es = genieClientEmail({ ...facts, lang: "es" }), en = genieClientEmail({ ...facts, lang: "en" });
  assert.equal(spanishDay("2027-05-01"), "sábado, 1 de mayo de 2027");
  assert.match(es.html, /junto con el Carnival Celebration, que zarpa el sábado, 1 de mayo de 2027/);
  assert.match(es.html, /lunes, 4 de enero a la 1:00/);
  assert.match(es.html, /hora del Este\. Te llamo al 919-555-0100/);
  assert.ok(!es.html.includes("<b>") && es.html.includes("Ana &lt;b&gt;"), "the name is written into the email as HTML");
  assert.doesNotMatch(es.html.replace(/<[^>]*>/g, " ") + es.subject, ENGLISH);
  assert.ok(!saysYouSaid(es.html));
  assert.match(en.html, /I have us down for a phone call on Monday, January 4 at 1:00\sPM Eastern/);
  // Nothing picked, no phone, no call: no loose ends in either.
  for (const lang of ["es", "en"] as const) assert.doesNotMatch(genieClientEmail({ lang, firstName: "Ana", shipName: null, sailingStart: null, callStart: null, phone: null }).html, /null|undefined|,\s*\./);
});
