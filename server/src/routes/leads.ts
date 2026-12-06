// The Leads page, for Mark only (Mark 2026-12-05: "we need to build a leads page in my dashboard").
//   GET    /api/leads        every lead, newest first: who, how to reach them, which door they came through, what they
//                            told it (the Genie's file or the Room Concierge's visit, read from that door's own table),
//                            where Mark is with them, and the individual booking the lead became, if any
//   POST   /api/leads/:id    { status?, mark_note?, booking_id? }
//   DELETE /api/leads/:id    the lead goes; the person's paper trail stays, with a line saying so (his 2026-11-14 ruling).
//                            A Cruise Genie lead is deleted from the Vacation Genie page, which also takes its call off his calendar.
// The table is public.prospects (0001 + 0082); the rules are lib/leads.ts.
import { Router, type IRouter, type Request, type Response } from "express";
import { getSupabase } from "../lib/persistence";
import { requireToken } from "../lib/http-auth";
import { logger } from "../lib/logger";
import { SOURCE_LABEL, conciergeRows, contactRows, isLeadStatus, leadAsk, leadSource, leadStatusOfGenie } from "../lib/leads";
import { genieFollowsLead } from "../lib/lead-store";
import { trailEvent } from "../lib/contact-trail";
import { keepOnTrail, pullMailboxFor } from "./contact-trail";
import { fileRows } from "./genie";

type Row = Record<string, any>;
const router: IRouter = Router();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): any => getSupabase();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function rowsIn(table: string, col: string, ids: string[], cols = "*"): Promise<Row[]> {
  if (!ids.length) return [];
  const { data, error } = await db().from(table).select(cols).in(col, ids);
  if (error) { logger.warn({ err: error.message, table }, "leads: a linked table was not read"); return []; }
  return (data ?? []) as Row[];
}

router.get("/leads", requireToken, async (_req: Request, res: Response) => {
  try {
    const { data, error } = await db().from("prospects").select("*").order("created_at", { ascending: false }).limit(500);
    if (error) throw new Error(error.message);
    const people = (data ?? []) as Row[];
    const refs = (src: string) => people.filter((p) => p["source"] === src && typeof p["source_ref"] === "string").map((p) => p["source_ref"] as string);
    const [genies, visits, bookings] = await Promise.all([
      rowsIn("genie_sessions", "id", refs("genie").filter((x) => UUID_RE.test(x))),
      rowsIn("concierge_sessions", "session_id", refs("room-concierge").filter((x) => UUID_RE.test(x))),
      rowsIn("groups", "id", people.map((p) => p["booking_id"]).filter((x): x is string => typeof x === "string"), "id, name, ship_name, sail_date"),
    ]);
    const slugs = [...new Set(visits.flatMap((v) => [v["ship_slug"], ...(Array.isArray(v["suggested_ships"]) ? v["suggested_ships"] : [])]).filter((x): x is string => typeof x === "string" && !!x))];
    const ships = new Map((await rowsIn("cabin_ships", "slug", slugs, "slug, ship")).map((s) => [s["slug"] as string, s["ship"] as string]));
    const shipName = (slug: string) => ships.get(slug) ?? slug;
    const genieBy = new Map(genies.map((g) => [g["id"] as string, g]));
    const visitBy = new Map(visits.map((v) => [v["session_id"] as string, v]));
    const bookingBy = new Map(bookings.map((b) => [b["id"] as string, b]));

    const leads = people.map((p) => {
      const source = leadSource(p["source"]);
      const genie = source === "genie" ? genieBy.get(p["source_ref"]) ?? null : null;
      const visit = source === "room-concierge" ? visitBy.get(p["source_ref"]) ?? null : null;
      const booking = p["booking_id"] ? bookingBy.get(p["booking_id"]) ?? null : null;
      // what they told the door: the door's own file when there is one, and the lead form's own answers
      const told: Array<{ title: string; rows: [string, string][] }> = [];
      if (genie) told.push({ title: "What they told the Cruise Genie", rows: fileRows(genie as any).filter(([k]) => !["Name", "Email", "Phone"].includes(k)) });
      if (visit) told.push({ title: "What they told the Room Concierge", rows: conciergeRows(visit, shipName) });
      const form = genie ? [] : contactRows(p);
      if (form.length) told.push({ title: "What they wrote on the form", rows: form });
      const missing = source === "genie" && !genie ? "The Cruise Genie file this lead came from has been deleted."
        : source === "room-concierge" && p["source_ref"] && !visit ? "The Room Concierge visit this lead came from was not found."
        : source === "room-concierge" && !p["source_ref"] ? "This lead came in before Room Concierge answers were kept with the lead: only the ship and rooms in their note."
        : null;
      return {
        id: p["id"], created_at: p["created_at"], status: isLeadStatus(p["status"]) ? p["status"] : "new",
        name: `${p["first_name"] ?? ""} ${p["last_name"] ?? ""}`.trim() || p["email"], email: p["email"], phone: p["phone"] ?? null,
        source, source_label: SOURCE_LABEL[source], ask: leadAsk(p, genie), mark_note: p["mark_note"] ?? null,
        told, missing, genie_id: genie ? genie["id"] : null,
        booking: booking ? { id: booking["id"], name: booking["name"], ship: booking["ship_name"], sail_date: booking["sail_date"] } : null,
      };
    });
    return res.json({ success: true, leads });
  } catch (err) {
    logger.error({ err }, "leads list failed");
    return res.status(500).json({ success: false, error: "Could not read the leads" });
  }
});

router.post("/leads/:id", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? "");
    if (!UUID_RE.test(id)) return res.status(400).json({ success: false, error: "Unknown lead" });
    const b = (req.body ?? {}) as Row;
    const fields: Row = {};
    if (b["status"] !== undefined) {
      if (!isLeadStatus(b["status"])) return res.status(400).json({ success: false, error: "Unknown status" });
      fields["status"] = b["status"];
    }
    if (typeof b["mark_note"] === "string") fields["mark_note"] = b["mark_note"].slice(0, 2000) || null;
    if (b["booking_id"] !== undefined) {
      if (b["booking_id"] !== null && !UUID_RE.test(String(b["booking_id"]))) return res.status(400).json({ success: false, error: "Unknown booking" });
      fields["booking_id"] = b["booking_id"];
      // a lead with a booking on it is booked, unless Mark says otherwise in the same call
      if (b["booking_id"] && fields["status"] === undefined) fields["status"] = "booked";
    }
    if (!Object.keys(fields).length) return res.status(400).json({ success: false, error: "Nothing to change" });
    const { data, error } = await db().from("prospects").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", id).select("id, source, source_ref").maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ success: false, error: "Unknown lead" });
    if (fields["status"] && data.source === "genie" && UUID_RE.test(String(data.source_ref))) await genieFollowsLead(data.source_ref, fields["status"]);
    return res.json({ success: true });
  } catch (err) {
    logger.error({ err }, "lead update failed");
    return res.status(500).json({ success: false, error: "Could not save that" });
  }
});

router.delete("/leads/:id", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"] ?? "");
    if (!UUID_RE.test(id)) return res.status(400).json({ success: false, error: "Unknown lead" });
    const { data: p, error } = await db().from("prospects").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!p) return res.status(404).json({ success: false, error: "Unknown lead" });
    const name = `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() || p.email;
    if (p.source === "genie" && UUID_RE.test(String(p.source_ref))) {
      const { data: g } = await db().from("genie_sessions").select("id, status").eq("id", p.source_ref).maybeSingle();
      if (g && leadStatusOfGenie(g.status) !== null) {
        return res.status(409).json({ success: false, error: `${name} has a Cruise Genie file. Delete it on the Vacation Genie page: that also takes their call off your calendar, and this lead goes with it.` });
      }
    }
    // the trail first (his 2026-11-14 ruling): a delete that loses the record is worse than a dead lead
    const line = trailEvent({ email: p.email, name, what: "Lead deleted", detail: [SOURCE_LABEL[leadSource(p.source)], p.destination, p.travel_dates].filter(Boolean).join(" · ") || null, key: `lead-deleted:${id}` });
    if (line && (await keepOnTrail([line])) === 0) {
      return res.status(500).json({ success: false, error: "The lead was not deleted, because the line for their contact trail could not be written. Try again." });
    }
    void pullMailboxFor(p.email, name).catch((e: unknown) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, "lead delete: mailbox not pulled onto the trail"));
    const { error: de } = await db().from("prospects").delete().eq("id", id);
    if (de) throw new Error(de.message);
    return res.json({ success: true, deleted: { name } });
  } catch (err) {
    logger.error({ err }, "lead delete failed");
    return res.status(500).json({ success: false, error: "Could not delete that lead" });
  }
});

export default router;
