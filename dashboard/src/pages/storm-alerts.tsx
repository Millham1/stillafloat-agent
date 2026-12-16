import React, { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { CloudLightning, Ship, Send, Trash2, ChevronDown, RefreshCw, Plus } from "lucide-react";
import { authHeaders } from "@/lib/auth-token";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";

type Sailing = { ship_name: string; cruise_line: string; depart_port: string | null; start_date: string; end_date: string };
type CruiseInfo = { line: string; note: string; url?: string };
type Diversion = {
  id: string; ship_name: string; cruise_line: string | null; kind: string;
  from_slug: string | null; to_slug: string; from_name: string; to_name: string;
  raw: string | null; reason: string | null; detected_at: string; storm_names: string[]; intel: CruiseInfo[];
};
// Worked out on the server (lib/storm-card.ts), the same lines the "Waiting on you" item carries.
type CardFacts = { issued_at: string | null; position: string | null; place: string | null; movement: string | null; held: boolean };
type Alert = {
  id: string;
  last_updated: string | null;
  facts?: CardFacts;
  name: string;
  classification: string | null;
  status: string;
  is_threat: boolean;
  grounds_label: string;
  formation_chance: number | null;
  headline: string | null;
  body_md: string | null;
  headline_es: string | null;
  body_md_es: string | null;
  detail_md: string | null;
  cruise_line_info: CruiseInfo[];
  sailings: Sailing[];
  diversions: Diversion[];
  sent_count: number;
  sent_at: string | null;
  ended_at: string | null;
  all_clear_headline: string | null;
  all_clear_body_md: string | null;
  all_clear_sent_at: string | null;
  all_clear_sent_count: number | null;
  all_clear_skipped_at: string | null;
};
type AlertsResponse = { alerts: Alert[] };

const STATUS_COLORS: Record<string, string> = {
  draft:    "bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-900/30 dark:text-amber-300",
  approved: "bg-blue-100 text-blue-800 border-blue-200 dark:bg-blue-900/30 dark:text-blue-300",
  sending:  "bg-sky-100 text-sky-800 border-sky-200 dark:bg-sky-900/30 dark:text-sky-300",
  sent:     "bg-teal-100 text-teal-800 border-teal-200 dark:bg-teal-900/30 dark:text-teal-300",
  ended:    "bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-300",
};

const KIND_LABEL: Record<string, string> = {
  reroute: "re-routed mid-leg",
  new_port: "heading to a port it doesn’t normally call at",
  order_change: "changed its port order",
};

/** "Tue, Dec 15, 5:30 PM ET": Eastern, wherever the page is opened. */
function easternTime(at: string | null | undefined): string | null {
  const t = Date.parse(at ?? "");
  if (!Number.isFinite(t)) return null;
  return `${new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;
}

/** Is it current, where is it, and who is in its way: the first thing on every card. */
function WhenAndWhere({ alert }: { alert: Alert }) {
  const f = alert.facts;
  const issued = easternTime(f?.issued_at);
  const updated = easternTime(alert.last_updated);
  const ended = alert.status === "ended" ? easternTime(alert.ended_at) : null;
  const ships = alert.sailings.length;
  const where = [f?.place, f?.position ? (f.place ? `(${f.position})` : f.position) : null].filter(Boolean).join(" ");
  return (
    <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm space-y-1" data-testid="storm-when-where">
      <p>
        {issued && <><b>Forecast issued</b> {issued} · </>}
        {ended ? <><b>Ended</b> {ended}</> : <><b>Updated</b> {updated ?? "not yet"}</>}
      </p>
      {where && <p><b>Location</b> {where}{f?.movement ? ` · ${f.movement}` : ""}</p>}
      <p><b>{ships} {ships === 1 ? "ship" : "ships"}</b> {ended ? "were in its path" : "in its path"}{!ended && f?.held && ships === 0 ? ". You were not alerted; you will be if one enters it." : ""}</p>
    </div>
  );
}

function formatCruiseInfo(arr: CruiseInfo[]): string {
  return (arr ?? []).map((a) => [a.line, a.note, a.url].filter(Boolean).join(" :: ")).join("\n");
}
function parseCruiseInfo(text: string): CruiseInfo[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    const p = l.split("::").map((x) => x.trim());
    return { line: p[0] ?? "", note: p[1] ?? "", url: p[2] ?? "" };
  });
}

export default function StormAlerts() {
  const { toast } = useToast();
  const [scanning, setScanning] = useState(false);
  const [declaring, setDeclaring] = useState(false);
  const { data, isLoading, refetch } = useQuery<AlertsResponse>({
    queryKey: ["storm-alerts"],
    queryFn: () => fetch("/api/storm-alerts", { headers: { ...authHeaders() } }).then((r) => r.json()),
    staleTime: 30_000,
  });

  const alerts = data?.alerts ?? [];

  async function runScan(test: boolean) {
    setScanning(true);
    try {
      const r = await fetch(`/api/storm-scan${test ? "?test=1" : ""}`, {
        method: "POST", headers: { ...authHeaders() },
      }).then((x) => x.json());
      toast({ title: "Scan complete", description: `${r.drafted ?? 0} new · ${r.updated ?? 0} updated · ${r.scanned ?? 0} scanned` });
      await refetch();
    } catch {
      toast({ variant: "destructive", title: "Scan failed" });
    } finally {
      setScanning(false);
    }
  }

  return (
    <div className="p-4 sm:p-6 max-w-4xl mx-auto">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <CloudLightning className="h-6 w-6 text-sky-600" />
          <h1 className="text-xl font-semibold">Storm Alerts</h1>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => runScan(false)} disabled={scanning}>
            <RefreshCw className={`h-4 w-4 mr-1 ${scanning ? "animate-spin" : ""}`} /> Scan NHC
          </Button>
          <Button variant="secondary" size="sm" onClick={() => runScan(true)} disabled={scanning}>
            Test alert
          </Button>
          <Button variant="outline" size="sm" onClick={() => setDeclaring(true)}>
            <Plus className="h-4 w-4 mr-1" /> Declare a storm
          </Button>
        </div>
      </div>

      <DeclareStormDialog
        open={declaring}
        onOpenChange={setDeclaring}
        onDeclared={async () => { await refetch(); await runScan(false); }}
      />

      {isLoading && <p className="text-muted-foreground">Loading…</p>}
      {!isLoading && alerts.length === 0 && (
        <Card><CardContent className="py-10 text-center text-muted-foreground">
          No active storm alerts. The scanner runs hourly; use “Test alert” to preview the flow.
        </CardContent></Card>
      )}

      <div className="space-y-4">
        {alerts.map((a) => (
          <AlertCard key={a.id} alert={a} onChanged={refetch} />
        ))}
      </div>
    </div>
  );
}

function AlertCard({ alert, onChanged }: { alert: Alert; onChanged: () => void }) {
  const { toast } = useToast();
  const [headline, setHeadline] = useState(alert.headline ?? "");
  const [body, setBody] = useState(alert.body_md ?? "");
  const [cruiseInfo, setCruiseInfo] = useState(formatCruiseInfo(alert.cruise_line_info));
  const [acHeadline, setAcHeadline] = useState(alert.all_clear_headline ?? "");
  const [acBody, setAcBody] = useState(alert.all_clear_body_md ?? "");
  const [showShips, setShowShips] = useState(false);
  const [busy, setBusy] = useState(false);
  const ended = alert.status === "ended";
  const allClearPending = ended && !!alert.all_clear_headline && !alert.all_clear_sent_at && !alert.all_clear_skipped_at;
  const dirty = headline !== (alert.headline ?? "")
    || body !== (alert.body_md ?? "")
    || cruiseInfo !== formatCruiseInfo(alert.cruise_line_info)
    || acHeadline !== (alert.all_clear_headline ?? "")
    || acBody !== (alert.all_clear_body_md ?? "");

  async function call(path: string, method: string, payload?: unknown) {
    setBusy(true);
    try {
      return await fetch(`/api/storm-alerts/${alert.id}${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...authHeaders() },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      }).then((x) => x.json());
    } finally {
      setBusy(false);
    }
  }

  const editPayload = () => ({
    headline, body_md: body, cruise_line_info: parseCruiseInfo(cruiseInfo),
    all_clear_headline: acHeadline, all_clear_body_md: acBody,
  });

  async function save() {
    await call("", "PATCH", editPayload());
    toast({ title: "Saved" });
    onChanged();
  }
  async function diversion(id: string, verb: "publish" | "ignore") {
    setBusy(true);
    try {
      const r = await fetch(`/api/storm-diversions/${id}/${verb}`, { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders() } }).then((x) => x.json());
      if (r?.success) toast({ title: verb === "publish" ? `Published to ${r.alerts ?? 0} alert(s)${r.watchersEmailed ? `, ${r.watchersEmailed} watcher(s) emailed` : ""}` : "Ignored" });
      else toast({ title: "Failed", description: String(r?.error ?? "") });
    } finally {
      setBusy(false);
    }
    onChanged();
  }

  async function approve() {
    if (dirty) await call("", "PATCH", editPayload());
    const r = await call("/approve", "POST");
    // The server answers at once and sends in the background (one email every 45 s),
    // so the toast says what is happening, not a count that does not exist yet.
    if (r?.sending) toast({ title: "Approved — going out now", description: `Emailing ${r.total ?? 0} subscriber(s), one every 45 seconds. No need to click again.` });
    else if (r?.alreadySent) toast({ title: "Already sent", description: `This alert already went to ${r.sent ?? 0} subscriber(s).` });
    else toast({ title: r?.success ? "Approved" : "Not sent", description: String(r?.error ?? "") });
    onChanged();
  }
  async function dismiss() {
    await call("/dismiss", "POST");
    toast({ title: "Dismissed" });
    onChanged();
  }
  async function sendAllClear() {
    if (dirty) await call("", "PATCH", editPayload());
    const r = await call("/all-clear", "POST");
    if (r?.sending) toast({ title: "All-clear going out now", description: `Emailing ${r.total ?? 0} subscriber(s), one every 45 seconds.` });
    else toast({ title: r?.success ? "All-clear" : "Not sent", description: String(r?.error ?? "") });
    onChanged();
  }
  async function skipAllClear() {
    await call("/all-clear-skip", "POST");
    toast({ title: "All-clear skipped" });
    onChanged();
  }

  return (
    <Card>
      <CardContent className="py-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge className={STATUS_COLORS[alert.status] ?? ""}>{alert.status}</Badge>
          <span className="font-semibold">{alert.name}</span>
          {alert.classification && <Badge variant="outline">{alert.classification}</Badge>}
          {alert.formation_chance != null && (
            <Badge variant="outline">{alert.formation_chance}% formation</Badge>
          )}
          {alert.grounds_label && <span className="text-sm text-muted-foreground">{alert.grounds_label}</span>}
        </div>

        <WhenAndWhere alert={alert} />

        <Input value={headline} onChange={(e) => setHeadline(e.target.value)} placeholder="Headline" />
        <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={6} placeholder="What this means for you…" />
        {/* Mark edits English only; the Spanish twin is translated on save and sent to Spanish subscribers (2026-10-08). */}
        <p className="text-xs text-muted-foreground">
          {alert.headline_es && alert.body_md_es
            ? <>Español: <span className="text-foreground">{alert.headline_es}</span>{dirty ? " — se vuelve a traducir al guardar" : ""}</>
            : "Español: sin traducción todavía — se traduce al guardar; hasta entonces los suscriptores en español reciben el inglés"}
        </p>

        <div>
          <label className="text-xs font-medium text-muted-foreground">
            Cruise-line advisories — one per line: <code>Line :: note :: url</code>
          </label>
          <Textarea
            value={cruiseInfo}
            onChange={(e) => setCruiseInfo(e.target.value)}
            rows={3}
            placeholder="Royal Caribbean :: Symphony skipping St. Thomas :: https://…"
          />
        </div>

        <div>
          <button
            type="button"
            onClick={() => setShowShips((s) => !s)}
            className="inline-flex items-center gap-1 text-sm font-medium text-sky-700 dark:text-sky-300"
          >
            <Ship className="h-4 w-4" />
            Impacted sailings ({alert.sailings.length})
            <ChevronDown className={`h-4 w-4 transition-transform ${showShips ? "rotate-180" : ""}`} />
          </button>
          {showShips && (
            alert.sailings.length > 0 ? (
              <ul className="mt-2 border rounded-md divide-y">
                {alert.sailings.map((s, i) => (
                  <li key={`${s.ship_name}-${i}`} className="px-3 py-2 text-sm flex justify-between gap-3">
                    <span>{s.ship_name} <span className="text-muted-foreground">· {s.cruise_line}</span></span>
                    <span className="text-muted-foreground">{s.depart_port ? `${s.depart_port} · ` : ""}{s.start_date}–{s.end_date}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-sm text-muted-foreground">No tracked sailings match this system’s area + dates.</p>
            )
          )}
        </div>

        {(alert.diversions ?? []).length > 0 && (
          <div className="border border-amber-300 dark:border-amber-800 rounded-md p-3 space-y-2 bg-amber-50/50 dark:bg-amber-900/10">
            <p className="text-sm font-semibold text-amber-800 dark:text-amber-300">⚓ Course changes waiting on you</p>
            {alert.diversions.map((d) => (
              <div key={d.id} className="text-sm space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <b>{d.ship_name}</b> {KIND_LABEL[d.kind] ?? d.kind}: {d.from_name} → {d.to_name}
                    {d.raw ? <span className="text-muted-foreground"> · AIS “{d.raw}”</span> : null}
                    {d.storm_names.length > 1 ? <span className="text-muted-foreground"> · also in {d.storm_names.filter((n) => n !== alert.name).join(", ")}</span> : null}
                  </span>
                  <span className="flex gap-1">
                    <Button size="sm" onClick={() => diversion(d.id, "publish")} disabled={busy}>Publish</Button>
                    <Button variant="ghost" size="sm" onClick={() => diversion(d.id, "ignore")} disabled={busy}>Ignore</Button>
                  </span>
                </div>
                {d.reason ? <p className="text-xs text-muted-foreground">{d.reason}</p> : null}
                {d.intel?.length ? (
                  <ul className="text-xs text-muted-foreground list-disc pl-4">
                    {d.intel.slice(0, 3).map((it, i) => <li key={i}>{it.line}: {it.url ? <a className="underline" href={it.url} target="_blank" rel="noopener noreferrer">{it.note}</a> : it.note}</li>)}
                  </ul>
                ) : <p className="text-xs text-muted-foreground">No operator advisory or news item names this ship yet.</p>}
              </div>
            ))}
          </div>
        )}

        {allClearPending && (
          <div className="border border-emerald-300 dark:border-emerald-800 rounded-md p-3 space-y-2 bg-emerald-50/50 dark:bg-emerald-900/10">
            <p className="text-sm font-semibold text-emerald-800 dark:text-emerald-300">
              🟢 Storm has dissipated — review the all-clear before it goes to subscribers
            </p>
            <Input value={acHeadline} onChange={(e) => setAcHeadline(e.target.value)} placeholder="All-clear headline" />
            <Textarea value={acBody} onChange={(e) => setAcBody(e.target.value)} rows={5} placeholder="All-clear body…" />
          </div>
        )}

        <div className="flex flex-wrap gap-2 pt-1">
          {dirty && (
            <Button variant="outline" size="sm" onClick={save} disabled={busy}>Save edits</Button>
          )}
          {!ended && alert.status !== "sent" && alert.status !== "sending" && (
            <Button size="sm" onClick={approve} disabled={busy}>
              <Send className="h-4 w-4 mr-1" /> Approve &amp; Send
            </Button>
          )}
          {!ended && (
            <Button variant="ghost" size="sm" onClick={dismiss} disabled={busy}>
              <Trash2 className="h-4 w-4 mr-1" /> Dismiss
            </Button>
          )}
          {allClearPending && (
            <>
              <Button size="sm" onClick={sendAllClear} disabled={busy}>
                <Send className="h-4 w-4 mr-1" /> Send all-clear
              </Button>
              <Button variant="ghost" size="sm" onClick={skipAllClear} disabled={busy}>Skip</Button>
            </>
          )}
          {alert.status === "sent" && (
            <span className="text-sm text-muted-foreground self-center">Sent to {alert.sent_count} subscriber(s)</span>
          )}
          {ended && alert.all_clear_sent_at && (
            <span className="text-sm text-muted-foreground self-center">All-clear sent to {alert.all_clear_sent_count ?? 0} subscriber(s)</span>
          )}
          {ended && alert.all_clear_skipped_at && (
            <span className="text-sm text-muted-foreground self-center">All-clear skipped</span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

// ── Declare a storm by hand (Mark, 2026-09-26) ───────────────────────────────
// For weather no feed carries (the Med, Asia, Australia) or anything a feed
// missed. Creates an ordinary draft alert: same card, same approval gate; ships
// pin on the scan that runs right after. It ends a day after its window closes
// or when dismissed.
type RegionsResponse = { regions: Record<string, string>; classifications: string[]; outOfSeason?: string[] };

const selectClass = "flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm";

function plusDays(n: number): string {
  return new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
}

function DeclareStormDialog({ open, onOpenChange, onDeclared }: { open: boolean; onOpenChange: (v: boolean) => void; onDeclared: () => Promise<void> }) {
  const { toast } = useToast();
  const { data: meta } = useQuery<RegionsResponse>({
    queryKey: ["storm-regions"],
    queryFn: () => fetch("/api/storm-alerts/regions", { headers: { ...authHeaders() } }).then((r) => r.json()),
    staleTime: 60 * 60_000,
    enabled: open,
  });
  const [name, setName] = useState("");
  const [classification, setClassification] = useState("Storm Warning");
  const [grounds, setGrounds] = useState<string[]>([]);
  const [start, setStart] = useState(plusDays(0));
  const [end, setEnd] = useState(plusDays(5));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  function toggleGround(key: string) {
    setGrounds((g) => (g.includes(key) ? g.filter((x) => x !== key) : [...g, key]));
  }

  async function submit() {
    setBusy(true);
    try {
      const r = await fetch("/api/storm-alerts/declare", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ name, classification, grounds, window_start: start, window_end: end, note }),
      }).then((x) => x.json());
      if (!r?.success) { toast({ variant: "destructive", title: "Not declared", description: String(r?.error ?? "") }); return; }
      toast({ title: `Declared ${name}`, description: "Draft created — pinning ships now. Review and approve it below." });
      onOpenChange(false);
      setName(""); setGrounds([]); setNote("");
      await onDeclared();
    } catch {
      toast({ variant: "destructive", title: "Declare failed" });
    } finally {
      setBusy(false);
    }
  }

  const regions = meta?.regions ?? {};
  const outOfSeason = new Set(meta?.outOfSeason ?? []);
  const classifications = meta?.classifications ?? ["Gale Warning", "Storm Warning", "Hurricane Force Wind Warning", "Tropical Storm", "Hurricane"];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Declare a storm</DialogTitle>
          <DialogDescription>
            For weather the feeds don’t carry — the Med, Asia, Australia — or anything they missed. Makes a normal draft alert:
            ships pin on the next scan, nothing emails until you approve it.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <label className="text-xs font-medium text-muted-foreground">Name</label>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nor'easter, Mistral, Cyclone Alfred…" />
          </div>
          <div>
            <label className="text-xs font-medium text-muted-foreground">Classification</label>
            <select className={selectClass} value={classification} onChange={(e) => setClassification(e.target.value)}>
              {classifications.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-muted-foreground">Cruising grounds</label>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 mt-1">
              {Object.entries(regions).map(([key, label]) => (
                <label key={key} className={`flex items-center gap-2 text-sm ${outOfSeason.has(key) ? "text-muted-foreground" : ""}`}>
                  <input type="checkbox" checked={grounds.includes(key)} disabled={outOfSeason.has(key)} onChange={() => toggleGround(key)} />
                  {label}{outOfSeason.has(key) ? " (out of season)" : ""}
                </label>
              ))}
              {!Object.keys(regions).length && <span className="text-xs text-muted-foreground">Loading regions…</span>}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-muted-foreground">From</label>
              <Input type="date" value={start} onChange={(e) => setStart(e.target.value)} />
            </div>
            <div>
              <label className="text-xs font-medium text-muted-foreground">Through</label>
              <Input type="date" value={end} onChange={(e) => setEnd(e.target.value)} />
            </div>
          </div>
          <div>
            <label className="text-xs font-medium text-muted-foreground">Note for the draft (optional)</label>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} placeholder="What you know: source, expected timing, ports likely affected…" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy || name.trim().length < 2 || !grounds.length}>Create draft alert</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
