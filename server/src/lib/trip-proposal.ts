// trip-proposal.ts: one proposal made of separate pieces (Mark 2026-12-16: "I need to be able to add other items like flights, hotels, car rentals, event
// tickets, etc. into a master quote and present a proposal. then the client confirms or requests changes. if they need changes I need to update the
// individual pieces"). Individual bookings only. The pieces are the travel lines the quote already keeps on the lead's file (form_data.trip.chosen), so
// the totals, Allianz, the PDF and the paperwork add up from the same place. Pure rules; routes/group-details.ts reads and writes.
//
//   - Every piece has an id that never changes, so a client's request, an update and "taken out" each name one piece.
//   - What the client was last shown is kept (seen). A piece that differs from it has not been shown to them yet (unsent): until Mark emails the
//     proposal again, their page says it is being updated and takes no Book It, and an earlier yes does not stand for it.
import { createHash } from "node:crypto";
type Row = Record<string, any>;
export type Lang = "en" | "es";

export const PIECE_KINDS = ["flight", "hotel", "transfer", "car", "ticket", "other", "package"] as const;
export const CRUISE = "cruise";
const ID_RE = /^[A-Za-z0-9-]{1,40}$/;
export const pieceId = (v: unknown): string | null => (typeof v === "string" && ID_RE.test(v) && v !== CRUISE ? v : null);

const WORDS = {
  en: { flight: "Flight", hotel: "Hotel", transfer: "Transfer", car: "Car rental", ticket: "Tickets", other: "Extra", to: "to", pickup: "Pick up", back: "Return", cruise: "Your cruise" },
  es: { flight: "Vuelo", hotel: "Hotel", transfer: "Traslado", car: "Auto de alquiler", ticket: "Entradas", other: "Extra", to: "a", pickup: "Recogida", back: "Devolución", cruise: "Su crucero" },
} as const;
const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
export const cruiseWord = (lang: Lang) => WORDS[lang].cruise;

/** A piece by name, as the client, Mark's list and the booking agreement print it: "Hotel: Hilton", "Car rental: Hertz", "Tickets: Hamilton". */
export function pieceTitle(r: Row, lang: Lang): string {
  const W = WORDS[lang], kind = String(r["kind"]) as keyof typeof W;
  if (kind === "other") return s(r["name"]) || W.other;
  const route = s(r["from_place"]) && s(r["to_place"]) ? `${s(r["from_place"])} ${W.to} ${s(r["to_place"])}` : "";
  const what = r["kind"] === "ticket" ? s(r["name"]) : r["kind"] === "hotel" || r["kind"] === "car" ? s(r["provider"]) : route;
  return [W[kind] ?? W.other, what].filter(Boolean).join(": ");
}
/** The lines under a piece's name: who, where, when, then what Mark typed for the client. `day` puts a date in words. */
export function pieceDetails(r: Row, lang: Lang, day: (ymd: string | null) => string): string[] {
  const W = WORDS[lang], k = r["kind"], from = s(r["from_place"]), to = s(r["to_place"]);
  const where = k === "car" ? [from ? `${W.pickup}: ${from}` : "", to ? `${W.back}: ${to}` : ""].filter(Boolean).join(" · ")
    : k === "flight" || k === "transfer" ? [s(r["provider"]), from && to ? "" : from || to].filter(Boolean).join(" · ")
    : k === "other" ? [s(r["provider"]), from].filter(Boolean).join(" · ") : from;
  const end = r["ends_at"] && String(r["ends_at"]).slice(0, 10) !== String(r["starts_at"] ?? "").slice(0, 10) ? day(r["ends_at"]) : "";
  const when = [day(r["starts_at"] ?? null), k === "ticket" || k === "transfer" ? "" : end].filter(Boolean).join(` ${W.to} `);
  return [where, when, ...s(r["about"]).split(/\n+/).map((x) => x.trim())].filter(Boolean);
}
/** What stops a piece from being saved, in words; null when it is fine. */
export function pieceProblem(r: Row): string | null {
  if (!(PIECE_KINDS as readonly string[]).includes(String(r["kind"]))) return "Each piece must be a flight, hotel, transfer, car rental, tickets, a package or another item.";
  if (r["kind"] === "other" && !s(r["name"])) return "Give the other item a name, so the client knows what it is.";
  if (r["kind"] === "ticket" && !s(r["name"])) return "Name the event the tickets are for.";
  if (r["starts_at"] && r["ends_at"] && String(r["ends_at"]).slice(0, 10) < String(r["starts_at"]).slice(0, 10)) return `${pieceTitle(r, "en")} ends before it starts. Check its two dates.`;
  return null;
}

// ── What the client was shown, and what is different now ──────────────────────
export interface Piece { id: string; title: string; value: string; sig: string }
export const pieceSig = (parts: unknown): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
/** was: the price they saw before; null for a piece they have not seen. */
export interface News { updated: Array<{ id: string; title: string; was: string | null }>; removed: string[] }
export function newsOf(seen: Piece[], now: Piece[]): News {
  const before = new Map(seen.map((p) => [p.id, p])), ids = new Set(now.map((p) => p.id));
  return {
    updated: now.filter((p) => before.get(p.id)?.sig !== p.sig).map((p) => ({ id: p.id, title: p.title, was: before.get(p.id)?.value ?? null })),
    removed: seen.filter((p) => !ids.has(p.id)).map((p) => p.title),
  };
}
export const unsentOf = (seen: Piece[] | null, now: Piece[]): string[] => { if (!seen) return []; const n = newsOf(seen, now); return [...n.updated.map((x) => x.title), ...n.removed]; };

// ── What the client asked to change ───────────────────────────────────────────
export interface Asked { id: string; title: string; text: string }
/** "I need changes" on a proposal: a note for each piece they ticked, and anything else in their own words. Refusals are for the client to read. */
export function readChanges(body: Row, pieces: Piece[], lang: Lang): { ok: true; text: string; items: Asked[]; rest: string } | { ok: false; error: string } {
  const es = lang === "es", items: Asked[] = [], list = Array.isArray(body["items"]) ? (body["items"] as unknown[]).slice(0, 30) : [];
  for (const x of list) {
    const r = (x && typeof x === "object" ? x : {}) as Row, p = pieces.find((y) => y.id === r["id"]);
    if (!p || items.some((y) => y.id === p.id)) continue;
    const said = s(r["text"]).slice(0, 600);
    if (said.length < 3) return { ok: false, error: es ? `Díganos qué cambiar en: ${p.title}.` : `Please tell us what to change about this one: ${p.title}.` };
    items.push({ id: p.id, title: p.title, text: said });
  }
  const rest = s(body["text"]).slice(0, 2000);
  if (!items.length && rest.length < 3) return { ok: false, error: es ? "Marque lo que desea cambiar, o díganoslo con sus palabras." : "Tick what you would like changed, or tell us in your own words." };
  return { ok: true, items, rest, text: [...items.map((i) => `${i.title}: ${i.text}`), rest].filter(Boolean).join("\n") };
}
/** Each piece the client asked about, and whether Mark has changed it (or taken it out) since they last saw the proposal. */
export const askedNow = (items: Asked[], seen: Piece[] | null, now: Piece[]): Array<Asked & { done: boolean }> =>
  items.map((i) => ({ ...i, done: !!seen && now.find((p) => p.id === i.id)?.sig !== seen.find((p) => p.id === i.id)?.sig }));

// ── Kept on the reply's quote.price, read back strictly ───────────────────────
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((x): x is Row => !!x && typeof x === "object") : []);
export const storedPieces = (v: unknown): Piece[] | null => (Array.isArray(v) ? rows(v).map((p) => ({ id: s(p["id"]), title: s(p["title"]), value: s(p["value"]), sig: s(p["sig"]) })).filter((p) => p.id) : null);
export const storedAsked = (v: unknown): Asked[] => rows(v).map((p) => ({ id: s(p["id"]), title: s(p["title"]), text: s(p["text"]) })).filter((p) => p.id && p.text);
export const storedNews = (v: unknown): News | null => {
  if (!v || typeof v !== "object") return null;
  const n = v as Row;
  return { updated: rows(n["updated"]).map((p) => ({ id: s(p["id"]), title: s(p["title"]), was: s(p["was"]) || null })), removed: (Array.isArray(n["removed"]) ? n["removed"] : []).map(s).filter(Boolean) };
};

/** Why the travel protection on the proposal may not go out: Allianz prices the whole trip, so a piece added or changed makes its earlier prices wrong.
 *  null when every Allianz plan offered carries Allianz's price for today's trip total, or when Allianz was never asked (a plan typed by hand). */
export function staleProtection(plans: Array<{ name: string; total: number | null; line: boolean }>, record: { status: string; plans: Array<{ name: string; total: number }>; cost: number | null } | null, tripTotal: number | null): string | null {
  const ours = plans.filter((p) => !p.line && / \(Allianz\)$/i.test(p.name));
  if (!ours.length || !record) return null;
  if (record.status === "pending") return "Allianz is still pricing this trip. Wait for the new prices on the Travel protection tab, or untick the plans.";
  if (record.status !== "ready" || record.cost !== tripTotal) return "The trip has changed since Allianz priced it, so the travel protection prices are out of date. On the Travel protection tab, press the Allianz button, or untick the plans.";
  const old = ours.filter((p) => record.plans.find((q) => `${q.name} (Allianz)`.toLowerCase() === p.name.toLowerCase())?.total !== p.total);
  return old.length ? `Allianz has a new price for ${old.map((p) => p.name).join(", ")}. On the Travel protection tab, press "Use the new price" and save.` : null;
}
