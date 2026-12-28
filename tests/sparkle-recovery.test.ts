import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { renderAppcast, signFeed } from "../src/appcast";
import { newSparkleKey, type Store } from "../src/cli/keystore";
import { backup, recover, recoveryLabel, restore, signingRef } from "../src/cli/sparkle-backup";
import { rotatePlan, verifyTransition } from "../src/cli/sparkle";
import { type AppPackage, parseConfig } from "../src/config";
import { GitHub } from "../src/github";
import { decodeSparkleKey } from "../src/sparkle-key";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "recovery-"));
  dirs.push(dir);
  const values = new Map<string, string>();
  const store: Store = {
    kind: "keychain",
    async exists(ref) { return values.has(ref.account); },
    async comment() { return null; },
    async save(ref, value) { values.set(ref.account, value); },
    async read(ref) { return values.get(ref.account) ?? null; },
    async remove() { throw Error("unexpected deletion"); },
  };
  return { store, path: join(dir, "backup"), dir, values };
}

test.each([32, 96])("a %i-byte signer restores on a fresh machine", async length => {
  const { store, path, values } = fixture();
  const key = newSparkleKey();
  const h = createHash("sha512").update(Buffer.from(key.seed, "base64")).digest();
  h[0]! &= 248;
  h[31]! &= 127;
  h[31]! |= 64;
  const seed = length === 32 ? key.seed : Buffer.concat([h, Buffer.from(key.publicKey, "base64")]).toString("base64");
  const saved = await backup(store, path, seed);
  expect(recoveryLabel(path)).toBe(saved.label);
  expect((statSync(path).mode & 0o077)).toBe(0);
  expect(readFileSync(path).includes(Buffer.from(seed, "base64"))).toBeFalse();
  expect((await recover(store, path)).publicKey).toBe(key.publicKey);
  const fresh = fixture().store;
  await expect(recover(fresh, path)).rejects.toThrow(/missing/);
  await restore(fresh, "fresh", path, [...values.values()][0]!);
  expect(await fresh.read(signingRef("fresh")) === seed).toBeTrue();
  await expect(restore(fresh, "fresh", path)).rejects.toThrow(/exists/);
});

test("rejects a different code and changes to metadata, nonce, ciphertext or tag", async () => {
  const { path, store, values } = fixture();
  await backup(store, path, newSparkleKey().seed);
  await expect(recover(store, path, randomBytes(32).toString("base64url"))).rejects.toThrow();
  const bytes = readFileSync(path);
  for (const pos of [0, 20, 55, 69, bytes.length - 1]) {
    const bad = Buffer.from(bytes);
    bad[pos]! ^= 1;
    writeFileSync(path, bad);
    await expect(recover(store, path, [...values.values()][0]!)).rejects.toThrow();
  }
});

test("refuses overwrites, symlinks, repository paths and failed keyring writes", async () => {
  const { path, store, dir, values } = fixture();
  const { seed } = newSparkleKey();
  await backup(store, path, seed);
  const copy = readFileSync(path);
  await expect(backup(store, path, seed)).rejects.toThrow();
  expect(readFileSync(path).equals(copy)).toBeTrue();
  symlinkSync(path, path + ".link");
  await expect(recover(store, path + ".link")).rejects.toThrow();
  await expect(backup(store, path + ".link", seed)).rejects.toThrow();
  await expect(backup({ ...store, async save() {} }, path + ".failed", seed)).rejects.toThrow();
  mkdirSync(join(dir, ".git"));
  await expect(backup(store, path + ".git", seed)).rejects.toThrow(/repositories/);
  expect(values.size).toBe(1);
});

const old = newSparkleKey();
const next = { ...newSparkleKey(), label: "sample2" };
const text = `version: 1
tap: octo/homebrew-tools
packages:
  - name: sample
    repo: octo/sample
    kind: app
    app: Sample.app
    bundle_id: com.example.Sample
    assets: { darwin-arm64: "Sample-{version}.app.tar.gz" }
    dmg: { name: "Sample-{version}.dmg" }
    sparkle: { key: sample, public_key: "${old.publicKey}" }
`;
const flow = "\n  with: { mode: sparkle }\n  env: { SPARKLE_KEY_OTHER: unused }\n";
const plan = () => rotatePlan(text, flow, "octo", "sample", next);
test("rotate adds the next signer, finish promotes it without dropping unrelated labels", () => {
  const p = plan();
  expect(p.flow).toContain("SPARKLE_KEY_SAMPLE:");
  expect(p.flow).toContain("SPARKLE_KEY_SAMPLE2:");
  expect(() => rotatePlan(p.text, p.flow, "octo", "sample", next)).toThrow();
  expect(() => rotatePlan(text, flow, "octo", "sample", { ...next, label: "sample" })).toThrow();
  expect(() => rotatePlan(text, flow, "octo", "sample", { ...next, publicKey: old.publicKey })).toThrow();
  expect(() => rotatePlan(text, flow, "octo", "sample")).toThrow();
  const done = rotatePlan(p.text, p.flow, "octo", "sample");
  expect(done.text).not.toContain("next_key");
  expect(done.text).toContain(next.publicKey);
  expect(done.flow).not.toContain("SPARKLE_KEY_SAMPLE:");
  expect(done.flow).toContain("SPARKLE_KEY_OTHER:");
});

test.each(["ok", "draft", "old dmg", "new feed", "wrong bundle", "modified", "other tag"])("transition verification: %s", async scenario => {
  const pkg = parseConfig(plan().text, "octo").packages[0] as AppPackage;
  const dmg = randomBytes(64);
  const signature = decodeSparkleKey(scenario === "old dmg" ? old.seed : next.seed).sign(dmg);
  const xml = renderAppcast({
    title: "Sample", bundleIdentifier: scenario === "wrong bundle" ? "org.example.Other" : pkg.bundle_id,
    version: "101", shortVersion: "1.0.1", minimumSystemVersion: "15.0", arm64Only: true,
    url: "https://github.com/octo/sample/releases/download/v1.0.1/Sample-1.0.1.dmg",
    length: dmg.length, edSignature: signature.toString("base64"), pubDate: new Date(),
  });
  const feed = Buffer.from(signFeed(xml, decodeSparkleKey(scenario === "new feed" ? next.seed : old.seed).sign));
  const assets = [feed, dmg].map((bytes, id) => ({
    name: id ? "Sample-1.0.1.dmg" : pkg.sparkle!.feed, id, size: bytes.length, state: "uploaded",
    digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
  }));
  const gh = new GitHub("test", async () => Response.json({ tag_name: scenario === "other tag" ? "v1.0.2" : "v1.0.1", assets, draft: scenario === "draft" }));
  gh.downloadAsset = async (_, id) => id ? scenario === "modified" ? randomBytes(64) : dmg : feed;
  const result = verifyTransition(gh, { ...pkg, sparkle: pkg.sparkle! });
  if (scenario === "ok") await result;
  else await expect(result).rejects.toThrow();
});
