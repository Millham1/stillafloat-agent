// genie-interview.test.ts — the Vacation Genie's interview rules, and the page-vs-server drift guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GENIE_PERSONALITY_QS, VIRTUES, ROOM_CHOICES, PRIORITY_CHOICES, BUDGET_CHOICES, DESTINATION_CHOICES, OCCASION_CHOICES,
  parseTrip, partyOf, guestsPerRoom, genieProfile, profileAxes, profileInWords, answersInWords, type Virtue,
  roomFor, INTERIOR_TREE, type TripFacts, shipFit, varyFits,
} from "./genie-interview";

const TODAY = "2026-11-24";
const good = {
  adults: 2, childAges: [], rooms: 1, earliest: "2027-02-01", latest: "2027-03-15", nightsMin: 6, nightsMax: 8,
  destination: "w_caribbean", room: "crash", priority: "quiet", budget: "middle", seasick: false, firstCruise: true,
  occasion: "anniversary", mobility: false, notes: "  We want Cozumel.  ",
};

/** How someone at one end of a virtue answers: the option that sits furthest that way. An option that says nothing about it counts as the middle. */
const lean = (v: Virtue, high: boolean) => GENIE_PERSONALITY_QS.map((q) => {
  let best = 0, bestScore = -Infinity;
  q.options.forEach((o, i) => { const r = o.reads[v] ?? 1; const sc = high ? r : -r; if (sc > bestScore) { best = i; bestScore = sc; } });
  return best;
});

test("each question is asked once, has a scene name, and is a scene aboard, not a self-description", () => {
  const keys = GENIE_PERSONALITY_QS.map((q) => q.key);
  assert.equal(new Set(keys).size, keys.length, "a question is asked twice");
  for (const q of GENIE_PERSONALITY_QS) {
    assert.ok(q.title.length > 3 && q.ask.length > 10, `"${q.key}" has no words`);
    assert.ok(q.options.length >= 3, `"${q.key}" is not a real choice`);
    assert.doesNotMatch(q.ask, /what kind of|which of these are you|describe yourself|are you a/i, `"${q.key}" asks them to label themselves`);
  }
});

test("every answer reads onto a ship virtue, inside the matrix's 0-to-2 space", () => {
  for (const q of GENIE_PERSONALITY_QS) for (const o of q.options) {
    const ks = Object.keys(o.reads);
    assert.ok(ks.length > 0, `"${o.label}" tells the matcher nothing`);
    for (const k of ks) {
      assert.ok((VIRTUES as readonly string[]).includes(k), `"${q.key}" reads "${k}", which is not a ship virtue`);
      const v = o.reads[k as Virtue]!;
      assert.ok(v >= 0 && v <= 2, `"${o.label}" reads ${k} at ${v}`);
    }
  }
});

test("every virtue the answers decide comes up in at least three questions, with both ends reachable", () => {
  for (const v of VIRTUES) {
    if (v === "family") continue;   // the head count decides it; one question tempers it
    const qs = GENIE_PERSONALITY_QS.filter((q) => q.options.some((o) => o.reads[v] !== undefined));
    assert.ok(qs.length >= 3, `${v} only comes up in ${qs.length} questions`);
    const hi = genieProfile(lean(v, true), false)!, lo = genieProfile(lean(v, false), false)!;
    assert.ok(hi.target[v] >= 1.5, `nobody can reach the high end of ${v} (${hi.target[v]})`);
    assert.ok(lo.target[v] <= 0.5, `nobody can reach the low end of ${v} (${lo.target[v]})`);
  }
});

test("answering the same way every time counts for more than going both ways", () => {
  const steady = genieProfile(lean("scale", true), false)!;
  const mixed = genieProfile(lean("scale", true).map((c, i) => (i % 2 ? c : lean("scale", false)[i]!)), false)!;
  assert.ok(steady.weight.scale > mixed.weight.scale, `steady ${steady.weight.scale} vs mixed ${mixed.weight.scale}`);
  assert.ok(steady.spread.scale < mixed.spread.scale);
});

test("children in the party ask for a ship built for them; without children the answer never does", () => {
  const any = GENIE_PERSONALITY_QS.map(() => 0);
  assert.equal(genieProfile(any, true)!.target.family, 2);
  const i = GENIE_PERSONALITY_QS.findIndex((q) => q.key === "cannonball");
  const noKidsPlease = [...any]; noKidsPlease[i] = GENIE_PERSONALITY_QS[i]!.options.findIndex((o) => o.reads.family === 0);
  const p = genieProfile(noKidsPlease, false)!;
  assert.equal(p.target.family, 0);
  assert.ok(p.weight.family > genieProfile(any, false)!.weight.family, "asking for no children did not count for more");
  assert.ok(genieProfile(any, false)!.target.family <= 1);
});

test("the questions can tell the cruise lines apart: every line we carry is somebody's best match", () => {
  const matrix = JSON.parse(readFileSync(join(process.cwd(), "..", "cabin-advisor", "matrix.json"), "utf8")) as { lines: Record<string, Record<string, number>> };
  const lines = Object.entries(matrix.lines);
  const bestFor = (choices: number[]) => {
    const p = genieProfile(choices, false)!;
    return lines.map(([name, v]) => [name, VIRTUES.reduce((sum, k) => sum - Math.abs((v[k] ?? 1) - p.target[k]) * p.weight[k], 0)] as const)
      .sort((a, b) => b[1] - a[1])[0]![0];
  };
  // The answer set that sits closest to each line's own virtues, question by question.
  const winners = new Set<string>();
  for (const [name, v] of lines) {
    const choices = GENIE_PERSONALITY_QS.map((q) => {
      let best = 0, bestGap = Infinity;
      q.options.forEach((o, i) => {
        const ks = Object.keys(o.reads) as Virtue[];
        const gap = ks.reduce((s2, k) => s2 + Math.abs((v[k] ?? 1) - o.reads[k]!), 0) / ks.length;
        if (gap < bestGap) { best = i; bestGap = gap; }
      });
      return best;
    });
    assert.equal(bestFor(choices), name, `someone who answers like ${name} is not sent to ${name}`);
    winners.add(name);
  }
  assert.equal(winners.size, lines.length);
});

test("the labels the reason line is worded from follow the profile", () => {
  assert.equal(profileAxes(genieProfile(lean("energy", true), false)!).energy, "party");
  assert.equal(profileAxes(genieProfile(lean("energy", false), false)!).energy, "quiet");
  assert.equal(profileAxes(genieProfile(lean("scale", false), false)!).crowds, "avoids");
  assert.equal(profileAxes(genieProfile(lean("price", true), false)!).splurge, "cabin");
  assert.equal(profileAxes(genieProfile(lean("price", false), false)!).splurge, "value");
  assert.equal(profileAxes(genieProfile(lean("structure", false), false)!).structure, "planner");
});

test("Mark's read of the answers is sentences, with no scores in it", () => {
  const w = profileInWords(genieProfile(lean("energy", true), false)!);
  assert.equal(w.length, VIRTUES.length);
  assert.equal(w[0]![0], "Energy");
  assert.match(w[0]![1], /turned up/);
  for (const [, line] of w) assert.doesNotMatch(line, /\d\.\d/, `a score leaked into "${line}"`);
});

test("a good trip parses, with the note trimmed", () => {
  const r = parseTrip(good, TODAY);
  assert.ok("trip" in r);
  if ("trip" in r) { assert.equal(r.trip.room, "balcony"); assert.equal(r.trip.roomScene, "crash"); assert.equal(r.trip.notes, "We want Cozumel."); assert.equal(r.trip.firstCruise, true); }
});

test("the room is asked as the Room Concierge's scene, never as a room type, and no scene is an interior room outright", () => {
  for (const c of ROOM_CHOICES) assert.ok(!/interior|ocean view|balcony|suite/i.test(c.label), `"${c.label}" names a room type`);
  assert.ok(!ROOM_CHOICES.some((c) => (c.value as string) === "inside"), "an interior room is decided by the tree, never by one answer");
  assert.deepEqual(ROOM_CHOICES.map((c) => c.value), ["crash", "oceanview", "balcony", "suite", "unsure"]);
});

// ── the interior-room logic tree (Mark, 2026-11-27) ─────────────────────────────────────────────────────

/** The 17 answers with the named ones set by their wording; every other question takes its first answer unless that is a tree answer. */
function answersWith(picks: Record<string, string>): number[] {
  const tree = new Set([...INTERIOR_TREE.dealAnswers, ...INTERIOR_TREE.outAllDayAnswers].map(([k, l]) => `${k}|${l}`));
  return GENIE_PERSONALITY_QS.map((q) => {
    if (picks[q.key]) { const i = q.options.findIndex((o) => o.label === picks[q.key]); assert.ok(i >= 0, `no answer "${picks[q.key]}" on ${q.key}`); return i; }
    const neutral = q.options.findIndex((o) => !tree.has(`${q.key}|${o.label}`));
    return neutral;
  });
}
const DEAL2 = { threeHundred: "Nothing yet. First I find out what's already included", oneSentence: "How not to overpay" };
const BUSY2 = { seaDay: "Done six of them, and I'm annoyed about the seventh", lastNight: "There was something on this ship I never tried" };
const tripWith = (o: Record<string, unknown>) => {
  const r = parseTrip({ ...good, room: "crash", budget: "lean", priority: "quiet", occasion: "none", seasick: false, ...o }, TODAY);
  assert.ok("trip" in r, JSON.stringify(r)); return (r as { trip: TripFacts }).trip;
};

test("every answer the tree reads still exists, word for word", () => {
  for (const [key, label] of [...INTERIOR_TREE.dealAnswers, ...INTERIOR_TREE.outAllDayAnswers]) {
    const q = GENIE_PERSONALITY_QS.find((x) => x.key === key);
    assert.ok(q?.options.some((o) => o.label === label), `"${label}" is gone from ${key}`);
  }
  assert.equal(INTERIOR_TREE.dealAnswers.length, 4); assert.equal(INTERIOR_TREE.outAllDayAnswers.length, 6);
});

test("they named the room: ocean view, balcony and suite are taken at their word, whatever else they said", () => {
  for (const scene of ["oceanview", "balcony", "suite"] as const) {
    const v = roomFor(tripWith({ room: scene }), answersWith({ ...DEAL2, ...BUSY2 }));
    assert.equal(v.room, scene); assert.equal(v.interiorCandidate, false); assert.equal(v.tests.length, 0);
  }
});

test("crash and recharge is NOT an interior room by itself: without the deal answers it is a balcony", () => {
  const v = roomFor(tripWith({ room: "crash" }), answersWith({}));
  assert.equal(v.room, "balcony"); assert.equal(v.interiorCandidate, false);
  assert.match(v.why, /they hunt the deal/);
  assert.equal(v.tests.find((t) => t.name === "They are never in the room")!.passed, true, "crash and recharge passes that test by their own word");
});

test("crash and recharge + tight budget + two deal answers + no rule-out = interior candidate", () => {
  const v = roomFor(tripWith({ room: "crash" }), answersWith(DEAL2));
  assert.equal(v.room, "inside"); assert.equal(v.interiorCandidate, true);
  assert.ok(v.tests.every((t) => t.passed)); assert.match(v.why, /^Interior candidate/);
});

test("no idea, pick for me: a balcony by default, an interior only when all four tests pass", () => {
  assert.equal(roomFor(tripWith({ room: "unsure" }), answersWith({})).room, "balcony");
  assert.equal(roomFor(tripWith({ room: "unsure" }), answersWith(DEAL2)).room, "balcony", "deal-hunting alone: still in the room");
  assert.equal(roomFor(tripWith({ room: "unsure" }), answersWith(BUSY2)).room, "balcony", "out all day alone: no deal-hunting");
  assert.equal(roomFor(tripWith({ room: "unsure" }), answersWith({ ...DEAL2, seaDay: BUSY2.seaDay })).room, "balcony", "one out-all-day answer is not two");
  const v = roomFor(tripWith({ room: "unsure" }), answersWith({ ...DEAL2, ...BUSY2 }));
  assert.equal(v.room, "inside"); assert.equal(v.interiorCandidate, true);
});

test("each test, failed alone, keeps the balcony and is named in the reason", () => {
  const all = answersWith({ ...DEAL2, ...BUSY2 });
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ budget: "middle" }, /the budget is tight/],
    [{ priority: "ocean" }, /nothing rules an interior out/],
    [{ priority: "space" }, /nothing rules an interior out/],
    [{ seasick: true }, /nothing rules an interior out/],
    [{ occasion: "anniversary" }, /nothing rules an interior out/],
    [{ adults: 3 }, /nothing rules an interior out/],
  ];
  for (const [change, why] of cases) {
    for (const scene of ["crash", "unsure"]) {
      const v = roomFor(tripWith({ room: scene, ...change }), all);
      assert.equal(v.room, "balcony", `${scene} + ${JSON.stringify(change)}`); assert.match(v.why, why);
    }
  }
  const one = roomFor(tripWith({ room: "crash" }), answersWith({ threeHundred: DEAL2.threeHundred }));
  assert.equal(one.room, "balcony", "one deal answer is not two");
});

test("a file from the old page, which sent a room type, keeps the type it sent", () => {
  const r = parseTrip({ ...good, room: "inside" }, TODAY);
  assert.ok("trip" in r);
  if ("trip" in r) { assert.equal(r.trip.roomScene, null); assert.equal(roomFor(r.trip, answersWith({})).room, "inside"); }
});

test("each thing wrong with a trip comes back as one sentence saying what to fix", () => {
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ adults: 0 }, /how many adults/],
    [{ childAges: [18] }, /age from 0 to 17/],
    [{ rooms: 3 }, /more rooms than there are travelers/],
    [{ adults: 3, childAges: [4, 6, 9], rooms: 1 }, /more than five people to a room/],
    [{ adults: 1, childAges: [15], rooms: 2 }, /at least one adult/],
    [{ earliest: "2026-11-01" }, /already passed/],
    [{ latest: "2027-01-01" }, /before the first/],
    [{ nightsMin: 9, nightsMax: 7 }, /how long a trip/],
    [{ destination: "mars" }, /where you want to go/],
    [{ room: "yacht" }, /picture using your room/],
    [{ priority: "" }, /matters most/],
    [{ budget: null }, /budget/],
  ];
  for (const [change, want] of bad) {
    const r = parseTrip({ ...good, ...change }, TODAY);
    assert.ok("error" in r, `accepted ${JSON.stringify(change)}`);
    if ("error" in r) assert.match(r.error, want);
  }
});

test("the party word and the guests per room follow the head count", () => {
  assert.equal(partyOf({ adults: 2, childAges: [], rooms: 1 }), "couple");
  assert.equal(partyOf({ adults: 1, childAges: [], rooms: 1 }), "solo");
  assert.equal(partyOf({ adults: 2, childAges: [5], rooms: 1 }), "family");
  assert.equal(partyOf({ adults: 4, childAges: [], rooms: 2 }), "group");
  assert.equal(partyOf({ adults: 2, childAges: [], rooms: 2 }), "group");
  assert.equal(guestsPerRoom({ adults: 2, childAges: [5, 7], rooms: 1 }), 4);
  assert.equal(guestsPerRoom({ adults: 4, childAges: [], rooms: 2 }), 2);
  assert.equal(guestsPerRoom({ adults: 3, childAges: [], rooms: 2 }), 2);
});

test("a short or out-of-range answer list is refused, not guessed", () => {
  assert.equal(genieProfile([0, 0, 0], false), null);
  assert.equal(genieProfile(GENIE_PERSONALITY_QS.map(() => 9), false), null);
});

test("answers come back in the visitor's own words", () => {
  const w = answersInWords(GENIE_PERSONALITY_QS.map(() => 0));
  assert.equal(w.length, GENIE_PERSONALITY_QS.length);
  assert.equal(w[0]!.answer, GENIE_PERSONALITY_QS[0]!.options[0]!.label);
});

test("vacation-genie.html asks exactly the questions the server scores", () => {
  const html = readFileSync(join(process.cwd(), "public", "vacation-genie.html"), "utf8");
  const pool = (name: string) => {
    const m = html.match(new RegExp(`const ${name}\\s*=\\s*\\[([\\s\\S]*?)\\n\\];`));
    assert.ok(m, `${name} not found in vacation-genie.html`);
    return m![1]!;
  };
  const src = pool("GENIE_PERSONALITY_QS");
  const pageKeys = [...src.matchAll(/key:"([A-Za-z0-9]+)"/g)].map((m) => m[1]);
  assert.deepEqual(pageKeys, GENIE_PERSONALITY_QS.map((q) => q.key), "the page asks different questions, or in a different order");
  for (const q of GENIE_PERSONALITY_QS) {
    const block = src.match(new RegExp(`key:"${q.key}"[\\s\\S]*?opts:\\[([\\s\\S]*?)\\]\\s*\\}`))?.[1] ?? "";
    const labels = [...block.matchAll(/\["([^"]+)"\]/g)].map((m) => m[1]);
    assert.deepEqual(labels, q.options.map((o) => o.label), `answers drifted for "${q.key}"`);
    const asked = src.match(new RegExp(`key:"${q.key}", q:("(?:[^"\\\\]|\\\\.)*")`))?.[1];
    assert.equal(asked ? JSON.parse(asked) : null, q.ask, `the page words "${q.key}" differently`);
  }
  const trip = pool("TRIP_QS");
  const roomPool = pool("ROOM_QS");
  assert.ok(!/key:"(room|priority)"/.test(trip), "the room questions belong in the interview, not in the trip facts");
  assert.ok(!/What kind of room/i.test(html), "the page asks for a room type by name");
  for (const [key, list, from] of [["destination", DESTINATION_CHOICES, trip], ["room", ROOM_CHOICES, roomPool], ["priority", PRIORITY_CHOICES, roomPool], ["budget", BUDGET_CHOICES, trip]] as const) {
    const block = from.match(new RegExp(`key:"${key}"[\\s\\S]*?opts:\\[([\\s\\S]*?)\\]\\]\\s*\\}`))?.[1] ?? "";
    const pairs = [...block.matchAll(/\["([^"]+)","([^"]+)"/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(pairs, list.map((o) => [o.label, o.value]), `the page's "${key}" answers drifted`);
  }
  const occ = html.match(/const OCCASIONS\s*=\s*\[([\s\S]*?)\];/)?.[1] ?? "";
  const occPairs = [...occ.matchAll(/\["([^"]+)","([^"]+)"\]/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(occPairs, OCCASION_CHOICES.map((o) => [o.label, o.value]), "the page's occasions drifted");
});

/* ── Why a ship fits (Mark, 2026-12-02) ── */
function profileOf(target: Partial<Record<string, number>>, weight: Partial<Record<string, number>> = {}) {
  const base = Object.fromEntries(VIRTUES.map((v) => [v, 1]));
  const ones = Object.fromEntries(VIRTUES.map((v) => [v, 1]));
  return {
    target: { ...base, ...target }, weight: { ...ones, ...weight },
    answers: Object.fromEntries(VIRTUES.map((v) => [v, 3])), spread: Object.fromEntries(VIRTUES.map((v) => [v, 0])),
  } as unknown as Parameters<typeof shipFit>[0];
}
const COUPLE = { budget: "middle" as const, childAges: [] as number[] };

test("shipFit: a line for each virtue person and ship share, heaviest first, three at most", () => {
  const f = shipFit(profileOf({ energy: 1.8, dining: 1.7, scale: 1.6, activity: 1.6 }, { dining: 3, energy: 2, scale: 1.5, activity: 0.2 }),
    COUPLE, { energy: 1.9, dining: 1.6, scale: 1.8, activity: 1.5, structure: 1, warmth: 1, price: 1, family: 1 });
  assert.equal(f.fits.length, 3);
  assert.match(f.fits[0]!, /^Eating is what she does best/);
  assert.match(f.fits[1]!, /^She does not own an indoor voice/);
  assert.match(f.fits[2]!, /^She is one of the big ones/);
  assert.equal(f.miss, null);
});

test("shipFit: no line where person and ship disagree, and the furthest miss is named", () => {
  const f = shipFit(profileOf({ energy: 0.3, scale: 0.4 }, { energy: 2, scale: 1 }), COUPLE,
    { energy: 1.8, scale: 1.5, dining: 1, activity: 1, structure: 1, warmth: 1, price: 1, family: 1 });
  assert.ok(!f.fits.some((x) => /indoor voice|hear your own book|smaller ship/.test(x)));
  assert.equal(f.miss, "she runs louder than the brief; earplugs cover the late show");
});

test("shipFit: a virtue nobody was asked about earns no line", () => {
  const p = profileOf({ energy: 1.8 });
  (p.answers as Record<string, number>)["energy"] = 0;
  const f = shipFit(p, COUPLE, { energy: 1.9, dining: 0.2, activity: 0.2, structure: 0.2, scale: 0.2, warmth: 0.2 });
  assert.ok(!f.fits.some((x) => /indoor voice|conga line|ice machine/.test(x)));
});

test("shipFit: money and children come from what they said outright", () => {
  const lean = shipFit(profileOf({}), { budget: "lean", childAges: [] }, { price: 0.5 });
  assert.ok(lean.fits.includes("Her fares sit at the low end, which leaves money for the drinks that come with umbrellas in them."));
  const pricey = shipFit(profileOf({}), { budget: "lean", childAges: [] }, { price: 1.6 });
  assert.equal(pricey.miss, "her fares run higher than the number on the table");
  const kids = shipFit(profileOf({ family: 2 }), { budget: "middle", childAges: [6, 9] }, { family: 1.8 });
  assert.equal(kids.fits[0], "Built for kids, top to bottom. The grown-ups get to finish a sentence.");
  const adult = shipFit(profileOf({ family: 0 }, { family: 1.25 }), COUPLE, { family: 0.4 });
  assert.ok(adult.fits.includes("She leans adult. The pool is a cannonball-free zone."));
});

test("shipFit: the matrix row never reaches the visitor (the page shows words only)", () => {
  const html = readFileSync(join(import.meta.dirname, "../../public/vacation-genie.html"), "utf8");
  assert.ok(html.includes("Why she fits you"), "the ship card lost its reason");
  assert.ok(!/s\.virtues/.test(html), "the page must not read the matrix row");
});

test("roomFor: the reason said to the visitor names what they told us (Mark, 2026-12-02)", () => {
  assert.match(roomFor(tripWith({ room: "balcony" }), answersWith({})).toThem, /coffee outside/i);
  assert.match(roomFor(tripWith({ room: "oceanview" }), answersWith({})).toThem, /daylight and water/);
  assert.match(roomFor(tripWith({ room: "suite" }), answersWith({})).toThem, /part of the vacation/);
  const ocean = roomFor(tripWith({ room: "crash", priority: "ocean" }), answersWith({}));
  assert.equal(ocean.room, "balcony");
  assert.match(ocean.toThem, /^The room is mostly for crashing.*still put you in a balcony.*waking up to the ocean/);
  const left = roomFor(tripWith({ room: "unsure", seasick: true }), answersWith({}));
  assert.match(left.toThem, /^The room was left to me.*seasick/);
  for (const scene of ["crash", "unsure"]) {
    const v = roomFor(tripWith({ room: scene }), answersWith({ ...DEAL2, ...BUSY2 }));
    if (v.room === "inside") assert.match(v.toThem, /out of the room/);
  }
  const html = readFileSync(join(import.meta.dirname, "../../public/vacation-genie.html"), "utf8");
  assert.ok(html.includes("The room I'd put you in"), "the ship card lost the room line");
  assert.ok(!html.includes(">Interior from<"), "the sailing price must name the room it is for");
});

test("the Genie page's own script parses (a stray comma once shipped a page that could not run)", () => {
  const html = readFileSync(join(import.meta.dirname, "../../public/vacation-genie.html"), "utf8");
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*application\/(?:ld\+)?json)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  assert.ok(scripts.length > 0);
  for (const code of scripts) assert.doesNotThrow(() => new Function(code), "vacation-genie.html has a script that does not parse");
});

test("the dates screen offers a calendar and typed entry (Mark, 2026-12-02)", () => {
  const html = readFileSync(join(import.meta.dirname, "../../public/vacation-genie.html"), "utf8");
  for (const need of ['id="vgCal"', "calPick(", "calType(", "function readDate(", 'placeholder="mm/dd/yyyy"', 'class="vg-range"']) assert.ok(html.includes(need), `missing ${need}`);
  const fn = html.match(/function readDate\(text\)\{[\s\S]*?\n\}/)?.[0] ?? "";
  const months = html.match(/const MONTHS=\[[^\]]+\];/)?.[0] ?? "";
  const readDate = new Function(`${months}\n${fn}\nreturn readDate;`)() as (s: string) => string;
  assert.equal(readDate("5/1/2027"), "2027-05-01"); assert.equal(readDate("05-01-27"), "2027-05-01");
  assert.equal(readDate("2027-05-30"), "2027-05-30"); assert.equal(readDate("May 1, 2027"), "2027-05-01");
  assert.equal(readDate("2/30/2027"), "", "not a real day"); assert.equal(readDate("13/1/2027"), ""); assert.equal(readDate("soon"), "");
});

test("once the interview starts the banner goes and long answer lists go two-column (Mark, 2026-12-02)", () => {
  const html = readFileSync(join(import.meta.dirname, "../../public/vacation-genie.html"), "utf8");
  assert.ok(/body\.vg-engaged \.hero-title\{display:none\}/.test(html), "the banner must go once engaged");
  assert.ok(html.includes('classList.add("vg-engaged")') && html.includes('classList.remove("vg-engaged")'));
  assert.ok(html.includes('q.opts.length>5?" two":""'), "a list of more than five answers must use two columns");
});

test("ships shown together never repeat a sentence, and nobody is told what they said or want", () => {
  const big = "She is one of the big ones. Getting lost on the way to dinner counts as an excursion.";
  const loud = "she runs louder than the brief; earplugs cover the late show";
  const out = varyFits([{ ship: "A", fit: { fits: [big], miss: loud } }, { ship: "B", fit: { fits: [big], miss: loud } }]);
  assert.equal(out[0]!.fit.fits[0], big);
  assert.notEqual(out[1]!.fit.fits[0], big);
  assert.notEqual(out[1]!.fit.miss, loud);
  for (const s of out) for (const line of [...s.fit.fits, s.fit.miss ?? ""]) assert.doesNotMatch(line, /you (said|told|asked|want)/i);
});

test("add-ons sent with the finish step: known keys only, each once, and 'not sure' stands alone", async () => {
  const { cleanAddOns, ADD_ON_WORD } = await import("./genie-interview");
  assert.deepEqual(cleanAddOns(["wifi", "drinks", "wifi", "free-cruise", 7]), ["wifi", "drinks"]);
  assert.deepEqual(cleanAddOns(["dining", "unsure"]), ["unsure"]);
  assert.deepEqual(cleanAddOns(undefined), []);
  assert.deepEqual(cleanAddOns("wifi"), []);
  for (const k of ["wifi", "drinks", "dining", "unsure"]) assert.ok(ADD_ON_WORD[k]);
});
