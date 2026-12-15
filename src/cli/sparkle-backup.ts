import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { constants, existsSync, openSync, closeSync, fstatSync, readFileSync, writeFileSync, fsyncSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { TapsterError } from "../errors";
import { decodeSparkleKey } from "../sparkle-key";
import type { Store } from "./keystore";

const magic = Buffer.from("tapster-sparkle-v1\n");
const fail = (reason: string) => new TapsterError(reason, "Keep the original key. Check the backup and its recovery code.");
export const signingRef = (account: string) => ({
  service: "https://sparkle-project.org", account, label: "Private key for signing Sparkle updates",
});

function recoveryRef(header: Buffer) {
  const account = createHash("sha256").update(header).digest("hex").slice(0, 24);
  return { service: "tapster.sparkle.recovery", account, label: "Tapster Sparkle recovery " + account };
}

function readBackup(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const start = magic.length + 32 + 12;
    if (!stat.isFile() || ![32, 96].includes(stat.size - start - 16)) throw fail("invalid backup size");
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size || !bytes.subarray(0, magic.length).equals(magic)) throw fail("invalid backup format");
    return { header: bytes.subarray(0, start), body: bytes.subarray(start, -16), tag: bytes.subarray(-16) };
  } finally {
    closeSync(fd);
  }
}

function decrypt(file: ReturnType<typeof readBackup>, code: string) {
  const { header, body, tag } = file;
  if (!/^[A-Za-z0-9_-]{43}$/.test(code) || Buffer.from(code, "base64url").toString("base64url") !== code) throw fail("invalid recovery code");
  const cipher = createDecipheriv("aes-256-gcm", Buffer.from(code, "base64url"), header.subarray(-12));
  cipher.setAAD(header);
  cipher.setAuthTag(tag);
  try {
    const raw = Buffer.concat([cipher.update(body), cipher.final()]);
    const seed = raw.toString("base64");
    const key = decodeSparkleKey(seed);
    if (key.publicKey !== header.subarray(magic.length, -12).toString("base64")) throw fail("wrong signing key");
    key.sign(randomBytes(32));
    return { seed, publicKey: key.publicKey };
  } catch {
    throw fail("the backup could not be authenticated");
  }
}

export function backupPath(path: string) {
  if (existsSync(path)) throw fail("the backup path is occupied");
  let dir = realpathSync(dirname(resolve(path)));
  while (true) {
    if (existsSync(resolve(dir, ".git"))) throw fail("store backups outside git repositories");
    if (dirname(dir) === dir) break;
    dir = dirname(dir);
  }
}

export function recoveryLabel(path: string): string {
  return recoveryRef(readBackup(path).header).label;
}

export async function backup(store: Store, path: string, seed: string) {
  backupPath(path);
  const key = decodeSparkleKey(seed);
  const nonce = randomBytes(12);
  const header = Buffer.concat([magic, Buffer.from(key.publicKey, "base64"), nonce]);
  const ref = recoveryRef(header);
  const code = randomBytes(32);
  const cipher = createCipheriv("aes-256-gcm", code, nonce);
  cipher.setAAD(header);
  const bytes = Buffer.concat([header, cipher.update(Buffer.from(seed.trim(), "base64")), cipher.final(), cipher.getAuthTag()]);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const recovery = code.toString("base64url");
  const verified = decrypt(readBackup(path), recovery);
  if (verified.publicKey !== key.publicKey) throw fail("backup key mismatch");
  await store.save(ref, recovery);
  if (!await store.exists(ref)) throw fail("recovery code was not saved");
  return { ...verified, label: ref.label };
}

export async function recover(store: Store, path: string, code?: string) {
  const file = readBackup(path);
  const ref = recoveryRef(file.header);
  const recovery = code ?? await store.read(ref);
  if (!recovery) throw fail("missing " + ref.label);
  return decrypt(file, recovery);
}

export async function restore(store: Store, account: string, path: string, code?: string) {
  const ref = signingRef(account);
  if (await store.exists(ref)) throw fail("the signing account already exists");
  const key = await recover(store, path, code);
  await store.save(ref, key.seed);
}
