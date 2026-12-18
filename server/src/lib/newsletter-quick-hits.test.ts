// newsletter-quick-hits.test.ts — replays 2026-12-17: one story in the week's window, and the model
// wrote two quick hits about it, both linking the same story page.
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { oneHitPerStory } from "./newsletter-quick-hits";

const CELESTYAL = "https://stillafloatcruising.com/news/celestyal-2027-wave-offer-1a2b3c.html";
const MUSTER = "https://stillafloatcruising.com/news/muster-drills-4d5e6f.html";

test("2026-12-17: two quick hits about one story become one — the first is kept", () => {
  const hits = [
    { text: "Celestyal's 2027 Wave offer is open", url: CELESTYAL },
    { text: "What the Celestyal offer includes", url: CELESTYAL },
  ];
  assert.deepEqual(oneHitPerStory(hits), [{ text: "Celestyal's 2027 Wave offer is open", url: CELESTYAL }]);
});

test("one hit per story is left exactly as written, in order", () => {
  const hits = [
    { text: "Celestyal's 2027 Wave offer is open", url: CELESTYAL },
    { text: "Muster drills are changing", url: MUSTER },
  ];
  assert.deepEqual(oneHitPerStory(hits), hits);
});

test("a repeat further down the list is dropped without disturbing the stories between", () => {
  const hits = [
    { text: "Celestyal's 2027 Wave offer is open", url: CELESTYAL },
    { text: "Muster drills are changing", url: MUSTER },
    { text: "What the Celestyal offer includes", url: CELESTYAL },
  ];
  assert.deepEqual(oneHitPerStory(hits).map((h) => h.text), ["Celestyal's 2027 Wave offer is open", "Muster drills are changing"]);
});

test("hits with no story link are never treated as repeats of each other", () => {
  const hits = [{ text: "A note with no story" }, { text: "Another note with no story" }, { text: "Celestyal's 2027 Wave offer is open", url: CELESTYAL }];
  assert.deepEqual(oneHitPerStory(hits), hits);
});

test("no hits in, no hits out", () => {
  assert.deepEqual(oneHitPerStory([]), []);
});
