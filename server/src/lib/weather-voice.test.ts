// weather-voice.test.ts — the forecast synopsis in Mark's voice: cached per place and
// language, banned words rewritten once then dropped, model failure = empty string.
import { test, beforeEach } from "node:test";
import * as assert from "node:assert/strict";
import { weatherSynopsis, hasBanned, repeatedWeekdays, undatedWeekday, _resetCache, TTL_MS, BANNED } from "./weather-voice";

const loc = { slug: "nassau", name: "Nassau", type: "destination" };
const rows = [{ day: "2026-09-10", high: 88, low: 78, weatherCode: 80 }, { day: "2026-09-11", high: 87, low: 77, weatherCode: 2 }];

beforeEach(() => _resetCache());

test("prompt carries Mark's voice rules and the forecast table, and the result is cached per place+lang", async () => {
  const calls: { system: string; user: string }[] = [];
  const gen = async (a: { system: string; user: string }) => { calls.push(a); return "Pack the light rain jacket and don't cancel anything."; };
  const a = await weatherSynopsis(loc, rows, "en", gen);
  const b = await weatherSynopsis(loc, rows, "en", gen);
  assert.equal(a, b);
  assert.equal(calls.length, 1, "second call must hit the cache");
  assert.match(calls[0]!.system, /AS Mark Millham/);
  assert.match(calls[0]!.system, /Do NOT recite the daily highs and lows/);
  assert.match(calls[0]!.system, /Never open with the month/);
  assert.match(calls[0]!.user, /Thu, Sep 10: high 88°F, low 78°F, light showers/);
  assert.doesNotMatch(calls[0]!.user, /Day 1/);
  assert.match(calls[0]!.user, /port of call/);
  await weatherSynopsis(loc, rows, "es", gen);
  assert.equal(calls.length, 2, "Spanish is its own cache entry");
  assert.match(calls[1]!.system, /COMO Mark Millham/);
});

test("cache expires after TTL", async () => {
  let t = 1_000_000; let n = 0;
  const gen = async () => { n++; return "Shorts and a hat; the showers pass by lunch."; };
  await weatherSynopsis(loc, rows, "en", gen, () => t);
  t += TTL_MS - 1; await weatherSynopsis(loc, rows, "en", gen, () => t);
  assert.equal(n, 1);
  t += 2; await weatherSynopsis(loc, rows, "en", gen, () => t);
  assert.equal(n, 2);
});

test("a banned word triggers one rewrite; a second offence drops the synopsis and caches nothing", async () => {
  let n = 0;
  const gen = async (a: { user: string }) => { n++; return n === 1 ? "Actually, bring a jacket." : "Bring a jacket; the evenings turn." + (a.user.includes("Rewrite") ? "" : "x"); };
  const out = await weatherSynopsis(loc, rows, "en", gen);
  assert.equal(out, "Bring a jacket; the evenings turn.");
  assert.equal(n, 2);
  _resetCache();
  let m = 0;
  const stubborn = async () => { m++; return "Navigating the showers is thrilling."; };
  assert.equal(await weatherSynopsis(loc, rows, "en", stubborn), "");
  assert.equal(m, 2);
  assert.equal(await weatherSynopsis(loc, rows, "en", stubborn), "");
  assert.equal(m, 4, "an empty result is never cached");
});

test("model failure degrades to an empty synopsis", async () => {
  const gen = async () => { throw new Error("boom"); };
  assert.equal(await weatherSynopsis(loc, rows, "en", gen), "");
});

test("hasBanned covers Mark's list", () => {
  assert.equal(hasBanned("Cruise smarter."), null);
  assert.equal(hasBanned("This is actually fine"), "actually");
  assert.ok(BANNED.includes("cheaper"));
});

test("cache:false (a note written from an earlier copy of the forecast) is not kept, and a normal call afterwards writes a fresh one", async () => {
  let n = 0;
  const gen = async () => { n++; return "Shorts and a hat; the showers pass by lunch."; };
  await weatherSynopsis(loc, rows, "en", gen, undefined, { cache: false });
  await weatherSynopsis(loc, rows, "en", gen, undefined, { cache: false });
  assert.equal(n, 2, "nothing was cached by the uncached calls");
  await weatherSynopsis(loc, rows, "en", gen);
  await weatherSynopsis(loc, rows, "en", gen);
  assert.equal(n, 3, "a normal call caches as before");
});

// ── a weekday that is in the ten-day table twice is always written with its date (site audit, 2026-12-26) ──
// Sat Dec 26 → Mon Jan 4: Saturday, Sunday and Monday are each in the table twice.
const tenDays = Array.from({ length: 10 }, (_, i) => {
  const d = new Date(Date.UTC(2026, 11, 26 + i));
  return { day: d.toISOString().slice(0, 10), high: 80, low: 70, weatherCode: i === 8 ? 63 : 1 };
});

test("the weekdays a ten-day table holds twice are the first three, in either language", () => {
  assert.deepEqual(repeatedWeekdays(tenDays, "en"), ["Saturday", "Sunday", "Monday"]);
  assert.deepEqual(repeatedWeekdays(tenDays, "es"), ["sábado", "domingo", "lunes"]);
  assert.deepEqual(repeatedWeekdays(tenDays.slice(0, 7), "en"), [], "a week has no weekday twice");
});

test("a repeated weekday with no date beside it is caught; with its date, or a weekday that is in the table once, it passes", () => {
  assert.equal(undatedWeekday("Sunday looks wet, so do the beach first.", tenDays, "en"), "Sunday");
  assert.equal(undatedWeekday("Sunday, January 3 looks wet, so do the beach first.", tenDays, "en"), null);
  assert.equal(undatedWeekday("Rain moves in Sunday the 3rd.", tenDays, "en"), null);
  assert.equal(undatedWeekday("The wet one is Sunday, January 3.", tenDays, "en"), null, "a date that ends the sentence is still a date");
  assert.equal(undatedWeekday("Sunday brings 2.5 inches of rain.", tenDays, "en"), "Sunday", "a decimal is not a date");
  assert.equal(undatedWeekday("Thursday is the pool day.", tenDays, "en"), null, "Thursday is in the table once");
  assert.equal(undatedWeekday("Sunday tops out near 80°, bring a hat.", tenDays, "en"), "Sunday", "a temperature is not a date");
  assert.equal(undatedWeekday("Sunday has a 30% chance of a shower.", tenDays, "en"), "Sunday", "a percentage is not a date");
  assert.equal(undatedWeekday("Sundays are quiet at this pier.", tenDays, "en"), null, "a plural is not one day");
  assert.equal(undatedWeekday("El domingo viene con lluvia.", tenDays, "es"), "domingo");
  assert.equal(undatedWeekday("El domingo 3 de enero viene con lluvia.", tenDays, "es"), null);
  assert.equal(undatedWeekday("Today and tomorrow are the dry ones.", tenDays, "en"), null);
});

test("the prompt names the weekdays that are in the table twice, and an undated one is rewritten once, then dropped", async () => {
  const calls: { system: string; user: string }[] = [];
  let n = 0;
  const gen = async (a: { system: string; user: string }) => {
    calls.push(a); n++;
    return n === 1 ? "Sunday looks wet, so do the beach first." : "Sunday, January 3 looks wet, so do the beach first.";
  };
  const out = await weatherSynopsis(loc, tenDays, "en", gen);
  assert.equal(out, "Sunday, January 3 looks wet, so do the beach first.");
  assert.equal(n, 2);
  assert.match(calls[0]!.system, /TWO OF THE SAME WEEKDAY/);
  assert.match(calls[0]!.user, /in this table twice \(name them only with their date\): Saturday, Sunday, Monday/);
  assert.match(calls[1]!.user, /Rewrite: your last draft named "Sunday" with no date/);
  _resetCache();
  let m = 0;
  const stubborn = async () => { m++; return "Monday is the wet one."; };
  assert.equal(await weatherSynopsis(loc, tenDays, "en", stubborn), "", "words that may not match the icons are not shown");
  assert.equal(m, 2);
  _resetCache();
  const es: { system: string; user: string }[] = [];
  await weatherSynopsis(loc, tenDays, "es", async (a) => { es.push(a); return "Lleva la chaqueta ligera."; });
  assert.match(es[0]!.system, /DOS VECES EL MISMO DÍA/);
  assert.match(es[0]!.user, /sábado, domingo, lunes/);
});
