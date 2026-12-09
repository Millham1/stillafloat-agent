// lead-store.ts — the writes other routes make to the lead table (public.prospects), so each front door adds its
// person the same way. Rules: lib/leads.ts. Mark's page: routes/leads.ts.
import { getSupabase } from "./persistence";
import { logger } from "./logger";
import { genieStatusOf, leadStatusOfGenie, type LeadStatus } from "./leads";

type Row = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): any => getSupabase();

/**
 * A finished Cruise Genie interview is a lead (Mark 2026-12-05). One lead per interview: finishing twice changes
 * nothing. Never throws: the interview is saved either way, and the Leads page says so when a file has no lead.
 */
export async function leadFromGenie(g: Row): Promise<string | null> {
  try {
    const found = await db().from("prospects").select("id").eq("source", "genie").eq("source_ref", g["id"]).limit(1).maybeSingle();
    if (found.data?.id) return found.data.id as string;
    const t = (g["trip"] ?? {}) as Row;
    const travelers = (Number(t["adults"]) || 0) + (Array.isArray(t["childAges"]) ? t["childAges"].length : 0);
    const { data, error } = await db().from("prospects").insert({
      first_name: g["first_name"], last_name: g["last_name"], email: g["email"], phone: g["phone"] ?? null,
      preferred_lang: g["lang"] === "es" ? "es" : "en",
      num_travelers: travelers || null,
      travel_dates: g["sailing"]?.start ? `${g["sailing"].start} to ${g["sailing"].end ?? ""}`.trim() : null,
      destination: g["ship_name"] ?? null,
      cruise_line_pref: g["ship_line"] ?? null,
      referral_source: "cruise-genie", source: "genie", source_ref: g["id"],
      status: leadStatusOfGenie(g["status"]) ?? "new",
    }).select("id").maybeSingle();
    if (error) throw new Error(error.message);
    return (data?.id as string) ?? null;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), genie: g["id"] }, "leads: the Genie file was not added to the lead list");
    return null;
  }
}

/** Mark moved a Genie file to another step on the Genie page: the lead says the same. */
export async function leadFollowsGenie(genieId: string, genieStatus: unknown): Promise<void> {
  const s = leadStatusOfGenie(genieStatus);
  if (!s) return;
  const { error } = await db().from("prospects").update({ status: s, updated_at: new Date().toISOString() }).eq("source", "genie").eq("source_ref", genieId);
  if (error) logger.warn({ err: error.message, genie: genieId }, "leads: the lead did not follow the Genie file's step");
}

/** Mark moved a lead to another step on the Leads page: its Genie file says the same. */
export async function genieFollowsLead(genieId: string, status: LeadStatus): Promise<void> {
  const { error } = await db().from("genie_sessions").update({ status: genieStatusOf(status), updated_at: new Date().toISOString() }).eq("id", genieId).neq("status", "started");
  if (error) logger.warn({ err: error.message, genie: genieId }, "leads: the Genie file did not follow the lead's step");
}

/**
 * An individual booking Mark entered (Mark 2026-12-09: "have all the info carried into the DB"): the client is a lead, pointed at the
 * booking, on the step the booking is on (a sale is booked, a prospect has been quoted). Opened from a lead: that lead. Otherwise the
 * newest lead with the client's email that no booking has taken yet, else a new lead "Entered by you". No email, no lead (the table
 * needs one). Never throws: the booking is saved either way, and the answer says when no lead was written.
 */
export async function leadFromBooking(b: {
  leadId: string | null; bookingId: string; status: LeadStatus; firstName: string; lastName: string | null; email: string | null; phone: string | null;
  lang: "en" | "es"; travelers: number; sailDate: string | null; returnDate: string | null; ship: string | null; line: string | null;
}): Promise<string | null> {
  try {
    const now = new Date().toISOString();
    const link = { booking_id: b.bookingId, status: b.status, updated_at: now };
    if (b.leadId) {
      const { data, error } = await db().from("prospects").update(link).eq("id", b.leadId).select("id").maybeSingle();
      if (error) throw new Error(error.message);
      if (data?.id) return data.id as string;
    }
    const email = (b.email ?? "").trim().toLowerCase();
    if (!email) return null;
    const found = await db().from("prospects").select("id").ilike("email", email).is("booking_id", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (found.data?.id) {
      const { error } = await db().from("prospects").update({ ...link, ...(b.phone ? { phone: b.phone } : {}) }).eq("id", found.data.id);
      if (error) throw new Error(error.message);
      return found.data.id as string;
    }
    const { data, error } = await db().from("prospects").insert({
      first_name: b.firstName || email, last_name: b.lastName, email, phone: b.phone, preferred_lang: b.lang,
      num_travelers: b.travelers || null,
      travel_dates: b.sailDate ? `${b.sailDate} to ${b.returnDate ?? ""}`.trim() : null,
      destination: b.ship, cruise_line_pref: b.line,
      referral_source: "booking", source: "booking", ...link,
    }).select("id").maybeSingle();
    if (error) throw new Error(error.message);
    return (data?.id as string) ?? null;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), booking: b.bookingId }, "leads: the booking's client was not added to the lead list");
    return null;
  }
}
