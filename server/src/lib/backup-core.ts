// lib/backup-core.ts — the rules of the nightly backup, with no I/O (Mark 2026-12-29: "Yes, build it").
//
// Why it exists: on 2026-12-29 an unpaid Supabase invoice paused both databases for 9.5 hours and no
// copy of the data existed anywhere but inside Supabase. lib/backup.ts does the copying; everything
// that decides something (when a copy is due, what to fetch, what may be removed, what Mark is told)
// is here so the unit suite can prove it.

export const SLOT_HOUR = 2;
export const SLOT_MINUTE = 30;
export const STALE_HOURS = 26;
export const MIN_FREE_GB = 15;
export const RETRY_AFTER_MS = 60 * 60_000;
export const MAX_ATTEMPTS_PER_SLOT = 3;

export interface StoredObject {
  bucket: string;
  name: string;
  size: number;
  etag: string | null;
  updated: string | null;
}

export interface ManifestEntry extends StoredObject {
  sha256: string;
}

/** "2026-12-30T07:30:05.000Z" → "20261230T073005Z" — sorts as text in time order. */
export function backupId(at: Date): string {
  return at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function backupTime(id: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(id);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : NaN;
}

/**
 * The day whose copy is wanted at `at`: the local date of the last 2:30 AM that has passed. A new
 * value means a new copy is due, which also catches up a box that was down at 2:30.
 */
export function slotKey(at: Date, timeZone: string): string {
  const shifted = new Date(at.getTime() - (SLOT_HOUR * 60 + SLOT_MINUTE) * 60_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(shifted);
}

export interface RunState {
  lastOkSlot?: string | null;
  attemptSlot?: string | null;
  attempts?: number;
  lastAttemptAt?: string | null;
}

/** Is a run due now? A failed night is retried hourly, three times in all, then left until the next night. */
export function runDue(state: RunState, at: Date, timeZone: string): boolean {
  const slot = slotKey(at, timeZone);
  if (state.lastOkSlot === slot) return false;
  if (state.attemptSlot !== slot) return true;
  if ((state.attempts ?? 0) >= MAX_ATTEMPTS_PER_SLOT) return false;
  const last = Date.parse(state.lastAttemptAt ?? "");
  return !Number.isFinite(last) || at.getTime() - last >= RETRY_AFTER_MS;
}

/** A storage object name that can safely be a path under the backup folder. */
export function safeObjectPath(bucket: string, name: string): boolean {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bucket) || bucket.includes("..")) return false;
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  return name.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

export const objectKey = (o: { bucket: string; name: string }) => `${o.bucket}/${o.name}`;

export interface FilePlan {
  fetch: StoredObject[];
  keep: ManifestEntry[];
  /** In the copy, no longer in storage. They are moved aside, never deleted outright. */
  gone: ManifestEntry[];
  /** More than half of a sizeable copy vanished at once: keep it all and tell Mark. */
  suspicious: boolean;
}

export function planFiles(remote: StoredObject[], local: ManifestEntry[], onDisk: (e: ManifestEntry) => boolean): FilePlan {
  const have = new Map(local.map((e) => [objectKey(e), e]));
  const fetch: StoredObject[] = [];
  const keep: ManifestEntry[] = [];
  for (const r of remote) {
    const cur = have.get(objectKey(r));
    if (cur && cur.size === r.size && cur.etag === r.etag && cur.updated === r.updated && onDisk(cur)) keep.push(cur);
    else fetch.push(r);
  }
  const wanted = new Set(remote.map(objectKey));
  const gone = local.filter((e) => !wanted.has(objectKey(e)));
  const suspicious = local.length >= 20 && gone.length > local.length / 2;
  return { fetch, keep, gone, suspicious };
}

/** Supabase's eTag is the file's MD5 for a single-part upload ("\"<32 hex>\""); anything else is not comparable. */
export function md5FromEtag(etag: string | null): string | null {
  const m = /^"?([0-9a-f]{32})"?$/i.exec(etag ?? "");
  return m ? m[1]!.toLowerCase() : null;
}

/** Of these database copies, the ones to remove: everything but the newest of each of the last `days` days. */
export function copiesToRemove(ids: string[], days: number): string[] {
  const sorted = ids.filter((id) => Number.isFinite(backupTime(id))).sort().reverse();
  const kept = new Set<string>();
  const seenDays = new Set<string>();
  for (const id of sorted) {
    const day = id.slice(0, 8);
    if (seenDays.has(day) || seenDays.size >= days) continue;
    seenDays.add(day);
    kept.add(id);
  }
  return sorted.filter((id) => !kept.has(id)).sort();
}

/** Dated folders of moved-aside files ("2026-12-30") older than `days`. */
export function asideToRemove(folders: string[], now: Date, days: number): string[] {
  const limit = now.getTime() - days * 86_400_000;
  return folders.filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f) && Date.parse(`${f}T00:00:00Z`) < limit).sort();
}

/** The receipt the home box leaves after it has collected a copy. */
export interface SecondCopy {
  id: string;
  at: string;
  freeGb: number | null;
  drive: "ok" | "failing" | "unknown";
}

export interface HealthInput {
  firstOkAt: string | null;
  lastOkId: string | null;
  lastError: string | null;
  freeGb: number | null;
  secondCopyExpected: boolean;
  secondCopy: SecondCopy | null;
  suspiciousFiles: boolean;
  /** When this box first tried — a box that has never succeeded is a fault only after a day. */
  firstTriedAt: string | null;
  /** A sealing key is set up, yet the newest copy holds no sealed settings. */
  settingsMissing?: boolean;
  settingsError?: string | null;
}

export interface Problem { code: string; text: string }

const hoursSince = (ms: number, now: number) => (now - ms) / 3_600_000;

/** Everything wrong with the backup right now, in words Mark can read. An empty list means healthy. */
export function assessHealth(i: HealthInput, now: number): Problem[] {
  const out: Problem[] = [];
  const last = i.lastOkId ? backupTime(i.lastOkId) : NaN;
  if (Number.isFinite(last)) {
    const age = hoursSince(last, now);
    if (age > STALE_HOURS) out.push({ code: "server-stale", text: `The newest backup on the server is ${Math.round(age)} hours old.${i.lastError ? ` Last error: ${i.lastError}` : ""}` });
  } else if (i.firstTriedAt && hoursSince(Date.parse(i.firstTriedAt), now) > 1) {
    out.push({ code: "server-none", text: `No backup has ever finished on the server.${i.lastError ? ` Last error: ${i.lastError}` : ""}` });
  }
  if (i.secondCopyExpected) {
    const held = i.secondCopy ? backupTime(i.secondCopy.id) : NaN;
    // until the first copy is a day old, the home box has not had its chance to collect it
    const due = i.firstOkAt ? hoursSince(Date.parse(i.firstOkAt), now) > STALE_HOURS : false;
    if (Number.isFinite(held)) {
      const age = hoursSince(held, now);
      if (age > STALE_HOURS) out.push({ code: "home-stale", text: `The copy on the AI box at home is ${Math.round(age)} hours old. Is the laptop on and online?` });
    } else if (due) {
      out.push({ code: "home-none", text: "The AI box at home has never collected a copy." });
    }
    if (i.secondCopy?.freeGb != null && i.secondCopy.freeGb < MIN_FREE_GB) out.push({ code: "home-space", text: `The AI box has only ${Math.round(i.secondCopy.freeGb)} GB of disk free.` });
    if (i.secondCopy?.drive === "failing") out.push({ code: "home-drive", text: "The AI box reports that its disk drive is failing." });
  }
  if (i.freeGb != null && i.freeGb < MIN_FREE_GB) out.push({ code: "server-space", text: `The server has only ${Math.round(i.freeGb)} GB of disk free.` });
  if (i.settingsMissing) out.push({ code: "settings-missing", text: `The newest backup does not hold the server's settings and keys.${i.settingsError ? ` Reason: ${i.settingsError}` : ""}` });
  if (i.suspiciousFiles) out.push({ code: "files-vanished", text: "More than half of the stored files disappeared from Supabase at once. The backup kept its copies; please check Supabase." });
  return out;
}

/** Parse the database connection string into the variables Postgres tools read, so no password is ever on a command line. */
export function pgEnv(url: string): Record<string, string> {
  const u = new URL(url);
  if (!/^postgres(ql)?:$/.test(u.protocol) || !u.hostname || !u.username || !u.password) throw new Error("the database connection setting is not a complete postgres:// address");
  return {
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres",
    PGSSLMODE: u.searchParams.get("sslmode") || "require",
  };
}
