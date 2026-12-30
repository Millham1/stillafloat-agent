// lib/backup.ts — the nightly copy of the database and of every stored file (Mark 2026-12-29).
//
// What it writes, under BACKUP_DIR (default /var/backups/saf, readable by the administrator only):
//   db/<id>.dump      a standard pg_dump (custom format) — restorable with pg_restore anywhere
//   db/<id>.json      what was in it: row counts taken from the SAME snapshot, size, checksum
//   files/<bucket>/…  the current copy of every stored file
//   files.json        what each file is, with its checksum
//   aside/<date>/…    files that were replaced or deleted in Supabase, held 14 days
//   settings/<id>.sealed  this server's settings and keys, sealed to a key only Mark holds (backup-seal.ts)
//   status.json       the last run; second-copy.json  what the home AI box last collected
// The AI box collects its own copy from here and keeps the long history (infra/backup/).
//
// It reads Supabase and writes only its own folder. Nothing in Supabase is changed, and the only
// things it ever removes are its own old copies.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readFile, writeFile, rename, readdir, rm, stat, statfs, chmod, lstat, readlink } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { readPublicKey, sealSettings, type SettingsFile } from "./backup-seal";
import { logger } from "./logger";
import { notifyMark } from "./notify";
import {
  MIN_FREE_GB, asideToRemove, assessHealth, backupId, backupTime, copiesToRemove, md5FromEtag, objectKey,
  pgEnv, planFiles, runDue, safeObjectPath, slotKey,
  type ManifestEntry, type Problem, type SecondCopy, type StoredObject,
} from "./backup-core";

const SCHEMAS = ["public", "auth", "storage", "supabase_migrations"];
const DUMP_TIMEOUT_MS = 45 * 60_000;
const ASIDE_DAYS = 14;

export interface BackupStatus {
  firstTriedAt: string | null;
  firstOkAt: string | null;
  lastOkAt: string | null;
  lastOkId: string | null;
  lastOkSlot: string | null;
  attemptSlot: string | null;
  attempts: number;
  lastAttemptAt: string | null;
  lastError: string | null;
  suspiciousFiles: boolean;
  alerted: Record<string, string>;
}

export interface CopySummary {
  id: string;
  takenAt: string;
  dumpBytes: number;
  sha256: string;
  counts: Record<string, number>;
  files: { count: number; bytes: number };
  /** The sealed settings beside this copy; null when this box has no sealing key. */
  settings?: { files: number; bytes: number; keyId: string } | null;
  /** Why the settings could not be sealed, when they could not. */
  settingsError?: string;
}

const EMPTY: BackupStatus = {
  firstTriedAt: null, firstOkAt: null, lastOkAt: null, lastOkId: null, lastOkSlot: null,
  attemptSlot: null, attempts: 0, lastAttemptAt: null, lastError: null, suspiciousFiles: false, alerted: {},
};

export const backupDir = () => process.env["BACKUP_DIR"] || "/var/backups/saf";
const timeZone = () => process.env["TIMEZONE"] || "America/New_York";
const pgBin = (tool: string) => path.join(process.env["BACKUP_PG_BIN"] || "/usr/lib/postgresql/17/bin", tool);
// the read-only login infra/backup/make-readonly-login.sh creates; no deploy provides DATABASE_URL any more
const databaseUrl = () => process.env["BACKUP_DATABASE_URL"] || process.env["DATABASE_URL"] || "";
export const secondCopyExpected = () => process.env["BACKUP_SECOND_COPY"] === "1";
// What a rebuilt server needs beside the database and the files: the shared keys, each service's own .env,
// the web server, network, firewall and scheduler settings, the server's own ssh keys and certificates.
// An entry is a file, a folder (taken whole) or a name with a * in it; one that is not on this box is skipped.
const DEFAULT_SETTINGS_FILES = [
  "/opt/stillafloat/shared.env", "/opt/stillafloat/yt_upload_token.json", "/opt/stillafloat/aibox-unlock.key",
  "/opt/stillafloat/*.py", "/opt/stillafloat/*.sh",
  "/root/saf-full/server/.env", "/root/stillafloat-newsagent/.env", "/opt/saf-ops-manager/.env", "/root/stillafloat-agent/.env",
  "/root/.pm2/dump.pm2", "/root/.ssh",
  "/etc/nginx/sites-available", "/etc/nginx/sites-enabled", "/etc/nginx/conf.d", "/etc/nginx/snippets",
  "/etc/wireguard", "/etc/letsencrypt", "/etc/fail2ban/jail.local", "/etc/fail2ban/jail.d", "/etc/ufw/user.rules", "/etc/ufw/user6.rules",
  "/etc/systemd/system/saf-*", "/etc/systemd/system/pm2-root.service",
];
const MAX_SETTINGS_FILE = 2_000_000;
const MAX_SETTINGS_TOTAL = 25_000_000;
const settingsFiles = () => (process.env["BACKUP_SETTINGS_FILES"] || DEFAULT_SETTINGS_FILES.join(":")).split(":").filter(Boolean);
/** The public key the settings are sealed to (one line of base64 in shared.env); empty when not set up. */
export const sealingKey = () => (process.env["BACKUP_SEAL_PUBLIC_KEY"] || "").trim();

async function readJsonFile<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(file, "utf8")) as T; } catch { return fallback; }
}
async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await writeFile(`${file}.partial`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${file}.partial`, file);
}
export const readStatus = async (): Promise<BackupStatus> => ({ ...EMPTY, ...(await readJsonFile<Partial<BackupStatus>>(path.join(backupDir(), "status.json"), {})) });
const saveStatus = (s: BackupStatus) => writeJsonFile(path.join(backupDir(), "status.json"), s);

async function freeGb(dir: string): Promise<number | null> {
  try { const s = await statfs(dir); return (s.bavail * s.bsize) / 1e9; } catch { return null; }
}

async function sha256Of(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    // nice: the copy must never slow the website on this two-processor box
    const child = spawn("nice", ["-n", "15", cmd, ...args], { env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => { err = (err + d).slice(-600); });
    const timer = setTimeout(() => child.kill("SIGKILL"), DUMP_TIMEOUT_MS);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} failed: ${err.trim() || `exit ${code}`}`)); });
  });
}

/**
 * Dump the database, and in the SAME snapshot count every public table and list every stored file,
 * so any night's copy can later be checked against its own figures.
 */
async function dumpDatabase(url: string, out: string): Promise<{ counts: Record<string, number>; objects: StoredObject[] }> {
  const env = { ...process.env, ...pgEnv(url), PGCONNECT_TIMEOUT: "20", PGAPPNAME: "saf-backup" };
  const psql = spawn(pgBin("psql"), ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let err = "";
  psql.stdin.on("error", () => {});   // if psql dies, its exit message is the error to report
  psql.stderr.on("data", (d) => { err = (err + d).slice(-600); });
  const lines = createInterface({ input: psql.stdout })[Symbol.asyncIterator]();
  const failed = new Promise<never>((_, reject) => {
    psql.on("error", reject);
    psql.on("close", (code) => reject(new Error(`psql failed: ${err.trim() || `exit ${code}`}`)));
  });
  failed.catch(() => {});
  const ask = async (sql: string): Promise<string> => {
    psql.stdin.write(`${sql};\n`);
    const next = await Promise.race([lines.next(), failed]);
    if (next.done) throw new Error(`psql failed: ${err.trim() || "no answer"}`);
    return next.value;
  };
  try {
    psql.stdin.write("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSET LOCAL statement_timeout = 0;\nSET LOCAL idle_in_transaction_session_timeout = 0;\n");
    const snapshot = await ask("SELECT pg_export_snapshot()");
    await run(pgBin("pg_dump"), ["--format=custom", `--snapshot=${snapshot}`, ...SCHEMAS.map((s) => `--schema=${s}`), `--file=${out}`], env);
    const counts = JSON.parse(await ask(
      "SELECT coalesce(json_object_agg(tablename, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint), '{}') FROM pg_tables WHERE schemaname = 'public'",
    )) as Record<string, number>;
    // json_agg puts line breaks between rows; the answer is read as one line
    const objects = JSON.parse(await ask(
      "SELECT replace(coalesce(json_agg(json_build_object('bucket', bucket_id, 'name', name, 'size', (metadata->>'size')::bigint, 'etag', metadata->>'eTag', 'updated', updated_at)), '[]')::text, E'\\n', '') FROM storage.objects WHERE metadata IS NOT NULL",
    )) as StoredObject[];
    psql.stdin.end("COMMIT;\n");
    return { counts, objects };
  } finally {
    psql.stdin.end();
    setTimeout(() => psql.kill(), 2_000).unref();
  }
}

async function download(o: StoredObject): Promise<Buffer> {
  const base = process.env["SUPABASE_URL"];
  const key = process.env["SUPABASE_SERVICE_KEY"] || process.env["SUPABASE_SERVICE_ROLE_KEY"];
  if (!base || !key) throw new Error("no Supabase address or service key on this box");
  const where = [o.bucket, ...o.name.split("/")].map(encodeURIComponent).join("/");
  const res = await fetch(`${base.replace(/\/$/, "")}/storage/v1/object/${where}`, { headers: { apikey: key, authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok) throw new Error(`Supabase answered ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length !== o.size) throw new Error(`got ${body.length} bytes, expected ${o.size}`);
  const md5 = md5FromEtag(o.etag);
  if (md5 && createHash("md5").update(body).digest("hex") !== md5) throw new Error("checksum does not match Supabase's");
  return body;
}

async function copyFiles(dir: string, objects: StoredObject[], today: string): Promise<{ manifest: ManifestEntry[]; suspicious: boolean }> {
  const root = path.join(dir, "files");
  const manifestFile = path.join(dir, "files.json");
  const at = (o: StoredObject) => path.join(root, o.bucket, o.name);
  const bad = objects.filter((o) => !safeObjectPath(o.bucket, o.name));
  if (bad.length) throw new Error(`${bad.length} stored file(s) have names that cannot be copied safely, first in bucket "${bad[0]!.bucket}"`);
  const previous = await readJsonFile<ManifestEntry[]>(manifestFile, []);
  const plan = planFiles(objects, previous, (e) => existsSync(at(e)));
  const aside = async (o: StoredObject) => {
    if (!existsSync(at(o))) return;
    const to = path.join(dir, "aside", today, o.bucket, o.name);
    await mkdir(path.dirname(to), { recursive: true });
    await rename(at(o), to);
  };
  if (!plan.suspicious) for (const o of plan.gone) await aside(o);

  const need = plan.fetch.reduce((n, o) => n + o.size, 0);
  const free = await freeGb(dir);
  if (free != null && free < need / 1e9 + 2) throw new Error(`not enough disk for the files: ${free.toFixed(1)} GB free, ${(need / 1e9).toFixed(1)} GB needed`);

  const done = new Map(plan.keep.map((e) => [objectKey(e), e]));
  const had = new Map(previous.map((e) => [objectKey(e), e]));
  const queue = [...plan.fetch];
  const failures: string[] = [];
  const worker = async () => {
    for (let o = queue.shift(); o; o = queue.shift()) {
      let lastErr = "";
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const body = await download(o);
          const sha256 = createHash("sha256").update(body).digest("hex");
          await mkdir(path.dirname(at(o)), { recursive: true });
          await writeFile(`${at(o)}.partial`, body, { mode: 0o600 });
          const old = had.get(objectKey(o));
          if (old && old.sha256 !== sha256) await aside(o);
          await rename(`${at(o)}.partial`, at(o));
          done.set(objectKey(o), { ...o, sha256 });
          lastErr = "";
          break;
        } catch (e) {
          lastErr = (e as Error).message;
          await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
        }
      }
      if (lastErr) {
        failures.push(`${o.bucket}: ${lastErr}`);
        const old = had.get(objectKey(o));
        if (old) done.set(objectKey(o), old);   // keep what we had
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  // a suspicious disappearance keeps every old entry, so nothing is forgotten
  const manifest = [...done.values(), ...(plan.suspicious ? plan.gone : [])];
  await writeJsonFile(manifestFile, manifest);
  if (failures.length) throw new Error(`${failures.length} file(s) could not be copied (${failures[0]})`);
  return { manifest, suspicious: plan.suspicious };
}

async function thin(dir: string, now: Date): Promise<void> {
  const db = path.join(dir, "db");
  const names = await readdir(db).catch(() => [] as string[]);
  const ids = names.filter((n) => n.endsWith(".dump")).map((n) => n.slice(0, -5));
  for (const id of copiesToRemove(ids, Number(process.env["BACKUP_KEEP_NIGHTLY"] || 14))) {
    await rm(path.join(db, `${id}.dump`), { force: true });
    await rm(path.join(db, `${id}.json`), { force: true });
    await rm(path.join(dir, "settings", `${id}.sealed`), { force: true });
  }
  for (const n of names.filter((n) => n.endsWith(".partial"))) await rm(path.join(db, n), { force: true });
  const aside = path.join(dir, "aside");
  for (const f of asideToRemove(await readdir(aside).catch(() => [] as string[]), now, ASIDE_DAYS)) await rm(path.join(aside, f), { recursive: true, force: true });
}

const escapeRe = (s: string) => s.replace(/[.+?^$(){}|[\]\\]/g, "\\$&");

/** Every settings file the entries name, each once, in a steady order. A link is kept as its target. */
export async function collectSettings(entries: string[]): Promise<SettingsFile[]> {
  const out = new Map<string, SettingsFile>();
  const add = async (p: string, depth: number): Promise<void> => {
    let st;
    try {
      st = await lstat(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(`the settings file ${p} could not be read`);
    }
    if (st.isSymbolicLink()) { out.set(p, { path: p, mode: 0, body: Buffer.alloc(0), link: await readlink(p) }); return; }
    if (st.isDirectory()) {
      if (depth >= 8) return;
      for (const n of (await readdir(p)).sort()) await add(path.join(p, n), depth + 1);
      return;
    }
    if (!st.isFile()) return;
    if (st.size > MAX_SETTINGS_FILE) throw new Error(`the settings file ${p} is far larger than a settings file should be (${st.size} bytes)`);
    out.set(p, { path: p, mode: st.mode & 0o777, body: await readFile(p) });
  };
  for (const e of entries) {
    const name = path.basename(e);
    if (!name.includes("*")) { await add(e, 0); continue; }
    const match = new RegExp("^" + name.split("*").map(escapeRe).join(".*") + "$");
    for (const n of (await readdir(path.dirname(e)).catch(() => [] as string[])).sort()) if (match.test(n)) await add(path.join(path.dirname(e), n), 1);
  }
  const files = [...out.values()];
  const total = files.reduce((n, f) => n + f.body.length, 0);
  if (total > MAX_SETTINGS_TOTAL) throw new Error(`the settings come to ${total} bytes, far more than settings should`);
  return files;
}

/** Seal this box's settings beside copy `id`. Null when no sealing key is set up; throws when one is and nothing could be sealed. */
export async function sealSettingsFor(dir: string, id: string, now: Date): Promise<NonNullable<CopySummary["settings"]> | null> {
  const line = sealingKey();
  if (!line) return null;
  const key = readPublicKey(line);
  const all = await collectSettings(settingsFiles());
  const files = all.filter((f) => f.link === undefined);
  if (!files.length) throw new Error("none of the server's settings files could be read");
  const sealed = sealSettings(all, now.toISOString(), hostname(), key);
  await mkdir(path.join(dir, "settings"), { recursive: true, mode: 0o700 });
  await writeJsonFile(path.join(dir, "settings", `${id}.sealed`), sealed);
  return { files: files.length, bytes: files.reduce((n, f) => n + f.body.length, 0), keyId: sealed.keyId };
}

/** The same, for the nightly run: a settings problem is recorded and told, and never costs the database copy. */
async function sealOrExplain(dir: string, id: string, now: Date): Promise<Pick<CopySummary, "settings" | "settingsError">> {
  try {
    return { settings: await sealSettingsFor(dir, id, now) };
  } catch (err) {
    const reason = String((err as Error).message ?? err).slice(0, 200);
    logger.error({ reason }, "backup: the server's settings could not be sealed");
    return { settings: null, settingsError: reason };
  }
}

/** One full copy. Throws with a plain reason when anything is missing from it. */
export async function takeBackup(now = new Date()): Promise<CopySummary> {
  const dir = backupDir();
  const url = databaseUrl();
  if (!url) throw new Error("the database connection for the backup is not set up on this box");
  if (!existsSync(pgBin("pg_dump"))) throw new Error("the Postgres 17 copy tools are not installed on this box");
  await mkdir(path.join(dir, "db"), { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const free = await freeGb(dir);
  if (free != null && free < 3) throw new Error(`not enough disk: ${free.toFixed(1)} GB free`);
  const id = backupId(now);
  const dump = path.join(dir, "db", `${id}.dump`);
  const { counts, objects } = await dumpDatabase(url, `${dump}.partial`);
  await run(pgBin("pg_restore"), ["--list", `${dump}.partial`], process.env);   // the archive opens and reads
  await chmod(`${dump}.partial`, 0o600);
  await rename(`${dump}.partial`, dump);
  const { manifest, suspicious } = await copyFiles(dir, objects, now.toISOString().slice(0, 10));
  const sealed = await sealOrExplain(dir, id, now);
  const summary: CopySummary = {
    id, takenAt: now.toISOString(), dumpBytes: (await stat(dump)).size, sha256: await sha256Of(dump), counts,
    files: { count: manifest.length, bytes: manifest.reduce((n, e) => n + e.size, 0) },
    ...sealed,
  };
  await writeJsonFile(path.join(dir, "db", `${id}.json`), summary);
  const status = await readStatus();
  status.suspiciousFiles = suspicious;
  await saveStatus(status);
  await thin(dir, now);
  return summary;
}

export interface BackupReport {
  configured: boolean;
  lastError: string | null;
  firstOkAt: string | null;
  last: (CopySummary & { ageHours: number; tables: number; rows: number }) | null;
  secondCopy: { expected: boolean; id: string | null; ageHours: number | null; freeGb: number | null; drive: string | null };
  /** Is a sealing key set up on this box, so every copy should hold the sealed settings? */
  settingsExpected: boolean;
  freeGb: number | null;
  minFreeGb: number;
  problems: Problem[];
}

export async function backupReport(now = Date.now()): Promise<BackupReport> {
  const dir = backupDir();
  const status = await readStatus();
  const second = await readJsonFile<SecondCopy | null>(path.join(dir, "second-copy.json"), null);
  const last = status.lastOkId ? await readJsonFile<CopySummary | null>(path.join(dir, "db", `${status.lastOkId}.json`), null) : null;
  const free = await freeGb(existsSync(dir) ? dir : "/");
  const age = (id: string) => Math.round(((now - backupTime(id)) / 3_600_000) * 10) / 10;
  return {
    configured: Boolean(databaseUrl()),
    lastError: status.lastError,
    firstOkAt: status.firstOkAt,
    last: last ? { ...last, ageHours: age(last.id), tables: Object.keys(last.counts).length, rows: Object.values(last.counts).reduce((n, c) => n + c, 0) } : null,
    secondCopy: { expected: secondCopyExpected(), id: second?.id ?? null, ageHours: second ? age(second.id) : null, freeGb: second?.freeGb ?? null, drive: second?.drive ?? null },
    settingsExpected: Boolean(sealingKey()),
    freeGb: free == null ? null : Math.round(free * 10) / 10,
    minFreeGb: MIN_FREE_GB,
    problems: assessHealth({
      firstOkAt: status.firstOkAt, lastOkId: last ? status.lastOkId : null, lastError: status.lastError, freeGb: free,
      secondCopyExpected: secondCopyExpected(), secondCopy: second, suspiciousFiles: status.suspiciousFiles, firstTriedAt: status.firstTriedAt,
      settingsMissing: Boolean(sealingKey()) && Boolean(last) && !last?.settings, settingsError: last?.settingsError ?? null,
    }, now),
  };
}

/** Tell Mark about anything wrong, once a day per problem. Silence must never mean failure. */
export async function warnOfProblems(now = new Date()): Promise<number> {
  const report = await backupReport(now.getTime());
  const told = (await readStatus()).alerted;
  const day = now.toISOString().slice(0, 10);
  const fresh = report.problems.filter((p) => told[p.code] !== day);
  for (const p of report.problems.filter((p) => !fresh.includes(p))) logger.warn({ problem: p.code }, "backup: still not healthy (already told today)");
  if (fresh.length) await notifyMark({ kind: "fault", source: "backup", title: "Backup needs attention", body: fresh.map((p) => p.text).join(" ") });
  // read again before writing: a run may have recorded its result while the message was going out
  const status = await readStatus();
  const alerted: Record<string, string> = {};
  // a problem that has cleared is forgotten, so it is told again the next time it happens
  for (const p of report.problems) alerted[p.code] = day;
  status.alerted = alerted;
  await mkdir(backupDir(), { recursive: true, mode: 0o700 });
  await saveStatus(status);
  return report.problems.length;
}

let running = false;

/**
 * A copy taken before the sealing key was set up (or before this code) has no sealed settings. The settings
 * are this box's files as they are now, not part of the database snapshot, so they are sealed beside the
 * newest copy as soon as the key is there instead of waiting for the next night. Returns true when it sealed.
 */
export async function sealSettingsIfMissing(now = new Date()): Promise<boolean> {
  if (running || !sealingKey()) return false;
  const dir = backupDir();
  const id = (await readStatus()).lastOkId;
  if (!id) return false;
  const file = path.join(dir, "db", `${id}.json`);
  const summary = await readJsonFile<CopySummary | null>(file, null);
  if (!summary || summary.settings) return false;
  const { settings, settingsError } = await sealOrExplain(dir, id, now);
  if (!settings && settingsError === summary.settingsError) return false;   // the same trouble as before: nothing new to write
  delete summary.settingsError;
  Object.assign(summary, { settings }, settingsError ? { settingsError } : {});
  await writeJsonFile(file, summary);
  return Boolean(settings);
}

/** Is it time for a copy? (2:30 AM Eastern, caught up after a restart, retried hourly after a failure.) */
export async function backupDue(now = new Date()): Promise<boolean> {
  return !running && runDue(await readStatus(), now, timeZone());
}

/** The scheduled run: records the attempt, takes the copy, and records how it went. */
export async function runBackup(now = new Date()): Promise<CopySummary> {
  if (running) throw new Error("a backup is already running");
  running = true;
  const slot = slotKey(now, timeZone());
  try {
    await mkdir(backupDir(), { recursive: true, mode: 0o700 });
    let status = await readStatus();
    status.firstTriedAt ??= now.toISOString();
    status.attempts = status.attemptSlot === slot ? status.attempts + 1 : 1;
    status.attemptSlot = slot;
    status.lastAttemptAt = now.toISOString();
    await saveStatus(status);
    try {
      const summary = await takeBackup(now);
      status = await readStatus();
      Object.assign(status, { firstOkAt: status.firstOkAt ?? new Date().toISOString(), lastOkAt: new Date().toISOString(), lastOkId: summary.id, lastOkSlot: slot, lastError: null });
      await saveStatus(status);
      return summary;
    } catch (err) {
      status = await readStatus();
      status.lastError = String((err as Error).message ?? err).slice(0, 300);
      await saveStatus(status);
      // one buzz per night for a failed run, on the first attempt
      if (status.attempts === 1) await notifyMark({ kind: "fault", source: "backup", title: "Last night's backup failed", body: `${status.lastError}. It will try again in an hour, three times in all.` });
      throw err;
    }
  } finally {
    running = false;
  }
}
