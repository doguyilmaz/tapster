import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { teamIdFromSubject } from "../src/cli/apple";
import { appKeyFingerprint, certificateUsers, initAction, keyPins, offerSparkleKey } from "../src/cli/init";
import { appManifest } from "../src/cli/hubapp";
import { AUTO_FILE } from "../src/cli/auto";
import { fillWorkflow, sparkleEnv, sparkleLabels } from "../src/cli/hubfiles";
import { parseConfig } from "../src/config";
import { generateKeyPairSync } from "node:crypto";
import { newSparkleKey, sparkleRef } from "../src/cli/keystore";
import { TapsterError } from "../src/errors";
import { GitHub } from "../src/github";
import { memoryStore } from "./helpers/memstore";
import pins from "../templates/pins.json";

test("the App asks only for what tapster needs", () => {
  const m = appManifest("o", "o/homebrew-tap", "http://127.0.0.1:5000/callback") as Record<string, unknown>;
  expect(m.public).toBe(false);
  expect(m.default_permissions).toEqual({ contents: "write", attestations: "read", metadata: "read" });
  expect(m.default_events).toEqual([]);
  expect(m.name).toBe("tapster-o-tap");
  expect((appManifest("averyveryverylongowner", "averyveryverylongowner/homebrew-tapster-test", "x") as { name: string }).name.length).toBeLessThanOrEqual(34);
});

test("team id comes from the certificate subject", () => {
  expect(teamIdFromSubject("UID=ABC,CN=Developer ID Application: Dogu Kaan Yilmaz (5MYT4VYJFC),OU=5MYT4VYJFC,O=Dogu Kaan Yilmaz,C=TR")).toBe("5MYT4VYJFC");
  expect(teamIdFromSubject("CN=x")).toBeNull();
});

test("the workflow template is filled with pinned SHAs", () => {
  const out = fillWorkflow(readFileSync("templates/hub/tapster.yml", "utf8"), pins, { sha: "f".repeat(40), tag: "v1.0.0" });
  expect(out).not.toContain("__");
  expect(out).toContain(`doguyilmaz/tapster@${"f".repeat(40)} # v1.0.0`);
  expect(out).toContain(`actions/checkout@${pins["actions/checkout"].sha}`);
});

test("an App key shows the fingerprint GitHub lists for it", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const der = Bun.spawnSync(["/usr/bin/openssl", "rsa", "-pubout", "-outform", "DER"], { stdin: Buffer.from(pem) }).stdout;
  const expected = new Bun.CryptoHasher("sha256").update(der).digest("base64");
  expect(appKeyFingerprint(pem)).toBe(`SHA256:${expected}`);
  expect(() => appKeyFingerprint("not a key")).toThrow(TapsterError);
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  expect(() => appKeyFingerprint(publicKey.export({ type: "spki", format: "pem" }).toString())).toThrow(TapsterError);
});

const K1 = `${"A".repeat(43)}=`;
const K2 = `${"B".repeat(43)}=`;
const apps = parseConfig(
  `version: 1
tap: o/tap
packages:
  - { name: a, repo: o/a, kind: app, app: A.app, bundle_id: com.o.A, assets: { darwin-arm64: "A-{version}.tar.gz" }, dmg: { name: "A-{version}.dmg" }, sparkle: { key: shared, public_key: "${K1}" } }
  - { name: b, repo: o/b, kind: app, app: B.app, bundle_id: com.o.B, assets: { darwin-arm64: "B-{version}.tar.gz" }, dmg: { name: "B-{version}.dmg" }, sparkle: { key: shared, public_key: "${K1}", next_key: newer, next_public_key: "${K2}" } }
  - { name: c, repo: o/c, binaries: [c], assets: { darwin-arm64: "c-{version}.tar.gz" } }
`,
  "o",
);

test("the sparkle step gets one secret per label", () => {
  expect(sparkleLabels(apps)).toEqual(["shared", "newer"]);
  const env = sparkleEnv(["shared", "recesso"]);
  expect(env).toContain('SPARKLE_KEY_SHARED: "${{ secrets.SPARKLE_KEY_SHARED }}"');
  expect(env).toContain('SPARKLE_KEY_RECESSO: "${{ secrets.SPARKLE_KEY_RECESSO }}"');
  expect(sparkleEnv([])).toBe("{}");
});

test("a stored Sparkle key must match every package that pins it", () => {
  expect(keyPins(apps, "shared", K1)).toEqual(["a", "b"]);
  expect(keyPins(apps, "newer", K2)).toEqual(["b"]);
  expect(() => keyPins(apps, "shared", K2)).toThrow(/a pins/);
  expect(keyPins(apps, "other", K1)).toEqual([]);
});

test("init --certificate takes one valid label and an optional --notary", () => {
  expect(initAction(["--certificate", "acme"])).toEqual({ kind: "certificate", label: "acme", notaryOnly: false });
  expect(initAction(["--certificate", "acme2", "--notary"])).toEqual({ kind: "certificate", label: "acme2", notaryOnly: true });
  const refused = (args: string[]) => {
    try {
      initAction(args);
    } catch (e) {
      return e instanceof TapsterError ? `${e.reason} / ${e.fix}` : "not a TapsterError";
    }
    return "accepted";
  };
  expect(refused(["--certificate", "id"])).toBe("the label id is reserved / MACOS_NOTARY_KEY_ID already names the hub's key, so pick another label for certificate in tapster.yml.");
  expect(refused(["--certificate", "Acme"])).toBe("Acme is not a valid label / Use up to 40 lowercase letters and digits, as in certificate in tapster.yml.");
  expect(refused(["--certificate", "a".repeat(41)])).toContain("is not a valid label");
  expect(refused(["--certificate", "ac-me", "--notary"])).toContain("is not a valid label");
  expect(refused(["--certificate"])).toBe("--certificate needs a label / Name the label the packages use, as in tapster init --certificate acme.");
  expect(refused(["--certificate", "--notary"])).toContain("--certificate needs a label");
  expect(refused(["--certificate", "acme", "extra"])).toBe("unknown option --certificate acme extra / Run tapster init --help for the options.");
  expect(refused(["--certificate", "acme", "--notary", "extra"])).toContain("unknown option");
  expect(refused(["--certificate", "acme", "--new"])).toContain("unknown option");
});

test("a certificate label must be named by a package in tapster.yml", () => {
  const cfg = parseConfig(
    `version: 1
tap: o/tap
packages:
  - { name: a, repo: o/a, binaries: [a], certificate: acme, assets: { darwin-arm64: "a.tar.gz" } }
  - { name: b, repo: o/b, kind: app, app: B.app, bundle_id: com.o.B, certificate: acme, assets: { darwin-arm64: "B-{version}.tar.gz" }, dmg: { name: "B-{version}.dmg" } }
  - { name: c, repo: o/c, binaries: [c], assets: { darwin-arm64: "c.tar.gz" } }
`,
    "o",
  );
  expect(certificateUsers(cfg, "acme")).toEqual(["a", "b"]);
  expect(() => certificateUsers(cfg, "beta")).toThrow("no package in tapster.yml signs with the certificate beta");
  try {
    certificateUsers(cfg, "beta");
  } catch (e) {
    expect((e as TapsterError).fix).toBe("Add certificate: beta to the packages that should use it first.");
  }
});

test("the hub files keep the Sparkle labels, even with an invalid package in tapster.yml, and only add missing files", async () => {
  const { hubFiles, FLOW } = await import("../src/cli/hubfiles");
  const gh = { json: async () => ({ status: "ahead" }) } as never;
  const sha = "a".repeat(40);
  const config = `version: 1
tap: o/tap
packages:
  - { name: a, repo: o/a, kind: app, app: A.app, bundle_id: com.o.A, assets: { darwin-arm64: "A-{version}.tar.gz" }, dmg: { name: "A-{version}.dmg" }, sparkle: { key: shared, public_key: "${"A".repeat(43)}=" } }
  - { name: broken, repo: o/b, binaries: [b], assets: { darwin-arm64: "b.zip" } }
`;
  const empty = await hubFiles(gh, "o/homebrew-tap", async () => null, sha, { every: null, isPrivate: false });
  expect(empty.files.map((f) => f.path)).toEqual(["tapster.yml", ".tapster/state.json", "README.md", FLOW, AUTO_FILE]);
  const closed = await hubFiles(gh, "o/homebrew-tap", async () => null, sha, { every: null, isPrivate: true });
  expect(closed.files.map((f) => f.path)).not.toContain(AUTO_FILE);
  expect(empty.files[0]!.content).toBe("version: 1\ntap: o/tap\npackages: []\n");
  expect(empty.files[3]!.content).toContain('env: {}');
  const set = await hubFiles(gh, "o/homebrew-tap", async (p) => (p === "tapster.yml" ? config : p === "README.md" ? "# mine" : null), sha, { every: null, isPrivate: false });
  expect(set.kept).toEqual(["tapster.yml", "README.md"]);
  expect(set.files.map((f) => f.path)).toEqual([".tapster/state.json", FLOW, AUTO_FILE]);
  expect(set.files[1]!.content).toContain('SPARKLE_KEY_SHARED: "${{ secrets.SPARKLE_KEY_SHARED }}"');
  expect(set.files[1]!.content).not.toContain("_ACME");
  const labeled = config.replace("sparkle: { key: shared", "certificate: acme, sparkle: { key: shared");
  const withCert = await hubFiles(gh, "o/homebrew-tap", async (p) => (p === "tapster.yml" ? labeled : null), sha, { every: null, isPrivate: false });
  const flow = withCert.files.find((f) => f.path === FLOW)!.content;
  expect(flow).toBe(fillWorkflow(readFileSync("templates/hub/tapster.yml", "utf8"), pins, { sha, tag: "main" }, { sparkle: ["shared"], certificates: ["acme"] }, 10));
  expect(flow.split("MACOS_SIGN_P12_ACME: ${{ secrets.MACOS_SIGN_P12_ACME }}").length).toBe(3);
});

test("init --sparkle leaves the account open unless one is named", () => {
  expect(initAction(["--sparkle", "pix"])).toEqual({ kind: "sparkle", label: "pix", account: null });
  expect(initAction(["--sparkle", "pix", "--account", "mine"])).toEqual({ kind: "sparkle", label: "pix", account: "mine" });
});

test("add offers to store a missing Sparkle key only when this keychain holds it", async () => {
  const store = memoryStore();
  const key = newSparkleKey();
  const saved: string[] = [];
  const asked: string[] = [];
  const io = (answer: boolean, fail = false) => ({
    store,
    askYes: async (q: string) => (asked.push(q), answer),
    save: async (_: GitHub, hub: string, label: string, account: string | null) => {
      if (fail) throw new TapsterError("no offline backup confirmed", "Back it up.");
      saved.push(`${hub} ${label} ${account}`);
      return key.publicKey;
    },
  });
  const gh = new GitHub("t");
  const offer = (publicKey: string | null, o = io(true)) => offerSparkleKey(gh, "o/hub", { label: "pix", publicKey }, o);
  await offer(key.publicKey);
  await store.save({ ...sparkleRef("pix"), comment: `key: ${key.publicKey}` }, key.seed);
  await offer(null);
  expect([asked, saved]).toEqual([[], []]);
  await offer(key.publicKey, io(false));
  expect([asked.length, saved]).toEqual([1, []]);
  await offer(key.publicKey, io(true, true));
  await offer(key.publicKey);
  expect(saved).toEqual(["o/hub pix pix"]);
});
