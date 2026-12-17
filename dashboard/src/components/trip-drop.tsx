// The place to drop a PDF on a trip that is already on My Bookings (Mark 2026-12-17: "make sure the pdf upload is available in an established trip, which is
// where I would have entered a car rental confirmation for the test cruise"). Any confirmation or quote: the server works out the type. A flight, hotel, car
// or ticket PDF waits on this trip to be checked; a cruise line's document opens on the page that checks one (pages/group-intake.tsx does both).
import { useRef, useState, type DragEvent } from "react";
import { useLocation } from "wouter";
import { FileText, Loader2 } from "lucide-react";
import { api } from "@/lib/group-api";
import { asBase64 } from "@/lib/quote-folder";

export const PDF_INPUT = "trip-pdf";
export function TripDrop({ bookingId }: { bookingId: string }) {
  const [, go] = useLocation();
  const [over, setOver] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const [stop, setStop] = useState<string | null>(null);
  const busy = useRef(false);
  const send = async (files: File[]) => {
    if (busy.current || !files.length) return;
    const f = files[0]!;
    if (files.length > 1) { setStop("Drop one PDF at a time, please. Each one is checked before it goes on the trip."); return; }
    if (!/\.pdf$/i.test(f.name)) { setStop(`${f.name} is not a PDF. Only PDF files can be read.`); return; }
    if (f.size > 18 * 1024 * 1024) { setStop(`${f.name} is too big to read (over 18 MB).`); return; }
    busy.current = true; setStop(null); setSending(f.name);
    try {
      const r = await api<{ intake: { id: string } }>("/groups/intake", "POST", { booking_kind: "individual", booking_id: bookingId, filename: f.name, data: await asBase64(f) });
      go(`/groups/new?kind=individual&booking=${bookingId}&intake=${r.intake.id}`);
    } catch (e) { setStop(`Not sent: ${(e as Error).message}`); setSending(null); } finally { busy.current = false; }
  };
  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); void send([...e.dataTransfer.files]); };
  return (
    <div className="space-y-1" data-testid="booking-drop">
      <label onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}
        className={`flex items-center gap-4 rounded-md border-2 border-dashed px-4 py-4 cursor-pointer hover:border-foreground/50 ${over ? "border-primary bg-muted/40" : ""}`}>
        {sending ? <Loader2 className="w-6 h-6 shrink-0 animate-spin" /> : <FileText className="w-6 h-6 shrink-0 text-muted-foreground" />}
        <span><span className="block text-base font-semibold">{sending ? `Sending ${sending}…` : "Drop a new confirmation or quote here, or click to choose the PDF"}</span>
          <span className="block text-base text-muted-foreground">Flight, hotel, car rental, tickets or cruise. It is read and put on this trip for you to check.</span></span>
        <input id={PDF_INPUT} type="file" accept="application/pdf" className="sr-only" onChange={(e) => { const l = [...(e.target.files ?? [])]; e.target.value = ""; void send(l); }} />
      </label>
      {stop && <p className="text-base font-semibold text-red-500" role="alert">{stop}</p>}
    </div>
  );
}
