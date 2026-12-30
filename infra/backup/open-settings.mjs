#!/usr/bin/env node
// open-settings.mjs — open the server's sealed settings from the backup (Mark 2026-12-30).
//
// The nightly backup seals the server's settings and keys to a public key (server/src/lib/backup-seal.ts).
// This opens one of those files with the PRIVATE key, which is with Mark and on his Mac and on no server.
// It stands alone on purpose: Node and this one file are all a rebuild needs. A server test seals with
// the server's code and opens with this file, so the two cannot drift apart.
//
//   node open-settings.mjs --key <file holding the private key line> --in <copy>.sealed --list
//       what is inside: each file's path and size. No content is shown.
//   node open-settings.mjs --key <file> --in <copy>.sealed --out <new empty folder>
//       writes every file under that folder (readable by you only), at its original path.
import { createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const ALG = "X25519-HKDF-SHA256+AES-256-GCM";
const INFO = "saf-backup-settings-v1";
const spki = (k) => k.export({ format: "der", type: "spki" });

export function open(sealed, privateLine) {
  if (sealed.v !== 1 || sealed.alg !== ALG) throw new Error("this is not a sealed settings file this program knows");
  let key;
  try {
    key = createPrivateKey({ key: Buffer.from(privateLine.trim(), "base64"), format: "der", type: "pkcs8" });
  } catch {
    throw new Error("that is not the private key for the sealed settings");
  }
  const mine = createPublicKey(key);
  const keyId = createHash("sha256").update(spki(mine)).digest("hex").slice(0, 16);
  if (keyId !== sealed.keyId) throw new Error(`this file was sealed to another key (${sealed.keyId}); the key given is ${keyId}`);
  const epk = Buffer.from(sealed.epk, "base64");
  const shared = diffieHellman({ privateKey: key, publicKey: createPublicKey({ key: epk, format: "der", type: "spki" }) });
  const content = Buffer.from(hkdfSync("sha256", shared, Buffer.concat([epk, spki(mine)]), INFO, 32));
  const d = createDecipheriv("aes-256-gcm", content, Buffer.from(sealed.iv, "base64"));
  d.setAAD(Buffer.from(`${INFO}|${keyId}`));
  d.setAuthTag(Buffer.from(sealed.tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(sealed.data, "base64")), d.final()]).toString("utf8"));
}

function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const keyFile = arg("--key"), inFile = arg("--in"), out = arg("--out"), list = argv.includes("--list");
  if (!keyFile || !inFile || (!out && !list)) {
    console.error("usage: open-settings.mjs --key <private key file> --in <copy>.sealed (--list | --out <new empty folder>)");
    return 2;
  }
  let body;
  try {
    body = open(JSON.parse(readFileSync(inFile, "utf8")), readFileSync(keyFile, "utf8"));
  } catch (err) {
    console.error(`could not open it: ${err.code === "ERR_OSSL_BAD_DECRYPT" || /auth/i.test(String(err.message)) ? "the key does not fit, or the file was changed" : err.message}`);
    return 1;
  }
  const files = body.files.filter((f) => f.link === undefined);
  const links = body.files.filter((f) => f.link !== undefined);
  console.log(`settings of ${body.host}, taken ${body.takenAt}: ${files.length} files, ${files.reduce((n, f) => n + Buffer.from(f.body, "base64").length, 0)} bytes, ${links.length} links`);
  if (list) {
    for (const f of files) console.log(`  ${String(Buffer.from(f.body, "base64").length).padStart(8)}  ${f.mode.toString(8).padStart(3, "0")}  ${f.path}`);
    for (const f of links) console.log(`      link       ${f.path} -> ${f.link}`);
    return 0;
  }
  if (existsSync(out) && readdirSync(out).length) { console.error(`${out} is not empty; give a new folder`); return 1; }
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const root = path.resolve(out);
  for (const f of files) {
    const dest = path.resolve(root, `.${path.sep}${f.path}`);
    if (!dest.startsWith(root + path.sep)) { console.error(`refusing a path that leaves the folder: ${f.path}`); return 1; }
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, Buffer.from(f.body, "base64"), { mode: 0o600 });
  }
  writeFileSync(path.join(root, "ABOUT-THIS-FOLDER.json"), JSON.stringify({
    host: body.host, takenAt: body.takenAt,
    files: files.map((f) => ({ path: f.path, originalMode: f.mode.toString(8) })), links: links.map((f) => ({ path: f.path, target: f.link })),
  }, null, 2), { mode: 0o600 });
  console.log(`written under ${root} (these files open everything: delete the folder when the rebuild is done)`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) process.exit(main(process.argv.slice(2)));
