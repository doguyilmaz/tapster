import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { addOptions, addProject, addTarget, prepare } from "../src/cli/add";
import { hubEntries } from "../src/cli/hubpr";
import { parseHub } from "../src/config";
import { GitHub } from "../src/github";
import { run } from "../src/run";
import { rulesetBodies } from "../src/rulesets";
import { FakeHub } from "./helpers/fakehub";

const base = mkdtempSync(join(tmpdir(), "second-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const KEY = `${"A".repeat(43)}=`;
const AIMS = `
  - name: aims
    repo: octo/aims
    binaries: [aims]
    assets: { linux-amd64: "aims_{version}_linux_amd64.tar.gz" }
`;
const USAGE = `
  - name: aims-usage
    repo: octo/aims
    kind: app
    app: Aims Usage.app
    bundle_id: com.octo.aims.usage
    assets: { darwin-arm64: "Aims-Usage-{version}.app.tar.gz" }
    dmg: { name: "Aims-Usage-{version}.dmg" }
    sparkle: { key: aimsusage, feed: aims-usage.xml, public_key: "${KEY}" }
`;
const yml = (packages: string) => `version: 1\ntap: octo/tap\npackages:${packages}`;
const FLOW = `on: { push: { tags: ["v*"] } }
jobs:
  release:
    runs-on: ubuntu-24.04
    steps:
      - uses: goreleaser/goreleaser-action@v6
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`;
const XCODEGEN = `name: AimsUsage
targets:
  AimsUsage:
    type: application
    info:
      properties:
        SUFeedURL: https://github.com/octo/aims/releases/latest/download/aims-usage.xml
        SUPublicEDKey: ${KEY}
    settings: { base: { PRODUCT_BUNDLE_IDENTIFIER: com.octo.aims.usage, PRODUCT_NAME: Aims Usage } }
`;

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

// A Go CLI the hub publishes already, with tapster's release workflow committed and a Mac app in macos/AimsUsage.
async function clone(name: string, app: Record<string, string> = { "macos/AimsUsage/project.yml": XCODEGEN }): Promise<string> {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  await run("git", ["-C", dir, "init", "-q", "-b", "main"]);
  await run("git", ["-C", dir, "remote", "add", "origin", "git@github.com:octo/aims.git"]);
  write(dir, { "go.mod": "module github.com/octo/aims\n", ".goreleaser.yaml": "version: 2\nbuilds:\n  - binary: aims\n", ".github/workflows/release.yml": FLOW });
  await prepare(dir, "octo/aims", "aims", addOptions([]));
  write(dir, app);
  await run("git", ["-C", dir, "add", "-A"]);
  await run("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "Start"]);
  return dir;
}

function hubWith(fake: FakeHub, packages: string) {
  const env = { policies: ["main"], custom: true, vars: new Map([["TAPSTER_APP_SLUG", "tapster-octo-tap"]]), secrets: new Set<string>() };
  fake.repo("aims", { description: "Switch between AI accounts", rulesets: rulesetBodies(false).map((r, i) => ({ ...r, id: i + 1 })) });
  return fake.repo("homebrew-tap", { env, files: new Map([["tapster.yml", yml(packages)]]) });
}

const facts = { slug: "tapster-octo-tap", apple: true };

test("a proposed entry for a second package of a listed repository is its own package, told apart by name", async () => {
  const fake = new FakeHub("octo");
  const hub = fake.repo("homebrew-tap", { files: new Map([["tapster.yml", yml(AIMS)]]) });
  hub.branches.set("tapster-add-aims-usage", new Map([["tapster.yml", yml(`${AIMS}${USAGE}`)]]));
  hub.branches.set("tapster-add-aims", new Map([["tapster.yml", yml(AIMS)]]));
  hub.pulls.push({ number: 8, head: "tapster-add-aims-usage", html_url: "https://github.com/octo/homebrew-tap/pull/8", title: "Add aims-usage" });
  hub.pulls.push({ number: 9, head: "tapster-add-aims", html_url: "https://github.com/octo/homebrew-tap/pull/9", title: "Add aims" });
  const entries = await hubEntries(new GitHub("t", fake.fetch, async () => {}, "user"), "octo/homebrew-tap");
  expect(entries.map((e) => [e.name, e.repo, e.kind, e.state, e.pr])).toEqual([
    ["aims", "octo/aims", "go", "merged", null],
    ["aims-usage", "octo/aims", "app", "proposed", "https://github.com/octo/homebrew-tap/pull/8"],
  ]);
});

test("add in a listed repository proposes an app the hub does not list as a new package and keeps the release workflow", async () => {
  const fake = new FakeHub("octo");
  const hub = hubWith(fake, AIMS);
  const dir = await clone("adds");
  const flow = readFileSync(join(dir, ".github/workflows/release.yml"), "utf8");
  const goreleaser = readFileSync(join(dir, ".goreleaser.yaml"), "utf8");
  const lines: string[] = [];
  const added = await addProject(new GitHub("t", fake.fetch, async () => {}, "user"), dir, "octo/aims", "octo/homebrew-tap", facts, addOptions([]), (l) => lines.push(l));
  const said = lines.join("\n");
  expect(said).toContain("aims-usage is a new package of octo/aims, beside aims; tapster found Aims Usage.app in macos/AimsUsage");
  expect(said).toContain("every release must carry the files of all of them");
  expect(said).toContain("kept .github/workflows/release.yml");
  expect(said).toContain('-czf "Aims-Usage-${TAG#v}.app.tar.gz" "Aims Usage.app"');
  expect(said).toContain("checksums.txt");
  expect(said).toContain("attest");
  expect(said).toContain("ring the hub's doorbell once, after every file is attached");
  expect(said).toContain("the hub does not hold the Sparkle key aimsusage yet and cannot publish aims-usage without it");
  expect(added.sparkle).toEqual({ label: "aimsusage", publicKey: KEY });
  expect(said).not.toContain("already has the entry for aims");
  expect(readFileSync(join(dir, ".github/workflows/release.yml"), "utf8")).toBe(flow);
  expect(readFileSync(join(dir, ".goreleaser.yaml"), "utf8")).toBe(goreleaser);
  expect(added.files).toEqual([]);
  expect(added.pr).toBe(hub.pulls[0]!.html_url);
  expect(hub.pulls.map((p) => p.head)).toEqual(["tapster-add-aims-usage"]);
  expect(hub.files!.get("tapster.yml")).toBe(yml(AIMS));
  const proposed = hub.branches.get("tapster-add-aims-usage")!.get("tapster.yml")!;
  expect(proposed.startsWith(yml(AIMS))).toBe(true);
  const { config, invalid } = parseHub(proposed, "octo");
  expect(invalid).toEqual([]);
  expect(config.packages.map((p) => [p.name, p.repo, p.kind])).toEqual([["aims", "octo/aims", "go"], ["aims-usage", "octo/aims", "app"]]);
  expect((parse(proposed) as { packages: Record<string, unknown>[] }).packages[1]).toMatchObject({ app: "Aims Usage.app", bundle_id: "com.octo.aims.usage", assets: { "darwin-arm64": "Aims-Usage-{version}.app.tar.gz" }, sparkle: { key: "aimsusage", feed: "aims-usage.xml" } });
});

test("add asks for no Sparkle key the hub holds and still asks once the entry is proposed or merged", async () => {
  const gh = (fake: FakeHub) => new GitHub("t", fake.fetch, async () => {}, "user");
  const stored = new FakeHub("octo");
  hubWith(stored, AIMS).env!.secrets.add("SPARKLE_KEY_AIMSUSAGE");
  const lines: string[] = [];
  const first = await addProject(gh(stored), await clone("stored"), "octo/aims", "octo/homebrew-tap", facts, addOptions([]), (l) => lines.push(l));
  expect(first.sparkle).toBeNull();
  expect(lines.join("\n")).not.toContain("the hub does not hold the Sparkle key");
  const waiting = new FakeHub("octo");
  const hub = hubWith(waiting, " []\n");
  const dir = join(base, "waiting");
  write(dir, { "project.yml": XCODEGEN });
  await run("git", ["-C", dir, "init", "-q", "-b", "main"]);
  await run("git", ["-C", dir, "remote", "add", "origin", "git@github.com:octo/aims.git"]);
  const proposed = await addProject(gh(waiting), dir, "octo/aims", "octo/homebrew-tap", facts, addOptions([]), () => {});
  expect(proposed.pr).toBe(hub.pulls[0]!.html_url);
  const again = await addProject(gh(waiting), dir, "octo/aims", "octo/homebrew-tap", facts, addOptions([]), () => {});
  expect(again).toMatchObject({ pr: proposed.pr, entry: null, sparkle: { label: "aims", publicKey: KEY } });
  hub.files!.set("tapster.yml", hub.branches.get("tapster-add-aims")!.get("tapster.yml")!);
  hub.pulls.length = 0;
  const merged = await addProject(gh(waiting), dir, "octo/aims", "octo/homebrew-tap", facts, addOptions([]), () => {});
  expect(merged).toMatchObject({ pr: null, entry: null, sparkle: { label: "aims", publicKey: KEY } });
});

test("add for a package the hub lists already keeps today's answer, beside a second package", async () => {
  const fake = new FakeHub("octo");
  const hub = hubWith(fake, `${AIMS}${USAGE}`);
  const dir = await clone("listed");
  const lines: string[] = [];
  const added = await addProject(new GitHub("t", fake.fetch, async () => {}, "user"), dir, "octo/aims", "octo/homebrew-tap", facts, addOptions([]), (l) => lines.push(l));
  expect(lines.join("\n")).toContain("octo/homebrew-tap already has the entry for aims; tapster leaves it as it is");
  expect(lines.join("\n")).not.toContain("new package");
  expect(added).toMatchObject({ pr: null, entry: null });
  expect(hub.pulls).toEqual([]);
});

test("a second package's entry names the release workflow of the packages it shares the repository with", async () => {
  const dir = await clone("named");
  const entries = [{ name: "aims", repo: "octo/aims", kind: "go" as const, workflow: "build.yml", protection: "on", description: null, state: "merged" as const, pr: null }];
  const target = addTarget(dir, "octo/aims", entries);
  expect(target).toMatchObject({ name: "aims-usage", existing: undefined, sibling: { workflow: "build.yml", others: ["aims"], app: { at: "macos/AimsUsage" } } });
  const prepared = await prepare(dir, "octo/aims", target.name, addOptions([]), true, async () => {}, undefined, target.sibling);
  expect(prepared.entry).toContain("\n    workflow: build.yml");
  expect(prepared.files).toEqual([".github/workflows/build.yml"]);
  expect(prepared.notes.join("\n")).toContain("wrote .github/workflows/build.yml");
  expect(addTarget(dir, "octo/aims", [...entries, { name: "aims-usage", repo: "octo/aims", kind: "app", workflow: "build.yml", protection: "on", description: null, app: { name: "Aims Usage.app", bundleIds: ["com.octo.aims.usage"], feed: "aims-usage.xml" }, state: "merged", pr: null }])).toMatchObject({ name: "aims", sibling: null });
  expect(addTarget(dir, "octo/other", entries)).toMatchObject({ name: "other", existing: undefined, sibling: null });
});

test("a SwiftPM app with Sparkle is a new package whose bundle id and key are left to fill in", async () => {
  const swift = `let package = Package(\n  name: "AimsUsage",\n  products: [.executable(name: "AimsUsage", targets: ["AimsUsage"])],\n  dependencies: [.package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.10.1")]\n)\n`;
  const dir = await clone("swiftpm", { "macos/AimsUsage/Package.swift": swift });
  const fake = new FakeHub("octo");
  const hub = hubWith(fake, AIMS);
  const lines: string[] = [];
  await addProject(new GitHub("t", fake.fetch, async () => {}, "user"), dir, "octo/aims", "octo/homebrew-tap", facts, addOptions([]), (l) => lines.push(l));
  const said = lines.join("\n");
  expect(said).toContain("aims-usage is a new package of octo/aims");
  expect(said).toContain("macos/AimsUsage/Package.swift names neither the bundle id nor the Sparkle feed");
  expect(said).toContain("the hub entry was not proposed");
  expect(said).toContain("    bundle_id: <bundle id>");
  expect(hub.pulls).toEqual([]);
  const listed = [{ name: "aims", repo: "octo/aims", kind: "go" as const, workflow: "release.yml", protection: "on", description: null, state: "merged" as const, pr: null }, { name: "aims-usage", repo: "octo/aims", kind: "app" as const, workflow: "release.yml", protection: "on", description: null, app: { name: "Aims Usage.app", bundleIds: ["com.octo.aims.usage"], feed: "appcast.xml" }, state: "merged" as const, pr: null }];
  expect(addTarget(dir, "octo/aims", listed)).toMatchObject({ name: "aims", sibling: null });
});

test("a SwiftPM app completed by the user gets a full entry and the hub proposes it", async () => {
  const swift = `let package = Package(\n  name: "AimsUsage",\n  products: [.executable(name: "AimsUsage", targets: ["AimsUsage"])],\n  dependencies: [.package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.10.1")]\n)\n`;
  const dir = await clone("swiftpm-filled", { "macos/AimsUsage/Package.swift": swift });
  const fake = new FakeHub("octo");
  const hub = hubWith(fake, AIMS);
  const lines: string[] = [];
  const asked: string[] = [];
  const fill = async (app: Parameters<Parameters<typeof addProject>[7] & {}>[0], name: string) => {
    asked.push(`${app.name} ${name}`);
    return { ...app, name: "Aims Usage", bundleId: "com.octo.aims.usage", universal: true, publicKey: KEY, keyStored: true };
  };
  await addProject(new GitHub("t", fake.fetch, async () => {}, "user"), dir, "octo/aims", "octo/homebrew-tap", facts, addOptions([]), (l) => lines.push(l), fill);
  expect(asked).toEqual(["AimsUsage aims-usage"]);
  const said = lines.join("\n");
  expect(said).not.toContain("names neither the bundle id");
  expect(said).toContain("the hub holds the Sparkle key aimsusage");
  expect(said).toContain('-czf "Aims-Usage-${TAG#v}.app.tar.gz" "Aims Usage.app"');
  expect(hub.pulls.length).toBe(1);
  const proposed = parseHub(hub.branches.get("tapster-add-aims-usage")!.get("tapster.yml")!, "octo");
  expect(proposed.invalid).toEqual([]);
  expect(proposed.config.packages.find((p) => p.name === "aims-usage")).toMatchObject({ app: "Aims Usage.app", bundle_id: "com.octo.aims.usage", assets: { "darwin-universal": "Aims-Usage-{version}.app.tar.gz" }, dmg: { name: "Aims-Usage-{version}.dmg" }, sparkle: { key: "aimsusage", public_key: KEY } });
});
