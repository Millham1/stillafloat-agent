// newsletter-quick-hits.ts — one quick hit per story. Pure (no I/O) so the unit suite can replay 2026-12-17.
//
// What happened (2026-12-17 14:02Z, both editions): one story was inside the week's window (a Celestyal
// 2027 Wave offer). The prompt asked for "2–4" quick hits, so the model wrote two about that one story,
// both linking the same page. The reader got two bullets that open the same story, and the release gate
// (audience.newsletter-email, flows.newsletter-links) went red on prod.
//
// The rule: a quiet news week gives a shorter list, never a padded one (Mark, 2026-08-29: padding the
// email is worse than a shorter email). The first hit that links a story page is kept; a later hit that
// links the same page is dropped. A hit with no link is not about a known story and is left alone.
//
// This runs on what the MODEL wrote, at draft time. Quick hits Mark types or edits on the review page
// are saved as he wrote them.

export interface QuickHit {
  text: string;
  url?: string;
}

/** The hits with at most one per story page, in their original order. */
export function oneHitPerStory<T extends { url?: string }>(hits: T[]): T[] {
  const seen = new Set<string>();
  return hits.filter((h) => {
    if (!h.url) return true;
    if (seen.has(h.url)) return false;
    seen.add(h.url);
    return true;
  });
}

/**
 * The fallback for a draft in which NO hit names a story: hit 1 is given story 1's page, hit 2 story 2's,
 * and so on. A hit left over once the stories run out is dropped — it has no story of its own, so it
 * would stand as a second, unlinked blurb about a story that already has one.
 * With no stories at all there is nothing to link and the hits come back as they are (an issue with no
 * stories cannot be sent — lib/newsletter-freshness.ts).
 */
export function linkHitsInOrder<T extends QuickHit>(hits: T[], storyUrls: string[]): T[] {
  if (storyUrls.length === 0) return hits;
  return hits.slice(0, storyUrls.length).map((h, i) => ({ ...h, url: storyUrls[i] }));
}
