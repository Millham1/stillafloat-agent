// leads.ts — the rules of the Leads page (Mark 2026-12-05: "we need to build a leads page in my dashboard").
//
// A lead is a row of public.prospects (0001 + 0082): one person who asked to hear from Mark, through one front door.
// The lead holds who they are and where Mark is with them. What they told the door stays in the door's own table and
// is pointed at by (source, source_ref): the Cruise Genie's interview (genie_sessions) or the Room Concierge's visit
// (concierge_sessions). Pure functions here; the reads and writes are in lib/lead-store.ts and routes/leads.ts.

// "booking" (Mark 2026-12-09): a client Mark entered himself, from the cruise line's confirmation or quote, with no front door before it.
export type LeadSource = "genie" | "room-concierge" | "contact-form" | "group-page" | "paperwork" | "booking";
export const LEAD_SOURCES: readonly LeadSource[] = ["genie", "room-concierge", "contact-form", "group-page", "paperwork", "booking"];
export const SOURCE_LABEL: Record<LeadSource, string> = {
  "genie": "Cruise Genie", "room-concierge": "Room Concierge", "contact-form": "Contact form", "group-page": "Group page", "paperwork": "Group paperwork", "booking": "Entered by you",
};

/** Where Mark is with a lead, in order. */
export const LEAD_STATUSES = ["new", "contacted", "quoted", "booked", "closed"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const isLeadStatus = (v: unknown): v is LeadStatus => typeof v === "string" && (LEAD_STATUSES as readonly string[]).includes(v);

/** The Genie's own word for the same step ("finished" = sent to Mark, nothing done yet). */
export const genieStatusOf = (s: LeadStatus): string => (s === "new" ? "finished" : s);
export const leadStatusOfGenie = (s: unknown): LeadStatus | null =>
  s === "finished" ? "new" : isLeadStatus(s) && s !== "new" ? s : null;

export const leadSource = (v: unknown): LeadSource => ((LEAD_SOURCES as readonly string[]).includes(String(v)) ? (v as LeadSource) : "contact-form");

type Row = Record<string, any>;
type Pair = [string, string];

const words = (k: string) => {
  const s = k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase().trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const said = (v: unknown): string | null => {
  if (v === null || v === undefined || v === "") return null;
  if (v === true) return "Yes";
  if (v === false) return "No";
  if (typeof v === "number" || typeof v === "string") return String(v);
  return null;
};

/** What the lead form itself holds, as label and value. Blank answers are left out. */
export function contactRows(p: Row): Pair[] {
  const out: Pair[] = [];
  const add = (k: string, v: unknown) => { const s = said(v); if (s) out.push([k, s]); };
  add("Travelers", p["num_travelers"]);
  add("Dates", p["travel_dates"]);
  add("Destination", p["destination"]);
  add("Cruise line", p["cruise_line_pref"]);
  add("Budget", p["budget_range"]);
  if (p["first_time"] === true) out.push(["First cruise", "Yes"]);
  add("Language", p["preferred_lang"] === "es" ? "Spanish" : p["preferred_lang"] === "en" ? "English" : null);
  add("Their note", p["notes"]);
  return out;
}

/**
 * What a Room Concierge visit holds (concierge_sessions, 0027), as label and value: the answers they gave, the ships put
 * in front of them, the ship they went into, the rooms shown and the ones they ticked. `shipName` turns a slug into the
 * ship's name where the caller knows it.
 */
export function conciergeRows(s: Row, shipName: (slug: string) => string = (x) => x): Pair[] {
  const out: Pair[] = [];
  if (s["path"] === "ship") out.push(["How they started", "Named their own ship"]);
  if (s["path"] === "discover") out.push(["How they started", "Asked for a ship to be picked for them"]);
  const a = (s["answers"] ?? {}) as Row;
  for (const [k, v] of Object.entries(a)) {
    if (k === "personality" || k === "traits") continue;
    const t = said(v);
    if (t) out.push([words(k), t]);
  }
  const lean = Object.entries((a["personality"] ?? {}) as Row).map(([k, v]) => { const t = said(v); return t ? `${words(k).toLowerCase()}: ${t}` : null; }).filter(Boolean);
  if (lean.length) out.push(["How they lean", lean.join(", ")]);
  const ships = Array.isArray(s["suggested_ships"]) ? (s["suggested_ships"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
  if (ships.length) out.push(["Ships suggested", ships.map(shipName).join(", ")]);
  if (typeof s["ship_slug"] === "string" && s["ship_slug"]) out.push(["Ship they chose", shipName(s["ship_slug"])]);
  const shown = Array.isArray(s["shown"]) ? (s["shown"] as Row[]) : [];
  if (shown.length) {
    out.push(["Rooms shown", shown.map((r) => [r["cabin"], r["category"], r["deck"] != null ? `deck ${r["deck"]}` : null].filter(Boolean).join(" ")).join("; ")]);
  }
  const picked = Array.isArray(s["picked"]) ? (s["picked"] as unknown[]).map(String) : [];
  if (picked.length) out.push(["Rooms they picked", picked.join(", ")]);
  if (s["more_opened"] === true) out.push(["Looked past the top picks", "Yes, opened the full list"]);
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** A Room Concierge visit id as the lead form may send it; anything else is not a visit. */
export const conciergeRef = (v: unknown): string | null => (typeof v === "string" && UUID_RE.test(v.trim()) ? v.trim().toLowerCase() : null);

/** One line for the list: what they are asking about. */
export function leadAsk(p: Row, genie: Row | null): string {
  if (genie) return [genie["ship_name"], genie["sailing"]?.start ? `sails ${genie["sailing"].start}` : null].filter(Boolean).join(" · ") || "No ship chosen";
  return [p["destination"], p["travel_dates"]].filter((x) => typeof x === "string" && x.trim()).join(" · ") || "Nothing stated";
}
