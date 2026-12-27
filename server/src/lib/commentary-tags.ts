// commentary-tags.ts — one spelling per tag, and Spanish tags on the Spanish pages (site audit, 2026-12-26).
//
// The 21 published pieces carried 67 tag spellings on 2026-12-26, among them "Cruise Tips" on twelve pieces and
// "cruise tips" on two, "Cruise Planning" / "cruise planning", "Future Cruise Credit" / "future cruise credit".
// And the Spanish pages showed the English tags, because a piece had no Spanish ones to show.
//
// What a tag SAYS is Mark's call (2026-11-06: the reader's situation plus this piece's point, chosen after
// reading the whole piece). This file never picks a tag. It only keeps the spelling of one consistent.

export interface Tagged { tags?: string[]; tags_es?: string[] }

const key = (t: string): string => t.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

/** Trimmed, inner spaces single, no blanks, no tag twice in one piece (case and accents ignored: the first spelling stays). */
export function cleanTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const t = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!t || seen.has(key(t))) continue;
    seen.add(key(t));
    out.push(t);
  }
  return out;
}

/**
 * A piece's tags, each written the way the site already writes it. `others` are the tag lists of the
 * other pieces: when one of them already has this tag in another spelling, the spelling most pieces
 * use wins (a tie goes to the one with more capitals, so "Cruise Tips" beats "cruise tips").
 */
export function oneSpelling(tags: unknown, others: unknown[]): string[] {
  const counts = new Map<string, Map<string, number>>();
  for (const list of others) {
    for (const t of cleanTags(list)) {
      const m = counts.get(key(t)) ?? new Map<string, number>();
      m.set(t, (m.get(t) ?? 0) + 1);
      counts.set(key(t), m);
    }
  }
  const capitals = (s: string): number => (s.match(/\p{Lu}/gu) || []).length;
  return cleanTags(tags).map((t) => {
    const known = counts.get(key(t));
    if (!known) return t;
    return [...known.entries()].sort((a, b) => b[1] - a[1] || capitals(b[0]) - capitals(a[0]) || a[0].localeCompare(b[0]))[0]![0];
  });
}

/** The tags a page in this language shows: Spanish pages show the Spanish tags, and none rather than English ones. */
export function tagsFor(piece: Tagged, lang: "en" | "es"): string[] {
  return lang === "es" ? cleanTags(piece.tags_es) : cleanTags(piece.tags);
}
