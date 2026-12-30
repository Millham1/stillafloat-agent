// lib/backup-seal.ts — the server's settings and keys, sealed for the backup (Mark 2026-12-30).
//
// The nightly copy held the database and every stored file but not the settings a rebuilt server needs
// to run (the keys in shared.env, each service's own .env, the web server and network settings). Those
// files open everything, so they never travel in the clear: they are sealed here to a PUBLIC key. The
// matching private key is not on any server and not on the home AI box; it is with Mark and on his Mac.
// A sealed file can be made by the server and kept anywhere, and opened only with that private key
// (infra/backup/open-settings.mjs, which a test holds to this file).
//
// The envelope is the ordinary one (the same shape as age and ECIES): a one-time X25519 key agrees a
// secret with the public key, HKDF-SHA256 turns it into an AES-256-GCM key, and that seals the content.
// Node's own crypto only; no package, no program on the box.
import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync,
  randomBytes, type KeyObject,
} from "node:crypto";

export const SEAL_ALG = "X25519-HKDF-SHA256+AES-256-GCM";
const INFO = "saf-backup-settings-v1";

/** One settings file. A symbolic link is kept as its target (`link`) with an empty body. */
export interface SettingsFile { path: string; mode: number; body: Buffer; link?: string }

export interface Sealed {
  v: 1;
  alg: typeof SEAL_ALG;
  /** which public key sealed it: the first 16 hex characters of the SHA-256 of the key */
  keyId: string;
  /** the one-time public key of this sealing */
  epk: string;
  iv: string;
  tag: string;
  data: string;
}

const spki = (k: KeyObject): Buffer => k.export({ format: "der", type: "spki" }) as Buffer;

/** The public key as it sits in shared.env: one line of base64 (60 characters). */
export function readPublicKey(oneLine: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: Buffer.from(oneLine.trim(), "base64"), format: "der", type: "spki" });
  } catch {
    throw new Error("the sealing key in the settings is not a public key");
  }
  if (key.asymmetricKeyType !== "x25519") throw new Error("the sealing key is not the kind this backup uses");
  return key;
}

/** The private key as Mark holds it: one line of base64 (64 characters). */
export function readPrivateKey(oneLine: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: Buffer.from(oneLine.trim(), "base64"), format: "der", type: "pkcs8" });
  } catch {
    throw new Error("that is not the private key for the sealed settings");
  }
  if (key.asymmetricKeyType !== "x25519") throw new Error("that is not the private key for the sealed settings");
  return key;
}

/** A new pair, each as its one line. Made once, on Mark's Mac; only the public line goes to a server. */
export function newSealingPair(): { publicLine: string; privateLine: string; keyId: string } {
  const pair = generateKeyPairSync("x25519");
  return {
    publicLine: spki(pair.publicKey).toString("base64"),
    privateLine: (pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64"),
    keyId: keyIdOf(pair.publicKey),
  };
}

export const keyIdOf = (key: KeyObject): string => createHash("sha256").update(spki(key)).digest("hex").slice(0, 16);

const contentKey = (shared: Buffer, epk: Buffer, recipient: Buffer): Buffer =>
  Buffer.from(hkdfSync("sha256", shared, Buffer.concat([epk, recipient]), INFO, 32));
const boundTo = (keyId: string): Buffer => Buffer.from(`${INFO}|${keyId}`);

/** Seal the files to the public key. Each call uses a new one-time key, so no two sealed files look alike. */
export function sealSettings(files: SettingsFile[], takenAt: string, host: string, publicKey: KeyObject): Sealed {
  const plain = Buffer.from(JSON.stringify({
    takenAt, host,
    files: files.map((f) => ({ path: f.path, mode: f.mode, body: f.body.toString("base64"), ...(f.link === undefined ? {} : { link: f.link }) })),
  }));
  const once = generateKeyPairSync("x25519");
  const epk = spki(once.publicKey);
  const keyId = keyIdOf(publicKey);
  const key = contentKey(diffieHellman({ privateKey: once.privateKey, publicKey }), epk, spki(publicKey));
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(boundTo(keyId));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { v: 1, alg: SEAL_ALG, keyId, epk: epk.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

/** Open a sealed file with the private key. Throws when the key is the wrong one or a single byte was changed. */
export function openSettings(sealed: Sealed, privateKey: KeyObject): { takenAt: string; host: string; files: SettingsFile[] } {
  if (sealed.v !== 1 || sealed.alg !== SEAL_ALG) throw new Error("this is not a sealed settings file this program knows");
  const epk = Buffer.from(sealed.epk, "base64");
  const mine = createPublicKey(privateKey);
  const shared = diffieHellman({ privateKey, publicKey: createPublicKey({ key: epk, format: "der", type: "spki" }) });
  const decipher = createDecipheriv("aes-256-gcm", contentKey(shared, epk, spki(mine)), Buffer.from(sealed.iv, "base64"));
  decipher.setAAD(boundTo(keyIdOf(mine)));
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]);
  const body = JSON.parse(plain.toString("utf8")) as { takenAt: string; host: string; files: Array<{ path: string; mode: number; body: string; link?: string }> };
  return {
    takenAt: body.takenAt, host: body.host,
    files: body.files.map((f) => ({ path: f.path, mode: f.mode, body: Buffer.from(f.body, "base64"), ...(f.link === undefined ? {} : { link: f.link }) })),
  };
}
