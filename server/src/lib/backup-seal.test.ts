// The server's settings sealed for the backup (lib/backup-seal.ts, lib/backup.ts). The rule (Mark
// 2026-12-30): the keys a rebuilt server needs are in the copy, and nothing but the private key that
// only Mark holds can open them: not the server, not the home AI box, not a changed file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keyIdOf, newSealingPair, openSettings, readPrivateKey, readPublicKey, sealSettings, type Sealed } from "./backup-seal";
import { backupReport, collectSettings, sealSettingsFor, sealSettingsIfMissing } from "./backup";

const OPENER = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../infra/backup/open-settings.mjs");

test("sealed settings open with the private key and come back byte for byte", () => {
  const k = newSealingPair();
  assert.equal(k.publicLine.length, 60, "the public key is one short line");
  assert.equal(k.privateLine.length, 64, "the private key is one short line, to fit a password manager");
  const files = [
    { path: "/opt/stillafloat/shared.env", mode: 0o600, body: Buffer.from("SECRET_ONE=abc\nSECRET_TWO=\"d e f\"\n") },
    { path: "/x/.env", mode: 0o644, body: Buffer.from([0, 255, 10, 13]) },
    { path: "/etc/letsencrypt/live/a.pem", mode: 0, body: Buffer.alloc(0), link: "../archive/a1.pem" },
  ];
  const sealed = sealSettings(files, "2026-12-30T07:30:00.000Z", "box", readPublicKey(k.publicLine));
  assert.equal(sealed.keyId, k.keyId);
  assert.ok(!JSON.stringify(sealed).includes("SECRET_ONE"), "a sealed file must not show a setting's name");
  assert.ok(!JSON.stringify(sealed).includes(Buffer.from("SECRET_ONE=abc").toString("base64")), "nor its content in base64");
  assert.ok(!JSON.stringify(sealed).includes("shared.env"), "nor a file's name");
  const open = openSettings(sealed, readPrivateKey(k.privateLine));
  assert.equal(open.host, "box");
  assert.deepEqual(open.files.map((f) => [f.path, f.mode, f.body.toString("hex"), f.link]), files.map((f) => [f.path, f.mode, f.body.toString("hex"), f.link]));
});

test("another key, or one changed byte anywhere, does not open it", () => {
  const k = newSealingPair();
  const mine = readPrivateKey(k.privateLine);
  const sealed = sealSettings([{ path: "/a", mode: 0o600, body: Buffer.from("KEY=1") }], "t", "h", readPublicKey(k.publicLine));
  assert.throws(() => openSettings(sealed, readPrivateKey(newSealingPair().privateLine)));
  for (const field of ["data", "tag", "iv"] as const) {
    const b = Buffer.from(sealed[field], "base64");
    b[0] = b[0]! ^ 1;
    assert.throws(() => openSettings({ ...sealed, [field]: b.toString("base64") }, mine), `a changed ${field} must not open`);
  }
  assert.throws(() => openSettings({ ...sealed, epk: readPublicKey(newSealingPair().publicLine).export({ format: "der", type: "spki" }).toString("base64") }, mine));
  assert.throws(() => openSettings({ ...sealed, alg: "other" } as unknown as Sealed, mine));
});

test("two sealings of the same settings never look alike, and only a public key of the right kind seals", () => {
  const k = newSealingPair();
  const pub = readPublicKey(k.publicLine);
  const f = [{ path: "/a", mode: 0o600, body: Buffer.from("KEY=1") }];
  const one = sealSettings(f, "t", "h", pub), two = sealSettings(f, "t", "h", pub);
  assert.notEqual(one.data, two.data);
  assert.notEqual(one.epk, two.epk);
  assert.throws(() => readPublicKey("not-a-key"), /not a public key/);
  assert.throws(() => readPublicKey(k.privateLine), /not a public key/, "the private key must never be accepted where the public one goes");
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "der", type: "spki" }).toString("base64");
  assert.throws(() => readPublicKey(rsa), /not the kind/);
  assert.throws(() => readPrivateKey(k.publicLine), /not the private key/);
  assert.equal(keyIdOf(pub), k.keyId);
});

test("the settings are gathered from files, whole folders and starred names; links are kept as links; a missing entry is skipped", async () => {
  const work = await mkdtemp(path.join(tmpdir(), "saf-seal-test-"));
  try {
    await mkdir(path.join(work, "nginx", "snippets"), { recursive: true });
    await writeFile(path.join(work, "shared.env"), "A=1\n", { mode: 0o600 });
    await writeFile(path.join(work, "nginx", "site.conf"), "server {}\n", { mode: 0o644 });
    await writeFile(path.join(work, "nginx", "snippets", "x.conf"), "x\n");
    await symlink("site.conf", path.join(work, "nginx", "enabled.conf"));
    await writeFile(path.join(work, "saf-watch.service"), "[Unit]\n");
    await writeFile(path.join(work, "saf-watch.timer"), "[Timer]\n");
    await writeFile(path.join(work, "other.service"), "no\n");
    const got = await collectSettings([path.join(work, "shared.env"), path.join(work, "nginx"), path.join(work, "saf-*"), path.join(work, "gone"), path.join(work, "shared.env")]);
    assert.deepEqual(got.map((f) => [path.relative(work, f.path), f.link ?? f.body.toString()]), [
      ["shared.env", "A=1\n"], ["nginx/enabled.conf", "site.conf"], ["nginx/site.conf", "server {}\n"], ["nginx/snippets/x.conf", "x\n"],
      ["saf-watch.service", "[Unit]\n"], ["saf-watch.timer", "[Timer]\n"],
    ]);
    assert.equal(got[0]!.mode, 0o600);
    await writeFile(path.join(work, "huge.env"), Buffer.alloc(2_000_001));
    await assert.rejects(collectSettings([path.join(work, "huge.env")]), /far larger/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("the backup writes one sealed file, nothing readable, and the stand-alone opener reads it back", async () => {
  const work = await mkdtemp(path.join(tmpdir(), "saf-seal-test-"));
  const k = newSealingPair();
  const saved = { ...process.env };
  try {
    await writeFile(path.join(work, "shared.env"), "AGENT_APPROVAL_TOKEN=do-not-leak\n", { mode: 0o600 });
    process.env["BACKUP_SETTINGS_FILES"] = `${path.join(work, "shared.env")}:${path.join(work, "not-there.env")}`;
    delete process.env["BACKUP_SEAL_PUBLIC_KEY"];
    assert.equal(await sealSettingsFor(work, "20261230T073000Z", new Date()), null, "no sealing key: nothing is written");
    process.env["BACKUP_SEAL_PUBLIC_KEY"] = k.publicLine;
    const got = await sealSettingsFor(work, "20261230T073000Z", new Date("2026-12-30T07:30:00Z"));
    assert.deepEqual(got, { files: 1, bytes: 33, keyId: k.keyId });
    const file = path.join(work, "settings", "20261230T073000Z.sealed");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const text = await readFile(file, "utf8");
    assert.ok(!text.includes("do-not-leak") && !text.includes("AGENT_APPROVAL_TOKEN"));
    assert.deepEqual(await readdir(path.join(work, "settings")), ["20261230T073000Z.sealed"]);

    // the opener a rebuild would use: a separate file with no part of the server in it
    const keyFile = path.join(work, "private.key");
    await writeFile(keyFile, `${k.privateLine}\n`, { mode: 0o600 });
    const list = spawnSync(process.execPath, [OPENER, "--key", keyFile, "--in", file, "--list"], { encoding: "utf8" });
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /1 files, 33 bytes/);
    assert.ok(list.stdout.includes(path.join(work, "shared.env")) && !list.stdout.includes("do-not-leak"), "the list names files and shows no content");
    const out = path.join(work, "opened");
    const write = spawnSync(process.execPath, [OPENER, "--key", keyFile, "--in", file, "--out", out], { encoding: "utf8" });
    assert.equal(write.status, 0, write.stderr);
    const back = path.join(out, path.join(work, "shared.env"));
    assert.equal(await readFile(back, "utf8"), "AGENT_APPROVAL_TOKEN=do-not-leak\n");
    assert.equal((await stat(back)).mode & 0o777, 0o600);
    assert.equal(spawnSync(process.execPath, [OPENER, "--key", keyFile, "--in", file, "--out", out], { encoding: "utf8" }).status, 1, "never writes into a folder that has files");
    const wrongKey = path.join(work, "wrong.key");
    await writeFile(wrongKey, newSealingPair().privateLine);
    const refused = spawnSync(process.execPath, [OPENER, "--key", wrongKey, "--in", file, "--list"], { encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /sealed to another key/);

    process.env["BACKUP_SETTINGS_FILES"] = path.join(work, "not-there.env");
    await assert.rejects(sealSettingsFor(work, "20261230T073000Z", new Date()), /none of the server's settings files/);
  } finally {
    process.env = saved;
    await rm(work, { recursive: true, force: true });
  }
});

test("a copy taken before the key was set up gets its settings sealed once; a failure is said in the report and never thrown", async () => {
  const work = await mkdtemp(path.join(tmpdir(), "saf-seal-test-"));
  const k = newSealingPair();
  const saved = { ...process.env };
  try {
    const id = "20261230T073000Z";
    await mkdir(path.join(work, "db"), { recursive: true });
    await writeFile(path.join(work, "status.json"), JSON.stringify({ lastOkId: id, firstOkAt: "2026-12-30T07:31:00Z", firstTriedAt: "2026-12-30T07:30:00Z" }));
    await writeFile(path.join(work, "db", `${id}.json`), JSON.stringify({ id, takenAt: "2026-12-30T07:30:00.000Z", dumpBytes: 5, sha256: "x", counts: { a: 1 }, files: { count: 0, bytes: 0 } }));
    Object.assign(process.env, { BACKUP_DIR: work, BACKUP_SETTINGS_FILES: path.join(work, "shared.env"), BACKUP_DATABASE_URL: "postgresql://u:p@h:5432/d" });
    delete process.env["BACKUP_SEAL_PUBLIC_KEY"];
    const at = Date.parse("2026-12-30T08:00:00Z");
    const missing = async () => (await backupReport(at)).problems.find((p) => p.code === "settings-missing");
    assert.equal(await sealSettingsIfMissing(), false, "no key: nothing to do");
    assert.equal((await backupReport(at)).settingsExpected, false);
    assert.equal(await missing(), undefined, "no key set up is not this problem");

    process.env["BACKUP_SEAL_PUBLIC_KEY"] = k.publicLine;
    assert.ok(await missing(), "key set, copy without settings: Mark is told");
    assert.equal(await sealSettingsIfMissing(new Date(at)), false, "the settings file is not there yet: nothing sealed, nothing thrown");
    assert.match((await missing())!.text, /Reason: none of the server's settings files could be read/);
    const before = (await stat(path.join(work, "db", `${id}.json`))).mtimeMs;
    assert.equal(await sealSettingsIfMissing(new Date(at)), false);
    assert.equal((await stat(path.join(work, "db", `${id}.json`))).mtimeMs, before, "the same trouble twice rewrites nothing");

    await writeFile(path.join(work, "shared.env"), "A=1\n");
    assert.equal(await sealSettingsIfMissing(new Date(at)), true);
    assert.equal(await sealSettingsIfMissing(new Date(at)), false, "only once");
    const report = await backupReport(at);
    assert.deepEqual(report.last?.settings, { files: 1, bytes: 4, keyId: k.keyId });
    assert.equal(report.last?.settingsError, undefined);
    assert.equal(await missing(), undefined);
    assert.equal(report.settingsExpected, true);
  } finally {
    process.env = saved;
    await rm(work, { recursive: true, force: true });
  }
});
