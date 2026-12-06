// no-you-said.ts — the copy rule that a write-up never tells the traveler what they said or asked for.
//
// Mark banned the approach on the Cruise Genie ("never 'you said'": talk about what is important to them) and
// caught it again in a room write-up on 2026-12-06: "quiet it's not what you asked for — you asked for peace".
// The room write-ups are written by a model, so the instruction alone is not enough: this is the check that
// reads what came back, and the repair when the model did it anyway. Pure functions; routes/cabins.ts uses them.

const EN = /\b(?:you|you['’]ve|you had)\s+(?:(?:just|already|also|said you|told (?:me|us) you)\s+)?(?:said|asked|told|wanted|mentioned|requested|picked|chose|answered)\b|\bwhat you (?:asked|said|wanted|told|requested)\b|\bas you (?:said|asked|told|mentioned)\b|\byour (?:answers?|request) (?:said|says|was|were)\b/i;
const ES = /\b(?:dijiste|pediste|mencionaste|me (?:dijiste|pediste|contaste)|lo que (?:pediste|dijiste|querías)|como (?:dijiste|pediste))\b/i;

/** Does this text tell the traveler what they said or asked for? */
export const saysYouSaid = (text: unknown): boolean => typeof text === "string" && (EN.test(text) || ES.test(text));

/**
 * The same text with every sentence that does it taken out. A sentence ends at . ! or ? followed by a space.
 * Returns "" when nothing clean is left, so the caller can fall back to its own words.
 */
export function withoutYouSaid(text: string): string {
  const sentences = text.match(/[^.!?]+(?:[.!?]+["”’)]*|$)\s*/g) ?? [text];
  return sentences.filter((s) => !saysYouSaid(s)).join("").trim();
}
