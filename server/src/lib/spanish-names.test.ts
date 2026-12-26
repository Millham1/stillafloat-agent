import test from "node:test";
import assert from "node:assert/strict";
import { namesLostInSpanish, headlineRequest, headlineFromReply, plainText, KEEP_NAMES_RULE, HEADLINE_SYSTEM } from "./spanish-names";

test("the three live headlines that went wrong on 2026-12-26 are caught, and their corrections pass", () => {
  assert.deepEqual(
    namesLostInSpanish("Princess Premier Is a Toll Booth With a Drink Menu, So Price Your Own Days First",
      "La Princesa Premier es una Caseta de Peaje con Menú de Bebidas, así que Fija el Precio de Tus Días Primero"),
    ["Princess Premier", "Princess"]);
  assert.deepEqual(
    namesLostInSpanish("Princess Calls It \"Consistency.\" Call It What It Is: More of Your Money, Longer.",
      "La Princesa Lo Llama \"Consistencia\". Llámalo Por Lo Que Es: Más de Tu Dinero, Por Más Tiempo."),
    ["Princess"]);
  assert.deepEqual(
    namesLostInSpanish("Princess Premier Is a Toll Booth With a Drink Menu, So Price Your Own Days First",
      "Princess Premier es una Caseta de Peaje con Menú de Bebidas, así que Fija el Precio de Tus Días Primero"),
    []);
});

test("a name is a name only as written: an ordinary word and a longer word do not count", () => {
  assert.deepEqual(namesLostInSpanish("The deck had a carnival mood all week", "La cubierta tuvo un ambiente de carnaval toda la semana"), []);
  assert.deepEqual(namesLostInSpanish("Carnival Moves the Muster Drill", "Carnaval mueve el simulacro"), ["Carnival"]);
  assert.deepEqual(namesLostInSpanish("Norwegian Aqua Adds The Haven Deck", "El Norwegian Aqua suma una cubierta para The Haven"), []);
  assert.deepEqual(namesLostInSpanish("A headline with no cruise line in it", "Un titular sin naviera"), []);
});

test("a headline travels with the opening of its article, and never with markup", () => {
  const req = headlineRequest("Book a Cruise Far Out and Keep a Spare Plan in Your Pocket",
    "<p>Booking a cruise that <b>far ahead</b> is an act of faith.</p>");
  assert.match(req, /^HEADLINE: Book a Cruise Far Out and Keep a Spare Plan in Your Pocket\n\nARTICLE \(context only, do not translate\): Booking a cruise that far ahead is an act of faith\.$/);
  assert.ok(!/</.test(req));
  assert.match(headlineRequest("Princess Premier", "", ["Princess Premier"]), /must appear in the Spanish headline exactly as written here: Princess Premier\./);
  assert.equal(plainText("<p>" + "word ".repeat(1000) + "</p>").length <= 1500, true);
});

test("the reply is reduced to the headline itself", () => {
  assert.equal(headlineFromReply("TITULAR: \"Reserva con mucha anticipación\"\n\nARTICLE: …"), "Reserva con mucha anticipación");
  assert.equal(headlineFromReply("\n  Princess lo llama «consistencia»  \n"), "Princess lo llama «consistencia»");
  assert.equal(headlineFromReply(""), "");
});

test("the rule the model is given names the cases that failed", () => {
  for (const s of ["Princess Premier", "La Princesa", "far out", "con mucha anticipación"]) assert.ok(KEEP_NAMES_RULE.includes(s), s);
  assert.ok(HEADLINE_SYSTEM.includes(KEEP_NAMES_RULE));
});

// ── The rule is in every prompt that writes Spanish (Mark, 2026-12-26: "add a change to the other pages") ──
// The commentary translator was not the only one without it. A file whose prompt asks for Spanish must carry
// the rule (some build the prompt and leave the model call to another file); a new Spanish writer added
// without it fails here, by name.
import fs from "node:fs";
import path from "node:path";
import { KEEP_NAMES_RULE_ES } from "./spanish-names";

function serverSrc(): string {
  let d = process.cwd();
  for (let i = 0; i < 6; i++) {
    for (const c of [path.join(d, "server", "src"), path.join(d, "src")]) if (fs.existsSync(path.join(c, "lib", "spanish-names.ts"))) return c;
    d = path.dirname(d);
  }
  throw new Error(`server/src not found above ${process.cwd()}`);
}
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path.join(dir, e.name)] : []);
const ASKS_FOR_SPANISH = /Latin American Spanish|español (neutro )?latinoamericano|Español latinoamericano|Escribe en español/;

test("every file whose prompt asks for Spanish carries the names rule", () => {
  const src = serverSrc();
  const writers = walk(src).filter((f) => ASKS_FOR_SPANISH.test(fs.readFileSync(f, "utf8")));
  assert.ok(writers.length >= 9, `expected the known Spanish writers, found ${writers.length}`);
  const without = writers.filter((f) => !/KEEP_NAMES_RULE/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(src, f));
  assert.deepEqual(without, [], `these files ask a model for Spanish without the names rule (lib/spanish-names.ts): ${without.join(", ")}`);
});

test("the offline cabin-advice translator, a script outside the server, carries the rule's words", () => {
  const script = path.join(path.dirname(serverSrc()), "..", "cabin-advisor", "translate-advice.mjs");
  const s = fs.readFileSync(script, "utf8");
  for (const must of ["never translated", "La Princesa", "spanish-names.ts"]) assert.ok(s.includes(must), `translate-advice.mjs lacks "${must}"`);
});

test("the Spanish wording of the rule names the same failed cases", () => {
  for (const s of ["Princess Premier", "La Princesa", "far out", "con mucha anticipación", "Half Moon Cay"]) assert.ok(KEEP_NAMES_RULE_ES.includes(s), s);
});
