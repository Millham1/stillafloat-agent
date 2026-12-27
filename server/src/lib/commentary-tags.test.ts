// commentary-tags.test.ts — one spelling per tag; Spanish pages show Spanish tags (site audit, 2026-12-26).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cleanTags, oneSpelling, tagsFor } from "./commentary-tags";

describe("one spelling per tag", () => {
  it("a piece never carries the same tag twice, whatever the capitals, accents or spaces", () => {
    assert.deepEqual(cleanTags(["Cruise Tips", " cruise  tips ", "", "CRUISE TIPS", "Hurricane Season"]), ["Cruise Tips", "Hurricane Season"]);
    assert.deepEqual(cleanTags(["Cancelación", "cancelacion"]), ["Cancelación"]);
    assert.deepEqual(cleanTags("Cruise Tips"), [], "not a list: no tags");
  });

  it("a new piece's tag takes the spelling the site already uses (the 12-against-2 case found on prod)", () => {
    const site = [...Array(12).fill(["Cruise Tips"]), ["cruise tips"], ["cruise tips"]];
    assert.deepEqual(oneSpelling(["cruise tips", "Solo Cruisers"], site), ["Cruise Tips", "Solo Cruisers"]);
  });

  it("a tie goes to the capitalised spelling, so the answer does not depend on which piece is read first", () => {
    assert.deepEqual(oneSpelling(["future cruise credit"], [["future cruise credit"], ["Future Cruise Credit"]]), ["Future Cruise Credit"]);
    assert.deepEqual(oneSpelling(["FUTURE CRUISE CREDIT"], [["Future Cruise Credit"], ["future cruise credit"]]), ["Future Cruise Credit"]);
  });

  it("a tag nobody else uses is kept as written", () => {
    assert.deepEqual(oneSpelling(["Port days"], [["Cruise Tips"], undefined, null]), ["Port days"]);
  });
});

describe("the tags a page shows", () => {
  const piece = { tags: ["Cruise Tips", "Hurricane Season"], tags_es: ["Consejos de crucero", "Temporada de huracanes"] };
  it("English page: the English tags; Spanish page: the Spanish tags", () => {
    assert.deepEqual(tagsFor(piece, "en"), piece.tags);
    assert.deepEqual(tagsFor(piece, "es"), piece.tags_es);
  });
  it("a piece with no Spanish tags shows none on its Spanish page, never the English ones", () => {
    assert.deepEqual(tagsFor({ tags: ["Cruise Tips"] }, "es"), []);
  });
});
