import React, { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { ArrowLeft, FileText, Loader2, CheckCircle2, AlertTriangle, RotateCw } from "lucide-react";
import { authHeaders } from "@/lib/auth-token";
import { useToast } from "@/hooks/use-toast";
import { NewTripForm, ReadTrip, type Who } from "@/components/new-trip";
import type { QuotePiece } from "@/components/supplier-quotes";
import { bookingsWith, nearTrip, someoneElse } from "@/lib/same-person";

// Enter a booking: drop the line's contract or quote → the server reads it →
// review what it read (each field says "from the document" or "not found") →
// Save opens the group file with cabins and the payment schedule built.

type Row = Record<string, any>;
/** The prepaid gratuities the server offers for a group quote that prints none: the cruise line's nightly rate times the nights, one amount per cabin category. */
type GratuityFill = { line: string; per_night: number; nights: number; amounts: Array<number | null>; higher?: Array<{ name: string; per_night: number }> };
type Intake = {
  id: string; booking_kind: "group" | "individual"; lang: "en" | "es" | "both"; filename: string;
  status: "queued" | "reading" | "extracting" | "ready" | "accepted" | "failed";
  text_chars: number | null; extracted: Row | null; error: string | null; group_id: string | null;
  model: string | null; created_at: string; updated_at: string;
};

/** A refused request: the server's own words as the message, and its whole answer (e.g. group_id on "Already accepted") on `body`. */
class ApiError extends Error {
  constructor(message: string, readonly body: Row = {}) { super(message); }
}

async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...authHeaders() },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await r.json().catch(() => ({}));
  if (r.status === 401) throw new Error("This browser's access token was not accepted. Open the sign-in link again.");
  if (!r.ok) throw new ApiError(json?.error || `Request failed (${r.status})`, json && typeof json === "object" ? json : {});
  return json as T;
}

const STATUS_TEXT: Record<Intake["status"], string> = {
  queued: "Waiting to start…",
  reading: "Reading the PDF…",
  extracting: "Picking out the booking details on the AI box. A full quote takes about two minutes; you can leave this page and come back.",
  ready: "Read. Check the details below.",
  accepted: "Saved to a group file.",
  failed: "Could not read this document.",
};

type Field = { key: string; label: string; type?: "text" | "date" | "number" | "lines" };
const FIELDS: Field[] = [
  { key: "cruise_line", label: "Cruise line" },
  { key: "ship_name", label: "Ship" },
  { key: "sail_date", label: "Sail date", type: "date" },
  { key: "return_date", label: "Return date", type: "date" },
  { key: "nights", label: "Nights", type: "number" },
  { key: "embark_port", label: "Sails from" },
  { key: "group_number", label: "Line's group number" },
  { key: "cabins_held", label: "Cabins held", type: "number" },
  { key: "deposit_per_person", label: "Deposit per person ($)", type: "number" },
  { key: "deposit_due", label: "Deposit deadline", type: "date" },
  { key: "names_due", label: "Names due to the line", type: "date" },
  { key: "final_payment_due", label: "Final payment deadline", type: "date" },
  { key: "line_protection", label: "Cruise line's protection plan, as quoted (e.g. MSC Vacation Protection: $89 per person)" },
  { key: "insurance_plans", label: "Allianz plans for this sailing, as quoted in AgentMax, one per line (e.g. OneTrip Prime: $129 per person); the paperwork shows them to pick from whenever the box cannot quote the traveler itself", type: "lines" },
  { key: "recall_date", label: "Unsold cabins go back", type: "date" },
  { key: "organizer_name", label: "Organizer" },
];

/** What only a group contract has: not asked on an individual booking (Mark 2026-12-09). */
const GROUP_ONLY = new Set(["group_number", "cabins_held", "names_due", "recall_date", "organizer_name"]);
type Client = { first_name: string; last_name: string; email: string; phone: string };
const NO_CLIENT: Client = { first_name: "", last_name: "", email: "", phone: "" };

const inputCls = "mt-1 w-full px-3 py-1.5 text-sm rounded-md border bg-card text-foreground";

/**
 * The confirmation form's starting values from a read. The file's name is offered from the group name the quote prints
 * ("Millham F/F 2027"), else built from the organizer, the ship and the sail month, as before. Mark can type over either.
 */
function seedForm(x: Row, printedName: string | null | undefined): Row {
  const printed = (printedName ?? "").trim() || (typeof x.group_name === "string" ? x.group_name.trim() : "");
  const guess = [x.organizer_name, x.ship_name, x.sail_date ? String(x.sail_date).slice(0, 7) : null].filter(Boolean).join(" — ");
  return { ...x, name: printed || guess };
}

type TransferRoute = "airport_to_hotel" | "hotel_to_port" | "port_to_airport";
const TRANSFER_ROUTES: Array<{ route: TransferRoute; label: string; direction: "pre" | "post"; from: string; to: string }> = [
  { route: "airport_to_hotel", label: "Airport → hotel", direction: "pre", from: "Airport", to: "Hotel" },
  { route: "hotel_to_port", label: "Hotel → cruise port", direction: "pre", from: "Hotel", to: "Cruise port" },
  { route: "port_to_airport", label: "Cruise port → airport", direction: "post", from: "Cruise port", to: "Airport" },
];
type Tri = "" | "yes" | "no";
type TravelForm = {
  air: { offered: boolean; included: Tri; description: string; from_city: string; price_per_person: string };
  hotel_before: { offered: boolean; included: Tri; name: string; city: string; nights: string; price_per_person: string };
  transfers: Array<{ route: TransferRoute; offered: boolean; included: Tri; provider: string; price_per_person: string }>;
};
const tri = (v: unknown): Tri => (v === "yes" || v === "no" ? v : v === true ? "yes" : v === false ? "no" : "");
const txt = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
/** The reader's travel_package (or a half-edited form) → the form's shape. */
function normalizeTravelForm(v: unknown): TravelForm {
  const x = (v && typeof v === "object" ? v : {}) as Row;
  const a = (x.air && typeof x.air === "object" ? x.air : null) as Row | null;
  const h = (x.hotel_before && typeof x.hotel_before === "object" ? x.hotel_before : null) as Row | null;
  const ts = Array.isArray(x.transfers) ? (x.transfers as Row[]) : [];
  return {
    air: { offered: a ? (a.offered ?? true) : false, included: tri(a?.included), description: txt(a?.description), from_city: txt(a?.from_city), price_per_person: txt(a?.price_per_person) },
    hotel_before: { offered: h ? (h.offered ?? true) : false, included: tri(h?.included), name: txt(h?.name), city: txt(h?.city), nights: txt(h?.nights), price_per_person: txt(h?.price_per_person) },
    transfers: TRANSFER_ROUTES.map((r) => {
      const t = ts.find((y) => y.route === r.route);
      return { route: r.route, offered: t ? (t.offered ?? true) : false, included: tri(t?.included), provider: txt(t?.provider), price_per_person: txt(t?.price_per_person) };
    }),
  };
}
/** The form → group_travel rows (group-level: no traveler, no cabin). Only offers that are switched on. */
function travelRows(tp: TravelForm): Row[] {
  const num = (s: string) => (s.trim() === "" ? null : Number(s));
  const inc = (t: Tri) => t === "yes";
  const rows: Row[] = [];
  // A hotel night is priced per room, a flight and a transfer per person; the group page says which (Mark 2026-10-20).
  if (tp.air.offered) rows.push({ kind: "flight", direction: "pre", provider: tp.air.description || null, from_place: tp.air.from_city || null, price_per_person: num(tp.air.price_per_person), price_unit: "person", included: inc(tp.air.included), source: "quote" });
  if (tp.hotel_before.offered) rows.push({ kind: "hotel", direction: "pre", provider: tp.hotel_before.name || null, from_place: tp.hotel_before.city || null, reference: tp.hotel_before.nights ? `${tp.hotel_before.nights} night${tp.hotel_before.nights === "1" ? "" : "s"}` : null, price_per_person: num(tp.hotel_before.price_per_person), price_unit: "room", included: inc(tp.hotel_before.included), source: "quote" });
  for (const t of tp.transfers) {
    if (!t.offered) continue;
    const r = TRANSFER_ROUTES.find((x) => x.route === t.route)!;
    rows.push({ kind: "transfer", direction: r.direction, provider: t.provider || null, from_place: r.from, to_place: r.to, price_per_person: num(t.price_per_person), price_unit: "person", included: inc(t.included), source: "quote" });
  }
  return rows;
}

/** 2027-02-24 → Wed, Feb 24, 2027 */
function day(d: string | null | undefined): string {
  if (!d) return "—";
  const t = new Date(`${d}T12:00:00Z`);
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}
/** A trip on My Bookings in one line: where or which ship, and when. */
const tripLine = (b: { name: string; no_cruise: boolean; places: string | null; ship: string | null; sail_date: string | null }) => [b.no_cruise ? b.places : b.ship, b.sail_date ? `${b.no_cruise ? "starts" : "sails"} ${day(b.sail_date.slice(0, 10))}` : null].filter(Boolean).join(", ") || b.name;
const usd = (n: unknown) => (typeof n === "number" ? `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "—");

export default function GroupIntake() {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  // Opened from a lead (?lead=…, Mark 2026-12-05): the cruise line's confirmation for that person. It is an individual booking, and once
  // saved the lead points at the booking file.
  const leadId = useMemo(() => new URLSearchParams(window.location.search).get("lead"), []);
  // Dropped on a booking (?booking=…, Mark 2026-12-16): a newer confirmation or quote. Saving brings that booking up to date; no second one is made.
  const [booking, setBooking] = useState<string | null>(() => new URLSearchParams(window.location.search).get("booking"));
  const [bookingName, setBookingName] = useState<string | null>(null);
  const [onTrip, setOnTrip] = useState<string[] | null>(null);   // who is on that booking; null until it is read
  // the save was refused because the document belongs to a booking on file: which one, and whether a second booking is allowed
  const [same, setSame] = useState<{ id: string; name: string; by: "number" | "client" } | null>(null);
  // My Bookings opens this page as an individual booking too (?kind=individual).
  // Opened as one client's trip, the page never asks "group or individual".
  const [onlyTrips] = useState(() => !!(leadId || booking || new URLSearchParams(window.location.search).get("kind") === "individual"));
  const [kind, setKind] = useState<"group" | "individual">(() => (leadId || booking || new URLSearchParams(window.location.search).get("kind") === "individual" ? "individual" : "group"));
  // An individual booking (Mark 2026-12-09): a sale or a prospect, and who the client is, carried onto the booking and the lead list.
  const [stage, setStage] = useState<"sale" | "prospect" | null>(null);
  const [client, setClient] = useState<Client>(NO_CLIENT);
  const setC = (k: keyof Client, v: string) => setClient((c) => ({ ...c, [k]: v }));
  useEffect(() => {
    if (!booking) return;
    api<{ booking: { name: string; stage: "sale" | "prospect"; client: { name: string } | null }; travelers: Array<{ is_lead: boolean; name: string; email: string | null; phone: string | null }> }>(`/bookings/${booking}`).then((r) => {
      setBookingName(r.booking.client?.name || r.booking.name);
      setOnTrip(r.travelers.map((x) => x.name).filter(Boolean));
      if (r.booking.stage === "sale") setStage((s) => s ?? "sale");
      const t = r.travelers.find((x) => x.is_lead) ?? r.travelers[0];
      if (t) setClient((c) => ({ ...c, email: c.email || t.email || "", phone: c.phone || t.phone || "" }));
    }).catch(() => setBookingName(null));
  }, [booking]);
  // Opened from a lead: the lead's name, email and phone start the client box.
  useEffect(() => {
    if (!leadId) return;
    api<{ leads: Array<{ id: string; name: string; email: string; phone: string | null }> }>("/leads").then((r) => {
      const l = r.leads.find((x) => x.id === leadId);
      if (!l) return;
      const [first, ...rest] = l.name.split(" ");
      setClient((c) => ({ first_name: c.first_name || first || "", last_name: c.last_name || rest.join(" "), email: c.email || l.email || "", phone: c.phone || l.phone || "" }));
    }).catch(() => undefined);
  }, [leadId]);
  const [lang, setLang] = useState<"en" | "es" | "both">("en");
  const [uploading, setUploading] = useState(false);
  // The read is kept in the address (?intake=…) so leaving the page, or a reload,
  // comes back to the same document instead of an empty drop zone.
  const [intakeId, setIntakeIdState] = useState<string | null>(() => new URLSearchParams(window.location.search).get("intake"));
  const setIntakeId = (id: string | null) => {
    setIntakeIdState(id);
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("intake", id); else url.searchParams.delete("intake");
    window.history.replaceState(null, "", url);
  };
  const [form, setForm] = useState<Row>({});
  // The intake's updated_at when the form was filled from it: a later one means the server read the quote again.
  const [seededAt, setSeededAt] = useState<string | null>(null);
  // Prepaid gratuities per person, one box per cabin category of a group quote (Mark 2027-01-01). Set here, because the cruise line's
  // group contract prints no amount; on Save the server puts them into the prices (lib/quote-service-charge.ts). A new read starts empty,
  // or with the cruise line's nightly rate the server offers (MSC: $17 a night, Mark 2027-01-02), for him to check, change or clear.
  const [gratuities, setGratuities] = useState<string[]>([]);
  useEffect(() => { setGratuities([]); }, [intakeId]);
  const fillGratuities = (fill: GratuityFill | null | undefined) => setGratuities(fill ? fill.amounts.map((a) => (typeof a === "number" && a > 0 ? String(a) : "")) : []);
  const [saving, setSaving] = useState(false);
  // What Save answered: the opened group (a link to it stays on the page if the jump to it does not happen) or the server's refusal.
  const [saved, setSaved] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // The form field the server's refusal names (a date later than the sailing): the message is written under that field as well.
  const [saveField, setSaveField] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const { data, refetch } = useQuery<{ intake: Intake; found: string[]; group_name?: string | null; gratuity_fill?: GratuityFill | null }>({
    queryKey: ["group-intake", intakeId],
    queryFn: () => api(`/groups/intake/${intakeId}`),
    enabled: !!intakeId,
    refetchInterval: (q) => {
      const s = q.state.data?.intake.status;
      // A read that is finished is still checked every 10 seconds: the server can re-read the quote (the retry route) while the
      // form is open, and the form would keep the old values (Mark's Millham F/F 2027 quote, 2026-10-19).
      if (saved || s === "failed" || s === "accepted") return false;
      return s === "ready" ? 10_000 : 2500;
    },
    refetchIntervalInBackground: true,
  });
  const intake = data?.intake;
  const found = new Set(data?.found ?? []);
  // the cruise line's own printed facts on a single booking's confirmation (lib/ncl-confirmation.ts), when the read has them
  const confirmation = (form.confirmation && typeof form.confirmation === "object" ? form.confirmation : null) as Row | null;
  const shownKeys = [...FIELDS.map((f) => f.key), "cabin_categories", "amenities", "guest_inclusions", "itinerary", "allotment_reviews", "cancellation_schedule", "travel_package"];
  const foundShown = shownKeys.filter((k) => found.has(k)).length;

  // A flight, hotel, car or ticket PDF, told by its words (Mark 2026-12-16: "it didnt recognize what type of booking it was"). On a booking it goes
  // straight to that booking's extras, where it is read and waits to be checked; with no booking yet it starts a new trip, filled in from the PDF
  // (Mark 2026-12-17: "It should only say new trip then read the info"), and a client already on My Bookings is offered their trip.
  const supplier = intake?.booking_kind === "individual" && intake.extracted?.reads === "pieces";
  const toExtras = (id: string) => { toast({ title: "Added to the trip", description: "It is under Flights, hotels, extras for you to check." }); navigate(`/bookings?open=${id}&show=extras`); };
  useEffect(() => { if (supplier && intake?.group_id && !saved) toExtras(intake.group_id); }, [supplier, intake?.group_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const looks = typeof intake?.extracted?.looks === "string" ? (intake.extracted.looks as string) : "flight, hotel, car or tickets";
  const asking = !!supplier && !intake?.group_id && intake?.status === "ready";
  const { data: mine, error: mineError } = useQuery<{ bookings: Array<{ id: string; name: string; closed: boolean; ship: string | null; places: string | null; no_cruise: boolean; sail_date: string | null; return_date: string | null; people: string[]; client: { name: string } | null }> }>({ queryKey: ["bookings-for-pdf"], queryFn: () => api("/bookings"), enabled: asking });
  const openBookings = (mine?.bookings ?? []).filter((b) => !b.closed);
  const who = (supplier && intake?.extracted?.who ? intake.extracted.who : null) as Who | null;
  const pdfDays = ((intake?.extracted?.pieces ?? []) as QuotePiece[]).flatMap((p) => [p.starts_at, p.ends_at]);
  const named = bookingsWith(openBookings.filter((b) => nearTrip(b, pdfDays)), (who?.travelers ?? []).map((p) => `${p.first_name} ${p.last_name}`));
  const [byHand, setByHand] = useState(false);   // no PDF yet: the client and the place are typed
  const [others, setOthers] = useState(false);   // the list of every open trip, for a PDF that belongs to one of them
  const [switching, setSwitching] = useState(false);
  const [switchStop, setSwitchStop] = useState<string | null>(null);
  const readAs = async (as: "cruise" | "pieces", onto?: string | null) => {
    if (!intakeId || switching) return;
    setSwitching(true); setSwitchStop(null);
    try {
      const r = await api<{ booking_id: string | null }>(`/groups/intake/${intakeId}/read-as`, "POST", { as, ...(onto ? { booking_id: onto } : {}) });
      setForm({}); setSeededAt(null); setSaveError(null);
      if (as === "pieces" && r.booking_id) toExtras(r.booking_id); else await refetch();
    } catch (e) { setSwitchStop((e as Error).message); } finally { setSwitching(false); }
  };

  // a PDF dropped before the reader asked who it is for (before 2026-12-17) is read once more, so its form is filled in too
  useEffect(() => { if (asking && !intake?.extracted?.who && !(intake?.extracted?.pieces ?? []).length && !(intake?.extracted?.warnings ?? []).length) void readAs("pieces"); }, [asking]); // eslint-disable-line react-hooks/exhaustive-deps
  const tripMade = (id: string, waiting: boolean) => {
    setSaved(id);
    toast({ title: "Trip saved", description: waiting ? "On My Bookings. What is not on the trip yet is waiting under Flights, hotels, extras." : "On My Bookings." });
    navigate(`/bookings?open=${id}${waiting ? "&show=extras" : ""}`);
  };

  // When the reader finishes, seed the form from what it read.
  useEffect(() => {
    if (intake?.status === "ready" && intake.extracted && intake.extracted.reads !== "pieces" && Object.keys(form).length === 0) {
      setForm(seedForm(intake.extracted, data?.group_name));
      setSeededAt(intake.updated_at);
      fillGratuities(intake.booking_kind === "individual" ? null : data?.gratuity_fill);
      // the first guest the confirmation names is the client, unless a lead already filled the name in
      const first = Array.isArray(intake.extracted.travelers) ? (intake.extracted.travelers as Row[])[0] : null;
      if (intake.booking_kind === "individual" && first) {
        setClient((c) => ({ ...c, first_name: c.first_name || String(first.first_name ?? ""), last_name: c.last_name || String(first.last_name ?? "") }));
        // the file is named for the client: "Smith — Norwegian Aqua — 2027-02"
        const x = intake.extracted;
        // ships often come off the confirmation in capitals ("NORWEGIAN AQUA"): name the file in ordinary case
        const ship = x.ship_name ? String(x.ship_name).toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase()) : null;
        const name = [first.last_name, ship, x.sail_date ? String(x.sail_date).slice(0, 7) : null].filter(Boolean).join(" — ");
        if (name) setForm((f) => ({ ...f, name }));
      }
    }
  }, [intake?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".pdf")) { toast({ variant: "destructive", title: "PDF only", description: "Drop the contract or quote as a PDF." }); return; }
    setUploading(true);
    try {
      const b64 = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result));
        r.onerror = () => reject(new Error("Could not read the file"));
        r.readAsDataURL(file);
      });
      const res = await api<{ intake: Intake }>("/groups/intake", "POST", { booking_kind: kind, lang, filename: file.name, data: b64, ...(kind === "individual" && booking ? { booking_id: booking } : {}) });
      setForm({});
      setSeededAt(null);
      setSaved(null);
      setSaveError(null);
      setIntakeId(res.intake.id);
    } catch (e) {
      toast({ variant: "destructive", title: "Upload failed", description: (e as Error).message });
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const set = (k: string, v: unknown) => { setForm((f) => ({ ...f, [k]: v })); setSaveField((f) => (f === k ? null : f)); };
  // Air, hotel before and transfers (Mark 2026-10-10): prefilled from the quote when it prints them, typed in otherwise.
  const tp: TravelForm = normalizeTravelForm(form.travel_package);
  const setTp = (next: TravelForm) => set("travel_package", next);
  const setAir = (k: keyof TravelForm["air"], v: unknown) => setTp({ ...tp, air: { ...tp.air, [k]: v } });
  const setHotel = (k: keyof TravelForm["hotel_before"], v: unknown) => setTp({ ...tp, hotel_before: { ...tp.hotel_before, [k]: v } });
  const setTransfer = (route: TransferRoute, k: "included" | "provider" | "price_per_person", v: unknown) =>
    setTp({ ...tp, transfers: tp.transfers.map((t) => (t.route === route ? { ...t, [k]: v } : t)) });

  const individual = (intake?.booking_kind ?? kind) === "individual";
  // Another client's document on this trip (Mark 2026-12-17): said in red before anything is saved, and saving it takes a press that says so.
  const onDocument = (Array.isArray(form.travelers) ? (form.travelers as Row[]) : []).map((t) => [t.first_name, t.middle_name, t.last_name].filter(Boolean).join(" ")).filter(Boolean);
  const wrongClient = individual && !!booking && !same && !saved && someoneElse(onTrip ?? [], onDocument);
  /** The prepaid gratuities typed for one cabin category, in dollars per person (0 when the box is empty or not an amount). */
  const gratuityOf = (i: number): number => { const n = Number(gratuities[i]); return gratuities[i] && Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; };
  const save = async (how?: { onto?: string; second?: boolean }) => {
    if (!intakeId) return;
    const onto = how?.onto ?? booking;
    if (individual && !stage) {
      setSaveField("stage");
      setSaveError('Pick "Sale" or "Prospect" at the top of the page, then press Save again.');
      return;
    }
    if (individual && booking && !how?.onto && !onTrip) { setSaveError("The people on this trip could not be read, so the names were not compared. Reload the page, then press Update again."); return; }
    setSaving(true);
    setSaveError(null);
    setSame(null);
    try {
      const group: Row = { name: form.name, lang: form.lang ?? lang };
      for (const f of FIELDS) {
        const v = form[f.key];
        group[f.key] = v === "" || v === undefined ? null : f.type === "number" ? Number(v) : v;
      }
      group.notes = form.notes ?? null;
      group.itinerary = form.itinerary ?? [];
      group.amenities = form.amenities ?? [];
      group.inclusions = form.guest_inclusions ?? [];
      const travel = travelRows(tp);
      const extra = individual ? { stage, client, lead_id: leadId, ...(onto ? { booking_id: onto } : {}), ...(how?.second ? { new_booking: true } : {}) } : {};
      const service_charges = individual ? undefined : (Array.isArray(form.cabin_categories) ? form.cabin_categories : []).map((_: unknown, i: number) => gratuityOf(i) || null);
      const r = await api<{ group: Row; cabins: number; payments: number; travel: number; lead_id?: string | null; updated?: boolean; notes?: string[] }>(`/groups/intake/${intakeId}/accept`, "POST", { group, travel, ...(service_charges ? { service_charges } : {}), ...extra });
      // The group exists from here on. Keep a link to it on the page, then go there; if the jump does not happen the link is what is left.
      setSaved(String(r.group.id));
      if (r.updated) {
        // what changed is read on the booking itself (My Bookings shows it once), not in a message that fades
        try { sessionStorage.setItem(`saf_booking_notes:${r.group.id}`, JSON.stringify(r.notes ?? [])); } catch { /* the booking is saved either way */ }
        toast({ title: "Booking updated" });
        navigate(`/bookings?open=${r.group.id}`);
        return;
      }
      if (individual) {
        // the server put the client on the lead list (or linked the lead this page was opened from)
        toast({ title: stage === "sale" ? "Sale saved" : "Prospect saved", description: r.lead_id ? "On My Bookings, and on the Leads page." : "On My Bookings. No email was typed, so the client is not on the Leads page yet." });
        navigate(`/bookings?open=${r.group.id}`);
        return;
      }
      toast({ title: "Group file opened", description: `${r.cabins} cabin${r.cabins === 1 ? "" : "s"} and ${r.payments} payment line${r.payments === 1 ? "" : "s"} created.` });
      navigate(`/groups/${r.group.id}`);
    } catch (e) {
      const already = (e as ApiError).body?.group_id;
      const found = (e as ApiError).body?.same_booking;
      if (found && typeof found === "object") setSame(found as { id: string; name: string; by: "number" | "client" });
      if (already) {
        // "Already accepted": an earlier Save did create the group (the page never showed it). Offer it instead of an error.
        setSaved(String(already));
        navigate(individual ? `/bookings?open=${already}` : `/groups/${already}`);
      } else {
        const message = (e as Error).message;
        const field = (e as ApiError).body?.field;
        setSaveField(typeof field === "string" && (FIELDS.some((f) => f.key === field) || field === "stage" || field === "client_email") ? field : null);
        setSaveError(message);
        toast({ variant: "destructive", title: "Not saved", description: message });
      }
    } finally {
      setSaving(false);
    }
  };

  const retry = async () => {
    if (!intakeId) return;
    try { await api(`/groups/intake/${intakeId}/retry`, "POST", {}); setForm({}); setSeededAt(null); await refetch(); }
    catch (e) { toast({ variant: "destructive", title: "Could not retry", description: (e as Error).message }); }
  };

  // Save needs a name; when the button is faded the reason is written beside it.
  const canSave = !saving && (!!booking || !!String(form.name ?? "").trim());
  // The quote was read again on the server after this form was filled (another tab, the retry route): the form still holds the old read.
  const rereadAt = intake?.status === "ready" && seededAt && intake.updated_at !== seededAt ? new Date(intake.updated_at) : null;
  const reload = async () => {
    const r = await refetch();
    const d = r.data;
    if (d?.intake.status === "ready" && d.intake.extracted) {
      setForm(seedForm(d.intake.extracted, d.group_name));
      setSeededAt(d.intake.updated_at);
      fillGratuities(d.intake.booking_kind === "individual" ? null : d.gratuity_fill);
    } else {
      toast({ variant: "destructive", title: "Not ready yet", description: "The server is still reading this quote. Try again in a moment." });
    }
  };
  const busy = intake && (intake.status === "queued" || intake.status === "reading" || intake.status === "extracting");
  // Minutes since the upload, so a long read shows progress instead of a bare spinner.
  const [, tick] = useState(0);
  useEffect(() => { if (!busy) return; const t = setInterval(() => tick((n) => n + 1), 15_000); return () => clearInterval(t); }, [busy]);
  const minutes = intake ? Math.floor((Date.now() - Date.parse(intake.created_at)) / 60_000) : 0;
  const cats: Row[] = Array.isArray(form.cabin_categories) ? form.cabin_categories : [];
  const list = (k: string): Row[] => (Array.isArray(form[k]) ? form[k] : []);
  const warnings: string[] = Array.isArray(form.warnings) ? form.warnings : [];
  const reviews = list("allotment_reviews");
  const penalties = list("cancellation_schedule");
  const deadlines = list("deadlines");
  const extraPrices = cats.some((c) => c.commissionable_fare != null || c.price_third_fourth_adult != null);
  // A price with the typed gratuities in it, as it will be saved. The junior child (under 2) pays none.
  const withGratuity = (price: unknown, i: number): unknown => (typeof price === "number" ? Math.round((price + gratuityOf(i)) * 100) / 100 : price);
  const anyGratuity = !individual && cats.some((_, i) => gratuityOf(i) > 0);
  const setGratuity = (i: number, v: string) => setGratuities((g) => { const next = cats.map((_, k) => g[k] ?? ""); next[i] = v; return next; });
  // The boxes still hold exactly what was filled in for him: say where the figure came from.
  const fill = !individual ? data?.gratuity_fill ?? null : null;
  const asFilled = !!fill && anyGratuity && cats.every((_, i) => gratuityOf(i) === (fill.amounts[i] ?? 0));
  const sameGratuity = cats.length > 0 && cats.every((_, i) => (gratuities[i] ?? "") === (gratuities[0] ?? "")) ? (gratuities[0] ?? "") : "";
  // Why a date field is blank, when the document explains it.
  const hint = (key: string): string | null =>
    key === "deposit_due" && form.deposit_timing === "at_booking" ? "due when each cabin is booked; the document sets no calendar date"
      : key === "final_payment_due" && form.final_payment_days_before ? `${form.final_payment_days_before} days before sailing`
      : key === "recall_date" && reviews.length ? "the last review date below"
      : null;

  return (
    <div className="space-y-6 max-w-5xl">
      <div>
        {kind === "individual"
          ? <Link href="/bookings"><span className="text-xs text-muted-foreground flex items-center gap-1 cursor-pointer hover:text-foreground"><ArrowLeft className="w-3.5 h-3.5" /> My Bookings</span></Link>
          : <Link href="/groups"><span className="text-xs text-muted-foreground flex items-center gap-1 cursor-pointer hover:text-foreground"><ArrowLeft className="w-3.5 h-3.5" /> All groups</span></Link>}
        <h2 className="text-xl font-bold tracking-tight mt-1">{booking ? `A new confirmation or quote${bookingName ? ` for ${bookingName}` : ""}` : kind === "individual" ? "New trip" : "Enter a booking"}</h2>
        <p className="text-sm text-muted-foreground mt-0.5">{booking ? "Drop any confirmation or quote for this trip: a cruise, flight, hotel, car rental or tickets. The type is worked out for you. Check what was read, then save: anything left blank keeps what the booking already has." : kind === "individual"
          ? byHand ? "Type in the client and what you are booking." : "Drop any confirmation or quote: a cruise, flight, hotel, car rental or tickets. The type, the client and the details are read from it for you to check before anything is saved."
          : "Drop the cruise line's contract or quote. The details are read out of it for you to check before anything is saved."}</p>
      </div>

      <Card className="p-4">
        <CardContent className="p-0 space-y-4">
          {kind === "individual" && !booking && (!intakeId || intake?.status === "failed") && !uploading && (
            <div className="grid gap-3 sm:grid-cols-2" data-testid="how">
              {([[false, "Read it from a PDF", "The client, dates and price are filled in for you."], [true, "Type it in myself", "No PDF needed."]] as const).map(([hand, label, what]) => (
                <button key={label} aria-pressed={byHand === hand} onClick={() => { if (byHand === hand && !intakeId) return; setIntakeId(null); setByHand(hand); }}
                  className={`text-left px-4 py-3 rounded-md border-2 ${byHand === hand ? "border-primary bg-primary text-primary-foreground" : "bg-card hover:bg-muted/40"}`}>
                  <span className="block text-lg font-bold">{label}</span><span className="block text-base">{what}</span>
                </button>
              ))}
            </div>
          )}
          <div className="flex gap-6 flex-wrap">
            {!onlyTrips && <div>
              <div className="text-xs text-muted-foreground mb-1">What is this?</div>
              <div className="flex rounded-md border overflow-hidden">
                {(["group", "individual"] as const).map((k) => (
                  <button key={k} onClick={() => setKind(k)} disabled={!!intakeId || !!booking}
                    className={`px-4 py-1.5 text-sm capitalize ${kind === k ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground"}`}>
                    {k === "group" ? "Group booking" : "Individual booking"}
                  </button>
                ))}
              </div>
            </div>}
            {kind === "individual" && (!!booking || (intake?.status === "ready" && !supplier)) && (
              <div>
                <div className="text-xs text-muted-foreground mb-1">Sale or prospect?</div>
                <div className={`flex rounded-md border overflow-hidden${saveError && saveField === "stage" ? " border-red-500" : ""}`} data-testid="intake-stage">
                  {([["sale", "Sale: it's booked"], ["prospect", "Prospect: a quote they're considering"]] as const).map(([v, label]) => (
                    <button key={v} onClick={() => { setStage(v); setSaveField((f) => (f === "stage" ? null : f)); }} aria-pressed={stage === v}
                      className={`px-4 py-1.5 text-sm ${stage === v ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground"}`}>{label}</button>
                  ))}
                </div>
                {saveError && saveField === "stage" && <span role="alert" className="block mt-1 text-xs text-red-600">{saveError}</span>}
              </div>
            )}
            {!supplier && !byHand && <div>
              <div className="text-xs text-muted-foreground mb-1">Client language</div>
              <div className="flex rounded-md border overflow-hidden">
                {([["en", "English"], ["es", "Spanish"], ["both", "Both"]] as const).map(([v, label]) => (
                  <button key={v} onClick={() => setLang(v)} disabled={!!intakeId}
                    className={`px-4 py-1.5 text-sm ${lang === v ? "bg-primary text-primary-foreground" : "bg-card text-muted-foreground"}`}>{label}</button>
                ))}
              </div>
            </div>}
          </div>

          {!intakeId && !byHand && (
            <label
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); void pick(e.dataTransfer.files?.[0]); }}
              className="flex flex-col items-center justify-center gap-2 border-2 border-dashed rounded-lg px-6 py-10 cursor-pointer hover:border-foreground/40"
            >
              {uploading ? <Loader2 className="w-6 h-6 animate-spin" /> : <FileText className="w-6 h-6 text-muted-foreground" />}
              <span className="text-sm">{uploading ? "Uploading…" : "Drop the PDF here, or click to choose it"}</span>
              <span className="text-xs text-muted-foreground">PDF only, up to 20 MB. It is stored privately and filed on the {kind === "individual" ? "booking" : "group"}.</span>
              <input ref={fileRef} type="file" accept="application/pdf" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
            </label>
          )}
          {byHand && (
            <NewTripForm typed key={client.first_name + client.email} start={{ ...client, lang: lang === "es" ? "es" : "en", stage: "prospect", ...(leadId ? { lead_id: leadId } : {}) }}
              onMade={({ id, first }) => { setSaved(id); toast({ title: "Client saved", description: "Now fill in the details and press Save." }); navigate(`/bookings?open=${id}${first ? `&show=add-${first}` : ""}`); }} onOpen={(id) => navigate(`/bookings?open=${id}`)} />
          )}

          {intake && (
            <div className="flex items-center gap-2 text-sm">
              {busy && <Loader2 className="w-4 h-4 animate-spin" />}
              {intake.status === "ready" && <CheckCircle2 className="w-4 h-4 text-green-500" />}
              {intake.status === "failed" && <AlertTriangle className="w-4 h-4 text-red-500" />}
              <span className="font-medium">{intake.filename}</span>
              <span className="text-muted-foreground">— {asking ? `${looks[0]!.toUpperCase()}${looks.slice(1)}. Check what was read below.` : supplier && busy ? `${looks[0]!.toUpperCase()}${looks.slice(1)}. Reading the client, the dates and the price. This takes about a minute.` : STATUS_TEXT[intake.status]}{busy && minutes >= 1 ? ` (${minutes} min so far)` : ""}</span>
              {intake.status === "ready" && intake.model && <span className="text-muted-foreground">Read by: {intake.model}</span>}
              {intake.status === "failed" && (
                <>
                  <span className="text-red-600">{intake.error}</span>
                  <button onClick={retry} className="ml-2 flex items-center gap-1 text-xs px-2 py-1 rounded border"><RotateCw className="w-3 h-3" /> Try again</button>
                </>
              )}
              {intake.status === "accepted" && intake.group_id && <Link href={individual ? `/bookings?open=${intake.group_id}` : `/groups/${intake.group_id}`}><span className="text-sm text-primary underline cursor-pointer">{individual ? "Open the booking" : "Open the group file"}</span></Link>}
              {!busy && <button onClick={() => { setIntakeId(null); setForm({}); setSeededAt(null); setSaved(null); setSaveError(null); setOthers(false); setSwitchStop(null); if (!leadId) setClient(NO_CLIENT); }} className="ml-auto text-xs px-2 py-1 rounded border">Start over</button>}
            </div>
          )}
        </CardContent>
      </Card>

      {asking && !saved && (
        <>
          {named.map(({ booking: b, who: found }) => (
            <Card key={b.id} className="border-2 border-amber-500/60" data-testid="already-a-client">
              <CardContent className="p-4 flex items-center justify-between gap-4 flex-wrap">
                <p className="text-base"><b>{found.join(" and ")}</b> {found.length === 1 ? "is" : "are"} already on this trip: {tripLine(b)}. Does this belong to it?</p>
                <button onClick={() => void readAs("pieces", b.id)} className="text-base font-semibold px-4 py-2 rounded-md border bg-card hover:bg-muted/40">Yes, add it to that trip</button>
              </CardContent>
            </Card>
          ))}
          <Card>
            <CardContent className="p-4 space-y-4">
              <p className="text-lg font-bold">{named.length ? "Or save it as a new trip" : "Check it, then save the trip"}</p>
              <ReadTrip key={`${intake!.id}:${intake!.updated_at}:${client.first_name}`} intakeId={intake!.id} pieces={(intake!.extracted?.pieces ?? []) as QuotePiece[]} warnings={(intake!.extracted?.warnings ?? []) as string[]} who={who}
                start={{ first_name: client.first_name, last_name: client.last_name, email: client.email, phone: client.phone, lang: (intake!.lang ?? lang) === "es" ? "es" : "en", ...(leadId ? { lead_id: leadId } : {}) }} onDone={tripMade} onOpen={(id) => navigate(`/bookings?open=${id}`)} />
            </CardContent>
          </Card>
          <div className="space-y-2">
            {openBookings.length > 0 && <button onClick={() => setOthers((v) => !v)} aria-expanded={others} className="block text-base underline" data-testid="other-trips">It belongs to a trip I already have</button>}
            {others && (
              <div className="flex flex-col gap-2 max-h-96 overflow-y-auto">
                {openBookings.map((b) => (
                  <button key={b.id} onClick={() => void readAs("pieces", b.id)} className="text-left px-4 py-2 rounded-md border bg-card hover:bg-muted/40">
                    <span className="block text-base font-semibold">{b.client?.name || b.name}</span><span className="block text-sm text-muted-foreground">{tripLine(b)}</span>
                  </button>
                ))}
              </div>
            )}
            <button onClick={() => void readAs("cruise", booking)} className="block text-base underline">Wrong type? Read it as a cruise</button>
            {(switchStop || mineError) && <p className="text-base font-semibold text-red-500" role="alert">{switchStop ?? (mineError as Error).message}</p>}
          </div>
        </>
      )}

      {intake?.status === "ready" && individual && !supplier && !saved && Object.keys(form).length > 0 && (
        <p className="text-base">Wrong type? <button onClick={() => void readAs("pieces", booking)} className="underline font-semibold" data-testid="not-the-cruise">Read it as a flight, hotel, car or tickets</button>{switchStop && <span className="block font-semibold text-red-500" role="alert">{switchStop}</span>}</p>
      )}

      {intake?.status === "ready" && Object.keys(form).length > 0 && (
        <>
          {rereadAt && !Number.isNaN(rereadAt.getTime()) && (
            <Card className="border-amber-500/60">
              <div className="px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-2 text-sm">
                  <RotateCw className="w-4 h-4 text-amber-500 shrink-0" />
                  <span>This quote was re-read on the server at {rereadAt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })} — reload to see the new values (your unsaved edits would be lost)</span>
                </div>
                <button onClick={() => void reload()} className="text-sm px-4 py-1.5 rounded-md bg-primary text-primary-foreground">Reload</button>
              </div>
            </Card>
          )}
          {wrongClient && (
            <Card className="border-2 border-red-600" data-testid="wrong-client">
              <CardContent className="p-4 space-y-3">
                <p className="text-lg font-bold text-red-500" role="alert">Check the client: nobody on this document is on this trip.</p>
                <p className="text-base">The document is for <b>{onDocument.join(", ")}</b>. This trip is for <b>{(onTrip ?? []).join(", ")}</b>.</p>
                <p className="text-base">Updating would add the people on the document to this trip, with their booking number and prices. Nothing has been saved yet.</p>
                <button onClick={() => navigate(`/bookings?open=${booking}`)} className="text-base font-semibold px-4 py-2 rounded-md border bg-card hover:bg-muted/40">Wrong client: go back to the trip, save nothing</button>
              </CardContent>
            </Card>
          )}
          {warnings.length > 0 && (
            <Card className="border-amber-500/60">
              <div className="px-4 py-3 border-b flex items-center gap-2"><AlertTriangle className="w-4 h-4 text-amber-500" /><h3 className="font-semibold">Check these against the PDF</h3></div>
              <ul className="list-disc pl-9 pr-4 py-3 text-sm space-y-1">{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
            </Card>
          )}
          <Card>
            <div className="px-4 py-3 border-b flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h3 className="font-semibold">What the document says</h3>
                <p className="text-xs text-muted-foreground mt-0.5">{foundShown} of {shownKeys.length} fields found. Anything marked "not found" is blank on purpose — fill it in if you know it.</p>
              </div>
              <div className="flex flex-col items-end gap-1 max-w-md">
                {saved ? (
                  <Link href={individual ? `/bookings?open=${saved}` : `/groups/${saved}`}>
                    <span className="inline-block text-sm px-4 py-1.5 rounded-md bg-green-600 text-white cursor-pointer">{individual ? "Saved — open the booking" : "Saved — open the group file"}</span>
                  </Link>
                ) : (
                  <div className="flex items-center gap-3">
                    {!canSave && <span className="text-xs text-muted-foreground">{saving ? "Saving…" : individual ? "Type a booking file name first" : "Type a group file name first"}</span>}
                    <button onClick={() => void save()} disabled={!canSave}
                      className={`text-sm px-4 py-1.5 rounded-md disabled:opacity-50 ${wrongClient ? "bg-red-700 text-white" : "bg-primary text-primary-foreground"}`}>
                      {wrongClient ? "Different client, update this trip anyway" : booking ? "Update the booking" : individual ? "Save the booking" : "Save and open the group file"}
                    </button>
                  </div>
                )}
                {saveError && <p className="text-xs text-red-600 text-right" role="alert">Not saved: {saveError}</p>}
                {same && (
                  <div className="flex gap-2 flex-wrap justify-end" data-testid="intake-same-booking">
                    <button disabled={saving} onClick={() => { setBooking(same.id); void save({ onto: same.id }); }} className="text-sm px-4 py-1.5 rounded-md bg-primary text-primary-foreground disabled:opacity-50">Update that booking</button>
                    {same.by === "client" && <button disabled={saving} onClick={() => void save({ second: true })} className="text-sm px-4 py-1.5 rounded-md border disabled:opacity-50">Save as a second booking</button>}
                  </div>
                )}
              </div>
            </div>
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-x-4 gap-y-3 p-4">
              {individual && (
                <div className="sm:col-span-2 lg:col-span-3 rounded-md border p-3" data-testid="intake-client">
                  <div className="text-sm font-semibold mb-1">The client</div>
                  <p className="text-xs text-muted-foreground mb-2">The name starts from the first guest on the document{leadId ? " and the lead this page was opened from" : ""}. The email is where their documents go, and it puts them on the Leads page.</p>
                  <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <label className="text-xs text-muted-foreground">First name<input className={inputCls} value={client.first_name} onChange={(e) => setC("first_name", e.target.value)} /></label>
                    <label className="text-xs text-muted-foreground">Last name<input className={inputCls} value={client.last_name} onChange={(e) => setC("last_name", e.target.value)} /></label>
                    <label className="text-xs text-muted-foreground">Email<input className={`${inputCls}${saveError && saveField === "client_email" ? " border-red-500" : ""}`} type="email" value={client.email} onChange={(e) => setC("email", e.target.value)} placeholder="name@example.com" />
                      {saveError && saveField === "client_email" && <span role="alert" className="block mt-1 text-xs text-red-600">{saveError}</span>}</label>
                    <label className="text-xs text-muted-foreground">Phone<input className={inputCls} type="tel" value={client.phone} onChange={(e) => setC("phone", e.target.value)} /></label>
                  </div>
                </div>
              )}
              {!booking && (<label className="text-xs text-muted-foreground sm:col-span-2 lg:col-span-3">
                {individual ? "Booking file name" : "Group file name"} {data?.group_name ? <span className="text-green-600">· offered from the quote's group name; change it if you like</span> : <span className="text-amber-600">(you choose)</span>}
                <input className={inputCls} value={form.name ?? ""} onChange={(e) => set("name", e.target.value)} placeholder="Type a name for this file" />
              </label>)}
              {FIELDS.filter((f) => !individual || !GROUP_ONLY.has(f.key)).map((f) => (
                <label key={f.key} className="text-xs text-muted-foreground">
                  {f.label} {found.has(f.key) ? <span className="text-green-600">· from the document{hint(f.key) ? ` (${hint(f.key)})` : ""}</span>
                    : hint(f.key) ? <span className="text-sky-600">· {hint(f.key)}</span> : <span className="text-amber-600">· not found</span>}
                  {f.type === "lines"
                    ? <textarea className={`${inputCls}${saveError && saveField === f.key ? " border-red-500" : ""}`} rows={3} value={form[f.key] ?? ""} onChange={(e) => set(f.key, e.target.value)} />
                    : <input className={`${inputCls}${saveError && saveField === f.key ? " border-red-500" : ""}`} type={f.type === "date" ? "date" : f.type === "number" ? "number" : "text"}
                        value={form[f.key] ?? ""} onChange={(e) => set(f.key, e.target.value)} />}
                  {saveError && saveField === f.key && <span role="alert" className="block mt-1 text-xs text-red-600">{saveError}</span>}
                </label>
              ))}
              <label className="text-xs text-muted-foreground sm:col-span-2 lg:col-span-3">
                Notes {found.has("notes") ? <span className="text-green-600">· from the document</span> : <span>(yours; saved on the group file)</span>}
                <textarea className={inputCls} rows={3} value={form.notes ?? ""} onChange={(e) => set("notes", e.target.value)} />
              </label>
            </div>
          </Card>

          <Card>
            <div className="px-4 py-3 border-b"><h3 className="font-semibold">Cabin categories and prices {found.has("cabin_categories") ? <span className="text-xs text-green-600 font-normal">· from the document</span> : <span className="text-xs text-amber-600 font-normal">· not found</span>}</h3></div>
            {!individual && cats.length > 0 && (
              <div className="px-4 py-3 border-b bg-amber-50/60 dark:bg-amber-950/20" data-testid="intake-gratuities">
                <label className="text-sm font-medium block">Prepaid gratuities per person ($)
                  <input className={`${inputCls} max-w-[10rem] block`} type="number" step="0.01" min="0" placeholder={anyGratuity && !sameGratuity ? "by cabin" : "0.00"} value={sameGratuity}
                    onChange={(e) => setGratuities(cats.map(() => e.target.value))} data-testid="intake-gratuities-all" />
                </label>
                <p className="text-xs text-muted-foreground mt-1" data-testid="intake-gratuities-note">{asFilled && fill
                  ? `Filled in for you at $${fill.per_night} a night for ${fill.nights} ${fill.nights === 1 ? "night" : "nights"}${(fill.higher ?? []).map((h) => `, and $${h.per_night} a night for ${h.name}`).join("")}, because ${fill.line} prints no amount on a group contract. Check it, and change or clear it if this sailing is different. The prices below have the prepaid gratuities in them, and that is how they are saved. A junior child (under 2) pays none. A cabin type with its own amount, such as a Yacht Club suite: change its box in the table.`
                  : anyGratuity
                  ? "The prices below have the prepaid gratuities in them, and that is how they are saved. A junior child (under 2) pays none. A cabin type with its own amount, such as a Yacht Club suite: change its box in the table."
                  : "The cruise line's price does not include prepaid gratuities, and a group contract prints no amount for them. Type what you prepay per person for the whole cruise and it is added into each price below. Leave it empty when the group's price does not include gratuities."}</p>
              </div>
            )}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b bg-muted/30 text-muted-foreground">
                  <th className="text-left px-3 py-2">Type</th><th className="text-left px-3 py-2">Code</th><th className="text-right px-3 py-2">Cabins</th>
                  <th className="text-right px-3 py-2">Price per person</th>
                  {extraPrices && <><th className="text-right px-3 py-2">3rd/4th adult</th><th className="text-right px-3 py-2">3rd/4th child</th><th className="text-right px-3 py-2">Junior child</th></>}
                  {!individual && <th className="text-right px-3 py-2">Prepaid gratuities</th>}
                  {extraPrices && <><th className="text-right px-3 py-2">Commissionable fare</th><th className="text-right px-3 py-2">Non-comm. fare</th><th className="text-right px-3 py-2">Taxes</th></>}
                  <th className="text-right px-3 py-2">Deposit per person</th>
                </tr></thead>
                <tbody className="divide-y divide-border">
                  {cats.length === 0 && <tr><td colSpan={12} className="px-3 py-4 text-muted-foreground">None listed. {kind === "group" ? `${form.cabins_held || 0} held cabin(s) will be opened without a type.` : "One cabin will be opened."}</td></tr>}
                  {cats.map((c, i) => (
                    <tr key={i}><td className="px-3 py-2">{c.category ?? "—"}</td><td className="px-3 py-2">{c.code ?? "—"}</td><td className="px-3 py-2 text-right">{c.count ?? "—"}</td>
                      <td className="px-3 py-2 text-right font-medium">{usd(withGratuity(c.price_per_person, i))}</td>
                      {extraPrices && <><td className="px-3 py-2 text-right">{usd(withGratuity(c.price_third_fourth_adult, i))}</td><td className="px-3 py-2 text-right">{usd(withGratuity(c.price_child, i))}</td><td className="px-3 py-2 text-right">{usd(c.price_junior_child)}</td></>}
                      {!individual && <td className="px-3 py-2 text-right"><input className="w-24 px-2 py-1 text-sm text-right rounded-md border bg-card text-foreground" type="number" step="0.01" min="0" placeholder="0.00"
                        aria-label={`Prepaid gratuities per person, ${c.category ?? c.code ?? `row ${i + 1}`}`} value={gratuities[i] ?? ""} onChange={(e) => setGratuity(i, e.target.value)} /></td>}
                      {extraPrices && <><td className="px-3 py-2 text-right text-muted-foreground">{usd(c.commissionable_fare)}</td><td className="px-3 py-2 text-right text-muted-foreground">{usd(c.ncf)}</td><td className="px-3 py-2 text-right text-muted-foreground">{usd(c.taxes)}</td></>}
                      <td className="px-3 py-2 text-right">{usd(c.deposit_per_person)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="px-3 py-2 text-xs text-muted-foreground">Prices are per person with taxes and fees in{anyGratuity ? ", and the prepaid gratuities in the boxes above" : ""}. {individual && typeof form.total_price === "number" && form.total_price > 0 ? <>The booking is saved at the document's own total, <b className="text-foreground">{usd(form.total_price)}</b>.</> : "On the file each cabin is priced for two guests."} Adjust {individual ? "it" : "any cabin"} afterward.</p>
          </Card>

          <Card>
            <div className="px-4 py-3 border-b"><h3 className="font-semibold">Air, hotel before and transfers {found.has("travel_package") ? <span className="text-xs text-green-600 font-normal">· from the document</span> : <span className="text-xs text-amber-600 font-normal">· not in the document — type what {kind === "individual" ? "the client is getting" : "you offer the group"}</span>}</h3></div>
            <CardContent className="p-4 space-y-4 text-sm">
              <div className="grid md:grid-cols-2 gap-4">
                <div className="rounded-md border p-3 space-y-2">
                  <label className="flex items-center gap-2 font-medium"><input type="checkbox" checked={tp.air.offered} onChange={(e) => setAir("offered", e.target.checked)} /> Airfare</label>
                  {tp.air.offered && <>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="text-xs text-muted-foreground">From city<input className={inputCls} value={tp.air.from_city} onChange={(e) => setAir("from_city", e.target.value)} /></label>
                      <label className="text-xs text-muted-foreground">Price per person ($)<input className={inputCls} type="number" step="0.01" value={tp.air.price_per_person} onChange={(e) => setAir("price_per_person", e.target.value)} /></label>
                    </div>
                    <label className="text-xs text-muted-foreground">Airline / details<input className={inputCls} value={tp.air.description} onChange={(e) => setAir("description", e.target.value)} /></label>
                    <label className="text-xs text-muted-foreground">Included in the cruise price?<select className={inputCls} value={tp.air.included} onChange={(e) => setAir("included", e.target.value)}><option value="">—</option><option value="yes">Yes, included</option><option value="no">No, add-on</option></select></label>
                  </>}
                </div>
                <div className="rounded-md border p-3 space-y-2">
                  <label className="flex items-center gap-2 font-medium"><input type="checkbox" checked={tp.hotel_before.offered} onChange={(e) => setHotel("offered", e.target.checked)} /> Hotel the night before</label>
                  {tp.hotel_before.offered && <>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="text-xs text-muted-foreground">Hotel<input className={inputCls} value={tp.hotel_before.name} onChange={(e) => setHotel("name", e.target.value)} /></label>
                      <label className="text-xs text-muted-foreground">City<input className={inputCls} value={tp.hotel_before.city} onChange={(e) => setHotel("city", e.target.value)} /></label>
                      <label className="text-xs text-muted-foreground">Nights<input className={inputCls} type="number" min="1" value={tp.hotel_before.nights} onChange={(e) => setHotel("nights", e.target.value)} /></label>
                      <label className="text-xs text-muted-foreground">Price per room ($)<input className={inputCls} type="number" step="0.01" value={tp.hotel_before.price_per_person} onChange={(e) => setHotel("price_per_person", e.target.value)} /></label>
                    </div>
                    <label className="text-xs text-muted-foreground">Included in the cruise price?<select className={inputCls} value={tp.hotel_before.included} onChange={(e) => setHotel("included", e.target.value)}><option value="">—</option><option value="yes">Yes, included</option><option value="no">No, add-on</option></select></label>
                  </>}
                </div>
              </div>
              <div className="rounded-md border p-3 space-y-2">
                <div className="font-medium">Transfers</div>
                {tp.transfers.map((t) => {
                  const r = TRANSFER_ROUTES.find((x) => x.route === t.route)!;
                  return (
                    <div key={t.route} className="grid md:grid-cols-4 gap-2 items-end">
                      <label className="flex items-center gap-2"><input type="checkbox" checked={t.offered} onChange={(e) => setTp({ ...tp, transfers: tp.transfers.map((y) => (y.route === t.route ? { ...y, offered: e.target.checked } : y)) })} /> {r.label}</label>
                      {t.offered ? <>
                        <label className="text-xs text-muted-foreground">Company<input className={inputCls} value={t.provider} onChange={(e) => setTransfer(t.route, "provider", e.target.value)} /></label>
                        <label className="text-xs text-muted-foreground">Price per person ($)<input className={inputCls} type="number" step="0.01" value={t.price_per_person} onChange={(e) => setTransfer(t.route, "price_per_person", e.target.value)} /></label>
                        <label className="text-xs text-muted-foreground">Included?<select className={inputCls} value={t.included} onChange={(e) => setTransfer(t.route, "included", e.target.value)}><option value="">—</option><option value="yes">Yes, included</option><option value="no">No, add-on</option></select></label>
                      </> : <div className="md:col-span-3 text-xs text-muted-foreground">Not offered.</div>}
                    </div>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground">Saved on the group file under Flights, hotels and transfers (as the group's offer, not per traveler) and shown on the group page and in the marketing package.</p>
            </CardContent>
          </Card>

          <div className="grid md:grid-cols-2 gap-4">
            <Card>
              <div className="px-4 py-3 border-b"><h3 className="font-semibold">When the line takes cabins back {reviews.length ? <span className="text-xs text-green-600 font-normal">· from the document</span> : <span className="text-xs text-amber-600 font-normal">· not found</span>}</h3></div>
              <table className="w-full text-sm">
                <thead><tr className="border-b bg-muted/30 text-muted-foreground"><th className="text-left px-3 py-2">Date</th><th className="text-right px-3 py-2">Days before sailing</th><th className="text-right px-3 py-2">Unsold cabins taken back</th></tr></thead>
                <tbody className="divide-y divide-border">
                  {reviews.length === 0 && <tr><td colSpan={3} className="px-3 py-4 text-muted-foreground">The document lists no review dates.</td></tr>}
                  {reviews.map((r, i) => (
                    <React.Fragment key={i}>
                      <tr><td className="px-3 py-2">{day(r.date)}</td><td className="px-3 py-2 text-right">{r.days_before ?? "—"}</td><td className="px-3 py-2 text-right">{r.percent_retaken != null ? `${r.percent_retaken}%` : "—"}</td></tr>
                      {r.note && <tr><td colSpan={3} className="px-3 pb-2 text-xs text-muted-foreground">{r.note}</td></tr>}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </Card>
            <Card>
              <div className="px-4 py-3 border-b"><h3 className="font-semibold">Cancellation charges {penalties.length ? <span className="text-xs text-green-600 font-normal">· from the document</span> : <span className="text-xs text-amber-600 font-normal">· not found</span>}</h3></div>
              <table className="w-full text-sm">
                <thead><tr className="border-b bg-muted/30 text-muted-foreground"><th className="text-left px-3 py-2">Cancel between</th><th className="text-right px-3 py-2">Days before sailing</th><th className="text-left px-3 py-2">Charge</th></tr></thead>
                <tbody className="divide-y divide-border">
                  {penalties.length === 0 && <tr><td colSpan={3} className="px-3 py-4 text-muted-foreground">The document lists no cancellation schedule.</td></tr>}
                  {penalties.length > 0 && penalties[0]!.from_date && <tr><td className="px-3 py-2">Before {day(penalties[0]!.from_date)}</td><td className="px-3 py-2 text-right">{penalties[0]!.from_days + 1} or more</td><td className="px-3 py-2">No charge stated</td></tr>}
                  {penalties.map((r, i) => (
                    <tr key={i}><td className="px-3 py-2">{day(r.from_date)} and {day(r.to_date)}</td><td className="px-3 py-2 text-right">{r.from_days} to {r.to_days}</td><td className="px-3 py-2">{r.penalty ?? (r.percent != null ? `${r.percent}%` : "—")}</td></tr>
                  ))}
                </tbody>
              </table>
              {form.cancellation_note && <p className="px-3 py-2 text-xs text-muted-foreground">{form.cancellation_note}</p>}
            </Card>
          </div>

          {deadlines.length > 0 && (
            <Card>
              <div className="px-4 py-3 border-b"><h3 className="font-semibold">Other deadlines in the document</h3></div>
              <table className="w-full text-sm">
                <tbody className="divide-y divide-border">
                  {deadlines.map((d, i) => (
                    <tr key={i}><td className="px-3 py-2 whitespace-nowrap align-top">{day(d.date)}</td><td className="px-3 py-2 whitespace-nowrap align-top text-muted-foreground">{d.days_before} days before</td><td className="px-3 py-2">{d.text}</td></tr>
                  ))}
                </tbody>
              </table>
            </Card>
          )}

          <div className="grid md:grid-cols-1 gap-4">
            <Card>
              <div className="px-4 py-3 border-b"><h3 className="font-semibold">Amenities and itinerary</h3></div>
              <CardContent className="p-4 space-y-3 text-sm">
                <div>
                  <div className="text-xs text-muted-foreground mb-1">Included for every guest (the perks the page and the marketing show) {found.has("guest_inclusions") ? "· from the document" : "· not found — add them below, one per line"}</div>
                  <textarea className={inputCls} rows={3} value={((form.guest_inclusions as string[] | undefined) ?? []).join("\n")} onChange={(e) => set("guest_inclusions", e.target.value.split("\n").map((x) => x.trim()).filter(Boolean))} placeholder={"Premium drinks package\nWi-Fi, one device, first two guests"} />
                  {Array.isArray(form.addons) && form.addons.length > 0 && (
                    <div className="mt-2 text-xs rounded-md border p-2">
                      <div className="text-muted-foreground mb-1">Paid add-ons on this booking, on top of the cabin · from the document</div>
                      {(form.addons as Array<{ name: string; price: number; qty: number; total: number; includes?: string[]; includes_checked_on?: string }>).map((a) => (
                        <div key={a.name} className="text-sm">
                          {a.name}: ${a.price.toFixed(2)} × {a.qty} = ${a.total.toFixed(2)}
                          {a.includes?.length ? <div className="text-xs text-muted-foreground">Includes, from our package table{a.includes_checked_on ? ` (checked ${a.includes_checked_on})` : ""}: {a.includes.join(" · ")}. Added to the list above.</div>
                            : <div className="text-xs text-muted-foreground">Not in our package table yet: what it includes is not listed above.</div>}
                        </div>
                      ))}
                      {form.discount_per_person ? <div className="text-sm text-muted-foreground mt-1">Discount on the cabin fare: ${Number(form.discount_per_person).toFixed(2)}</div> : null}
                    </div>
                  )}
                  <div className="text-xs text-muted-foreground mb-1 mt-3">Organizer amenities (your side; never shown to guests) {found.has("amenities") ? "· from the document" : "· not found"}</div>
                  {(form.amenities ?? []).length === 0 ? <p className="text-muted-foreground">None listed.</p> : <ul className="list-disc pl-5">{(form.amenities as string[]).map((a, i) => <li key={i}>{a}</li>)}</ul>}
                </div>
                <div>
                  <div className="text-xs text-muted-foreground mb-1">Itinerary {found.has("itinerary") ? "· from the document" : "· not found"}</div>
                  {(form.itinerary ?? []).length === 0 ? <p className="text-muted-foreground">Not in the document; the sailings data can fill it later.</p> : (
                    <ol className="list-decimal pl-5">{(form.itinerary as Row[]).map((s, i) => <li key={i}>{s.port ?? "—"}{s.date ? ` · ${s.date}` : ""}{s.arrive || s.depart ? ` (${[s.arrive, s.depart].filter(Boolean).join("–")})` : ""}</li>)}</ol>
                  )}
                </div>
                {Array.isArray(form.travelers) && form.travelers.length > 0 && (
                  <div>
                    <div className="text-xs text-muted-foreground mb-1">Travelers named</div>
                    <ul className="list-disc pl-5">{(form.travelers as Row[]).map((t, i) => <li key={i}>{[
                      [t.first_name, t.middle_name, t.last_name].filter(Boolean).join(" "),
                      typeof t.age === "number" ? `age ${t.age}` : null,
                      t.loyalty_number ? `${t.loyalty_program ?? "loyalty"} ${t.loyalty_number}${t.loyalty_tier ? ` (${String(t.loyalty_tier).toLowerCase()})` : ""}` : null,
                    ].filter(Boolean).join(" · ")}</li>)}</ul>
                  </div>
                )}
                {/* A single booking's confirmation (Mark 2026-12-05): the facts the cruise line printed that the fields above have no box for.
                    Shown for checking; they are saved onto the booking file from the read itself. */}
                {(form.booking_number || form.cabin_number || typeof form.total_price === "number" || confirmation) && (
                  <div data-testid="intake-confirmation">
                    <div className="text-xs text-muted-foreground mb-1">From the confirmation</div>
                    <ul className="list-disc pl-5">
                      {form.booking_number && <li>Reservation {String(form.booking_number)}</li>}
                      {form.cabin_number && <li>Stateroom {String(form.cabin_number)}{(form.cabin_categories as Row[] | undefined)?.[0]?.code ? ` · category ${(form.cabin_categories as Row[])[0]!.code}` : ""}</li>}
                      {typeof form.total_price === "number" && <li>Total for the booking {usd(form.total_price)}</li>}
                      {confirmation?.booking_date && <li>Booked {String(confirmation.booking_date)}</li>}
                      {(confirmation?.payment_schedule as Row[] | undefined)?.map((p, i) => <li key={`s${i}`}>{String(p.label ?? "Payment").toLowerCase().replace(/^./, (c) => c.toUpperCase())} due {String(p.due_date ?? "")}: {usd(p.amount)}</li>)}
                      {(confirmation?.payments_applied as Row[] | undefined)?.map((p, i) => <li key={`p${i}`}>Paid {usd(p.amount)} on {String(p.paid_on ?? "")}{p.method ? ` by ${p.method}` : ""}</li>)}
                      {Array.isArray(confirmation?.promo_codes) && confirmation.promo_codes.length > 0 && <li>Promo codes: {(confirmation.promo_codes as string[]).join(", ")}</li>}
                      {Array.isArray(confirmation?.special_requests) && confirmation.special_requests.length > 0 && <li>Special requests: {(confirmation.special_requests as string[]).join("; ")}</li>}
                    </ul>
                    {Array.isArray(confirmation?.price_lines) && confirmation.price_lines.length > 0 && (
                      <table className="mt-2 text-sm">
                        <thead><tr><th className="text-left pr-4 font-medium">Price line</th><th className="text-right pr-4 font-medium">Total</th>
                          {((confirmation.price_lines as Row[])[0]!.per_guest as number[] | undefined ?? []).map((_, i) => <th key={i} className="text-right pr-4 font-medium">Guest {i + 1}</th>)}</tr></thead>
                        <tbody>{(confirmation.price_lines as Row[]).map((l, i) => (
                          <tr key={i}><td className="pr-4">{String(l.label)}</td><td className="text-right pr-4">{usd(l.total)}</td>
                            {((l.per_guest as number[] | undefined) ?? []).map((n, j) => <td key={j} className="text-right pr-4">{usd(n)}</td>)}</tr>
                        ))}</tbody>
                      </table>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
