// commentary-publish.ts — is this piece already published? Pure: no I/O.
//
// 2026-10-28: "Book a Cruise Far Out and Keep a Spare Plan in Your Pocket" went live twice, ten seconds apart
// (found by the 2026-12-26 site audit). routes/commentary.ts sends every publish through one queue and asks
// this file whether the piece is already on the site; a repeat is answered with the copy that exists.

export interface PublishedPiece { id?: string; title: string; body_en: string; status?: string }

const flat = (v: string) => String(v).replace(/\s+/g, " ").trim();

/** Same piece: same headline (capitals and spacing aside) and the same English body (spacing aside). The Spanish text is not compared: two translations of one piece never match word for word. */
export function sameCommentary(a: PublishedPiece, b: PublishedPiece): boolean {
  return flat(a.title).toLowerCase() === flat(b.title).toLowerCase() && flat(a.body_en) === flat(b.body_en);
}

/** The published copy a new piece repeats, or null when it is new. An unpublished copy does not count: Mark may publish a piece again after taking it down. */
export function publishedCopyOf<T extends PublishedPiece>(posts: readonly T[], post: PublishedPiece): T | null {
  return posts.find((p) => p.status === "published" && sameCommentary(p, post)) ?? null;
}
