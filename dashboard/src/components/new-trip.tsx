// A new trip that did not start from a cruise line's document (Mark 2026-12-16; 2026-12-17: "It should only say new trip then read the info and reason the
// type based on the confirmation"). ReadTrip shows what was read off a flight, hotel, car or ticket PDF, with the client, the place and the other travelers
// filled in from it: one look, one press, and the trip is made with that item on it. NewTripForm is the same form, empty, for a trip with no PDF yet.
// The rules are server/src/lib/no-cruise.ts and piece-who.ts.
import { useRef, useState } from "react";
import { api, refusalOf } from "@/lib/group-api";
import { samePerson } from "@/lib/same-person";
import type { QuotePiece } from "@/components/supplier-quotes";

type Person = { first_name: string; last_name: string };
export type Who = { travelers: Person[]; email: string | null; phone: string | null; places: string[]; worked_out: string[]; stage: "sale" | "prospect" | null };
const input = "mt-1 w-full px-3 py-2 rounded-md border bg-card text-base";
const plain = "text-base px-4 py-2 rounded-md border bg-card hover:bg-muted/40";
const EMPTY = { first_name: "", last_name: "", email: "", phone: "", places: "" };
const NO_CRUISE = { cruise_line: "", ship_name: "", sail_date: "", return_date: "", embark_port: "" };
/** What a trip typed in by hand starts with: its boxes open once the client is saved (the kinds of pages/group-booking.tsx, and a cruise). */
const FIRST: Array<[string, string]> = [["flight", "Flight"], ["hotel", "Hotel"], ["car", "Car rental"], ["ticket", "Event tickets"], ["package", "Air and hotel package"], ["cruise", "Cruise"], ["transfer", "Transfer"], ["other", "Something else"]];
export type NewTripStart = Partial<typeof EMPTY> & { lead_id?: string; others?: Person[]; stage?: "sale" | "prospect" | null; lang?: "en" | "es" };
export type Made = { id: string; quote_id: string | null; /** typed by hand: what to fill in next */ first?: string };

export function NewTripForm({ start, intakeId, missing, typed = false, onMade, onOpen, onCancel, save = "Save the trip" }: {
  start?: NewTripStart; save?: string; /** the PDF it starts from, filed on the new trip */ intakeId?: string; /** what to say under a box the PDF left empty */ missing?: string; /** no PDF: ask what is being booked */ typed?: boolean;
  onMade: (made: Made) => void | Promise<void>; /** the same client and place is on My Bookings already: use that one */ onOpen: (id: string) => void | Promise<void>; onCancel?: () => void;
}) {
  const [v, setV] = useState(() => ({ ...EMPTY, ...Object.fromEntries(Object.entries(start ?? {}).filter(([k, x]) => k in EMPTY && typeof x === "string")) }));
  const [others, setOthers] = useState<Person[]>(start?.others ?? []);
  const [stage, setStage] = useState<"prospect" | "sale" | null>(start && "stage" in start ? start.stage ?? null : "prospect");
  const [lang, setLang] = useState<"en" | "es">(start?.lang ?? "en");
  const [stop, setStop] = useState<{ field: string | null; text: string } | null>(null);
  const [same, setSame] = useState<{ id: string; name: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [first, setFirst] = useState<string | null>(null);
  const [cruise, setCruise] = useState(NO_CRUISE);
  const sails = typed && first === "cruise";
  const busy = useRef(false);   // a second press while the first is on its way does nothing

  const go = async (second = false) => {
    if (busy.current) return;
    if (typed && !first) { setSame(null); setStop({ field: "first", text: "Pick what you are booking, then press the button again." }); return; }
    busy.current = true; setSaving(true); setStop(null); setSame(null);
    try {
      const { places, ...client } = v;
      const made = await api<Made>("/bookings", "POST", { client, places, others, stage, lang, lead_id: start?.lead_id, ...(sails ? { cruise } : {}), ...(intakeId ? { intake_id: intakeId } : {}), ...(second ? { new_booking: true } : {}) });
      await onMade({ ...made, ...(first ? { first } : {}) });
    } catch (e) {
      const why = refusalOf(e);
      if (typeof why["on_booking"] === "string") { await onOpen(why["on_booking"]); return; }   // an earlier press did save it
      if (why["same_booking"]) setSame(why["same_booking"]);
      setStop({ field: typeof why["field"] === "string" ? why["field"] : null, text: (e as Error).message });
    } finally { busy.current = false; setSaving(false); }
  };
  const wrong = (k: string) => stop?.field === k;
  const red = (k: string) => wrong(k) && <span className="block font-semibold text-red-500" role="alert">{stop!.text}</span>;
  const box = (k: keyof typeof EMPTY, label: string, hint = "", type = "text") => (
    <label className="block text-base">{label}
      <input className={`${input} ${wrong(k) ? "border-red-500" : ""}`} type={type} value={v[k]} placeholder={hint} onChange={(e) => setV((x) => ({ ...x, [k]: e.target.value }))} />
      {red(k) || (missing && !v[k] && <span className="block text-sm text-muted-foreground">{missing}</span>)}
    </label>
  );
  const sea = (k: keyof typeof NO_CRUISE, label: string, hint = "", type = "text") => (
    <label className="block text-base">{label}
      <input className={`${input} ${wrong(k) ? "border-red-500" : ""}`} type={type} value={cruise[k]} placeholder={hint} onChange={(e) => setCruise((x) => ({ ...x, [k]: e.target.value }))} />
      {red(k)}
    </label>
  );
  const other = (i: number, k: keyof Person, label: string) => (
    <input className={`${input} !mt-0 ${wrong("others") && !others[i]![k].trim() ? "border-red-500" : ""}`} aria-label={`${label} of traveler ${i + 2}`} placeholder={label} value={others[i]![k]} onChange={(e) => setOthers((l) => l.map((p, j) => (j === i ? { ...p, [k]: e.target.value } : p)))} />
  );
  const choice = (on: boolean, label: string, set: () => void) => <button type="button" aria-pressed={on} onClick={set} className={`text-base px-4 py-2 rounded-md border ${on ? "bg-primary text-primary-foreground" : "bg-card hover:bg-muted/40"}`}>{label}</button>;

  return (
    <div className="space-y-4" data-testid="new-trip">
      {typed && (
        <div className="space-y-2">
          <p className="text-base font-semibold">What are you booking?</p>
          <div className="flex gap-2 flex-wrap" data-testid="new-trip-first">{FIRST.map(([k, label]) => <span key={k}>{choice(first === k, label, () => { setFirst(k); setStop((s) => (s?.field === "first" ? null : s)); })}</span>)}</div>
          {red("first")}
          <p className="text-base text-muted-foreground">Pick the first one. Its dates and price come next, and more can be added after that.</p>
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        {box("first_name", "Client's first name")}{box("last_name", "Client's last name")}
        {box("email", "Email", "name@example.com", "email")}{box("phone", "Phone", "", "tel")}
      </div>
      {sails && (
        <div className="grid gap-4 sm:grid-cols-2">
          {sea("cruise_line", "Cruise line")}{sea("ship_name", "Ship")}
          {sea("sail_date", "Sails", "", "date")}{sea("return_date", "Returns", "", "date")}
          {sea("embark_port", "Sails from (if you know it)", "Miami")}
        </div>
      )}
      {sails ? box("places", "Ports it visits (if you know them)", "Cozumel, Mexico; Nassau, Bahamas") : box("places", "Where they are going", "Orlando, FL; Cancun, Mexico")}
      <p className="text-base text-muted-foreground !mt-1">City and state, or city and country. More than one place? Put a semicolon between them.{sails ? "" : " The dates come from what is on the trip."}</p>
      <div className="space-y-2">
        <p className="text-base">Who else is going?</p>
        {others.map((_, i) => (
          <div key={i} className="grid gap-2 grid-cols-[1fr_1fr_auto]">
            {other(i, "first_name", "First name")}{other(i, "last_name", "Last name")}
            <button type="button" className={plain} onClick={() => setOthers((l) => l.filter((_p, j) => j !== i))}>Remove</button>
          </div>
        ))}
        {red("others")}
        <button type="button" className={plain} onClick={() => setOthers((l) => [...l, { first_name: "", last_name: "" }])}>Add a traveler</button>
      </div>
      <div className="flex gap-x-8 gap-y-3 flex-wrap">
        <div><div className="flex gap-2">{choice(stage === "prospect", "Prospect: quoted", () => setStage("prospect"))}{choice(stage === "sale", "Sale: booked", () => setStage("sale"))}</div>{red("stage")}</div>
        <div className="flex gap-2">{choice(lang === "en", "Emails in English", () => setLang("en"))}{choice(lang === "es", "In Spanish", () => setLang("es"))}</div>
      </div>
      {stop && !["first_name", "last_name", "email", "places", "others", "stage", "first", ...(sails ? Object.keys(NO_CRUISE) : [])].includes(stop.field ?? "") && <p className="text-base font-semibold text-red-500" role="alert">{stop.text}</p>}
      {same && (
        <div className="flex gap-3 flex-wrap">
          <button type="button" className={plain} onClick={() => void onOpen(same.id)}>Use "{same.name}"</button>
          <button type="button" className={plain} onClick={() => void go(true)}>Save this as a second trip</button>
        </div>
      )}
      <div className="flex gap-3 flex-wrap">
        <button type="button" className="text-base font-semibold px-5 py-2.5 rounded-md bg-primary text-primary-foreground" onClick={() => void go()} data-testid="new-trip-save">{saving ? "Saving…" : save}</button>
        {onCancel && <button type="button" className="text-base px-4 py-2.5 rounded-md border bg-card hover:bg-muted/40" onClick={onCancel}>Cancel</button>}
      </div>
    </div>
  );
}

const KIND: Record<string, string> = { flight: "Flight", hotel: "Hotel", transfer: "Transfer", car: "Car rental", ticket: "Tickets", package: "Air and hotel package", other: "Extra" };
const day = (d: string | null) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "long", day: "numeric", year: "numeric" }) : "");
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

/** What the PDF is, whose it is and where they are going, all read off it. Saving makes the trip and puts the ticked items on it. */
export function ReadTrip({ intakeId, pieces, warnings, who, start, onDone, onOpen }: {
  intakeId: string; pieces: QuotePiece[]; warnings: string[]; who: Who | null; /** from the lead this page was opened from */ start: NewTripStart;
  /** the trip is made; `waiting` = something from the PDF is still to be added there */ onDone: (id: string, waiting: boolean) => void; onOpen: (id: string) => void | Promise<void>;
}) {
  const [off, setOff] = useState<Set<number>>(new Set());
  const people = who?.travelers ?? [], lead = people[0];
  // opened from a lead, the lead is the client; the PDF's people are then the others, less the lead
  const client = { first_name: start.first_name || lead?.first_name || "", last_name: start.last_name || lead?.last_name || "" };
  const others = people.filter((p) => !samePerson(`${p.first_name} ${p.last_name}`, `${client.first_name} ${client.last_name}`));
  const made = async ({ id, quote_id }: Made) => {
    const put = pieces.map((p, n) => ({ p, n })).filter(({ n }) => !off.has(n));
    let waiting = put.length < pieces.length;
    if (put.length) {
      try {
        if (!quote_id) throw new Error("no proposal yet");
        await api(`/groups/${id}/interests/${quote_id}/booking`, "PUT", { trip: put.map(({ p, n }) => ({ id: crypto.randomUUID(), kind: p.kind, direction: "trip", name: p.name, provider: p.provider, from_place: p.from_place, to_place: p.to_place, starts_at: p.starts_at, ends_at: p.ends_at, about: p.about, confirmation: p.confirmation, price: p.price, per: p.per, ...(p.pkg ? { pkg: p.pkg } : {}), source: `${intakeId}:${n}` })) });
      } catch { waiting = true; }   // the trip is made and the PDF is on it: its items wait there to be checked and added
    }
    onDone(id, waiting);
  };
  return (
    <div className="space-y-5" data-testid="read-trip">
      {warnings.map((w) => <p key={w} className="text-base font-semibold text-red-500">{w}</p>)}
      {pieces.map((p, n) => (
        <div key={n} className="rounded-md border p-4 space-y-1">
          <div className="flex justify-between gap-3 flex-wrap"><p className="text-lg font-bold">{[KIND[p.kind] ?? "Extra", p.name ?? p.provider ?? null].filter(Boolean).join(": ")}</p><p className="text-lg font-bold">{p.price != null ? `${usd(p.price)}${p.per === "person" ? " each" : ""}` : <span className="text-red-500">no price read</span>}</p></div>
          <p className="text-base">{[p.from_place && p.to_place && p.from_place !== p.to_place ? `${p.from_place} to ${p.to_place}` : p.from_place, [day(p.starts_at), p.ends_at !== p.starts_at ? day(p.ends_at) : ""].filter(Boolean).join(" to ")].filter(Boolean).join(" · ")}</p>
          {p.about && <p className="text-base whitespace-pre-line text-muted-foreground">{p.about}</p>}
          {p.confirmation && <p className="text-base">Confirmation {p.confirmation}</p>}
          {p.notes.map((x) => <p key={x} className="text-base font-semibold text-red-500">{x}</p>)}
          {pieces.length > 1 && <label className="flex items-center gap-2 text-base pt-1"><input type="checkbox" className="w-5 h-5" checked={!off.has(n)} onChange={(e) => setOff((s) => { const x = new Set(s); if (e.target.checked) x.delete(n); else x.add(n); return x; })} /> Put this on the trip</label>}
        </div>
      ))}
      {!!who?.worked_out.length && <p className="text-base font-semibold text-amber-500">The PDF prints the city only. Check that {who.worked_out.join(" and ")} is right.</p>}
      <NewTripForm intakeId={intakeId} missing="Not in the PDF" onMade={made} onOpen={onOpen}
        start={{ ...client, email: start.email || who?.email || "", phone: start.phone || who?.phone || "", places: who?.places.join("; ") ?? "", others, stage: who?.stage ?? null, lang: start.lang, ...(start.lead_id ? { lead_id: start.lead_id } : {}) }} />
    </div>
  );
}
