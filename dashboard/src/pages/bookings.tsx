import React, { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "wouter";
import { Card } from "@/components/ui/card";
import { ask } from "@/components/confirm";
import { api } from "@/lib/group-api";
import { BookingForm } from "./group-booking";
import { NewTripForm } from "@/components/new-trip";

// My Bookings (Mark 2026-12-09: "I need to be able to add individual bookings now ... mark it as a sale or prospect ... I will need
// something on the dashboard to review my bookings and be able to send the documentation to the client, with choices of which documents
// to send"). Every individual booking, sale or prospect. Picking one shows the trip, the money, the travelers, the PDFs on file and the
// emails sent, and the box that sends the client the documents Mark ticks. The rules are server/src/lib/bookings.ts.

// The path (Mark 2026-12-16, of Lead → Quote → Client answers → Book and send paperwork → Signed → Reminders → Closed: "Yes, that matches"): every
// booking shows the step it is on and the one thing it needs next. The rules are server/src/lib/booking-path.ts; the quote is the group's own quote
// screen (group-booking.tsx), opened here.

type Stage = "sale" | "prospect";
type PathAction = "sale" | "file" | "quote" | "confirmation" | "documents" | "payments" | "close";
type Path = { steps: string[]; step: number; status: string; next: string; on: "mark" | "client" | "done"; action: PathAction | null; also: string[] };
const yourMove = (p: Path) => p.on === "mark" || p.also.length > 0;
type Booking = {
  id: string; name: string; stage: Stage; status: string;
  client: { id: string; name: string; email: string | null; phone: string | null } | null; travelers: number;
  cruise_line: string | null; ship: string | null; sail_date: string | null; return_date: string | null; nights: number | null; embark_port: string | null;
  booking_number: string | null; cabin_num: string | null; category: string | null; category_code: string | null;
  /** a trip with no cruise on it, and where it goes */ no_cruise: boolean; places: string | null;
  extras_total: number; total: number | null; paid: number; next_payment: { kind: string; amount: number; due_date: string | null } | null;
  paperwork: { signed: number; required: number; sent: boolean }; last_sent: { at: string; subject: string; to: string } | null;
  lead_id: string | null; created_at: string; path: Path;
  closed: boolean; closed_as: "travel-completed" | "not-booking" | null; trip_end: string | null;
};
type SignChoice = { key: string; title: string; standard: boolean; locked: boolean; signed: boolean; not_for: string | null };
type ReadChoice = { id: string; title: string; detail: string | null };
type Traveler = {
  id: string; name: string; is_lead: boolean; email: string | null; phone: string | null; dob: string | null; home: string | null; lang: string;
  form_sent_at: string | null; form_submitted_at: string | null; docs_sent_at: string | null; advisor_signed: boolean;
  sign: SignChoice[]; chosen: string[]; read: ReadChoice[];
};
type Detail = {
  booking: Booking; quote_id: string | null; itinerary: Array<{ port?: string; date?: string }>; inclusions: string[]; travelers: Traveler[];
  payments: Array<{ id: string; kind: string; amount: number; due_date: string | null; paid_at: string | null }>;
  documents: Array<{ id: string; kind: string; title: string; created_at: string }>;
  signatures: Array<{ traveler_id: string; title: string; signed_at: string }>;
  messages: Array<{ id: string; template: string; to: string; subject: string; status: string; at: string; error: string | null }>;
  advisor_name: string;
};

const STAGE_LABEL: Record<Stage, string> = { sale: "Sale: booked", prospect: "Prospect: quoted" };
const closedLabel = (b: { stage: Stage }) => (b.stage === "sale" ? "Closed: travel completed" : "Closed: not booking");
const CLOSED_SEND = 'This booking is closed. Press "Reopen the booking" first.';
const todayIso = () => new Date().toISOString().slice(0, 10);
const day = (d: string | null | undefined) => {
  if (!d) return "—";
  const t = new Date(`${d.slice(0, 10)}T12:00:00Z`);
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
};
const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—");
const usd = (n: number | null | undefined) => (typeof n === "number" ? n.toLocaleString("en-US", { style: "currency", currency: "USD" }) : "—");
const btn = "text-base px-4 py-2 rounded-md border bg-card hover:bg-muted/40 disabled:opacity-50";
const input = "mt-1 w-full px-3 py-2 rounded-md border bg-card text-base";
const INFO_FORM = "15-emergency-contact-form";
const KIND: Record<string, string> = { deposit: "Deposit", final: "Final payment", other: "Payment" };

export default function Bookings() {
  const [list, setList] = useState<Booking[] | null>(null);
  const [filter, setFilter] = useState<"open" | Stage | "closed">("open");
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(window.location.search).get("open"));
  const [detail, setDetail] = useState<Detail | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);   // the form for a trip with no cruise

  const load = () => api<{ bookings: Booking[] }>("/bookings").then((r) => { setList(r.bookings); setListError(null); }).catch((e: Error) => { setList([]); setListError(e.message); });
  const loadOne = (id: string) => api<Detail>(`/bookings/${id}`).then(setDetail).catch((e: Error) => setListError(e.message));
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    setDetail(null);
    const url = new URL(window.location.href);
    if (open) { url.searchParams.set("open", open); void loadOne(open); } else url.searchParams.delete("open");
    window.history.replaceState(null, "", url);
  }, [open]);
  const refresh = async () => { await load(); if (open) await loadOne(open); };

  // Closed bookings (a trip that is over, a prospect not booking) sit under Closed; every other view is the open ones.
  const shown = useMemo(() => (list ?? []).filter((b) => (filter === "closed" ? b.closed : !b.closed && (filter === "open" || b.stage === filter))), [list, filter]);
  const count = (s: Stage) => (list ?? []).filter((b) => !b.closed && b.stage === s).length;
  const completed = (list ?? []).filter((b) => b.closed).length;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold">My Bookings</h1>
          <p className="text-base text-muted-foreground">
            Individual bookings, sales and prospects. Pick one to review it and send the client their documents.
            {list !== null && ` ${count("sale")} ${count("sale") === 1 ? "sale" : "sales"}, ${count("prospect")} ${count("prospect") === 1 ? "prospect" : "prospects"}, ${completed} closed.`}
          </p>
        </div>
        <div className="flex gap-3 flex-wrap">
          <Link href="/groups/new?kind=individual"><span className="inline-block text-base px-4 py-2 rounded-md bg-primary text-primary-foreground cursor-pointer" data-testid="bookings-new">Add a booking (drop the confirmation)</span></Link>
          <button className={btn} aria-expanded={adding} onClick={() => setAdding((v) => !v)} data-testid="bookings-new-trip">New trip, no cruise</button>
        </div>
      </div>
      {adding && (
        <Card className="p-4 space-y-3 border-2 border-primary/40">
          <p className="text-lg font-bold">A new trip with no cruise</p>
          <NewTripForm onCancel={() => setAdding(false)} onOpen={(id) => { setAdding(false); setFilter("open"); setOpen(id); }} onMade={async (id) => { await load(); setAdding(false); setFilter("open"); setOpen(id); }} />
        </Card>
      )}
      {listError && <p className="text-base font-medium text-red-500" role="alert">{listError}</p>}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]">
        <Card className="p-3">
          <div className="flex rounded-md border overflow-hidden" role="group" aria-label="Show">
            {([["open", "Open"], ["sale", "Sales"], ["prospect", "Prospects"], ["closed", "Closed"]] as const).map(([v, label]) => (
              <button key={v} onClick={() => setFilter(v)} aria-pressed={filter === v}
                className={`flex-1 px-3 py-2 text-base ${filter === v ? "bg-primary text-primary-foreground" : "bg-card"}`}>{label}</button>
            ))}
          </div>
          <ul className="mt-2 divide-y max-h-[70vh] overflow-auto" data-testid="bookings-list">
            {shown.map((b) => (
              <li key={b.id}>
                <button className={`w-full text-left px-2 py-2.5 rounded-md hover:bg-muted/40 ${open === b.id ? "bg-muted/50" : ""}`} onClick={() => setOpen(b.id)} aria-pressed={open === b.id}>
                  <span className="block text-base font-semibold">{b.client?.name || b.name}</span>
                  <span className="block text-sm text-muted-foreground">{[b.no_cruise ? b.places : b.ship, b.sail_date ? `${b.no_cruise ? "starts" : "sails"} ${day(b.sail_date)}` : null].filter(Boolean).join(" · ") || b.name}</span>
                  <span className="block text-sm text-muted-foreground">
                    {b.closed ? closedLabel(b) : STAGE_LABEL[b.stage]}{b.booking_number ? ` · #${b.booking_number}` : ""}
                  </span>
                  {!b.closed && (
                    <span className="block text-sm mt-0.5">
                      {yourMove(b.path) && <span className="inline-block rounded px-2 py-0.5 mr-1.5 text-xs font-semibold bg-red-600 text-white">Your move</span>}
                      {b.path.status}
                    </span>
                  )}
                </button>
              </li>
            ))}
            {list === null && <li className="px-2 py-4 text-base text-muted-foreground">Loading…</li>}
            {list !== null && shown.length === 0 && (
              <li className="px-2 py-4 text-base text-muted-foreground">{list.length === 0 ? "No individual bookings yet. Press \"Add a booking\" and drop the cruise line's confirmation, or press \"New trip, no cruise\"." : filter === "closed" ? "Nothing closed yet. A sale moves here when it is closed after the trip, a prospect when it is closed as not booking." : "None here. Pick Open above."}</li>
            )}
          </ul>
        </Card>
        <Card className="p-4">
          {!open && <p className="text-base text-muted-foreground">Pick a booking to review it.</p>}
          {open && !detail && <p className="text-base text-muted-foreground">Loading…</p>}
          {detail && <BookingReview key={detail.booking.id} d={detail} onChanged={refresh} />}
        </Card>
      </div>
    </div>
  );
}

function BookingReview({ d, onChanged }: { d: Detail; onChanged: () => Promise<void> }) {
  const b = d.booking;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const [, go] = useLocation();
  // the quote screen is open while a prospect is being quoted; on a sale it opens when asked for
  // ?show=extras: a flight, hotel, car or ticket PDF was dropped on this booking; open where it is waiting
  const [extras] = useState(() => new URLSearchParams(window.location.search).get("show") === "extras");
  const [quoteOpen, setQuoteOpen] = useState((b.stage === "prospect" && !b.closed) || extras);
  useEffect(() => {
    if (!extras) return;
    const url = new URL(window.location.href); url.searchParams.delete("show"); window.history.replaceState(null, "", url);
    let tries = 0;
    const t = window.setInterval(() => { const at = document.getElementById("supplier-quotes"); if (at || ++tries > 40) { window.clearInterval(t); at?.scrollIntoView({ behavior: "smooth", block: "start" }); } }, 200);
    return () => window.clearInterval(t);
  }, [extras]);
  // what the last dropped document changed, said once on the booking it changed
  const [notes, setNotes] = useState<string[] | null>(() => {
    try { const k = `saf_booking_notes:${b.id}`, v = sessionStorage.getItem(k); if (v === null) return null; sessionStorage.removeItem(k); const n = JSON.parse(v); return Array.isArray(n) ? n.map(String) : null; } catch { return null; }
  });
  const show = (id: string) => window.setTimeout(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  const dropHref = `/groups/new?kind=individual&booking=${b.id}`;
  const ACT: Record<PathAction, { label: string; run: () => void }> = {
    sale: { label: "Sale: they are booking it", run: () => void setStage("sale") },
    file: { label: "Open the full booking file", run: () => go(`/groups/${b.id}/details/travelers`) },
    quote: { label: b.no_cruise ? "Open the proposal" : "Open the quote", run: () => { setQuoteOpen(true); show("booking-quote"); } },
    confirmation: { label: "Drop the new confirmation or quote", run: () => go(dropHref) },
    documents: { label: "Choose and send the documents", run: () => show("booking-send") },
    payments: { label: "See the payments", run: () => show("booking-money") },
    close: { label: b.stage === "sale" ? "Close the booking: travel completed" : "Close: not booking", run: () => void setClosed(true) },
  };
  const act = b.path.action ? ACT[b.path.action] : null;
  const setPaid = async (id: string, paid: boolean, what: string) => {
    setMsg(null);
    if (!await ask(paid ? `Mark the ${what} as paid?\n\nThe client gets no more reminders for it.` : `Take back "paid" on the ${what}?\n\nReminders for it start again.`)) return;
    setBusy(true);
    try { await api(`/bookings/${b.id}/payments/${id}/paid`, "POST", { paid }); await onChanged(); setMsg({ text: paid ? "Saved: marked paid." : "Saved: not paid.", bad: false }); }
    catch (e) { setMsg({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  const setStage = async (stage: Stage) => {
    setBusy(true); setMsg(null);
    try { await api(`/bookings/${b.id}/stage`, "POST", { stage }); await onChanged(); setMsg({ text: `Saved: ${STAGE_LABEL[stage]}.`, bad: false }); }
    catch (e) { setMsg({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  // A sale closes once the trip is over (the server says what to fix when it is too early); a prospect closes as not booking.
  const setClosed = async (closed: boolean) => {
    setMsg(null);
    const who = b.client?.name || b.name;
    const early = closed && b.stage === "sale" && (!b.trip_end || b.trip_end > todayIso());
    const question = !closed ? `Reopen ${who}'s booking?${b.stage === "prospect" && b.lead_id ? "\n\nTheir lead goes back to \"Quote sent\"." : ""}`
      : b.stage === "sale" ? `Close ${who}'s booking as travel completed?\n\nIt moves to Closed. Sending documents and the sale/prospect switch wait until it is reopened. The client's links keep working.`
      : `Close ${who}'s quote as not booking?\n\nIt moves to Closed${b.lead_id ? ", and their lead on the Leads page shows \"Closed, not booking\"" : ""}. Reopen it any time if they come back.`;
    if (!early && !await ask(question)) return;
    setBusy(true);
    try { await api(`/bookings/${b.id}/close`, "POST", { closed }); await onChanged(); setMsg({ text: closed ? `Saved: ${closedLabel(b)}.` : "Saved: the booking is open again.", bad: false }); }
    catch (e) { setMsg({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  const openDoc = async (id: string) => {
    try { const r = await api<{ url: string }>(`/bookings/${b.id}/documents/${id}`); window.open(r.url, "_blank", "noopener"); }
    catch (e) { setMsg({ text: (e as Error).message, bad: true }); }
  };
  const paidAll = d.payments.length > 0 && d.payments.every((p) => p.paid_at);

  return (
    <div className="space-y-6" data-testid="booking-review">
      <div>
        <h2 className="text-xl font-bold">{b.client?.name || b.name}</h2>
        <p className="text-base text-muted-foreground break-all">
          {b.client?.email ? <a className="underline" href={`mailto:${b.client.email}`}>{b.client.email}</a> : "No email on the booking yet"}
          {b.client?.phone ? <> · <a className="underline" href={`tel:${b.client.phone}`}>{b.client.phone}</a></> : ""}
        </p>
        <p className="text-sm text-muted-foreground">
          {b.name} · entered {when(b.created_at)} · <Link href={`/groups/${b.id}/details/details`}><span className="underline cursor-pointer">Open the full booking file</span></Link>
          {b.lead_id && <> · <Link href="/leads"><span className="underline cursor-pointer">On the Leads page</span></Link></>}
        </p>
      </div>

      <div className="rounded-md border-2 border-primary/40 p-4 space-y-3" data-testid="booking-path">
        <ol className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-2" aria-label="The steps of a booking">
          {b.path.steps.map((label, n) => (
            <li key={label} aria-current={n === b.path.step ? "step" : undefined}
              className={`rounded-md px-1 py-2 text-sm font-semibold text-center border ${n < b.path.step ? "bg-green-600/20 border-green-600/40 text-green-500" : n === b.path.step ? "bg-primary text-primary-foreground border-primary" : "text-muted-foreground"}`}>{n < b.path.step ? "✓ " : `${n + 1}. `}{label}</li>
          ))}
        </ol>
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div>
            <p className="text-lg font-bold">{b.path.status}</p>
            <p className={`text-base ${b.path.on === "mark" ? "text-red-500 font-semibold" : "text-muted-foreground"}`}>{b.path.on === "mark" ? "Your move: " : ""}{b.path.next}</p>
          </div>
          {act && <button className="text-base font-semibold px-6 py-3 rounded-md bg-primary text-primary-foreground disabled:opacity-50" disabled={busy} onClick={act.run}>{act.label}</button>}
        </div>
        {b.path.also.map((a) => <p key={a} className="text-base font-semibold text-red-500">{a}</p>)}
        {!b.closed && b.path.action !== "confirmation" && <p className="text-base"><Link href={dropHref}><span className="underline cursor-pointer" data-testid="booking-drop">Drop a new confirmation or quote</span></Link> <span className="text-muted-foreground">{b.no_cruise ? "A flight, hotel, car or ticket PDF, or a cruise they decided to add." : "The cruise line's, or a flight, hotel, car or ticket PDF."} The type is worked out for you.</span></p>}
      </div>

      {notes && (
        <div className="rounded-md border border-green-600/40 bg-green-600/10 p-3" role="status" data-testid="booking-notes">
          <p className="text-base font-semibold">The booking was updated from the new document.</p>
          {notes.map((n) => <p key={n} className="text-base">{n}</p>)}
          <button className="mt-1 text-sm underline" onClick={() => setNotes(null)}>Got it</button>
        </div>
      )}

      <div>
        {b.closed && <p className="text-base font-semibold mb-2" data-testid="booking-closed">{closedLabel(b)}</p>}
        <p className="text-base font-semibold mb-2">Sale or prospect: {STAGE_LABEL[b.stage]}</p>
        <div className="flex gap-2 flex-wrap">
          {(["sale", "prospect"] as const).map((s) => (
            <button key={s} disabled={busy || b.stage === s} aria-pressed={b.stage === s}
              className={`text-base px-4 py-2 rounded-md border ${b.stage === s ? "bg-primary text-primary-foreground" : "bg-card hover:bg-muted/40"} disabled:cursor-default`}
              onClick={() => setStage(s)}>{STAGE_LABEL[s]}</button>
          ))}
          {b.closed
            ? <button disabled={busy} className="text-base px-4 py-2 rounded-md border bg-card hover:bg-muted/40" onClick={() => setClosed(false)}>Reopen the booking</button>
            : <button disabled={busy} className="text-base px-4 py-2 rounded-md border bg-card hover:bg-muted/40" onClick={() => setClosed(true)}>{b.stage === "sale" ? "Close the booking: travel completed" : "Close: not booking"}</button>}
        </div>
        {!b.closed && b.stage === "sale" && b.trip_end && <p className="mt-1 text-sm text-muted-foreground">Home {day(b.trip_end)}. Close it after that and it moves to Closed.</p>}
        {msg && <p className={`mt-2 text-base font-medium ${msg.bad ? "text-red-500" : "text-muted-foreground"}`} role="status">{msg.text}</p>}
      </div>

      <div className="grid md:grid-cols-2 gap-4">
        <div className="rounded-md border p-3">
          <p className="text-base font-semibold mb-1">The trip</p>
          <table className="w-full text-base"><tbody>
            {([
              ...(b.no_cruise ? [["Where", b.places], ["Starts", b.sail_date ? day(b.sail_date) : "Comes from the pieces you add"], ["Ends", b.return_date ? day(b.return_date) : null]] : [
              ["Cruise line", b.cruise_line], ["Ship", b.ship], ["Sails", day(b.sail_date)], ["Returns", day(b.return_date)],
              ["Nights", b.nights != null ? String(b.nights) : null], ["From", b.embark_port],
              ["Booking number", b.booking_number], ["Stateroom", [b.cabin_num, b.category, b.category_code ? `(${b.category_code})` : null].filter(Boolean).join(" ") || null]]),
            ] as Array<[string, string | null]>).map(([k, v]) => (
              <tr key={k} className="border-t"><td className="py-1.5 pr-3 text-muted-foreground">{k}</td><td className="py-1.5 font-medium">{v || "—"}</td></tr>
            ))}
          </tbody></table>
        </div>
        <div className="rounded-md border p-3" id="booking-money">
          <p className="text-base font-semibold mb-1">The money</p>
          {b.no_cruise ? <p className="text-base">Trip total {b.extras_total > 0 ? usd(b.extras_total) : "—"}</p>
            : <p className="text-base">{b.extras_total > 0 ? "Cruise" : "Total"} {usd(b.total)} · paid {usd(b.paid)}{b.total != null ? ` · still due ${usd(Math.max(0, b.total - b.paid))}` : ""}</p>}
          <p className="text-base text-muted-foreground">{paidAll ? "Paid in full." : b.next_payment ? `Next: ${KIND[b.next_payment.kind] ?? "Payment"} of ${usd(b.next_payment.amount)}, due ${day(b.next_payment.due_date)}.` : b.no_cruise ? "Payment dates are kept for cruises only, so none are listed here." : "No payment lines on the booking."}</p>
          {!b.no_cruise && b.extras_total > 0 && <p className="text-base">Flights, hotels and extras {usd(b.extras_total)}{b.total != null ? ` · whole trip ${usd(b.total + b.extras_total)}` : ""}</p>}
          {d.payments.length > 0 && (
            <table className="mt-2 w-full text-base"><tbody>
              {d.payments.map((p) => (
                <tr key={p.id} className="border-t"><td className="py-1.5 pr-3">{KIND[p.kind] ?? "Payment"}<span className="block text-sm text-muted-foreground">{p.paid_at ? `paid ${day(p.paid_at)}` : p.due_date ? `due ${day(p.due_date)}` : "no due date"}</span></td><td className="py-1.5 pr-2 align-top">{usd(p.amount)}</td>
                  <td className="py-1.5 text-right whitespace-nowrap">{!b.closed && <button className="text-sm underline disabled:opacity-50" disabled={busy} onClick={() => setPaid(p.id, !p.paid_at, `${(KIND[p.kind] ?? "Payment").toLowerCase()} of ${usd(p.amount)}`)}>{p.paid_at ? "Not paid" : "Mark paid"}</button>}</td></tr>
              ))}
            </tbody></table>
          )}
        </div>
      </div>

      {d.quote_id && !b.closed && (
        <div className="rounded-md border" id="booking-quote">
          <button className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left" aria-expanded={quoteOpen} onClick={() => setQuoteOpen((v) => !v)}>
            <span><span className="block text-lg font-semibold">{b.no_cruise ? "The proposal" : "The quote or proposal"}</span><span className="block text-sm text-muted-foreground">{b.no_cruise ? "Flights" : "The cruise price, flights"}, hotels, cars, tickets and anything else, travel protection from Allianz, and the email with "Book It" and "I need changes"</span></span>
            <span className="text-base underline">{quoteOpen ? "Hide" : "Open"}</span>
          </button>
          {quoteOpen && <div className="border-t"><BookingForm key={`${d.quote_id}:${b.total}:${b.no_cruise}`} groupId={b.id} iid={d.quote_id} individual {...(extras || (b.no_cruise && !(b.extras_total > 0)) ? { initialTab: "travel" as const } : {})} status={b.path.status} onChanged={() => void onChanged()} /></div>}
        </div>
      )}

      <Travelers d={d} onChanged={onChanged} />

      <div>
        <p className="text-base font-semibold mb-1">On file</p>
        {d.documents.length === 0 ? <p className="text-base text-muted-foreground">No PDFs on this booking.</p> : (
          <ul className="space-y-1">{d.documents.map((doc) => (
            <li key={doc.id} className="text-base">{doc.kind === "confirmation" ? "The cruise line's confirmation" : "Document"}: {doc.title} · <button className="underline" onClick={() => openDoc(doc.id)}>Open</button></li>
          ))}</ul>
        )}
        {d.signatures.length > 0 && (
          <ul className="mt-2 space-y-1">{d.signatures.map((s, i) => (
            <li key={i} className="text-base text-muted-foreground">Signed: {s.title} by {d.travelers.find((t) => t.id === s.traveler_id)?.name ?? "a traveler"}, {when(s.signed_at)}</li>
          ))}</ul>
        )}
      </div>

      <SendDocuments d={d} onChanged={onChanged} />

      <div>
        <p className="text-base font-semibold mb-1">Emails to the client</p>
        {d.messages.length === 0 ? <p className="text-base text-muted-foreground">Nothing sent yet.</p> : (
          <ul className="divide-y" data-testid="booking-emails">{d.messages.map((m) => (
            <li key={m.id} className="py-2">
              <span className="block text-base font-medium">{m.subject}</span>
              <span className="block text-sm text-muted-foreground">
                {m.status === "sent" ? "Sent" : m.status === "skipped" ? "Held (test site)" : "Did not go out"} to {m.to} · {when(m.at)}{m.error && m.status !== "sent" ? ` · ${m.error}` : ""}
              </span>
            </li>
          ))}</ul>
        )}
      </div>
    </div>
  );
}

function Travelers({ d, onChanged }: { d: Detail; onChanged: () => Promise<void> }) {
  return (
    <div>
      <p className="text-base font-semibold mb-1">Travelers</p>
      <div className="space-y-3">{d.travelers.map((t) => <TravelerRow key={t.id} groupId={d.booking.id} t={t} onChanged={onChanged} />)}</div>
      {d.travelers.length === 0 && <p className="text-base text-muted-foreground">Nobody is named on this booking. Add the travelers on the full booking file.</p>}
    </div>
  );
}

function TravelerRow({ groupId, t, onChanged }: { groupId: string; t: Traveler; onChanged: () => Promise<void> }) {
  const [email, setEmail] = useState(t.email ?? "");
  const [phone, setPhone] = useState(t.phone ?? "");
  const [dob, setDob] = useState(t.dob ?? "");
  const [home, setHome] = useState(t.home ?? "");
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const who = dob !== (t.dob ?? "") || home.trim() !== (t.home ?? "");
  const changed = email.trim() !== (t.email ?? "") || phone.trim() !== (t.phone ?? "") || who;
  const save = async () => {
    if (!changed) { setMsg({ text: "Nothing has changed. Type the new detail, then press Save.", bad: true }); return; }
    if (email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim())) { setMsg({ text: "That email address does not look right. Check it, then press Save again.", bad: true }); return; }
    setBusy(true); setMsg(null);
    try {
      if (who) await api(`/bookings/${groupId}/home`, "POST", { traveler_id: t.id, dob, ...(t.is_lead ? { city_state_zip: home.trim() } : {}) });
      await api(`/groups/${groupId}/travelers/${t.id}`, "PATCH", { email: email.trim() || null, phone: phone.trim() || null });
      // The client's email puts them on the Leads page (or links the lead they already have there).
      if (t.is_lead && email.trim()) await api(`/bookings/${groupId}/lead`, "POST", {}).catch(() => null);
      await onChanged(); setMsg({ text: "Saved.", bad: false });
    }
    catch (e) { setMsg({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  return (
    <div className="rounded-md border p-3">
      <p className="text-base font-medium">{t.name || "Unnamed traveler"}{t.is_lead ? " · the client (lead)" : ""}{t.dob ? ` · born ${day(t.dob)}` : ""}</p>
      <p className="text-sm text-muted-foreground">
        {t.form_submitted_at ? `Paperwork returned ${when(t.form_submitted_at)}` : t.form_sent_at ? `Paperwork link sent ${when(t.form_sent_at)}` : "No paperwork sent yet"}
        {t.docs_sent_at ? ` · documents to keep sent ${when(t.docs_sent_at)}` : ""}
      </p>
      <div className="mt-2 grid sm:grid-cols-2 gap-2 items-end">
        <label className="text-sm text-muted-foreground">Email<input className={input} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" /></label>
        <label className="text-sm text-muted-foreground">Phone<input className={input} type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
        <label className="text-sm text-muted-foreground">Birth date (Allianz needs it for a price)<input className={input} type="date" value={dob} onChange={(e) => setDob(e.target.value)} /></label>
        {t.is_lead && <label className="text-sm text-muted-foreground">Home: city, state and ZIP (Allianz prices by state)<input className={input} value={home} onChange={(e) => setHome(e.target.value)} placeholder="Raleigh, NC 27601" /></label>}
        <div><button className={btn} disabled={busy} onClick={save}>Save</button></div>
      </div>
      {msg && <p className={`mt-1 text-base font-medium ${msg.bad ? "text-red-500" : "text-muted-foreground"}`} role="status">{msg.text}</p>}
    </div>
  );
}

function SendDocuments({ d, onChanged }: { d: Detail; onChanged: () => Promise<void> }) {
  const client = d.travelers.find((x) => x.is_lead) ?? d.travelers[0] ?? null;
  const [to, setTo] = useState<string>(client?.id ?? "");
  const t = d.travelers.find((x) => x.id === to) ?? null;
  const [sign, setSign] = useState<string[]>([]);
  const [read, setRead] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [advisor, setAdvisor] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  // Ticked to start: the documents last chosen for this traveler (or their standard packet), not yet signed; and the cruise line's confirmation.
  useEffect(() => {
    if (!t) return;
    // the information form is not in this list: it goes with any document to sign (the server adds it)
    setSign(t.chosen.filter((k) => k !== INFO_FORM && !t.sign.find((c) => c.key === k)?.signed));
    setRead(t.read.filter((r) => r.id.startsWith("doc:")).map((r) => r.id));
    setMsg(null);
  }, [to]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!t) return null;

  const toggle = (list: string[], set: (v: string[]) => void, k: string) => set(list.includes(k) ? list.filter((x) => x !== k) : [...list, k]);
  const signCount = sign.length ? sign.length + 1 : 0;
  const needAdvisor = sign.length > 0 && !t.advisor_signed;

  const send = async () => {
    setMsg(null);
    if (d.booking.closed) { setMsg({ text: CLOSED_SEND, bad: true }); return; }
    if (!t.email) { setMsg({ text: `${t.name || "This traveler"} has no email address on the booking. Type it in the Email box under Travelers, press Save, then press Send again.`, bad: true }); return; }
    if (!sign.length && !read.length) { setMsg({ text: "Nothing is ticked. Tick at least one document to sign or to keep, then press Send again.", bad: true }); return; }
    if (needAdvisor && advisor.trim().toLowerCase() !== d.advisor_name.toLowerCase()) { setMsg({ text: `The documents to sign carry your signature as the advisor. Type your name, ${d.advisor_name}, in the box above Send, then press Send again.`, bad: true }); return; }
    const signTitles = t.sign.filter((c) => sign.includes(c.key) || (sign.length > 0 && c.key === INFO_FORM)).map((c) => `• ${c.title}`);
    const readTitles = t.read.filter((r) => read.includes(r.id)).map((r) => `• ${r.title}`);
    const text = [`Email ${t.name || "this traveler"} at ${t.email}?`,
      signTitles.length ? `\nTo sign, on a new private link (any earlier paperwork link of theirs stops working):\n${signTitles.join("\n")}` : "",
      readTitles.length ? `\nTo keep:\n${readTitles.join("\n")}` : ""].join("\n");
    if (!await ask(text)) return;
    setBusy(true);
    try {
      const r = await api<{ sentTo: string; subject: string }>(`/bookings/${d.booking.id}/send`, "POST", { traveler_id: t.id, sign, read, note, advisor_name: advisor });
      setNote(""); setAdvisor("");
      setMsg({ text: `Sent to ${r.sentTo}: "${r.subject}".`, bad: false });
      await onChanged();
    } catch (e) {
      setMsg({ text: (e as Error).message, bad: true });
      await onChanged();
    } finally { setBusy(false); }
  };

  return (
    <div className="rounded-md border-2 border-primary/40 p-4 space-y-4" id="booking-send" data-testid="booking-send">
      <div>
        <p className="text-lg font-semibold">Send documents to the client</p>
        <p className="text-sm text-muted-foreground">One email with what you tick. The documents to sign open on their private paperwork link; the rest are links to keep.</p>
      </div>
      {d.travelers.length > 1 && (
        <label className="block text-base">Send to
          <select className={input} value={to} onChange={(e) => setTo(e.target.value)}>
            {d.travelers.map((x) => <option key={x.id} value={x.id}>{x.name}{x.is_lead ? " (the client)" : ""}{x.email ? ` · ${x.email}` : " · no email yet"}</option>)}
          </select>
        </label>
      )}
      {d.travelers.length === 1 && <p className="text-base">To: {t.name}{t.email ? ` · ${t.email}` : " · no email yet"}</p>}

      <fieldset>
        <legend className="text-base font-semibold mb-1">To sign</legend>
        <div className="space-y-1.5">
          {t.sign.map((c) => {
            const off = !!c.not_for;
            return (
              <label key={c.key} className={`flex items-start gap-2 text-base ${off ? "text-muted-foreground" : ""}`}>
                <input type="checkbox" className="h-5 w-5 mt-0.5" disabled={off || c.locked} checked={!off && (c.locked ? sign.length > 0 : sign.includes(c.key))}
                  onChange={() => toggle(sign, setSign, c.key)} />
                <span>
                  {c.title}
                  {c.signed && <span className="text-green-600"> · signed already</span>}
                  {!off && c.standard && !c.signed && <span className="text-muted-foreground"> · in the usual packet</span>}
                  {c.locked && <span className="block text-sm text-muted-foreground">Goes with any document to sign: the others are filled from its answers.</span>}
                  {off && <span className="block text-sm">{c.not_for}</span>}
                </span>
              </label>
            );
          })}
        </div>
        <div className="mt-2 flex gap-2 flex-wrap">
          <button className="text-sm px-3 py-1 rounded border" onClick={() => setSign(t.sign.filter((c) => c.standard && !c.not_for && c.key !== INFO_FORM).map((c) => c.key))}>Tick the usual packet</button>
          <button className="text-sm px-3 py-1 rounded border" onClick={() => setSign([])}>Nothing to sign</button>
        </div>
      </fieldset>

      <fieldset>
        <legend className="text-base font-semibold mb-1">To keep</legend>
        <div className="space-y-1.5">
          {t.read.map((r) => (
            <label key={r.id} className="flex items-start gap-2 text-base">
              <input type="checkbox" className="h-5 w-5 mt-0.5" checked={read.includes(r.id)} onChange={() => toggle(read, setRead, r.id)} />
              <span>{r.title}{r.detail && <span className="block text-sm text-muted-foreground">{r.detail}</span>}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <label className="block text-base">A note from you (optional, goes at the top of the email)
        <textarea className={`${input} min-h-[4rem]`} value={note} onChange={(e) => setNote(e.target.value)} placeholder={`Great talking today. Here is everything for the ${d.booking.no_cruise ? "trip" : "sailing"}.`} />
      </label>
      {needAdvisor && (
        <label className="block text-base">Advisor's signature: type your name as it goes on the documents to sign
          <input className={input} value={advisor} onChange={(e) => setAdvisor(e.target.value)} placeholder={d.advisor_name} />
        </label>
      )}
      <div className="flex items-center gap-3 flex-wrap">
        <button className="text-base px-5 py-2 rounded-md bg-primary text-primary-foreground disabled:opacity-50" disabled={busy} onClick={send} data-testid="booking-send-button">
          {busy ? "Sending…" : `Send${signCount || read.length ? ` (${signCount} to sign, ${read.length} to keep)` : ""}`}
        </button>
      </div>
      {msg && <p className={`text-base font-medium ${msg.bad ? "text-red-500" : "text-green-600"}`} role="alert">{msg.text}</p>}
    </div>
  );
}
