import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unpackArchives, unpackFetched, unpackTool } from "../src/action/fetch";
import { repackTool, toolOutputs } from "../src/action/publish";
import { checkToolApp } from "../src/appcheck";
import { type TarEntry, readTarGz, writeTarGz } from "../src/archive";
import { signApp, stapleApp, toolBundle } from "../src/appsign";
import { parseChecksums, sha256 } from "../src/checksums";
import { signTool, toolSteps } from "../src/action/sign";
import { type CliPackage, bundleOwners, parseConfig } from "../src/config";
import { writeTree } from "../src/extract";
import { draftStatus } from "../src/plan";
import { parsePlist } from "../src/plist";

const cfg = parseConfig(
  `version: 1
tap: o/tap
packages:
  - name: ebb
    repo: o/ebb
    binaries: [ebb]
    assets:
      darwin-universal: "ebb_{version}_darwin_universal.tar.gz"
    app: { name: ebb.app, bundle_id: com.o.ebb, binaries: [Contents/MacOS/ebb] }
  - name: battistics
    repo: o/battistics
    kind: app
    app: Battistics.app
    bundle_id: com.o.Battistics
    assets: { darwin-arm64: "Battistics-{version}.app.tar.gz" }
    dmg: { name: "Battistics-{version}.dmg" }
`,
  "o",
);
const ebb = cfg.packages[0] as CliPackage;
const MACHO = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]);
const ARCHIVE = "ebb_1.2.0_darwin_universal.tar.gz";
const agree = async (path: string) => parsePlist(readFileSync(path)) as Record<string, never>;

const plist = (d: Record<string, string>) =>
  `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${Object.entries(d).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join("")}</dict></plist>`;
const info = { CFBundleIdentifier: "com.o.ebb", CFBundleExecutable: "ebb", CFBundleName: "ebb", CFBundleShortVersionString: "1.2.0" };

const file = (name: string, data: string | Buffer, mode = 0o644): TarEntry => ({ name, type: "file", mode, data: Buffer.from(data) });
const link = (name: string, linkname: string): TarEntry => ({ name, type: "symlink", mode: 0o755, data: Buffer.alloc(0), linkname });
const tree = (over: Record<string, string | Buffer> = {}, extra: TarEntry[] = []) => {
  const files: Record<string, string | Buffer> = {
    ebb: MACHO,
    "README.md": "# ebb\n",
    "ebb.app/Contents/Info.plist": plist(info),
    "ebb.app/Contents/MacOS/ebb": MACHO,
    "ebb.app/Contents/Resources/AppIcon.icns": "icns",
    ...over,
  };
  return writeTarGz([...Object.entries(files).map(([n, d]) => file(n, d, n.endsWith("ebb") ? 0o755 : 0o644)), ...extra], 0);
};
const unpack = (gz: Buffer, pkg = ebb) => unpackTool(pkg, cfg.packages, ARCHIVE, gz, mkdtempSync(join(tmpdir(), "tool-")), agree);

test("an archive with the tool and its app unpacks both, the app checked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-"));
  const out = await unpackTool(ebb, cfg.packages, ARCHIVE, tree(), dir, agree);
  expect(out).toEqual({ binaries: ["ebb"], app: "ebb.app" });
  expect(existsSync(join(dir, "ebb"))).toBe(true);
  expect(existsSync(join(dir, "ebb.app/Contents/MacOS/ebb"))).toBe(true);
  expect(existsSync(join(dir, "README.md"))).toBe(false);
  const other = await unpack(tree({ "ebb.app/Contents/Info.plist": plist({ ...info, CFBundleShortVersionString: "0.0.1" }) }));
  expect(other.app).toBe("ebb.app");
});

test.each([
  ["a missing app", writeTarGz([file("ebb", MACHO, 0o755)], 0), /does not contain ebb.app/],
  ["an unlisted Mach-O beside the app", tree({ "helper": MACHO }), /helper, a Mach-O file not listed/],
  ["the app folder in a second spelling", tree({ "EBB.app/Contents/Resources/en.lproj/InfoPlist.strings": "x" }), /EBB.app/],
  ["a symlink out of the app", tree({}, [link("ebb.app/Contents/Resources/tool", "../../../ebb")]), /leaves ebb.app/],
  ["a symlink to the app's own folder", tree({}, [link("ebb.app/Contents/Resources/up", "../..")]), /leaves ebb.app/],
  ["a symlink that leaves the app through another one", tree({}, [link("ebb.app/Contents/Resources/deep/l", "../../../Contents"), link("ebb.app/Contents/Resources/deep/x", "l/../../ebb")]), /x that leaves ebb.app/],
  ["another bundle id", tree({ "ebb.app/Contents/Info.plist": plist({ ...info, CFBundleIdentifier: "com.o.Battistics" }) }), /com.o.Battistics, not com.o.ebb/],
  ["an update feed of its own", tree({ "ebb.app/Contents/Info.plist": plist({ ...info, SUFeedURL: "https://x.y/appcast.xml" }) }), /SUFeedURL/],
  ["a nested bundle outside the bundle id", tree({ "ebb.app/Contents/Helpers/H.app/Contents/Info.plist": plist({ CFBundleIdentifier: "com.o.Battistics.H" }) }), /com.o.Battistics.H/],
  ["something named like another app of the hub", tree({ "ebb.app/Contents/Resources/Battistics.app/x": "x" }), /Battistics.app/],
  ["a linked command that is not Mach-O", tree({ "ebb.app/Contents/MacOS/ebb": "#!/bin/sh\n" }), /app.binaries/],
])("refuses %s", async (_, gz, reason) => {
  await expect(unpack(gz)).rejects.toThrow(reason);
});

const LINUX = "ebb_1.2.0_linux_amd64.tar.gz";
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const withLinux = { ...ebb, assets: { ...ebb.assets, "linux-amd64": "ebb_{version}_linux_amd64.tar.gz" } };
const release = (linux: Buffer, mac = tree()) => {
  const dir = mkdtempSync(join(tmpdir(), "tool-release-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", ARCHIVE), mac);
  writeFileSync(join(dir, "assets", LINUX), linux);
  return dir;
};

test("beside Linux builds only the macOS archive is unpacked for signing; the Linux archive keeps its bytes", async () => {
  const linux = writeTarGz([file("ebb", ELF, 0o755), file("README.md", "# ebb\n")], 0);
  const dir = release(linux);
  const archives = await unpackArchives(withLinux, cfg.packages, "1.2.0", dir, agree);
  expect(archives).toEqual([{ asset: ARCHIVE, platform: "darwin-universal", dir: join(dir, "bin", ARCHIVE), binaries: ["ebb"], app: "ebb.app" }]);
  expect(readFileSync(join(dir, "assets", LINUX)).equals(linux)).toBe(true);
});

test("publishing replaces the macOS archive and its checksum only; the Linux archive and its line stay as they were", async () => {
  const linux = writeTarGz([file("ebb", ELF, 0o755)], 0);
  const dir = release(linux);
  const mac = readFileSync(join(dir, "assets", ARCHIVE));
  const archives = await unpackArchives(withLinux, cfg.packages, "1.2.0", dir, agree);
  const out = await toolOutputs({ archives, checksums: [{ sha256: sha256(mac), name: ARCHIVE }, { sha256: sha256(linux), name: LINUX }] }, dir, 0);
  expect(out.files.map((f) => f.name)).toEqual([ARCHIVE]);
  const lines = parseChecksums(out.sums.toString("utf8"));
  expect(lines.find((l) => l.name === LINUX)!.sha256).toBe(sha256(linux));
  expect(lines.find((l) => l.name === ARCHIVE)!.sha256).toBe(sha256(out.files[0]!.data));
  expect(readFileSync(join(dir, "assets", LINUX)).equals(linux)).toBe(true);
});

test("a tool without an app keeps today's checks: its Linux archive is not opened", async () => {
  const dir = release(Buffer.from("not a tar"), writeTarGz([file("ebb", MACHO, 0o755)], 0));
  const archives = await unpackArchives({ ...withLinux, app: undefined }, cfg.packages, "1.2.0", dir, agree);
  expect(archives).toEqual([{ asset: ARCHIVE, platform: "darwin-universal", dir: join(dir, "bin", ARCHIVE), binaries: ["ebb"] }]);
});

test.each([
  ["the app", [file("ebb", ELF, 0o755), file("ebb.app/Contents/Info.plist", plist(info))], /holds ebb.app/],
  ["the app in another spelling", [file("ebb", ELF, 0o755), file("EBB.app/x", "x")], /holds EBB.app/],
  ["no bare binary", [file("README.md", "x")], /does not contain ebb/],
  ["the binary as a symlink", [file("bin/ebb", ELF, 0o755), link("ebb", "bin/ebb")], /does not contain ebb/],
])("a Linux archive beside an app is refused when it holds %s", async (_, entries, reason) => {
  await expect(unpackArchives(withLinux, cfg.packages, "1.2.0", release(writeTarGz(entries, 0)), agree)).rejects.toThrow(reason);
});

test("the app checks read the configured identity, not the archive's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-"));
  await writeTree(readTarGz(tree()), dir);
  await expect(checkToolApp(join(dir, "ebb.app"), { ...ebb.app!, bundle_id: "com.o.other" }, cfg.packages, agree)).rejects.toThrow(/not com.o.other/);
  await expect(checkToolApp(join(dir, "ebb.app"), { ...ebb.app!, binaries: ["Contents/MacOS/missing"] }, cfg.packages, agree)).rejects.toThrow(/Contents\/MacOS\/missing/);
});

test("a tool's app is signed as its bundle id, with its own entitlements on its main executable only", () => {
  expect(toolBundle(ebb.app!)).toEqual({ bundle_id: "com.o.ebb", code: {} });
  expect(toolBundle({ ...ebb.app!, entitlements: ["com.apple.security.cs.allow-jit"] })).toEqual({
    bundle_id: "com.o.ebb",
    code: { ".": { entitlements: { "com.apple.security.cs.allow-jit": true } } },
  });
});

test("a tool's binaries and app are signed, verified, notarized together and the app stapled, in that order", async () => {
  process.env.RUNNER_TEMP = mkdtempSync(join(tmpdir(), "rt-"));
  const calls: string[] = [];
  const log = (step: string) => async (...args: unknown[]) => {
    calls.push(`${step} ${args.filter((a) => typeof a === "string" && a.includes("/")).join(" ")}`);
    return { items: ["."], identifiers: ["com.o.ebb"], dropped: [] } as never;
  };
  const steps = Object.fromEntries(Object.keys(toolSteps).map((k) => [k, log(k)])) as unknown as typeof toolSteps;
  const kc = { path: "", identity: "-", teamId: "TEAM000001", close: async () => {} };
  const item = { package: "ebb", tag: "v1.2.0", releaseId: 1, resume: false, before: [], checksums: [], status: "fetched" as const, archives: [{ asset: ARCHIVE, platform: "darwin-universal" as const, dir: "/w/a", binaries: ["ebb"], app: "ebb.app" }] };
  await signTool(kc, { p8Path: "/k.p8", keyId: "K", issuer: "I" }, "TEAM000001", ebb, item, bundleOwners(cfg.packages), steps);
  const root = join(process.env.RUNNER_TEMP, "tapster/ebb/v1.2.0/notary");
  expect(calls).toEqual([
    "signFile /w/a/ebb",
    "verifySigned /w/a/ebb",
    "signApp /w/a/ebb.app",
    "verifyApp /w/a/ebb.app",
    `copy /w/a ${root}/${ARCHIVE}`,
    `zipForNotary ${root} ${root}.zip`,
    `notarize ${root}.zip`,
    "stapleApp /w/a/ebb.app",
  ]);
});

test("a stapled app that Gatekeeper does not report as notarized is refused", async () => {
  const exec = (spctl: { code: number; stderr: string }) => async (cmd: string) => ({ ...(cmd === "spctl" ? spctl : { code: 0, stderr: "" }), stdout: "", bytes: Buffer.alloc(0) });
  await expect(stapleApp("/w/a/ebb.app", exec({ code: 0, stderr: "/w/a/ebb.app: accepted\nsource=Notarized Developer ID\n" }))).resolves.toBeUndefined();
  await expect(stapleApp("/w/a/ebb.app", exec({ code: 0, stderr: "/w/a/ebb.app: accepted\nsource=Developer ID\n" }))).rejects.toThrow(/not accepted by Gatekeeper/);
  await expect(stapleApp("/w/a/ebb.app", exec({ code: 3, stderr: "source=Notarized Developer ID\n" }))).rejects.toThrow(/not accepted by Gatekeeper/);
});

const sh = (args: string[]) => {
  const r = Bun.spawnSync(args, { stderr: "pipe", stdout: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${args[0]} failed: ${r.stderr.toString()}`);
  return r.stdout.toString() + r.stderr.toString();
};

test.skipIf(process.platform !== "darwin")("the signed app goes back into the archive and still verifies after unpacking", async () => {
  const work = mkdtempSync(join(tmpdir(), "tool-build-"));
  writeFileSync(join(work, "m.c"), "int main(void){return 0;}\n");
  sh(["/usr/bin/clang", "-o", join(work, "ebb"), join(work, "m.c")]);
  const bin = readFileSync(join(work, "ebb"));
  const original = tree({ ebb: bin, "ebb.app/Contents/MacOS/ebb": bin });
  const dir = mkdtempSync(join(tmpdir(), "tool-"));
  const unpacked = await unpackTool(ebb, cfg.packages, ARCHIVE, original, dir, agree);
  const app = join(dir, "ebb.app");
  const signed = await signApp({ path: "", identity: "-", teamId: "", close: async () => {} }, app, toolBundle({ ...ebb.app!, entitlements: ["com.apple.security.cs.allow-jit"] }), "TEAM000001", bundleOwners(cfg.packages));
  expect(signed.identifiers).toEqual(["com.o.ebb"]);
  expect(sh(["/usr/bin/codesign", "-dv", app])).toContain("Identifier=com.o.ebb");
  expect(sh(["/usr/bin/codesign", "-d", "--entitlements", "-", "--xml", app])).toContain("com.apple.security.cs.allow-jit");
  const repacked = await repackTool(original, { asset: ARCHIVE, platform: "darwin-universal", dir, ...unpacked }, 0);
  const entries = readTarGz(repacked);
  const before = new Map(readTarGz(original).map((e) => [e.name, e.data]));
  expect(entries.find((e) => e.name === "README.md")!.data.equals(before.get("README.md")!)).toBe(true);
  expect(entries.some((e) => e.name === "ebb.app/Contents/_CodeSignature/CodeResources")).toBe(true);
  expect(entries.find((e) => e.name === "ebb.app/Contents/MacOS/ebb")!.data.equals(bin)).toBe(false);
  const again = mkdtempSync(join(tmpdir(), "tool-again-"));
  await writeTree(entries, again);
  sh(["/usr/bin/codesign", "--verify", "--strict", "--deep", join(again, "ebb.app")]);
}, 60_000);

test("stapling waits for Apple's ticket and tries again", async () => {
  const calls: string[] = [];
  const waits: number[] = [];
  let staples = 0;
  const exec = async (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${args.slice(0, 2).join(" ")}`);
    const late = cmd === "xcrun" && args[1] === "staple" && ++staples < 3;
    return { code: late ? 68 : 0, stdout: late ? "CloudKit query failed\n" : "", stderr: cmd === "spctl" ? "source=Notarized Developer ID\n" : "", bytes: Buffer.alloc(0) };
  };
  await stapleApp("/w/a/ebb.app", exec, async (ms) => void waits.push(ms));
  expect(calls.filter((c) => c === "xcrun stapler staple")).toHaveLength(3);
  expect(calls).toContain("xcrun stapler validate");
  expect(waits).toHaveLength(2);
});

test("stapling gives up after its tries and says what stapler printed", async () => {
  const exec = async () => ({ code: 68, stdout: "CloudKit query failed\n", stderr: "", bytes: Buffer.alloc(0) });
  const err = await stapleApp("/w/a/ebb.app", exec, async () => {}).catch((e) => e);
  expect(String(err.message)).toMatch(/ebb\.app/);
  expect(err.fix).toMatch(/CloudKit query failed/);
});

test("fetch keeps the bundle ids of invalid entries reserved, in apps and in the apps of tools", async () => {
  const battistics = cfg.packages[1]!;
  const helper = (app: string, id: string) => file(`${app}/Contents/Helpers/H.app/Contents/Info.plist`, plist({ CFBundleIdentifier: id, CFBundleExecutable: "H" }));
  const appInfo = { CFBundleIdentifier: "com.o.Battistics", CFBundleExecutable: "Battistics", CFBundleName: "Battistics", CFBundleShortVersionString: "1.2.0", CFBundleVersion: "1.2.0", LSMinimumSystemVersion: "14.0" };
  const appArchive = writeTarGz([file("Battistics.app/Contents/Info.plist", plist(appInfo)), file("Battistics.app/Contents/MacOS/Battistics", MACHO, 0o755), helper("Battistics.app", "com.o.Battistics.Usage.helper")], 0);
  const toolArchive = tree({}, [helper("ebb.app", "com.o.ebb.Usage.helper")]);
  const fetched = (name: string, data: Buffer) => {
    const dir = mkdtempSync(join(tmpdir(), "fetched-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", name), data);
    return dir;
  };
  const ctx = { hub: "o/homebrew-tap", owner: "o", config: cfg, invalid: [], workspace: "/tmp" };
  const usage = { name: "usage", repo: "o/usage", reason: "r", fix: "f", bundleIds: ["com.o.Battistics.Usage", "com.o.ebb.Usage"] };
  const unpack = (invalid: (typeof usage)[], pkg: (typeof cfg.packages)[number], name: string, data: Buffer) =>
    unpackFetched({ ...ctx, invalid }, pkg, "v1.2.0", fetched(name, data), "2026-12-01T00:00:00Z", agree);
  expect((await unpack([], ebb, ARCHIVE, toolArchive)).archives).toHaveLength(1);
  expect((await unpack([], battistics, "Battistics-1.2.0.app.tar.gz", appArchive)).app?.facts.version).toBe("1.2.0");
  await expect(unpack([usage], ebb, ARCHIVE, toolArchive)).rejects.toThrow(/com.o.ebb.Usage of usage/);
  await expect(unpack([usage], battistics, "Battistics-1.2.0.app.tar.gz", appArchive)).rejects.toThrow(/com.o.Battistics.Usage of usage/);
});

test("disk images reject universal inputs and mismatched nested Mach-O code", async () => {
  const yaml = `version: 1
tap: o/tap
packages:
  - name: tool
    repo: o/tool
    binaries: [ebb]
    app: { name: ebb.app, bundle_id: com.o.ebb, disk_images: true }
    assets: { darwin-arm64: "tool_arm.tar.gz", darwin-amd64: "tool_intel.tar.gz" }`;
  expect(() => parseConfig(yaml.replace("darwin-arm64", "darwin-universal"), "o")).toThrow(/disk_images/);
  expect(() => parseConfig(yaml.replace("tool_intel", "tool_arm"), "o")).toThrow();
  const pkg = parseConfig(yaml, "o").packages[0] as CliPackage;
  const draft = {
    id: 1, tag_name: "v1.2.3", draft: true, prerelease: false, created_at: "", published_at: null, upload_url: "",
    assets: ["checksums.txt", "tool-macos-arm64.dmg"].map((name, id) => ({ name, id, size: 10, state: "uploaded", digest: null, browser_download_url: "" })),
  };
  expect(draftStatus(draft, pkg, []).kind).toBe("invalid");
  const arm = Buffer.concat([MACHO, Buffer.alloc(24)]);
  const intel = Buffer.from(arm);
  intel.writeUInt32LE(0x01000007, 4);
  const attempt = (main: Buffer) => unpackTool(pkg, [pkg], "tool_arm.tar.gz", tree({ ebb: arm, "ebb.app/Contents/MacOS/ebb": main }),
    mkdtempSync(join(tmpdir(), "image-")), agree, [], "darwin-arm64");
  await expect(attempt(intel)).rejects.toThrow(/thin darwin-arm64/);
  expect((await attempt(arm)).app).toBe("ebb.app");
});

test("the signed images are included in the release checksums", async () => {
  const dir = mkdtempSync(join(tmpdir(), "out-"));
  const images = ["arm64", "x86_64"].map((arch) => {
    const name = `tool-macos-${arch}.dmg`;
    const path = join(dir, name);
    writeFileSync(path, arch);
    return { name, path };
  });
  const out = await toolOutputs({ archives: [], checksums: [] }, dir, 0, images);
  expect(out.files.map((f) => f.name)).toEqual(images.map((i) => i.name));
  expect(parseChecksums(out.sums.toString())).toEqual(out.files.map((f) => ({ name: f.name, sha256: sha256(f.data) })));
});
