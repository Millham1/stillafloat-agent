import { Router, type IRouter, type Request, type Response } from "express";
import { getSupabase } from "../lib/persistence";
import { requireToken } from "../lib/http-auth";
import { fillItineraryVisas } from "../lib/visa-fill";
import { logger } from "../lib/logger";
import { withDisplayNames } from "../lib/group-marketing";
import { CHILDREN, GROUP_COLUMNS, groupDateProblem, missingSchedule, pickWritable, publicGroupRow, slugify, withGroupDeposit, withTravelUnit } from "../lib/group-file";
import {
  MAX_PDF_BYTES, READ_BY_PROGRAM, cabinRowsFromExtraction, travelRowsFromExtraction, describeProviders, extractBooking, extractPdfText, foundFields, normalizeExtraction,
  type BookingExtraction, type ReaderProvider,
} from "../lib/booking-extract";
import { confirmationTerms, paymentRowsFromConfirmation, travelerNote } from "../lib/ncl-confirmation";
import { registerPdfReader } from "../lib/line-protection";
import { readServiceCharges, serviceChargeFill, withServiceCharges } from "../lib/quote-service-charge";
import { applyPackageInclusions, type PackageRow } from "../lib/package-inclusions";
import { CABIN_STATUS_OF, LEAD_STATUS_OF, isStage, type Stage } from "../lib/bookings";
import { mergePayments } from "../lib/booking-path";
import { ensureReply, readBooking, sameBookingOnFile, updateBooking } from "../lib/booking-store";
import { CLOSED_REFUSAL, bookingTotal, isClosed, personName } from "../lib/bookings";
import { leadFromBooking } from "../lib/lead-store";

// "Enter a booking" (Mark, 2026-10-02): drop the cruise line's contract or
// quote, the server reads it, Mark reviews what it read, the group file opens
// pre-filled. The PDF goes to the private `group-docs` bucket and is filed on
// the group as its contract document on accept.
//
//   POST /api/groups/intake            { booking_kind, lang, filename, data (base64 PDF) } → { intake }
//   GET  /api/groups/intake/:id        → { intake, found, group_name, gratuity_fill } (poll until status ready | failed)
//   POST /api/groups/intake/:id/retry  → re-run the reader
//   POST /api/groups/intake/:id/accept { group: {...}, cabins?: [...], stage?, client?, lead_id?, service_charges?: [...] } → { group, lead_id }
//        service_charges (a group quote): prepaid gratuities per person, one per cabin category in the order read; they go into the prices
//                                       an individual booking also takes stage ("sale" | "prospect", Mark 2026-12-09), the client's
//                                       { first_name, last_name, email, phone }, and the lead it was opened from.
//                                       booking_id: the document belongs to that booking, which is brought up to date instead of a second one
//                                       being made (Mark 2026-12-16; lib/booking-store.ts). A document for a booking already on file is refused with
//                                       same_booking, so the page can offer the update; new_booking: true saves it apart all the same (never for
//                                       a reservation number already on file)
//   GET  /api/groups/intake/:id/file   → short-lived signed URL to the PDF
//   POST /api/groups/:id/interests/:iid/carrier-quote { filename, data } → the cruise line's quote for ONE guest (Mark 2026-11-05): read the same way,
//                                       and the booking confirmation (routes/group-details.ts) fills from it
//   GET  /api/bookings/:id/quotes        → { quotes, elsewhere }: the suppliers' PDFs read for one client's proposal, and those read for other clients
//   POST /api/bookings/:id/quotes { filename, data } → a hotel's, airline's, car company's or ticket seller's PDF, read into pieces (Mark 2026-12-16)
//   POST /api/bookings/:id/quotes/:qid/skip { skip } → not needed for this client, or needed after all
//   POST /api/groups/intake/:id/read-as { as: "cruise" | "pieces", booking_id? } → Mark says what the document is, or whose trip a supplier's PDF is for

import { CRUISE_REFUSAL, extractPieces, isPiecesRead, sortDocument, soundsLike, storedRead, type ForTrip } from "../lib/piece-extract";
// the booking routes read a cruise line's plan document with this same reader (lib/line-protection.ts)
registerPdfReader(extractPdfText);
const router: IRouter = Router();
const BUCKET = "group-docs";

// A document is read inside this one server process. If the process restarts
// mid-read (a deploy does exactly that) the row would say "reading" forever and
// the page would spin (2026-10-05, Mark's first real quote). At boot nothing can
// still be in flight, so any unfinished row was interrupted: say so plainly.
export async function recoverInterruptedIntakes(): Promise<number> {
  const { data, error } = await db().from("group_intakes")
    .update({ status: "failed", error: "Interrupted: the server restarted while this document was being read. Press Try again.", updated_at: new Date().toISOString() })
    .in("status", ["queued", "reading", "extracting"])
    .select("id");
  if (error) throw new Error(error.message);
  return (data ?? []).length;
}
setTimeout(() => {
  recoverInterruptedIntakes()
    .then((n) => { if (n) logger.warn({ count: n }, "booking intakes interrupted by a restart were marked failed"); })
    .catch((err: unknown) => logger.warn({ err: err instanceof Error ? err.message : String(err) }, "booking intake recovery skipped"));
}, 5_000).unref();
type Row = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (): any => getSupabase();

function fail(req: Request, res: Response, err: unknown, what: string) {
  req.log.error({ err }, what);
  return res.status(500).json({ success: false, error: (err as Error).message });
}

async function setStatus(id: string, patch: Row): Promise<void> {
  const { error } = await db().from("group_intakes").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) throw new Error(`group_intakes: ${error.message}`);
}

/** The package table's rows for the read's paid add-ons (0066). A missing table or a failed read lists nothing: the read still stands. */
async function packageRows(read: BookingExtraction): Promise<PackageRow[]> {
  if (!read.addons?.length) return [];
  const { data, error } = await db().from("package_inclusions").select("cruise_line, ship, package_name, inclusions, checked_on, source_url");
  if (error) { logger.warn({ err: error.message }, "package_inclusions not read"); return []; }
  return (data ?? []) as PackageRow[];
}

/** The reader for a supplier's PDF, swappable in tests (no model there). */
let piecesReader: typeof extractPieces = extractPieces;
export function setPiecesReaderForTests(f: typeof extractPieces | null): void { piecesReader = f ?? extractPieces; }
/** Until a client's document is read, `extracted` holds only how to read it: work out what it is, or read it as the cruise because Mark said so. */
const toSort = (reads: "sort" | "cruise", booking: string | null) => ({ reads, booking });
let bookingReader: typeof extractBooking = extractBooking;
export function setBookingReaderForTests(f: typeof extractBooking | null): void { bookingReader = f ?? extractBooking; }
/** The trip a supplier's PDF is checked against: the sailing's days and how many travel. */
async function tripOfBooking(groupId: string): Promise<ForTrip> {
  const [{ data: g, error }, { data: party, error: pe }] = await Promise.all([
    db().from("groups").select("sail_date, return_date").eq("id", groupId).maybeSingle(), db().from("group_travelers").select("id").eq("group_id", groupId)]);
  if (error || pe) throw new Error((error ?? pe).message);
  const day = (v: unknown) => (v ? String(v).slice(0, 10) : null);
  return { sail: day(g?.sail_date), back: day(g?.return_date), party: (party ?? []).length || null };
}

/** Download → text → model → extracted. Runs after the upload request returns. */
async function processIntake(id: string): Promise<void> {
  try {
    const { data: intake, error } = await db().from("group_intakes").select("*").eq("id", id).maybeSingle();
    if (error || !intake) throw new Error(error?.message ?? "intake not found");
    await setStatus(id, { status: "reading", error: null });

    const { data: file, error: dl } = await db().storage.from(BUCKET).download(intake.storage_path);
    if (dl || !file) throw new Error(`download failed: ${dl?.message ?? "no data"}`);
    const text = await extractPdfText(new Uint8Array(await file.arrayBuffer()));
    if (text.length < 40) {
      await setStatus(id, {
        status: "failed", text_chars: text.length,
        error: "The PDF has no readable text (it is probably a scan or a photo). Ask the line for the original PDF, or type the details in by hand.",
      });
      return;
    }
    await setStatus(id, { status: "extracting", text_chars: text.length });
    // a supplier's PDF for a client's proposal: the same reader with other questions (lib/piece-extract.ts)
    // with no booking yet it starts a new trip: the same read says who it is for and where they go (Mark 2026-12-17, lib/piece-who.ts). Answers false when
    // the reader finds it is a cruise after all, and the caller reads it as one.
    const asPieces = async (bookingId: string | null, cruiseNext = false): Promise<boolean> => {
      const looks = bookingId ? {} : { looks: soundsLike(text) };
      await setStatus(id, { ...(bookingId ? { group_id: bookingId } : {}), extracted: { reads: "pieces", pieces: [], warnings: [], ...looks } });
      const asked: ReaderProvider[] = [];
      const read = await piecesReader(text, bookingId ? await tripOfBooking(bookingId) : { sail: null, back: null, party: null }, (p) => { asked.push(p); });
      if (cruiseNext && !bookingId && read.warnings.includes(CRUISE_REFUSAL)) return false;
      await setStatus(id, { status: "ready", extracted: { ...read, ...looks }, model: asked.length ? describeProviders(asked) : READ_BY_PROGRAM });
      logger.info({ intake: id, pieces: read.pieces.length, chars: text.length, new_trip: !bookingId }, "supplier quote read");
      return true;
    };
    if (isPiecesRead(intake.extracted)) return void (await asPieces(intake.group_id ?? null));
    const how = (intake.extracted ?? {}) as Row, sorting = how["reads"] === "sort", forBooking = typeof how["booking"] === "string" ? how["booking"] : null;
    const supplier = sorting && sortDocument(text) === "pieces";
    if (supplier && await asPieces(forBooking, true)) return;

    let providers: ReaderProvider[] = [];
    const read = await bookingReader(text, intake.booking_kind, (ps) => { providers = ps; });
    // read as a cruise and it names no ship and no sailing: it is not one
    if (sorting && !read.ship_name && !read.sail_date) return void (await asPieces(forBooking));
    const extracted = applyPackageInclusions(read, await packageRows(read));
    // a confirmation the program read whole from its printed layout asked no AI at all
    const reader = providers.length === 0 && extracted.confirmation ? READ_BY_PROGRAM : describeProviders(providers);
    await setStatus(id, { status: "ready", extracted, model: reader });
    logger.info({ intake: id, found: foundFields(extracted).length, warnings: extracted.warnings.length, chars: text.length, reader }, "booking intake read");
  } catch (err) {
    logger.error({ intake: id, err: err instanceof Error ? err.message : String(err) }, "booking intake failed");
    await setStatus(id, { status: "failed", error: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
  }
}

router.post("/groups/intake", requireToken, async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Row;
    const kind = body["booking_kind"] === "individual" ? "individual" : "group";
    const onto = kind === "individual" && body["booking_id"] ? String(body["booking_id"]) : null;
    if (onto && !(await individualBooking(onto))) return res.status(404).json({ success: false, error: "Booking not found" });
    const lang = ["en", "es", "both"].includes(body["lang"]) ? body["lang"] : "en";
    const filename = String(body["filename"] ?? "document.pdf").replace(/[^\w.() -]+/g, "_").slice(0, 120) || "document.pdf";
    const data = typeof body["data"] === "string" ? body["data"] : "";
    const bytes = Buffer.from(data.replace(/^data:[^,]*,/, ""), "base64");
    if (bytes.length < 100) return res.status(400).json({ success: false, error: "No file received" });
    if (bytes.length > MAX_PDF_BYTES) return res.status(413).json({ success: false, error: "That PDF is over 20 MB" });
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") return res.status(400).json({ success: false, error: "Only PDF files can be read" });

    if (onto) {   // a supplier's PDF this booking already has is shown, not read again
      const same = await supplierPdfOnFile(onto, filename, bytes.length);
      if (same) return res.json({ success: true, already: true, intake: same });
    }

    const { data: intake, error } = await db()
      .from("group_intakes")
      .insert({ booking_kind: kind, lang, filename, storage_path: "pending", bytes: bytes.length, ...(kind === "individual" ? { extracted: toSort("sort", onto) } : {}) })
      .select("*")
      .single();
    if (error) throw new Error(error.message);
    const storagePath = `${intake.id}/${filename.toLowerCase().endsWith(".pdf") ? filename : filename + ".pdf"}`;
    const { error: up } = await db().storage.from(BUCKET).upload(storagePath, bytes, { contentType: "application/pdf", upsert: false });
    if (up) {
      await setStatus(intake.id, { status: "failed", error: `upload failed: ${up.message}` });
      throw new Error(`upload failed: ${up.message}`);
    }
    await setStatus(intake.id, { storage_path: storagePath });
    setImmediate(() => { void processIntake(intake.id); });
    return res.status(202).json({ success: true, intake: { ...intake, storage_path: storagePath } });
  } catch (err) {
    return fail(req, res, err, "booking intake upload failed");
  }
});

// ── Suppliers' PDFs for one client's proposal (Mark 2026-12-16: "i need a way to enter the PDF quotes from the sources") ─────────────────────────
// The hotel's, the airline's, the car company's own PDF, dropped on the booking or picked from his quotes folder. Each is one group_intakes row of the
// booking, marked { reads: "pieces" }. What was read fills a piece's form on his screen; the booking changes only when he saves that piece.
const BOOKING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const supplierQuote = (r: Row) => ({ id: r["id"], filename: r["filename"], bytes: r["bytes"], status: r["status"], error: r["error"] ?? null, reader: r["model"] ?? null, created_at: r["created_at"], ...storedRead(r["extracted"]) });
async function individualBooking(id: string): Promise<Row | null> {
  if (!BOOKING_ID.test(id)) return null;
  const { data, error } = await db().from("groups").select("id, booking_kind").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.booking_kind === "individual" ? data : null;
}
/** The supplier PDF this booking already has under that name and size, if any: the same PDF is never read twice for one booking. */
async function supplierPdfOnFile(id: string, filename: string, size: number): Promise<Row | null> {
  const { data, error } = await db().from("group_intakes").select("*").eq("group_id", id).eq("filename", filename).eq("bytes", size);
  if (error) throw new Error(error.message);
  return ((data ?? []) as Row[]).find((r) => isPiecesRead(r["extracted"])) ?? null;
}
async function addSupplierPdf(id: string, filename: string, bytes: Buffer): Promise<{ already: boolean; row: Row }> {
  const same = await supplierPdfOnFile(id, filename, bytes.length);
  if (same) return { already: true, row: same };
  const { data: intake, error } = await db().from("group_intakes")
    .insert({ booking_kind: "individual", lang: "en", filename, storage_path: "pending", bytes: bytes.length, group_id: id, status: "queued", extracted: { reads: "pieces", pieces: [], warnings: [] } })
    .select("*").single();
  if (error) throw new Error(error.message);
  const storagePath = `${intake.id}/${filename.toLowerCase().endsWith(".pdf") ? filename : filename + ".pdf"}`;
  const { error: up } = await db().storage.from(BUCKET).upload(storagePath, bytes, { contentType: "application/pdf", upsert: false });
  if (up) {
    await setStatus(intake.id, { status: "failed", error: `upload failed: ${up.message}` });
    throw new Error(`upload failed: ${up.message}`);
  }
  await setStatus(intake.id, { storage_path: storagePath });
  setImmediate(() => { void processIntake(intake.id); });
  return { already: false, row: { ...intake, storage_path: storagePath } };
}
/** This booking's supplier PDFs, newest first, who is on the trip (a PDF naming nobody on it is flagged, Mark 2026-12-17), and every PDF already read for another client (so the folder list can say so). */
router.get("/bookings/:id/quotes", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"]);
    if (!(await individualBooking(id))) return res.status(404).json({ success: false, error: "Booking not found" });
    const { data, error } = await db().from("group_intakes").select("id, group_id, filename, bytes, status, error, model, extracted, created_at").eq("booking_kind", "individual").order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    const all = ((data ?? []) as Row[]).filter((r) => isPiecesRead(r["extracted"]));
    const others = all.filter((r) => r["group_id"] && r["group_id"] !== id), ids = [...new Set(others.map((r) => r["group_id"] as string))];
    const { data: names, error: ne } = ids.length ? await db().from("groups").select("id, name").in("id", ids) : { data: [], error: null };
    if (ne) throw new Error(ne.message);
    const { data: on, error: te } = await db().from("group_travelers").select("first_name, middle_name, last_name").eq("group_id", id);
    if (te) throw new Error(te.message);
    return res.json({ success: true, people: ((on ?? []) as Row[]).map(personName).filter(Boolean), quotes: all.filter((r) => r["group_id"] === id).map(supplierQuote),
      elsewhere: others.map((r) => ({ filename: r["filename"], bytes: r["bytes"], booking: ((names ?? []) as Row[]).find((g) => g["id"] === r["group_id"])?.["name"] ?? "another booking" })) });
  } catch (err) {
    return fail(req, res, err, "supplier quotes list failed");
  }
});
router.post("/bookings/:id/quotes", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"]), body = (req.body ?? {}) as Row;
    if (!(await individualBooking(id))) return res.status(404).json({ success: false, error: "Booking not found" });
    const filename = String(body["filename"] ?? "quote.pdf").replace(/[^\w.() -]+/g, "_").slice(0, 120) || "quote.pdf";
    const bytes = Buffer.from((typeof body["data"] === "string" ? body["data"] : "").replace(/^data:[^,]*,/, ""), "base64");
    if (bytes.length < 100) return res.status(400).json({ success: false, error: `${filename}: no file received` });
    if (bytes.length > MAX_PDF_BYTES) return res.status(413).json({ success: false, error: `${filename} is over 20 MB` });
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") return res.status(400).json({ success: false, error: `${filename} is not a PDF. Only PDF files can be read.` });
    const { already, row } = await addSupplierPdf(id, filename, bytes);
    return already ? res.json({ success: true, already: true, quote: supplierQuote(row) }) : res.status(202).json({ success: true, quote: supplierQuote(row) });
  } catch (err) {
    return fail(req, res, err, "supplier quote upload failed");
  }
});
/** Not needed for this client (or needed after all). The PDF and what was read stay on the booking. */
router.post("/bookings/:id/quotes/:qid/skip", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"]), qid = String(req.params["qid"]);
    if (!BOOKING_ID.test(id) || !BOOKING_ID.test(qid)) return res.status(404).json({ success: false, error: "Quote not found" });
    const { data, error } = await db().from("group_intakes").select("id, extracted").eq("id", qid).eq("group_id", id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data || !isPiecesRead(data.extracted)) return res.status(404).json({ success: false, error: "Quote not found" });
    await setStatus(qid, { extracted: { ...data.extracted, skipped: (req.body as Row)?.["skip"] !== false } });
    return res.json({ success: true });
  } catch (err) {
    return fail(req, res, err, "supplier quote skip failed");
  }
});

/** Mark says what the document is when the program took it for something else, or whose trip a supplier's PDF is for. It is read again that way. */
router.post("/groups/intake/:id/read-as", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"]), body = (req.body ?? {}) as Row, as = body["as"], onto = body["booking_id"] ? String(body["booking_id"]) : null;
    if (!BOOKING_ID.test(id)) return res.status(404).json({ success: false, error: "Document not found" });
    const { data, error } = await db().from("group_intakes").select("id, booking_kind, status, group_id, extracted").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data || data.booking_kind !== "individual") return res.status(404).json({ success: false, error: "Document not found" });
    if (as !== "cruise" && as !== "pieces") return res.status(400).json({ success: false, error: "Say whether it is the cruise or an extra." });
    if (data.status === "accepted") return res.status(409).json({ success: false, error: "That document is already saved on a booking." });
    if (["queued", "reading", "extracting"].includes(data.status)) return res.status(409).json({ success: false, error: "It is still being read. Try again in a moment." });
    if (storedRead(data.extracted).pieces.some((p) => p.used_as)) return res.status(409).json({ success: false, error: "Something from that PDF is already on the proposal. Take that piece out first." });
    if (onto && !(await individualBooking(onto))) return res.status(404).json({ success: false, error: "Booking not found" });
    const booking = onto ?? data.group_id ?? null;
    await setStatus(id, as === "cruise" ? { status: "queued", error: null, group_id: null, extracted: toSort("cruise", booking) }
      : { status: "queued", error: null, group_id: booking, extracted: { reads: "pieces", pieces: [], warnings: [] } });
    setImmediate(() => { void processIntake(id); });
    return res.status(202).json({ success: true, booking_id: booking });
  } catch (err) {
    return fail(req, res, err, "booking intake read-as failed");
  }
});

router.get("/groups/intake/:id", requireToken, async (req: Request, res: Response) => {
  try {
    const { data, error } = await db().from("group_intakes").select("*").eq("id", String(req.params["id"])).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ success: false, error: "Intake not found" });
    const read = data.extracted ? normalizeExtraction(data.extracted) : null;
    // group_name: the name the quote prints, for the form to offer as the file's name (also for a read made before the reader had a field for it).
    // gratuity_fill: the prepaid gratuities the check page opens with for a group quote that prints none (MSC: $17 a night, Mark 2027-01-02).
    const gratuity_fill = read && data.booking_kind !== "individual" ? serviceChargeFill(read) : null;
    return res.json({ success: true, intake: data, found: read ? foundFields(read) : [], group_name: read?.group_name ?? null, gratuity_fill });
  } catch (err) {
    return fail(req, res, err, "booking intake read failed");
  }
});

router.post("/groups/intake/:id/retry", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"]);
    const { data, error } = await db().from("group_intakes").select("id, status").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ success: false, error: "Intake not found" });
    if (data.status === "accepted") return res.status(409).json({ success: false, error: "Already accepted into a group" });
    await setStatus(id, { status: "queued", error: null });
    setImmediate(() => { void processIntake(id); });
    return res.status(202).json({ success: true });
  } catch (err) {
    return fail(req, res, err, "booking intake retry failed");
  }
});

router.get("/groups/intake/:id/file", requireToken, async (req: Request, res: Response) => {
  try {
    const { data, error } = await db().from("group_intakes").select("storage_path").eq("id", String(req.params["id"])).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return res.status(404).json({ success: false, error: "Intake not found" });
    const { data: signed, error: se } = await db().storage.from(BUCKET).createSignedUrl(data.storage_path, 600);
    if (se || !signed) throw new Error(se?.message ?? "could not sign");
    return res.json({ success: true, url: signed.signedUrl, expiresIn: 600 });
  } catch (err) {
    return fail(req, res, err, "booking intake file link failed");
  }
});

/** Mark 2026-11-05: "I take their preferences and re quote in the carrier's system. I then upload the quote, which pre-fills the new input." The PDF is
 *  read as one booking; the reply remembers which read is its own (quote.carrier_intake_id) and the PDF is filed on the group. Uploading again replaces it. */
router.post("/groups/:id/interests/:iid/carrier-quote", requireToken, async (req: Request, res: Response) => {
  try {
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const groupId = String(req.params["id"]), iid = String(req.params["iid"]);
    if (!UUID.test(groupId) || !UUID.test(iid)) return res.status(404).json({ success: false, error: "Reply not found" });
    const { data: reply, error } = await db().from("group_interests").select("id, first_name, last_name, lang, quote, quote_requested_at, traveler_id, booking_completed_at").eq("id", iid).eq("group_id", groupId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!reply || !reply.quote_requested_at || !reply.traveler_id) return res.status(404).json({ success: false, error: "That guest has not sent their choices yet." });
    const quote = (reply.quote && typeof reply.quote === "object" ? reply.quote : {}) as Row;
    if (quote["paperwork"] && quote["paperwork"] !== "booking") return res.status(409).json({ success: false, error: "The paperwork has gone to this guest: the booking confirmation no longer changes here." });
    const body = (req.body ?? {}) as Row;
    const filename = String(body["filename"] ?? "quote.pdf").replace(/[^\w.() -]+/g, "_").slice(0, 120) || "quote.pdf";
    const bytes = Buffer.from((typeof body["data"] === "string" ? body["data"] : "").replace(/^data:[^,]*,/, ""), "base64");
    if (bytes.length < 100) return res.status(400).json({ success: false, error: "No file received" });
    if (bytes.length > MAX_PDF_BYTES) return res.status(413).json({ success: false, error: "That PDF is over 20 MB" });
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") return res.status(400).json({ success: false, error: "Only PDF files can be read" });

    // a flight, hotel, car or ticket PDF dropped here on an individual booking goes to its extras; a PDF with no text goes on and says so
    if (await individualBooking(groupId) && await extractPdfText(new Uint8Array(bytes)).then((t) => t.length >= 40 && sortDocument(t) === "pieces", () => false)) {
      await addSupplierPdf(groupId, filename, bytes);
      return res.status(202).json({ success: true, extra: true });
    }

    const { data: intake, error: ie } = await db().from("group_intakes")
      .insert({ booking_kind: "individual", lang: reply.lang === "es" ? "es" : "en", filename, storage_path: "pending", bytes: bytes.length, group_id: groupId })
      .select("*").single();
    if (ie) throw new Error(ie.message);
    const storagePath = `${intake.id}/${filename.toLowerCase().endsWith(".pdf") ? filename : filename + ".pdf"}`;
    const { error: up } = await db().storage.from(BUCKET).upload(storagePath, bytes, { contentType: "application/pdf", upsert: false });
    if (up) {
      await setStatus(intake.id, { status: "failed", error: `upload failed: ${up.message}` });
      throw new Error(`upload failed: ${up.message}`);
    }
    await setStatus(intake.id, { storage_path: storagePath });
    const { error: qe } = await db().from("group_interests").update({ quote: { ...quote, carrier_intake_id: intake.id }, updated_at: new Date().toISOString() }).eq("id", iid);
    if (qe) throw new Error(qe.message);
    const guest = [reply.first_name, reply.last_name].filter(Boolean).join(" ") || "the guest";
    const { error: de } = await db().from("group_documents").insert({
      group_id: groupId, kind: "confirmation", title: filename, status: "filed", owner: "mark", completed_at: new Date().toISOString(),
      storage_path: storagePath, notes: `The cruise line's quote for ${guest}: read into the booking confirmation`,
    });
    if (de) logger.warn({ err: de.message }, "carrier quote: the PDF was read but could not be filed on the group");
    setImmediate(() => { void processIntake(intake.id); });
    return res.status(202).json({ success: true, intake: { id: intake.id, filename, status: "queued" } });
  } catch (err) {
    return fail(req, res, err, "carrier quote upload failed");
  }
});

/** Mark reviewed the form; open the group file from what he confirmed. */
router.post("/groups/intake/:id/accept", requireToken, async (req: Request, res: Response) => {
  try {
    const id = String(req.params["id"]);
    const { data: intake, error } = await db().from("group_intakes").select("*").eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!intake) return res.status(404).json({ success: false, error: "Intake not found" });
    if (intake.status === "accepted") return res.status(409).json({ success: false, error: "Already accepted", group_id: intake.group_id });
    if (isPiecesRead(intake.extracted)) return res.status(409).json({ success: false, error: "That PDF is a supplier's quote for a booking, not a cruise booking." });

    const body = (req.body ?? {}) as Row;
    const picked = pickWritable(GROUP_COLUMNS, body["group"]);
    if (!picked.ok) return res.status(400).json({ success: false, error: picked.error });
    const name = typeof picked.row["name"] === "string" ? picked.row["name"] : "";
    const onto = intake.booking_kind === "individual" && typeof body["booking_id"] === "string" && body["booking_id"] ? String(body["booking_id"]) : null;
    if (!name && !onto) return res.status(400).json({ success: false, error: intake.booking_kind === "individual" ? "The booking needs a name" : "The group needs a name" });

    // An individual booking (Mark 2026-12-09): a sale or a prospect, and who the client is. Checked before anything is written.
    const individual = intake.booking_kind === "individual";
    const stage: Stage | null = individual ? (isStage(body["stage"]) ? body["stage"] : null) : null;
    if (individual && !stage) return res.status(400).json({ success: false, field: "stage", error: 'Pick "Sale" or "Prospect" at the top of the page, then press Save again.' });
    const client = (body["client"] && typeof body["client"] === "object" ? body["client"] : {}) as Row;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);
    const clientEmail = str(client["email"]);
    if (clientEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clientEmail)) return res.status(400).json({ success: false, field: "client_email", error: "That email address does not look right. Check it, then press Save again." });
    const clientPhone = str(client["phone"]);
    const leadId = typeof body["lead_id"] === "string" && /^[0-9a-f-]{36}$/i.test(body["lead_id"]) ? body["lead_id"] : null;

    const extracted: BookingExtraction = normalizeExtraction(intake.extracted ?? {});
    // A group quote: the prepaid gratuities Mark typed beside each cabin category go INTO its prices (Mark 2027-01-01: "the price is not
    // taking the PPD gratuities into account so the price is wrong"). From here the file's terms, its cabins and every page read the one price.
    if (!individual) {
      const sc = readServiceCharges(body["service_charges"], extracted.cabin_categories.length);
      if (!sc.ok) return res.status(400).json({ success: false, field: "service_charges", error: sc.error });
      extracted.cabin_categories = withServiceCharges(extracted.cabin_categories, sc.amounts);
    }
    const target = onto ? (/^[0-9a-f-]{36}$/i.test(onto) ? await readBooking(onto) : null) : null;
    if (onto && !target) return res.status(404).json({ success: false, error: "That booking is no longer on My Bookings." });
    if (target && isClosed(target.group)) return res.status(409).json({ success: false, error: CLOSED_REFUSAL });
    const groupRow: Row = {
      ...picked.row,
      slug: slugify(name),
      booking_kind: intake.booking_kind,
      source_intake_id: id,
      lang: picked.row["lang"] ?? intake.lang,
      itinerary: picked.row["itinerary"] ?? extracted.itinerary,
      amenities: picked.row["amenities"] ?? extracted.amenities,
      inclusions: picked.row["inclusions"] ?? extracted.guest_inclusions,
      terms: {
        cabin_categories: extracted.cabin_categories,
        deposit_timing: extracted.deposit_timing,
        final_payment_days_before: extracted.final_payment_days_before,
        allotment_reviews: extracted.allotment_reviews,
        cancellation_schedule: extracted.cancellation_schedule,
        cancellation_note: extracted.cancellation_note,
        deadlines: extracted.deadlines,
        ...(extracted.group_dining ? { dining: extracted.group_dining } : {}),
        // An individual confirmation read by the program: what it prints that the file has no column for (booking and invoice dates, promo
        // codes, special requests, each guest's price lines, the payment schedule and the payments applied). No guest names, ages or loyalty
        // numbers here: those go on the traveler rows below.
        ...(extracted.confirmation ? { confirmation: confirmationTerms(extracted.confirmation), total_price: extracted.total_price } : {}),
      },
    };
    // Anything the confirmation form left out but the document said still goes on the file.
    for (const k of ["cruise_line", "ship_name", "sail_date", "return_date", "nights", "embark_port", "group_number", "cabins_held",
      "deposit_per_person", "deposit_due", "names_due", "final_payment_due", "recall_date", "organizer_name", "line_protection"] as const) {
      const v = (extracted as unknown as Row)[k];
      if ((groupRow[k] === undefined || groupRow[k] === null || groupRow[k] === "") && v !== null && v !== undefined) groupRow[k] = v;
    }
    // A contract prints "MSC SEASHORE"; the file holds the name the way people write it, so every page and email that shows it reads "MSC Seashore".
    Object.assign(groupRow, withDisplayNames(groupRow));
    // The dates the file will hold (typed on the form, or read from the document) must all come before the sailing.
    const filled = Object.fromEntries(Object.entries(groupRow).filter(([, v]) => v !== null && v !== undefined && v !== ""));
    const dateProblem = groupDateProblem(target ? { ...target.group, ...filled } : groupRow);
    if (dateProblem) return res.status(400).json({ success: false, ...dateProblem });

    // An individual booking's cabin carries the booking's own printed total, whoever is on it and whatever was added (a per-person price × 2 would be
    // wrong for one guest, or three, or with a drinks package): it is the price on the client's quote and behind their payment reminders.
    const oneCabin = (rows: Row[]): Row[] => (individual && rows.length === 1 && typeof extracted.total_price === "number" && extracted.total_price > 0 ? [{ ...rows[0], price_total: extracted.total_price }] : rows);
    const lang0 = intake.lang === "es" ? "es" : "en";
    const readTravel = (): Row[] => (Array.isArray(body["travel"]) ? (body["travel"] as unknown[]).map((t) => {
      const p = pickWritable(CHILDREN["travel"]!.columns, t);
      if (!p.ok) return null;
      const u = withTravelUnit("travel", p.row);   // a hotel night is priced per room (Mark 2026-10-20)
      return u.ok ? u.row : null;
    }).filter((x): x is Row => !!x) : travelRowsFromExtraction(extracted));

    if (target && stage) {
      const first = { first_name: str(client["first_name"]), last_name: str(client["last_name"]) };
      const people = extracted.travelers.map((t, i) => ({
        first_name: i === 0 && first.first_name ? first.first_name : t.first_name, last_name: i === 0 && first.last_name ? first.last_name : t.last_name, lang: lang0,
        middle_name: t.middle_name ?? null, loyalty_number: t.loyalty_number ?? null, notes: travelerNote(t, extracted.confirmation),
      }));
      const { group, notes } = await updateBooking(target, {
        intake, stage, groupRow, travelers: people, client: { email: clientEmail, phone: clientPhone }, travel: readTravel(),
        cabin: withGroupDeposit(oneCabin(cabinRowsFromExtraction(extracted, "individual")), (groupRow["deposit_per_person"] ?? null) as number | null)[0] ?? null,
        schedule: (b) => paymentRowsFromConfirmation(extracted, missingSchedule({ group: b.group, cabins: b.cabins.slice(0, 1), payments: [] }), { group_id: target.group["id"], cabin_id: b.cabins[0]?.["id"] ?? null }),
      });
      void fillItineraryVisas(group);
      await setStatus(id, { status: "accepted", group_id: target.group["id"] });
      return res.json({ success: true, updated: true, group: publicGroupRow(group), notes });
    }
    if (individual) {
      const same = await sameBookingOnFile({ booking_number: extracted.booking_number, email: clientEmail, ship: (groupRow["ship_name"] ?? null) as string | null, sail_date: (groupRow["sail_date"] ?? null) as string | null });
      if (same && (same.by === "number" || body["new_booking"] !== true)) {
        return res.status(409).json({
          success: false, same_booking: { id: same.booking.id, name: same.booking.name, by: same.by },
          error: same.by === "number" ? `Booking number ${extracted.booking_number} is already on My Bookings as "${same.booking.name}". Press "Update that booking" to put this document on it.`
            : `This client already has a booking on the same sailing: "${same.booking.name}". Press "Update that booking" if this is the same trip, or "Save as a second booking" if it is another cabin.`,
        });
      }
    }
    const { data: group, error: ge } = await db().from("groups").insert(groupRow).select("*").single();
    if (ge) {
      return res.status(ge.code === "23505" ? 409 : 400).json({ success: false, error: ge.code === "23505" ? (individual ? "A booking with that name already exists. Give this one another name, or open that booking on My Bookings and drop the document there." : "A group with that name already exists") : ge.message });
    }
    // Mark 2026-10-31: the new file's itinerary → the visa table asks for the destinations it lacks, now (lib/visa-fill.ts)
    void fillItineraryVisas(group);

    // Cabins: what the form sent back, else what the document said.
    let cabins: Row[] = Array.isArray(body["cabins"]) ? (body["cabins"] as unknown[]).map((c) => {
      const p = pickWritable(CHILDREN["cabins"]!.columns, c);
      return p.ok ? p.row : null;
    }).filter((x): x is Row => !!x) : oneCabin(cabinRowsFromExtraction(extracted, intake.booking_kind));
    // A cabin the quote gave no deposit takes the group's deposit per person × 2, so each cabin gets a deposit row below.
    cabins = withGroupDeposit(cabins, group.deposit_per_person).map((c) => ({ ...c, group_id: group.id, ...(stage ? { status: CABIN_STATUS_OF[stage] } : {}) }));
    let cabinRows: Row[] = [];
    if (cabins.length) {
      const { data: inserted, error: ce } = await db().from("group_cabins").insert(cabins).select("*");
      if (ce) throw new Error(`group_cabins: ${ce.message}`);
      cabinRows = inserted ?? [];
    }

    // Travelers named on an individual confirmation go straight onto the file; the client's email and phone go on the lead (the first named).
    // A document that names nobody still gets its client: the name Mark typed.
    let leadTravelerId: string | null = null;
    if (individual) {
      // A confirmation that prints them also gives the middle name and the loyalty number; the tier and the printed age go in the note.
      // The age is printed, a date of birth is not: dob stays empty for the traveler to give.
      const lang = lang0;
      const named = extracted.travelers.map((t, i) => ({
        group_id: group.id, cabin_id: cabinRows[0]?.id ?? null, is_lead: i === 0,
        first_name: i === 0 && str(client["first_name"]) ? str(client["first_name"]) : t.first_name,
        last_name: i === 0 && str(client["last_name"]) ? str(client["last_name"]) : t.last_name, lang,
        middle_name: t.middle_name ?? null, loyalty_number: t.loyalty_number ?? null, notes: travelerNote(t, extracted.confirmation),
        ...(i === 0 ? { email: clientEmail, phone: clientPhone } : {}),
      }));
      const rows = named.length ? named : str(client["first_name"])
        ? [{ group_id: group.id, cabin_id: cabinRows[0]?.id ?? null, is_lead: true, first_name: str(client["first_name"]), last_name: str(client["last_name"]), lang, email: clientEmail, phone: clientPhone }]
        : [];
      if (rows.length) {
        const { data: ins, error: te } = await db().from("group_travelers").insert(rows).select("id, is_lead");
        if (te) throw new Error(`group_travelers: ${te.message}`);
        leadTravelerId = ((ins ?? []) as Row[]).find((r) => r.is_lead)?.id ?? null;
      }
    }

    // Air, hotel before and transfers: what the confirmation form sent back, else what the quote printed.
    const travel: Row[] = readTravel().map((t) => ({ ...t, group_id: group.id }));
    if (travel.length) {
      const { error: tre } = await db().from("group_travel").insert(travel);
      if (tre) throw new Error(`group_travel: ${tre.message}`);
    }

    // Payment schedule from the dates we now have.
    // A confirmation's PAYMENTS APPLIED lines are marked on it: a payment for a scheduled amount pays that line, any other is its own paid line.
    const printed = paymentRowsFromConfirmation(extracted, missingSchedule({ group, cabins: cabinRows, payments: [] }), { group_id: group.id, cabin_id: cabinRows[0]?.id ?? null });
    // an individual booking's final payment is what is left after what is already paid: the client's reminder asks for that amount
    const schedule = individual && cabinRows.length === 1 ? mergePayments([], printed, bookingTotal(group, cabinRows)).insert : printed;
    if (schedule.length) {
      const { error: pe } = await db().from("group_payments").insert(schedule);
      if (pe) throw new Error(`group_payments: ${pe.message}`);
    }

    // File the PDF on the group.
    const { error: de } = await db().from("group_documents").insert({
      group_id: group.id,
      kind: intake.booking_kind === "group" ? "group-contract" : "confirmation",
      title: intake.filename,
      status: "filed",
      owner: "mark",
      completed_at: new Date().toISOString(),
      storage_path: intake.storage_path,
      notes: "Read by Enter a booking",
    });
    if (de) throw new Error(`group_documents: ${de.message}`);

    // The client is a lead pointed at this booking, on its step (lib/lead-store.ts), and the lead traveler points back at the lead.
    let leadOut: string | null = null;
    if (individual && stage) {
      const first = extracted.travelers[0];
      leadOut = await leadFromBooking({
        leadId, bookingId: group.id, status: LEAD_STATUS_OF[stage],
        firstName: str(client["first_name"]) ?? first?.first_name ?? "", lastName: str(client["last_name"]) ?? first?.last_name ?? null,
        email: clientEmail, phone: clientPhone, lang: intake.lang === "es" ? "es" : "en", travelers: Math.max(1, extracted.travelers.length),
        sailDate: group.sail_date ?? null, returnDate: group.return_date ?? null, ship: group.ship_name ?? null, line: group.cruise_line ?? null,
      });
      if (leadOut && leadTravelerId) await db().from("group_travelers").update({ prospect_id: leadOut }).eq("id", leadTravelerId);
      // the booking's own reply: its quote page, Allianz and quote email are the group's (lib/booking-store.ts)
      const saved = await readBooking(String(group.id));
      if (saved) await ensureReply(saved, id);
    }

    await setStatus(id, { status: "accepted", group_id: group.id });
    return res.status(201).json({ success: true, group: publicGroupRow(group), cabins: cabinRows.length, payments: schedule.length, travel: travel.length, lead_id: leadOut });
  } catch (err) {
    return fail(req, res, err, "booking intake accept failed");
  }
});

export default router;
