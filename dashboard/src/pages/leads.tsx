import React, { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { Card } from "@/components/ui/card";
import { api } from "@/lib/group-api";

// Leads (Mark 2026-12-05: "we need to build a leads page in my dashboard. we built the group booking, but not the individual"). Everyone
// who asked to hear from Mark, from any front door: the Cruise Genie, the Room Concierge, the contact form, a group page. The left list is
// the people, newest first; picking one shows how to reach them, what they told the door they came through, their paper trail, and the
// step from lead to booking: drop the cruise line's confirmation and the individual booking file opens filled in.

type Told = { title: string; rows: [string, string][] };
type Lead = {
  id: string; created_at: string; status: string; name: string; email: string; phone: string | null;
  source: string; source_label: string; ask: string; mark_note: string | null; told: Told[]; missing: string | null; genie_id: string | null;
  booking: { id: string; name: string; ship: string | null; sail_date: string | null } | null;
};
type Line = { kind: string; direction: "out" | "in" | "note"; subject: string | null; snippet: string | null; at: string; source_id: string };

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const STATUS: Record<string, string> = { new: "Waiting on you", contacted: "You have talked", quoted: "Quote sent", booked: "Booked", closed: "Closed, not booking" };
const STEPS = ["new", "contacted", "quoted", "booked", "closed"] as const;
const OPEN = ["new", "contacted", "quoted"];

// How far people get in the two planning tools (Mark 2026-12-26, site review item 7): read from the site's own records, no outside
// tracking service. The Cruise Genie's first two numbers come from marks the page leaves (no person in them); the rest are interview
// files and leads. The Room Concierge keeps a record only once someone has answered its questions, so it has no "started" number.
type Counts = {
  days: number;
  genie: { since: string; counting: boolean; started: number | null; matched: number | null; emailed: number | null; reached: number | null };
  concierge: { since: string; answered: number | null; shownRooms: number | null; reached: number | null };
};
const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "long", day: "numeric" });

function ToolCounts() {
  const [c, setC] = useState<Counts | null>(null);
  useEffect(() => { api<Counts>("/genie/counts").then(setC).catch(() => setC(null)); }, []);
  if (!c) return null;
  const cell = (n: number | null, label: string) => (
    <div className="min-w-[8.5rem]">
      <div className="text-2xl font-bold">{n === null ? "not yet" : n.toLocaleString("en-US")}</div>
      <div className="text-base text-muted-foreground">{label}</div>
    </div>
  );
  // The Genie's numbers all start the day the page began leaving marks, until that day is more than 30 days back.
  const genieShort = Date.parse(c.genie.since) - Date.parse(c.concierge.since) > 86_400_000;
  return (
    <Card className="p-4" data-testid="tool-counts">
      <h2 className="text-lg font-semibold">How far people get</h2>
      <div className="mt-3 grid gap-4 lg:grid-cols-2">
        <div>
          <p className="text-base font-semibold">Cruise Genie, {!c.genie.counting ? `last ${c.days} days` : genieShort ? `since ${dayOf(c.genie.since)}, when counting began` : `last ${c.days} days`}</p>
          <div className="mt-2 flex flex-wrap gap-x-6 gap-y-3">
            {cell(c.genie.started, "people started")}
            {cell(c.genie.matched, "saw their ship match")}
            {cell(c.genie.emailed, "gave their email")}
            {cell(c.genie.reached, "sent their file to you")}
          </div>
          {!c.genie.counting && <p className="mt-2 text-base text-muted-foreground">The first two numbers begin with the next visitor who presses Start.</p>}
        </div>
        <div>
          <p className="text-base font-semibold">Room Concierge, last {c.days} days</p>
          <div className="mt-2 flex flex-wrap gap-x-6 gap-y-3">
            {cell(c.concierge.answered, "people answered the questions")}
            {cell(c.concierge.shownRooms, "were shown rooms")}
            {cell(c.concierge.reached, "sent their picks to you")}
          </div>
        </div>
      </div>
    </Card>
  );
}

export default function Leads() {
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [door, setDoor] = useState("");
  const [noteText, setNoteText] = useState("");
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [gone, setGone] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[] | null>(null);

  const load = () => api<{ leads: Lead[] }>("/leads").then((r) => setLeads(r.leads)).catch((e: Error) => { setLeads([]); setNote({ text: e.message, bad: true }); });
  useEffect(() => { void load(); }, []);

  const doors = useMemo(() => [...new Map((leads ?? []).map((l) => [l.source, l.source_label])).entries()], [leads]);
  const shown = useMemo(() => (leads ?? []).filter((l) => (showAll || OPEN.includes(l.status)) && (!door || l.source === door)), [leads, showAll, door]);
  const lead = (leads ?? []).find((l) => l.id === open) ?? null;
  const waiting = (leads ?? []).filter((l) => l.status === "new").length;
  useEffect(() => {
    setNoteText(lead?.mark_note ?? ""); setNote(null); setAsking(false); setLines(null);
    if (lead) api<{ rows: Line[] }>(`/trail?email=${encodeURIComponent(lead.email)}`).then((r) => setLines(r.rows)).catch(() => setLines([]));
  }, [open]);

  const save = async (fields: { status?: string; mark_note?: string }, said: string) => {
    if (!lead) return;
    setBusy(true); setNote(null);
    try { await api(`/leads/${lead.id}`, "POST", fields); await load(); setNote({ text: said, bad: false }); }
    catch (e) { setNote({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    if (!lead) return;
    setBusy(true); setNote(null);
    try {
      const r = await api<{ deleted: { name: string } }>(`/leads/${lead.id}`, "DELETE");
      setOpen(null); await load();
      setGone(`${r.deleted.name} is off the lead list. Their contact trail is kept.`);
    } catch (e) { setNote({ text: (e as Error).message, bad: true }); }
    finally { setBusy(false); setAsking(false); }
  };

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold">Leads</h1>
        <p className="text-base text-muted-foreground">
          Everyone who asked to hear from you: through the Cruise Genie, the Room Concierge, the contact form or a group page.
          {leads !== null && ` ${waiting} ${waiting === 1 ? "person is" : "people are"} waiting on you.`}
        </p>
      </div>
      <ToolCounts />
      {gone && <p className="text-base font-medium text-muted-foreground" role="status" data-testid="lead-deleted">{gone}</p>}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <Card className="p-3">
          <label className="flex items-center gap-2 text-base cursor-pointer">
            <input type="checkbox" className="h-5 w-5" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
            Also show booked and closed
          </label>
          <label className="mt-2 block text-base" htmlFor="lead-door">Came through</label>
          <select id="lead-door" className="mt-1 w-full px-3 py-2 rounded-md border bg-card text-base" value={door} onChange={(e) => setDoor(e.target.value)}>
            <option value="">Any door</option>
            {doors.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
          <p className="mt-2 text-sm text-muted-foreground">{leads === null ? "Loading…" : `${shown.length} of ${leads.length} ${leads.length === 1 ? "lead" : "leads"}`}</p>
          <ul className="mt-2 divide-y max-h-[70vh] overflow-auto" data-testid="leads-list">
            {shown.map((l) => (
              <li key={l.id}>
                <button className={`w-full text-left px-2 py-2.5 rounded-md hover:bg-muted/40 ${open === l.id ? "bg-muted/50" : ""}`} onClick={() => setOpen(l.id)} aria-pressed={open === l.id}>
                  <span className="block text-base font-semibold">{l.name}</span>
                  <span className="block text-sm text-muted-foreground">{STATUS[l.status] ?? l.status} · {l.source_label} · {when(l.created_at)}</span>
                  <span className="block text-sm text-muted-foreground">{l.ask}</span>
                </button>
              </li>
            ))}
            {leads !== null && shown.length === 0 && <li className="px-2 py-4 text-base text-muted-foreground">{leads.length === 0 ? "No leads yet." : "Nobody is waiting on you. Tick the box above to see everyone."}</li>}
          </ul>
        </Card>
        <Card className="p-4">
          {!lead && <p className="text-base text-muted-foreground">Pick a person to see their lead.</p>}
          {lead && (
            <div className="space-y-5">
              <div>
                <h2 className="text-xl font-bold">{lead.name}</h2>
                <p className="text-base text-muted-foreground break-all">
                  <a className="underline" href={`mailto:${lead.email}`}>{lead.email}</a>{lead.phone ? <> · <a className="underline" href={`tel:${lead.phone}`}>{lead.phone}</a></> : " · no phone given"}
                </p>
                <p className="text-base text-muted-foreground">Came through the {lead.source_label} on {when(lead.created_at)}.</p>
              </div>

              <div>
                <p className="text-base font-semibold mb-2">Where you are with them: {STATUS[lead.status] ?? lead.status}</p>
                <div className="flex gap-2 flex-wrap">
                  {STEPS.map((s) => (
                    <button key={s} disabled={busy || lead.status === s} aria-pressed={lead.status === s}
                      className={`text-base px-4 py-2 rounded-md border ${lead.status === s ? "bg-primary text-primary-foreground" : "bg-card hover:bg-muted/40"} disabled:cursor-default`}
                      onClick={() => save({ status: s }, `Saved: ${STATUS[s]}.`)}>{STATUS[s]}</button>
                  ))}
                </div>
              </div>

              <div className="rounded-md border p-3" data-testid="lead-booking">
                <p className="text-base font-semibold">Their booking</p>
                {lead.booking ? (
                  <p className="text-base mt-1">
                    {[lead.booking.ship, lead.booking.sail_date ? `sails ${lead.booking.sail_date}` : null].filter(Boolean).join(" · ") || lead.booking.name}.{" "}
                    <Link href={`/bookings?open=${lead.booking.id}`}><span className="underline cursor-pointer">Open the booking</span></Link>
                  </p>
                ) : (
                  <p className="text-base mt-1">
                    No booking yet. When the cruise line sends the confirmation,{" "}
                    <Link href={`/groups/new?lead=${lead.id}`}><span className="underline cursor-pointer">drop the confirmation here</span></Link>
                    {" "}and the booking file opens filled in from it.
                  </p>
                )}
              </div>

              <div>
                <label className="block text-base font-semibold mb-1" htmlFor="lead-note">Your note</label>
                <textarea id="lead-note" className="w-full px-3 py-2 rounded-md border bg-card text-base min-h-[5rem]" value={noteText} onChange={(e) => setNoteText(e.target.value)} placeholder="What you agreed on the call, what to quote, when to follow up" />
                <button className="mt-2 text-base px-4 py-2 rounded-md border bg-card hover:bg-muted/40 disabled:opacity-50" disabled={busy || noteText === (lead.mark_note ?? "")} onClick={() => save({ mark_note: noteText }, "Note saved.")}>Save the note</button>
                {noteText === (lead.mark_note ?? "") && <span className="ml-3 text-sm text-muted-foreground">Change the note to save it.</span>}
              </div>
              {note && <p className={`text-base font-medium ${note.bad ? "text-red-500" : "text-muted-foreground"}`}>{note.text}</p>}

              {lead.missing && <p className="text-base text-muted-foreground">{lead.missing}</p>}
              {lead.told.map((t) => (
                <div key={t.title}>
                  <p className="text-base font-semibold mb-1">{t.title}</p>
                  <table className="w-full text-base" data-testid="lead-told">
                    <tbody>
                      {t.rows.map(([k, v], i) => (
                        <tr key={i} className="border-t align-top">
                          <td className="py-2 pr-4 text-muted-foreground w-[16rem]">{k}</td>
                          <td className="py-2 font-medium break-words whitespace-pre-wrap">{v}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

              <div>
                <p className="text-base font-semibold mb-1">Paper trail</p>
                {lines === null && <p className="text-base text-muted-foreground">Loading…</p>}
                {lines !== null && lines.length === 0 && <p className="text-base text-muted-foreground">Nothing on their trail yet.</p>}
                {lines !== null && lines.length > 0 && (
                  <ul className="divide-y" data-testid="lead-trail">
                    {lines.map((l) => (
                      <li key={l.source_id} className="py-2">
                        <span className="block text-base font-medium">{l.subject ?? "(no subject)"}</span>
                        <span className="block text-sm text-muted-foreground">{l.direction === "in" ? "From them" : l.direction === "out" ? "To them" : "Record"} · {when(l.at)}{l.snippet ? ` · ${l.snippet}` : ""}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="border-t pt-4">
                {lead.genie_id ? (
                  <p className="text-base text-muted-foreground">To delete this lead, delete its file on the <Link href="/genie"><span className="underline cursor-pointer">Vacation Genie page</span></Link>: that also takes their call off your calendar.</p>
                ) : !asking ? (
                  <button className="text-base px-4 py-2 rounded-md border bg-card hover:bg-muted/40 disabled:opacity-50" disabled={busy} onClick={() => setAsking(true)} data-testid="lead-delete">Delete this lead</button>
                ) : (
                  <div className="space-y-2" data-testid="lead-delete-ask">
                    <p className="text-base font-medium">Delete {lead.name} from the lead list? Their contact trail is kept, with a line saying the lead was deleted.{lead.booking ? " Their booking file is not touched." : ""}</p>
                    <div className="flex gap-2 flex-wrap">
                      <button className="text-base px-4 py-2 rounded-md border border-red-600 text-red-600 bg-card hover:bg-muted/40 disabled:opacity-50" disabled={busy} onClick={remove}>Yes, delete the lead</button>
                      <button className="text-base px-4 py-2 rounded-md border bg-card hover:bg-muted/40 disabled:opacity-50" disabled={busy} onClick={() => setAsking(false)}>Keep it</button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
