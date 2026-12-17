// A trip with no cruise on it (Mark 2026-12-16, of selling trips with no cruise: "Yes, build it"): the client, where they are going and who else is
// coming. Saving makes the booking; its flights, hotels, cars and tickets go on the proposal next. The rules are server/src/lib/no-cruise.ts.
import { useRef, useState } from "react";
import { api, refusalOf } from "@/lib/group-api";

const input = "mt-1 w-full px-3 py-2 rounded-md border bg-card text-base";
const EMPTY = { first_name: "", last_name: "", email: "", phone: "", places: "", others: "" };
export type NewTripStart = Partial<typeof EMPTY> & { lead_id?: string };

export function NewTripForm({ start, onMade, onOpen, onCancel, save = "Start the trip" }: {
  start?: NewTripStart; save?: string;
  onMade: (id: string) => void | Promise<void>; /** the same client and place is on My Bookings already: use that one */ onOpen: (id: string) => void | Promise<void>; onCancel?: () => void;
}) {
  const [v, setV] = useState(() => { const { lead_id: _lead, ...given } = start ?? {}; return { ...EMPTY, ...given }; });
  const [stage, setStage] = useState<"prospect" | "sale">("prospect");
  const [lang, setLang] = useState<"en" | "es">("en");
  const [stop, setStop] = useState<{ field: string | null; text: string } | null>(null);
  const [same, setSame] = useState<{ id: string; name: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);   // a second press while the first is on its way does nothing

  const go = async (second = false) => {
    if (busy.current) return;
    busy.current = true; setSaving(true); setStop(null); setSame(null);
    try {
      const { places, others, ...client } = v;
      const made = await api<{ id: string }>("/bookings", "POST", { client, places, others: others.split("\n").map((x) => x.trim()).filter(Boolean), stage, lang, lead_id: start?.lead_id, ...(second ? { new_booking: true } : {}) });
      await onMade(made.id);
    } catch (e) {
      const why = refusalOf(e);
      if (why["same_booking"]) setSame(why["same_booking"]);
      setStop({ field: typeof why["field"] === "string" ? why["field"] : null, text: (e as Error).message });
    } finally { busy.current = false; setSaving(false); }
  };
  const wrong = (k: string) => stop?.field === k;
  const box = (k: keyof typeof EMPTY, label: string, hint = "", type = "text") => (
    <label className="block text-base">{label}
      <input className={`${input} ${wrong(k) ? "border-red-500" : ""}`} type={type} value={v[k]} placeholder={hint} onChange={(e) => setV((x) => ({ ...x, [k]: e.target.value }))} />
      {wrong(k) && <span className="block font-semibold text-red-500" role="alert">{stop!.text}</span>}
    </label>
  );
  const choice = (on: boolean, label: string, set: () => void) => <button type="button" aria-pressed={on} onClick={set} className={`text-base px-4 py-2 rounded-md border ${on ? "bg-primary text-primary-foreground" : "bg-card hover:bg-muted/40"}`}>{label}</button>;

  return (
    <div className="space-y-4" data-testid="new-trip">
      <div className="grid gap-4 sm:grid-cols-2">
        {box("first_name", "Client's first name")}{box("last_name", "Client's last name")}
        {box("email", "Email", "name@example.com", "email")}{box("phone", "Phone", "", "tel")}
      </div>
      {box("places", "Where they are going", "Orlando, FL; Cancun, Mexico")}
      <p className="text-base text-muted-foreground !mt-1">City and state, or city and country. More than one place? Put a semicolon between them. The dates come from the flights and hotels you add.</p>
      <label className="block text-base">Who else is going? First and last name, one to a line
        <textarea className={`${input} min-h-[4rem] ${wrong("others") ? "border-red-500" : ""}`} value={v.others} onChange={(e) => setV((x) => ({ ...x, others: e.target.value }))} />
        {wrong("others") && <span className="block font-semibold text-red-500" role="alert">{stop!.text}</span>}
      </label>
      <div className="flex gap-x-8 gap-y-3 flex-wrap">
        <div className="flex gap-2">{choice(stage === "prospect", "Prospect: quoted", () => setStage("prospect"))}{choice(stage === "sale", "Sale: booked", () => setStage("sale"))}</div>
        <div className="flex gap-2">{choice(lang === "en", "Emails in English", () => setLang("en"))}{choice(lang === "es", "In Spanish", () => setLang("es"))}</div>
      </div>
      {stop && !["first_name", "last_name", "email", "places", "others"].includes(stop.field ?? "") && <p className="text-base font-semibold text-red-500" role="alert">{stop.text}</p>}
      {same && (
        <div className="flex gap-3 flex-wrap">
          <button type="button" className="text-base px-4 py-2 rounded-md border bg-card hover:bg-muted/40" onClick={() => void onOpen(same.id)}>Use "{same.name}"</button>
          <button type="button" className="text-base px-4 py-2 rounded-md border bg-card hover:bg-muted/40" onClick={() => void go(true)}>Save this as a second trip</button>
        </div>
      )}
      <div className="flex gap-3 flex-wrap">
        <button type="button" className="text-base font-semibold px-5 py-2.5 rounded-md bg-primary text-primary-foreground" onClick={() => void go()} data-testid="new-trip-save">{saving ? "Saving…" : save}</button>
        {onCancel && <button type="button" className="text-base px-4 py-2.5 rounded-md border bg-card hover:bg-muted/40" onClick={onCancel}>Cancel</button>}
      </div>
    </div>
  );
}
