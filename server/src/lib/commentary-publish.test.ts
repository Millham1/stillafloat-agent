import test from "node:test";
import assert from "node:assert/strict";
import { sameCommentary, publishedCopyOf } from "./commentary-publish";

const piece = { id: "a", title: "Book a Cruise Far Out and Keep a Spare Plan in Your Pocket", body_en: "<p>Somewhere, a traveler booked seven nights.</p>", status: "published" };

test("the same headline and English body is the same piece, whatever the spacing or capitals of the headline", () => {
  assert.equal(sameCommentary(piece, { title: "  book a cruise far out and keep a spare plan in your pocket ", body_en: "<p>Somewhere, a traveler   booked seven nights.</p>\n" }), true);
  assert.equal(sameCommentary(piece, { title: piece.title, body_en: "<p>Somewhere, a traveler booked eight nights.</p>" }), false);
  assert.equal(sameCommentary(piece, { title: "Another headline", body_en: piece.body_en }), false);
});

test("a second publish of a piece already on the site is answered with the copy that exists", () => {
  const posts = [{ ...piece, id: "other", title: "Something else" }, piece];
  assert.equal(publishedCopyOf(posts, { title: piece.title, body_en: piece.body_en })?.id, "a");
  assert.equal(publishedCopyOf(posts, { title: "A new piece", body_en: "<p>New.</p>" }), null);
});

test("a piece Mark took down may be published again", () => {
  assert.equal(publishedCopyOf([{ ...piece, status: "unpublished" }], piece), null);
});
