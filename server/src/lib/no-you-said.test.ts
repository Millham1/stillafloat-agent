import { test } from "node:test";
import assert from "node:assert/strict";
import { saysYouSaid, withoutYouSaid } from "./no-you-said";

test("a write-up never tells the traveler what they said or asked for (Mark 2026-12-06)", () => {
  // the sentence he caught in a room write-up
  const caught = "It's noisier than the aft cabins, but quiet it's not what you asked for — you asked for peace, and sometimes that's the ocean, not the absence of people.";
  assert.equal(saysYouSaid(caught), true);
  for (const bad of ["You said quiet matters.", "As you mentioned, mornings are yours.", "This is what you wanted.", "you told me you get seasick", "You've asked for a view.", "Pediste tranquilidad.", "Como dijiste, el mar primero."]) {
    assert.equal(saysYouSaid(bad), true, bad);
  }
  for (const good of ["If a quiet week is what's important to you, this deck delivers.", "You trade the view for a steadier ride.", "You'll feel less motion here.", "Ask the steward for extra pillows.", "Una cabina tranquila para tu café."]) {
    assert.equal(saysYouSaid(good), false, good);
  }
  assert.equal(
    withoutYouSaid(`This one lives on the more active Deck 5, forward. The bonus is an unobstructed view. ${caught}`),
    "This one lives on the more active Deck 5, forward. The bonus is an unobstructed view.",
  );
  assert.equal(withoutYouSaid("You asked for peace."), "");
});
