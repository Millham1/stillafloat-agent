// newsletter-quick-hits.test.ts — replays 2026-12-17: one story in the week's window, and the model
// wrote two quick hits about it, both linking the same story page.
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { oneHitPerStory, linkHitsInOrder } from "./newsletter-quick-hits";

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

// The older fallback: the model wrote hits but none of them named a story, so they are linked in order.
test("fallback: two unlabelled hits and ONE story — the first gets the story's page, the second is dropped", () => {
  const hits = [{ text: "Celestyal's 2027 Wave offer is open" }, { text: "What the Celestyal offer includes" }];
  assert.deepEqual(linkHitsInOrder(hits, [CELESTYAL]), [{ text: "Celestyal's 2027 Wave offer is open", url: CELESTYAL }]);
});

test("fallback: as many hits as stories — each hit gets its story's page, in order", () => {
  const hits = [{ text: "Celestyal's 2027 Wave offer is open" }, { text: "Muster drills are changing" }];
  assert.deepEqual(linkHitsInOrder(hits, [CELESTYAL, MUSTER]), [
    { text: "Celestyal's 2027 Wave offer is open", url: CELESTYAL },
    { text: "Muster drills are changing", url: MUSTER },
  ]);
});

test("fallback: fewer hits than stories — every hit is linked, no hit is invented for the spare story", () => {
  assert.deepEqual(linkHitsInOrder([{ text: "Celestyal's 2027 Wave offer is open" }], [CELESTYAL, MUSTER]), [{ text: "Celestyal's 2027 Wave offer is open", url: CELESTYAL }]);
});

test("fallback: with no stories the hits come back untouched", () => {
  const hits = [{ text: "A note with no story" }];
  assert.deepEqual(linkHitsInOrder(hits, []), hits);
});

test("fallback: the hits handed in are not altered", () => {
  const hits = [{ text: "Celestyal's 2027 Wave offer is open" }, { text: "What the Celestyal offer includes" }];
  linkHitsInOrder(hits, [CELESTYAL]);
  assert.deepEqual(hits, [{ text: "Celestyal's 2027 Wave offer is open" }, { text: "What the Celestyal offer includes" }]);
});
