// room-reasons.ts — the ONE place that holds the words for why a room is suggested.
//
// Mark, 2026-12-06: "i don't understand why there is a separate wording for the group word pick. the room
// concierge wording is modular and addresses all places a room choice is derived." The group page had its own
// table of these phrases and the Cruise Genie had another. Both now read from here, so a correction to a
// phrase is made once. Add a new reason here; never start a second table.
//
// Copy rule for every line (lib/no-you-said.ts, Mark 2026-12-06): it never tells the traveler what they said,
// and it does not lead with "You" / "You're". It talks about the room, or about what is important to them.

type Lang = "en" | "es";
type Line = Record<Lang, string>;

/** Clauses: joined into one sentence by the caller ("Steady for whoever feels the motion and a balcony for that coffee."). */
export const ROOM_CLAUSE = {
  steady: { en: "Steady for whoever feels the motion", es: "Estable para quien sienta el movimiento" },
  quiet: { en: "quiet away from the pool deck", es: "alejada de la cubierta de la piscina" },
  balcony: { en: "a balcony for that coffee", es: "un balcón para ese café" },
  allBalconies: { en: "the group's cabins are all balconies, so a balcony comes with it anyway", es: "todas las cabinas del grupo tienen balcón, así que el balcón viene incluido de todos modos" },
} as const satisfies Record<string, Line>;

/** Whole sentences: said on their own. */
export const ROOM_SENTENCE = {
  /** No single reason stands out: the room simply fits the trip. Also the line when the traveler named the room type. */
  fits: { en: "It is the room this trip calls for", es: "Es la habitación que pide este viaje" },
  oceanview: { en: "Waking up to daylight and water is important to you", es: "Despertar con luz natural y agua es importante para ti" },
  balcony: { en: "Coffee outside in your pajamas is important to you", es: "El café afuera, en pijama, es importante para ti" },
  suite: { en: "The room is part of the vacation for you", es: "La habitación es parte de las vacaciones para ti" },
} as const satisfies Record<string, Line>;
