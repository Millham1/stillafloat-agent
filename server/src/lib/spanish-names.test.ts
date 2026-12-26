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
