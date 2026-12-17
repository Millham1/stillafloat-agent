// Suppliers' PDFs on a client's proposal (Mark 2026-12-16: "i need a way to enter the PDF quotes from the sources"). Drop or choose PDFs, or look in the
// quotes folder; each is read by the same reader as the cruise line's quote. What was read waits here: "Check it and add" fills that piece's form, and
// nothing is on the booking until Mark saves it. The same PDF can fill a new piece or bring an existing one up to date.
import { useState, type DragEvent } from "react";
import { useLocation } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, FolderOpen, Loader2, RefreshCw, Upload } from "lucide-react";
import { api } from "@/lib/group-api";
import { someoneElse } from "@/lib/same-person";
import { asBase64, filedName, folderSupported, forClient, listPdfs, mayRead, pickFolder, savedFolder, type FolderPdf } from "@/lib/quote-folder";

export type QuotePiece = { kind: string; direction: "pre" | "post" | "trip"; name: string | null; provider: string | null; from_place: string | null; to_place: string | null; starts_at: string | null; ends_at: string | null; about: string | null; price: number | null; per: "person" | "booking"; confirmation: string | null; pkg?: Record<string, unknown>; notes: string[]; used_as?: string };
type Quote = { id: string; filename: string; bytes: number; status: string; error: string | null; reader: string | null; pieces: QuotePiece[]; warnings: string[]; skipped?: boolean; who?: { travelers?: Array<{ first_name: string; last_name: string }> } };
type Quotes = { people?: string[]; quotes: Quote[]; elsewhere: Array<{ filename: string; bytes: number; booking: string }> };
type OnFile = { id?: string; kind: string; label: string };

const READING = ["queued", "reading", "extracting"];
const KIND: Record<string, string> = { flight: "Flight", hotel: "Hotel", transfer: "Transfer", car: "Car rental", ticket: "Tickets", package: "Air and hotel package", other: "Extra" };
const link = "text-base font-semibold underline text-[#0b4fa8]", dark = "text-base font-semibold px-4 py-2 rounded-md border-2 border-[#07183f] bg-white hover:bg-[#eef2f8] inline-flex items-center gap-1.5";
const day = (d: string | null) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : "");
const when = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

export function SupplierQuotes({ bookingId, client, trip, blocked, onUse }: {
  bookingId: string; client: string; trip: OnFile[];
  /** why a piece cannot be opened now (unsaved changes), or null */ blocked: string | null;
  onUse: (piece: QuotePiece, from: { quote: string; n: number; file: string }, replace: string | null) => void;
}) {
  const [, go] = useLocation();
  const qc = useQueryClient(), key = ["supplier-quotes", bookingId];
  const { data, error } = useQuery<Quotes>({ queryKey: key, queryFn: () => api(`/bookings/${bookingId}/quotes`), refetchInterval: (q) => (q.state.data?.quotes.some((x) => READING.includes(x.status)) ? 3000 : false) });
  const [busy, setBusy] = useState<string | null>(null);
  const [stop, setStop] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [found, setFound] = useState<{ folder: string; files: FolderPdf[]; old: number } | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());

  const quotes = data?.quotes ?? [];
  const open = quotes.filter((q) => !q.skipped && (q.status !== "ready" || !q.pieces.length || q.pieces.some((p) => !p.used_as)));
  const done = quotes.filter((q) => !open.includes(q));
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  const send = async (files: Array<{ name: string; file: Blob }>) => {
    setStop(null); setSaid(null);
    const problems: string[] = []; let again = 0;
    for (const [i, f] of files.entries()) {
      setBusy(`Sending ${i + 1} of ${files.length}: ${f.name}`);
      try {
        if (!/\.pdf$/i.test(f.name)) throw new Error(`${f.name} is not a PDF. Only PDF files can be read.`);
        if (f.file.size > 18 * 1024 * 1024) throw new Error(`${f.name} is too big to read (over 18 MB).`);
        if ((await api<{ already?: boolean }>(`/bookings/${bookingId}/quotes`, "POST", { filename: f.name, data: await asBase64(f.file) })).already) again++;
      } catch (e) { problems.push((e as Error).message); }
    }
    setBusy(null); setStop(problems.length ? problems.join(" ") : null);
    if (again) setSaid(again === 1 ? "One of those was already read for this client." : `${again} of those were already read for this client.`);
    await refresh();
  };
  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); const l = [...e.dataTransfer.files]; if (l.length) void send(l.map((file) => ({ name: file.name, file }))); };

  const look = async (change: boolean) => {
    setStop(null); setSaid(null);
    if (!folderSupported()) { setStop("Looking in a folder works in Chrome on your computer. Here, press Choose PDFs instead."); return; }
    try {
      const h = (!change && (await savedFolder())) || (await pickFolder());
      if (!h) return;
      if (!(await mayRead(h))) { setStop(`Chrome was not allowed to read the folder "${h.name}". Press the button again and choose Allow.`); return; }
      setBusy(`Looking in "${h.name}"`);
      const files = await listPdfs(h), now = await api<Quotes>(`/bookings/${bookingId}/quotes`);
      const here = new Set(now.quotes.map((q) => `${q.filename}|${q.bytes}`));
      const fresh = files.filter((f) => !here.has(`${filedName(f.name)}|${f.size}`));
      setFound({ folder: h.name, files: fresh, old: files.length - fresh.length });
      setTicked(new Set(fresh.filter((f) => forClient(f.path, client)).map((f) => f.path)));
    } catch (e) {
      setStop((e as Error).name === "NotFoundError" ? "That folder is not there any more. Press Change folder and pick it again." : `The folder could not be read: ${(e as Error).message}`);
    } finally { setBusy(null); }
  };
  const readTicked = async () => {
    const pick = found?.files.filter((f) => ticked.has(f.path)) ?? [];
    if (!pick.length) { setStop("Tick the PDFs that belong to this client first."); return; }
    setFound(null);
    await send(pick.map((f) => ({ name: f.name, file: f.file })));
  };
  const act = async (path: string, body: unknown) => { setStop(null); try { await api(path, "POST", body); await refresh(); } catch (e) { setStop((e as Error).message); } };
  // the program took the cruise line's document for an extra: read it as the cruise, on the page that checks one
  const asCruise = async (q: Quote) => {
    if (blocked) { setStop(blocked); return; }
    setStop(null);
    try { await api(`/groups/intake/${q.id}/read-as`, "POST", { as: "cruise" }); go(`/groups/new?kind=individual&booking=${bookingId}&intake=${q.id}`); } catch (e) { setStop((e as Error).message); }
  };
  const openPdf = async (q: Quote) => {
    const w = window.open("", "_blank");   // opened on the click itself, or the browser blocks it
    try { const r = await api<{ url: string }>(`/groups/intake/${q.id}/file`); if (w) w.location.href = r.url; } catch (e) { w?.close(); setStop((e as Error).message); }
  };
  // another client's PDF on this trip (Mark 2026-12-17): said in red here and again beside the form, and the buttons say so
  const namedOn = (q: Quote) => (q.who?.travelers ?? []).map((t) => `${t.first_name} ${t.last_name}`);
  const wrongClient = (q: Quote): string | null => (someoneElse(data?.people ?? [], namedOn(q)) ? `Check the client: this PDF is for ${namedOn(q).join(", ")}. This trip is for ${(data?.people ?? []).join(", ")}.` : null);
  const use = (q: Quote, n: number, replace: string | null) => { if (blocked) { setStop(blocked); return; } const w = wrongClient(q), p = q.pieces[n]!; onUse(w ? { ...p, notes: [w, ...p.notes] } : p, { quote: q.id, n, file: q.filename }, replace); };

  return (
    <div id="supplier-quotes" className="mt-5 space-y-3 scroll-mt-24" style={{ colorScheme: "light" }} data-testid="supplier-quotes">
      <p className="text-base font-semibold">Or read it from the supplier's PDF</p>
      <div className={`rounded-md border-2 border-dashed p-4 space-y-3 ${over ? "border-[#0b4fa8] bg-[#eef2f8]" : "border-[#9fb0cc]"}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
        <p className="text-base">Drop hotel, flight, car or ticket PDFs here, several at once if you like.</p>
        <div className="flex flex-wrap gap-2">
          <label className={`${dark} cursor-pointer`}><Upload className="w-4 h-4" /> Choose PDFs<input type="file" accept="application/pdf" multiple className="sr-only" onChange={(e) => { const l = [...(e.target.files ?? [])]; e.target.value = ""; if (l.length) void send(l.map((file) => ({ name: file.name, file }))); }} /></label>
          <button className={dark} onClick={() => { if (!busy) void look(false); }}><FolderOpen className="w-4 h-4" /> Look for new quotes in my folder</button>
          <button className={link} onClick={() => { if (!busy) void look(true); }}>Change folder</button>
        </div>
        {busy && <p className="text-base inline-flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> {busy}</p>}
        {said && <p className="text-base">{said}</p>}
        {(stop || error) && <p className="text-base font-semibold text-red-600" role="alert">{stop ?? (error as Error).message}</p>}
      </div>

      {found && (
        <div className="rounded-md border border-[#9fb0cc] p-4 space-y-3" data-testid="folder-list">
          <p className="text-lg font-extrabold">{found.files.length ? `${found.files.length} new PDF${found.files.length === 1 ? "" : "s"} in "${found.folder}"` : `Nothing new in "${found.folder}"`}</p>
          {found.old > 0 && <p className="text-base text-[#4a5a7a]">{found.old} already read for this client {found.old === 1 ? "is" : "are"} not listed.</p>}
          {found.files.length > 0 && <p className="text-base">Tick the ones for {client}.</p>}
          <div className="max-h-80 overflow-y-auto">
            {found.files.map((f) => {
              const other = data?.elsewhere.find((x) => x.filename === filedName(f.name) && x.bytes === f.size);
              return (
                <label key={f.path} className="flex items-start gap-3 py-2 border-b border-[#dde5f1] cursor-pointer">
                  <input type="checkbox" className="mt-1 w-5 h-5" checked={ticked.has(f.path)} onChange={(e) => setTicked((t) => { const n = new Set(t); if (e.target.checked) n.add(f.path); else n.delete(f.path); return n; })} />
                  <span className="text-base"><b className="break-all">{f.path}</b><br /><span className="text-[#4a5a7a]">Saved {when(f.modified)}{other ? ` · already read for ${other.booking}` : ""}</span></span>
                </label>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-3 items-center">
            {found.files.length > 0 && <button className={dark} onClick={() => void readTicked()}>Read the ticked PDFs{ticked.size ? ` (${ticked.size})` : ""}</button>}
            <button className={link} onClick={() => { setFound(null); setStop(null); }}>Close the list</button>
          </div>
        </div>
      )}

      {open.map((q) => (
        <div key={q.id} className="rounded-md border-2 border-[#c79a2b] bg-[#fffaf0] p-4 space-y-3" data-testid="supplier-quote">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-base font-semibold inline-flex items-center gap-2 break-all"><FileText className="w-4 h-4 shrink-0" /> {q.filename}</p>
            <span className="flex flex-wrap gap-x-4"><button className={link} onClick={() => void openPdf(q)}>Open the PDF</button>{!READING.includes(q.status) && !q.pieces.some((p) => p.used_as) && <button className={link} onClick={() => void asCruise(q)}>It's the cruise</button>}{!READING.includes(q.status) && <button className={link} onClick={() => void act(`/bookings/${bookingId}/quotes/${q.id}/skip`, { skip: true })}>Not needed</button>}</span>
          </div>
          {READING.includes(q.status) && <p className="text-base inline-flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Reading it. This can take a minute or two; you can keep working.</p>}
          {q.status === "failed" && <><p className="text-base font-semibold text-red-600">{q.error}</p><button className={dark} onClick={() => void act(`/groups/intake/${q.id}/retry`, {})}><RefreshCw className="w-4 h-4" /> Try again</button></>}
          {q.status === "ready" && q.pieces.some((p) => !p.used_as) && wrongClient(q) && (
            <div className="rounded-md border-2 border-red-600 bg-white p-3 space-y-1" data-testid="wrong-client">
              <p className="text-lg font-extrabold text-red-600" role="alert">{wrongClient(q)}</p>
              <p className="text-base">{q.pieces.some((p) => p.used_as) ? "" : "Nothing from it is on the trip yet. "}If it is another client's, press "Not needed" and drop it on their trip.</p>
            </div>
          )}
          {q.status === "ready" && q.pieces.length > 0 && !namedOn(q).length && <p className="text-base">No guest name was read from this PDF, so the client was not checked.</p>}
          {q.status === "ready" && q.warnings.map((w) => <p key={w} className="text-base font-semibold text-red-600">{w}</p>)}
          {q.status === "ready" && q.pieces.map((p, n) => p.used_as ? <p key={n} className="text-base text-green-700 font-semibold">✓ {KIND[p.kind]}: on the proposal</p> : (
            <div key={n} className="space-y-2">
              <div className="flex justify-between gap-3"><p className="text-lg font-extrabold">{[KIND[p.kind], p.name ?? p.provider ?? ([p.from_place, p.to_place].filter(Boolean).join(" to ") || null)].filter(Boolean).join(": ")}</p><b className="text-lg whitespace-nowrap">{p.price != null ? `${usd(p.price)}${p.per === "person" ? " each" : ""}` : <span className="text-red-600">no price read</span>}</b></div>
              <p className="text-base">{[p.from_place && p.to_place ? `${p.from_place} to ${p.to_place}` : p.from_place, [day(p.starts_at), day(p.ends_at)].filter(Boolean).join(" to ")].filter(Boolean).join(" · ")}</p>
              {p.about && <p className="text-base whitespace-pre-line text-[#4a5a7a]">{p.about}</p>}
              {p.notes.map((x) => <p key={x} className="text-base font-semibold text-red-600">{x}</p>)}
              <div className="flex flex-wrap gap-2">
                <button className={dark} onClick={() => use(q, n, null)}>{wrongClient(q) ? "Different client, check it and add anyway" : "Check it and add"}</button>
                {trip.filter((t) => t.id && t.kind === p.kind).map((t) => <button key={t.id} className={dark} onClick={() => use(q, n, t.id!)}>{wrongClient(q) ? "Different client, use it in place of" : "Use it in place of"} {t.label}</button>)}
              </div>
            </div>
          ))}
          {q.status === "ready" && q.reader && <p className="text-sm text-[#4a5a7a]">Read by {q.reader}. Check it against the PDF before you save.</p>}
        </div>
      ))}

      {done.length > 0 && (
        <details className="text-base"><summary className="cursor-pointer font-semibold">PDFs already used or not needed ({done.length})</summary>
          {done.map((q) => <p key={q.id} className="py-1 flex flex-wrap gap-x-4"><span className="break-all">{q.filename}{q.skipped ? " · not needed" : " · on the proposal"}</span><button className={link} onClick={() => void openPdf(q)}>Open the PDF</button>{q.skipped && <button className={link} onClick={() => void act(`/bookings/${bookingId}/quotes/${q.id}/skip`, { skip: false })}>Bring it back</button>}</p>)}
        </details>
      )}
    </div>
  );
}
