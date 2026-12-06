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
