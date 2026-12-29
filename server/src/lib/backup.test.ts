// The nightly backup's real run (lib/backup.ts) against stand-ins for the Postgres tools and Supabase
// storage: what is written, what a second night changes, and what a bad download does. The incident:
// 2026-12-29, both databases paused with no copy anywhere outside Supabase.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, writeFile, chmod, readFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { backupDue, backupReport, runBackup, takeBackup } from "./backup";

const md5 = (s: string) => createHash("md5").update(s).digest("hex");

test("a night's copy holds the database, every file and its figures; the next night moves what changed aside", async () => {
  const work = await mkdtemp(path.join(tmpdir(), "saf-backup-test-"));
  const store = new Map<string, string>([["deck-plans/Carnival/deck 1.png", "one"], ["deck-plans/Carnival/deck 2.png", "two"], ["social-clips/a.mp4", "clip"]]);
  let lie = false;
  const server = createServer((req, res) => {
    const key = decodeURIComponent((req.url ?? "").replace("/storage/v1/object/", ""));
    const body = store.get(key);
    if (body === undefined || req.headers["apikey"] !== "test-key") { res.statusCode = 404; res.end(); return; }
    res.end(lie ? "x".repeat(body.length) : body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;

  const bin = path.join(work, "bin");
  const objectsFile = path.join(work, "objects.json");
  const listing = () => writeFile(objectsFile, JSON.stringify([...store].map(([k, v]) => ({ bucket: k.split("/")[0], name: k.split("/").slice(1).join("/"), size: v.length, etag: `"${md5(v)}"`, updated: md5(v) }))) + "\n");
  const stub = async (name: string, script: string) => { await writeFile(path.join(bin, name), `#!/bin/sh\n${script}\n`); await chmod(path.join(bin, name), 0o755); };
  await (await import("node:fs/promises")).mkdir(bin);
  // psql answers one line per question, as the real one does with -A -t -q
  await stub("psql", `while IFS= read -r line; do case "$line" in
    *pg_export_snapshot*) echo 0000-1 ;;
    *pg_tables*) echo '{"cabins": 5, "platform_state": 2}' ;;
    *storage.objects*) cat ${objectsFile} ;;
  esac; done`);
  await stub("pg_dump", `for a in "$@"; do case "$a" in --file=*) echo "dump of $PGDATABASE" > "\${a#--file=}" ;; esac; done`);
  await stub("pg_restore", "exit 0");

  const saved = { ...process.env };
  Object.assign(process.env, {
    BACKUP_DIR: path.join(work, "copy"), BACKUP_PG_BIN: bin, BACKUP_DATABASE_URL: "postgresql://u:p@db.invalid:5432/postgres",
    SUPABASE_URL: `http://127.0.0.1:${port}`, SUPABASE_SERVICE_KEY: "test-key", DISABLE_NOTIFY_EMAIL: "1", TIMEZONE: "America/New_York",
  });
  delete process.env["BACKUP_SECOND_COPY"];
  const dir = process.env["BACKUP_DIR"]!;
  try {
    await listing();
    assert.equal(await backupDue(), true);
    const first = await runBackup();
    assert.deepEqual(first.counts, { cabins: 5, platform_state: 2 });
    assert.equal(first.files.count, 3);
    assert.equal(await readFile(path.join(dir, "files/deck-plans/Carnival/deck 1.png"), "utf8"), "one");
    assert.ok(existsSync(path.join(dir, "db", `${first.id}.dump`)));
    assert.equal((await stat(dir)).mode & 0o077, 0, "the backup folder is the administrator's only");
    assert.equal(await backupDue(), false);
    const report = await backupReport();
    assert.deepEqual(report.problems, []);
    assert.equal(report.last?.rows, 7);
    assert.equal(report.secondCopy.expected, false);

    store.set("social-clips/a.mp4", "clip-v2");
    store.delete("deck-plans/Carnival/deck 2.png");
    await listing();
    const second = await takeBackup(new Date(Date.now() + 1000));
    const today = new Date(Date.now() + 1000).toISOString().slice(0, 10);
    assert.equal(second.files.count, 2);
    assert.equal(await readFile(path.join(dir, "files/social-clips/a.mp4"), "utf8"), "clip-v2");
    assert.equal(await readFile(path.join(dir, "aside", today, "social-clips/a.mp4"), "utf8"), "clip");
    assert.equal(await readFile(path.join(dir, "aside", today, "deck-plans/Carnival/deck 2.png"), "utf8"), "two");

    store.set("social-clips/b.mp4", "honest");
    await listing();
    lie = true;   // Supabase hands back other bytes: the checksum catches it and the night is not called good
    await assert.rejects(takeBackup(new Date(Date.now() + 2000)), /could not be copied \(social-clips: checksum does not match/);
    assert.equal(existsSync(path.join(dir, "files/social-clips/b.mp4")), false);
    assert.deepEqual((await readdir(path.join(dir, "db"))).filter((n) => n.endsWith(".partial")), []);
  } finally {
    server.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await rm(work, { recursive: true, force: true });
  }
});
