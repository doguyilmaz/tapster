import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingIds } from "../src/action/pending";
import { judgeItems, pendingWork } from "../src/action/check";
import { ownAssets } from "../src/action/fetch";
import { publishMode } from "../src/action/publish";
import { recoverPublishing } from "../src/action/render";
import { carryCheck } from "../src/appcheck";
import { writeTarGz } from "../src/archive";
import { parseChecksums, sha256, writeChecksums } from "../src/checksums";
import { type AppPackage, type HubConfig, type InvalidPackage, parseConfig, parseHub, sharedName } from "../src/config";
import { clearNotes, noteIn, noteOutcome, withNote } from "../src/draftnote";
import { GitHubError } from "../src/errors";
import type { Asset, GitHub, Release, Repo } from "../src/github";
import { resetMaskForTests } from "../src/mask";
import { firstReleases, holdShared } from "../src/plan";
import { holdsExactly } from "../src/publish";
import { resetReportForTests, rowsForTests } from "../src/report";
import { emptyState, parseState, upsert } from "../src/state";
import { type Fetched, loadManifest, saveManifest, workdir } from "../src/workdir";

const AIMS = `  - name: aims
    repo: o/aims
    binaries: [aims]
    assets:
      darwin-arm64: "aims_{version}_darwin_arm64.tar.gz"
      linux-amd64: "aims_{version}_linux_amd64.tar.gz"
`;
const USAGE = `  - name: aims-usage
    repo: o/aims
    kind: app
    app: Aims Usage.app
    bundle_id: com.o.aims.usage
    assets: { darwin-universal: "Aims-Usage-{version}-universal.tar.gz" }
    dmg: { name: "Aims-Usage-{version}.dmg" }
    sparkle: { key: main, public_key: "${"A".repeat(43)}=" }
`;
const hubYaml = (...pkgs: string[]) => `version: 1\ntap: o/tap\npackages:\n${pkgs.join("")}`;
const shared = parseConfig(hubYaml(AIMS, USAGE), "o");
const alone = parseConfig(hubYaml(AIMS), "o");

const CLI_DARWIN = "aims_0.8.0_darwin_arm64.tar.gz";
const CLI_LINUX = "aims_0.8.0_linux_amd64.tar.gz";
const APP_ARCHIVE = "Aims-Usage-0.8.0-universal.tar.gz";

test("packages of one repository may share its releases, but not a file name", () => {
  expect(shared.packages.map((p) => p.name)).toEqual(["aims", "aims-usage"]);
  const twin = `  - name: aims-extra\n    repo: o/AIMS\n    binaries: [extra]\n    assets: { linux-amd64: "aims_{version}_linux_amd64.tar.gz" }\n`;
  const { invalid } = parseHub(hubYaml(AIMS, twin), "o");
  expect(invalid.map((i) => i.reason)).toEqual([
    "aims and aims-extra share o/aims and both name aims_1.0.0_linux_amd64.tar.gz on its releases",
    "aims-extra and aims share o/AIMS and both name aims_1.0.0_linux_amd64.tar.gz on its releases",
  ]);
});

test("each package checks only its own files; a file no package claims is still refused", () => {
  const [cli, app] = shared.packages as [HubConfig["packages"][number], AppPackage];
  const names = [CLI_DARWIN, CLI_LINUX, APP_ARCHIVE, "checksums.txt"].map((name) => ({ name }));
  expect(ownAssets(names, cli, shared.packages, "0.8.0").map((a) => a.name)).toEqual([CLI_DARWIN, CLI_LINUX, "checksums.txt"]);
  expect(ownAssets(names, app, shared.packages, "0.8.0").map((a) => a.name)).toEqual([APP_ARCHIVE, "checksums.txt"]);
  expect(() => carryCheck(ownAssets(names, app, shared.packages, "0.8.0"), [], app, "0.8.0")).not.toThrow();
  const extra = [...names, { name: "extra.zip" }];
  expect(ownAssets(extra, cli, shared.packages, "0.8.0").map((a) => a.name)).toContain("extra.zip");
  expect(() => carryCheck(ownAssets(extra, app, shared.packages, "0.8.0"), [], app, "0.8.0")).toThrow(/extra\.zip/);
  expect(ownAssets(names, alone.packages[0]!, alone.packages, "0.8.0")).toEqual(names);
});

test("a file two packages name only at the release's version is refused, not left unchecked", () => {
  const fixed = `  - name: aims-extra\n    repo: o/aims\n    binaries: [extra]\n    assets: { linux-amd64: "aims_2.0.0_linux_amd64.tar.gz" }\n`;
  const config = parseConfig(hubYaml(AIMS, fixed), "o");
  const [cli, extra] = config.packages as [HubConfig["packages"][number], HubConfig["packages"][number]];
  const names = ["aims_2.0.0_darwin_arm64.tar.gz", "aims_2.0.0_linux_amd64.tar.gz", "checksums.txt"].map((name) => ({ name }));
  expect(sharedName(cli, config.packages, "1.0.0")).toBeUndefined();
  expect(sharedName(cli, config.packages, "2.0.0")).toEqual({ name: "aims_2.0.0_linux_amd64.tar.gz", other: "aims-extra" });
  expect(() => ownAssets(names, cli, config.packages, "2.0.0")).toThrow(/aims and aims-extra share o\/aims and both name aims_2.0.0_linux_amd64.tar.gz/);
  expect(() => ownAssets(names, extra, config.packages, "2.0.0")).toThrow(/aims-extra and aims/);
  expect(ownAssets(names, cli, config.packages, "1.0.0").map((a) => a.name)).toEqual(names.map((a) => a.name).filter((n) => !n.includes("linux")));
});

test("the work limit takes whole releases, so a shared release is not cut in two", () => {
  const a = { package: "aims", tag: "v0.8.0", releaseId: 7, resume: false };
  const b = { ...a, package: "aims-usage" };
  const singles = Array.from({ length: 60 }, (_, i) => ({ package: `p${i}`, tag: "v1.0.0", releaseId: i, resume: false }));
  expect(firstReleases(singles, shared.packages, 50)).toEqual(singles.slice(0, 50));
  const mixed = [...singles.slice(0, 49), a, singles[49]!, b];
  expect(firstReleases(mixed, shared.packages, 50)).toEqual(singles.slice(0, 49));
  expect(firstReleases([a, ...singles.slice(0, 3), b], shared.packages, 2)).toEqual([a, b]);
  expect(firstReleases([singles[0]!, a, b], shared.packages, 2)).toEqual([singles[0]!]);
  expect(firstReleases([a, b, singles[0]!], shared.packages, 1)).toEqual([singles[0]!]);
});

test("a package waits until every package of its release is ready", () => {
  const a = { package: "aims", tag: "v0.8.0", releaseId: 7, resume: false };
  const b = { ...a, package: "aims-usage" };
  expect(holdShared([a], shared.packages)).toEqual({ items: [], held: [{ item: a, missing: ["aims-usage"] }] });
  expect(holdShared([a, b], shared.packages)).toEqual({ items: [a, b], held: [] });
  expect(holdShared([a, { ...b, releaseId: 8 }], shared.packages).held).toHaveLength(2);
  expect(holdShared([a], alone.packages)).toEqual({ items: [a], held: [] });
});

test("notes of packages that share a draft do not erase each other", () => {
  const one = withNote("notes", "aims-usage reason", "aims-usage");
  const both = withNote(one, "aims reason", "aims");
  expect(both).toContain("aims-usage: aims-usage reason");
  expect(both).toContain("aims: aims reason");
  expect(noteIn(both)).toBe("tapster will not publish this draft: aims: aims reason; aims-usage: aims-usage reason");
  const cleared = withNote(both, null, "aims");
  expect(cleared).toBe(one);
  expect(withNote(cleared, null, "aims-usage")).toBe("notes");
  expect(withNote(withNote("notes", "x"), null, "aims")).toBe(withNote("notes", "x"));
});

test("failed notes of two packages on one draft are announced once, not again on every run", () => {
  const now = Date.parse("2026-12-04T00:00:00Z");
  const note = (reason: string) => ({ kind: "invalid" as const, reason, since: null });
  const first = noteOutcome(note("aims reason"), "notes", now, "aims");
  const second = noteOutcome(note("usage reason"), first.body, now, "aims-usage");
  expect([first.result, second.result]).toEqual(["failed", "failed"]);
  const body = second.body!;
  const again = [noteOutcome(note("aims reason"), body, now, "aims"), noteOutcome(note("usage reason"), body, now, "aims-usage")];
  expect(again.map((o) => [o.result, o.body])).toEqual([["known", null], ["known", null]]);
  const changed = noteOutcome(note("aims other"), body, now, "aims");
  expect(changed.result).toBe("failed");
  expect(changed.body!.indexOf("aims-usage: usage reason")).toBeLessThan(changed.body!.indexOf("aims: aims other"));
});

const digest = (data: Buffer) => `sha256:${sha256(data)}`;

class FakeGitHub {
  files = new Map<number, Buffer>();
  assets: Asset[] = [];
  draft = true;
  tag = "v0.8.0";
  onPublish: (() => void) | null = null;
  failAt: string | null = null;
  log: string[] = [];
  commits: string[] = [];
  state: string | null = null;
  private next = 100;
  config = hubYaml(AIMS, USAGE);
  checkpoint: string | null = null;
  written: string[] = [];
  private tree: { path: string; content: string }[] = [];
  private message = "";

  constructor(initial: Record<string, Buffer>) {
    for (const [name, data] of Object.entries(initial)) this.add(name, data);
  }
  add(name: string, data: Buffer): Asset {
    const id = this.next++;
    const asset: Asset = { id, name, size: data.length, state: "uploaded", digest: digest(data), browser_download_url: `https://dl/${name}` };
    this.files.set(id, data);
    this.assets.push(asset);
    return asset;
  }
  release(): Release {
    return { id: 7, tag_name: this.tag, draft: this.draft, prerelease: false, created_at: "2026-12-01T00:00:00Z", published_at: null, upload_url: "u{?name}", assets: this.assets.map((a) => ({ ...a })) };
  }
  byName(name: string): Buffer | undefined {
    const a = this.assets.find((x) => x.name === name);
    return a ? this.files.get(a.id) : undefined;
  }
  getRelease = async () => this.release();
  listReleases = async () => [this.release()];
  getRepo = async (): Promise<Repo> => ({ id: 1, private: true, description: null, html_url: "https://github.com/o/aims", default_branch: "main" });
  downloadAsset = async (_repo: string, id: number) => this.files.get(id)!;
  uploadAsset = async (_r: Release, name: string, data: Uint8Array) => {
    this.log.push(`upload ${name}`);
    return this.add(name, Buffer.from(data));
  };
  deleteAsset = async (_repo: string, id: number) => {
    this.log.push(`delete ${this.assets.find((a) => a.id === id)!.name}`);
    this.assets = this.assets.filter((a) => a.id !== id);
  };
  renameAsset = async (_repo: string, id: number, name: string) => {
    this.log.push(`rename ${name}`);
    if (this.failAt === `rename ${name}`) throw new Error("the connection dropped");
    const a = this.assets.find((x) => x.id === id)!;
    a.name = name;
    return a;
  };
  updateRelease = async (_repo: string, _id: number, _tag: string, patch: { draft?: boolean }) => {
    this.log.push(`update draft=${patch.draft}`);
    if (patch.draft === false) this.draft = false;
    this.onPublish?.();
    return this.release();
  };
  json = async (method: string, url: string, body?: { message?: string; tree?: { path: string; content: string }[] }) => {
    if (url.includes("/contents/")) {
      const text = url.includes("pending.json") ? this.checkpoint : url.includes("tapster.yml") ? this.config : this.state;
      if (text === null) throw new GitHubError("not found", "", 404);
      return { content: Buffer.from(text).toString("base64") };
    }
    if (url.endsWith("/git/matching-refs/heads/tapster-pending")) {
      return [{ ref: "refs/heads/tapster-pending-other/10" }, ...(this.checkpoint ? [{ ref: "refs/heads/tapster-pending/7" }] : [])];
    }
    if (url.endsWith("/git/ref/heads/tapster-pending/7")) {
      if (!this.checkpoint) throw new GitHubError("not found", "", 404);
      return { object: { sha: "checkpoint" } };
    }
    if (url.endsWith("/git/refs") || url.endsWith("/git/refs/heads/tapster-pending/7")) {
      this.checkpoint = method === "DELETE" ? null : this.tree[0]!.content;
      return {};
    }
    if (url.includes("/git/ref/heads/main")) return { object: { sha: "head" } };
    if (url.includes("/git/commits/")) return { tree: { sha: "tree" } };
    if (url.endsWith("/git/trees")) {
      this.tree = body!.tree!;
      return { sha: "t" };
    }
    if (url.endsWith("/git/commits")) {
      this.message = body!.message!;
      return { sha: this.tree[0]?.path === "pending.json" ? "checkpoint" : "c" };
    }
    if (method === "PATCH" && url.includes("/git/refs/heads/main")) {
      if (this.failAt === "main") throw new Error("main was unreachable");
      this.commits.push(this.message);
      this.written = this.tree.map((f) => f.path);
      this.state = this.tree.find((f) => f.path === ".tapster/state.json")!.content;
      return {};
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
}

const unsignedTar = writeTarGz([{ name: "aims", type: "file", mode: 0o755, data: Buffer.from("unsigned") }], 0);
const linuxTar = writeTarGz([{ name: "aims", type: "file", mode: 0o755, data: Buffer.from("linux") }], 0);
const appTar = Buffer.from("app archive");
const dmg = Buffer.from("signed dmg");
const feed = Buffer.from("<rss/>");

function draft(withApp: boolean) {
  const initial: Record<string, Buffer> = { [CLI_DARWIN]: unsignedTar, [CLI_LINUX]: linuxTar, ...(withApp ? { [APP_ARCHIVE]: appTar } : {}) };
  const sums = Buffer.from(writeChecksums(Object.entries(initial).map(([name, data]) => ({ name, sha256: sha256(data) }))));
  return new FakeGitHub({ ...initial, "checksums.txt": sums });
}

async function manifest(gh: FakeGitHub, appStatus: Fetched["status"] | null, appTag = "v0.8.0"): Promise<void> {
  const before = gh.release().assets;
  const checksums = parseChecksums(gh.byName("checksums.txt")!.toString("utf8"));
  const dir = join(workdir(), "aims", "v0.8.0");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "assets", CLI_DARWIN), unsignedTar);
  const bin = join(dir, "bin", CLI_DARWIN);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "aims"), "signed");
  const cli: Fetched = { package: "aims", tag: "v0.8.0", releaseId: 7, resume: false, before, checksums, archives: [{ asset: CLI_DARWIN, platform: "darwin-arm64", dir: bin, binaries: ["aims"] }], status: "signed" };
  const items = [cli];
  if (appStatus) {
    const out = join(workdir(), "aims-usage", "v0.8.0");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "Aims-Usage-0.8.0.dmg"), dmg);
    writeFileSync(join(out, "appcast.xml"), feed);
    const facts = { version: "0.8.0", build: "80", minimumSystemVersion: "14.0", macos: "sonoma", publicKey: null };
    const app = { dir: out, facts, created: "2026-12-01T00:00:00Z", identifiers: ["com.o.aims.usage"], dmg: join(out, "Aims-Usage-0.8.0.dmg"), feed: join(out, "appcast.xml") };
    items.push({ package: "aims-usage", tag: appTag, releaseId: 7, resume: false, before, checksums, archives: [], app, status: appStatus });
  }
  await saveManifest({ items });
}

async function publish(config: HubConfig, gh: FakeGitHub, invalid: InvalidPackage[] = []): Promise<void> {
  process.env.TAPSTER_APP_ID = "12345";
  process.env.TAPSTER_APP_PRIVATE_KEY = "test-app-private-key";
  process.env.GITHUB_TOKEN = "test-hub-token";
  const ctx = { hub: "o/homebrew-tap", owner: "o", config, invalid, workspace: "/tmp" };
  await publishMode(ctx, { token: async () => ({ token: "test-install-token", revoke: async () => {} }), github: () => gh as unknown as GitHub });
}

beforeEach(() => {
  process.env.RUNNER_TEMP = mkdtempSync(join(tmpdir(), "rt-"));
  resetReportForTests();
});
afterEach(() => {
  resetMaskForTests();
  resetReportForTests();
});

test("two packages on one draft both publish, and the release is published once, after both", async () => {
  const gh = draft(true);
  await manifest(gh, "sparkled");
  await publish(shared, gh);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(["aims v0.8.0 published", "aims-usage v0.8.0 published"]);
  expect(gh.log.filter((l) => l.startsWith("update"))).toEqual(["update draft=false"]);
  expect(gh.log.at(-1)).toBe("update draft=false");
  expect(gh.draft).toBe(false);
  expect(gh.assets.map((a) => a.name).sort()).toEqual(["Aims-Usage-0.8.0.dmg", CLI_DARWIN, CLI_LINUX, "appcast.xml", "checksums.txt"]);
  const sums = gh.byName("checksums.txt")!;
  const lines = parseChecksums(sums.toString("utf8"));
  expect(lines.map((l) => l.name)).toEqual(["Aims-Usage-0.8.0.dmg", CLI_DARWIN, CLI_LINUX, "appcast.xml"]);
  for (const l of lines) expect(sha256(gh.byName(l.name)!)).toBe(l.sha256);
  expect(sha256(gh.byName(CLI_DARWIN)!)).not.toBe(sha256(unsignedTar));
  expect(gh.commits).toEqual(["aims v0.8.0\n\nUpdated packages\n- aims\n- aims-usage"]);
  const state = parseState(gh.state);
  expect(state.packages.aims).toEqual([{ tag: "v0.8.0", releaseId: 7, checksums: sha256(sums), status: "published" }]);
  expect(state.packages["aims-usage"]).toEqual([{ tag: "v0.8.0", releaseId: 7, checksums: sha256(sums), status: "published", app: { macos: "sonoma", build: "80", identifiers: ["com.o.aims.usage"] } }]);
});

test("one package failing leaves the shared release a draft, untouched", async () => {
  const gh = draft(true);
  const before = gh.release().assets;
  await manifest(gh, "failed");
  await publish(shared, gh);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(["aims v0.8.0 waiting"]);
  expect(rowsForTests()[0]!.detail).toContain("aims-usage");
  expect(gh.log).toEqual([]);
  expect(gh.commits).toEqual([]);
  expect(gh.draft).toBe(true);
  expect(gh.release().assets).toEqual(before);
});

test("a package alone in its repository publishes as before", async () => {
  const gh = draft(false);
  await manifest(gh, null);
  await publish(alone, gh);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(["aims v0.8.0 published"]);
  expect(gh.log).toEqual([
    `upload tapster-staging--${CLI_DARWIN}`,
    "upload tapster-staging--checksums.txt",
    `delete ${CLI_DARWIN}`,
    `rename ${CLI_DARWIN}`,
    "delete checksums.txt",
    "rename checksums.txt",
    "update draft=false",
  ]);
  expect(gh.commits).toEqual(["aims v0.8.0"]);
  const sums = gh.byName("checksums.txt")!;
  expect(parseChecksums(sums.toString("utf8")).map((l) => l.name)).toEqual([CLI_DARWIN, CLI_LINUX]);
  expect(parseState(gh.state).packages.aims).toEqual([{ tag: "v0.8.0", releaseId: 7, checksums: sha256(sums), status: "published" }]);
});

test("an invalid entry for the same repository keeps its releases drafts", async () => {
  const broken = parseHub(hubYaml(AIMS, USAGE.replace("dmg: {", "dmg: { volume: 7,")), "o");
  expect(broken.config.packages.map((p) => p.name)).toEqual(["aims"]);
  expect(broken.invalid.map((i) => i.name)).toEqual(["aims-usage"]);
  const gh = draft(false);
  await manifest(gh, null);
  await publish(broken.config, gh, broken.invalid);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(["aims v0.8.0 waiting"]);
  expect(rowsForTests()[0]!.detail).toBe("v0.8.0: o/aims is also listed by aims-usage, which is invalid, so its releases wait until that entry is fixed");
  expect(gh.log).toEqual([]);
  expect(gh.commits).toEqual([]);
  expect(gh.draft).toBe(true);
});

test.each([
  ["the packages were checked for different tags", "v0.8.0", "v0.8.1"],
  ["the draft was retagged after the check", "v0.9.0", "v0.8.0"],
])("a shared release is not published when %s", async (_, releaseTag, appTag) => {
  const gh = draft(true);
  await manifest(gh, "sparkled", appTag);
  gh.tag = releaseTag;
  const before = gh.release().assets;
  await publish(shared, gh);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual([`aims v0.8.0 failed`, `aims-usage ${appTag} failed`]);
  expect(rowsForTests()[0]!.detail).toContain(`but the draft is tagged ${releaseTag}`);
  expect(gh.log).toEqual([]);
  expect(gh.commits).toEqual([]);
  expect(gh.draft).toBe(true);
  expect(gh.release().assets).toEqual(before);
});

test.each([
  ["a shared release", true],
  ["a release of one package", false],
])("a file attached while %s is published is a failure, not recorded as published", async (_, withApp) => {
  const gh = draft(withApp);
  await manifest(gh, withApp ? "sparkled" : null);
  gh.onPublish = () => gh.add("extra.zip", Buffer.from("late"));
  await publish(withApp ? shared : alone, gh);
  const rows = rowsForTests();
  expect(rows.map((r) => `${r.item} ${r.result}`)).toEqual(withApp ? ["aims v0.8.0 failed", "aims-usage v0.8.0 failed"] : ["aims v0.8.0 failed"]);
  expect(rows[0]!.detail).toContain("holds files other than those tapster checked");
  expect(gh.commits).toEqual([]);
  expect(gh.state).toBeNull();
  expect(gh.checkpoint).toContain("publishing");
});

test("render counts a publishing release as published only if it holds exactly the recorded files", async () => {
  const gh = draft(false);
  gh.draft = false;
  const sums = sha256(gh.byName("checksums.txt")!);
  const state = upsert(emptyState(), "aims", { tag: "v0.8.0", releaseId: 7, checksums: sums, status: "publishing" });
  const exact = await recoverPublishing(gh as unknown as GitHub, alone.packages, state);
  expect(exact.packages.aims?.[0]?.status).toBe("published");
  gh.add("extra.zip", Buffer.from("late"));
  const extra = await recoverPublishing(gh as unknown as GitHub, alone.packages, state);
  expect(extra.packages.aims?.[0]?.status).toBe("publishing");
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(["aims v0.8.0 skipped"]);
});

const work = (pkg: string, tag = "v0.8.0", resume = false) => ({ package: pkg, tag, releaseId: 7, resume });

test("check holds the releases of a repository that an invalid entry also lists", async () => {
  const broken = parseHub(hubYaml(AIMS, USAGE.replace("dmg: {", "dmg: { volume: 7,")), "o");
  const out = await judgeItems(broken.config.packages[0]!, broken, [work("aims")], [draft(false).release()], emptyState(), null);
  expect(out).toEqual({ items: [], notes: [] });
  expect(rowsForTests().map((r) => [r.item, r.result, r.detail])).toEqual([["aims", "waiting", "v0.8.0: o/aims is also listed by aims-usage, which is invalid, so its releases wait until that entry is fixed"]]);
});

test("check refuses a shared release where two packages name one file at its version", async () => {
  const fixed = `  - name: aims-extra\n    repo: o/aims\n    binaries: [extra]\n    assets: { linux-amd64: "aims_2.0.0_linux_amd64.tar.gz" }\n`;
  const config = parseConfig(hubYaml(AIMS, fixed), "o");
  const gh = draft(false);
  gh.tag = "v2.0.0";
  const ctx = { config, invalid: [] };
  const out = await judgeItems(config.packages[0]!, ctx, [work("aims", "v2.0.0")], [gh.release()], emptyState(), null);
  expect(out.items).toEqual([]);
  expect(out.notes.map((n) => [n.kind, n.reason])).toEqual([["invalid", "aims and aims-extra share o/aims and both name aims_2.0.0_linux_amd64.tar.gz on its release 2.0.0"]]);
  gh.tag = "v1.0.0";
  expect((await judgeItems(config.packages[0]!, ctx, [work("aims", "v1.0.0")], [gh.release()], emptyState(), null)).items).toHaveLength(1);
});

test("check asks for the attestations of a package's own files, not of the files of the packages it shares a release with", async () => {
  const release = draft(true).release();
  const asked: string[][] = [];
  const attest = async (assets: Asset[]) => {
    asked.push(assets.map((a) => a.name));
    return assets.some((a) => a.name === CLI_LINUX) ? [CLI_LINUX] : [];
  };
  const ctx = { config: shared, invalid: [] };
  const cli = await judgeItems(shared.packages[0]!, ctx, [work("aims")], [release], emptyState(), attest);
  const app = await judgeItems(shared.packages[1]!, ctx, [work("aims-usage")], [release], emptyState(), attest);
  expect(asked).toEqual([[CLI_DARWIN, CLI_LINUX, "checksums.txt"], [APP_ARCHIVE, "checksums.txt"]]);
  expect(cli.items).toEqual([]);
  expect(cli.notes.map((n) => [n.kind, n.reason])).toEqual([["waiting", `no attestation yet for ${CLI_LINUX}`]]);
  expect(app).toEqual({ items: [work("aims-usage")], notes: [] });
});

async function resuming(packages: string[], tag?: string): Promise<void> {
  const m = await loadManifest();
  for (const i of m.items) {
    if (packages.includes(i.package)) i.resume = true;
    if (tag) i.tag = tag;
  }
  await saveManifest(m);
}

test("a shared release is not published when its packages disagree on whether tapster began publishing it", async () => {
  const gh = draft(true);
  const before = gh.release().assets;
  await manifest(gh, "sparkled");
  await resuming(["aims-usage"]);
  await publish(shared, gh);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(["aims v0.8.0 failed", "aims-usage v0.8.0 failed"]);
  expect(rowsForTests()[0]!.detail).toContain("disagree on whether tapster began publishing it");
  expect(gh.log).toEqual([]);
  expect(gh.commits).toEqual([]);
  expect(gh.release().assets).toEqual(before);
});

test("a shared release resumes after a partial swap and publishes exactly the files tapster recorded", async () => {
  const gh = draft(true);
  await manifest(gh, "sparkled");
  gh.failAt = `rename ${CLI_DARWIN}`;
  await publish(shared, gh);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(["aims v0.8.0 failed", "aims-usage v0.8.0 failed"]);
  expect(gh.assets.some((a) => a.name === APP_ARCHIVE)).toBe(true);
  const staged = sha256(gh.byName("tapster-staging--checksums.txt")!);
  expect(gh.state).toBeNull();
  expect(gh.checkpoint).toContain(staged);
  resetReportForTests();
  gh.failAt = null;
  gh.log = [];
  await resuming(["aims", "aims-usage"]);
  await publish(shared, gh);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(["aims v0.8.0 published", "aims-usage v0.8.0 published"]);
  expect(gh.log.some((l) => l.startsWith("upload"))).toBe(false);
  expect(gh.draft).toBe(false);
  expect(gh.assets.map((a) => a.name).sort()).toEqual(["Aims-Usage-0.8.0.dmg", CLI_DARWIN, CLI_LINUX, "appcast.xml", "checksums.txt"]);
  const sums = gh.byName("checksums.txt")!;
  expect(sha256(sums)).toBe(staged);
  expect(holdsExactly(gh.release(), sums)).toBe(true);
  const state = parseState(gh.state);
  expect([state.packages.aims?.[0]?.status, state.packages["aims-usage"]?.[0]?.status]).toEqual(["published", "published"]);
});

test.each([
  ["a shared release", true],
  ["a release of one package", false],
])("%s retagged after tapster began publishing it is refused, not resumed", async (_, withApp) => {
  const gh = draft(withApp);
  const config = withApp ? shared : alone;
  const names = withApp ? ["aims", "aims-usage"] : ["aims"];
  await manifest(gh, withApp ? "sparkled" : null);
  gh.failAt = `rename ${CLI_DARWIN}`;
  await publish(config, gh);
  const assets = gh.release().assets;
  const state = gh.state;
  resetReportForTests();
  gh.failAt = null;
  gh.log = [];
  gh.tag = "v0.9.0";
  await resuming(names, "v0.9.0");
  await publish(config, gh);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(names.map((n) => `${n} v0.9.0 failed`));
  expect(rowsForTests()[0]!.detail).toContain("the draft was retagged from v0.8.0 to v0.9.0 after tapster began publishing it");
  expect(gh.log).toEqual([]);
  expect(gh.release().assets).toEqual(assets);
  expect(gh.state).toBe(state);
  expect(gh.draft).toBe(true);
});

test("check resumes a draft only for the tag tapster began publishing it for", async () => {
  const release = draft(false).release();
  const state = upsert(emptyState(), "aims", { tag: "v0.8.0", releaseId: 7, checksums: "a".repeat(64), status: "publishing" });
  const ctx = { config: alone, invalid: [] };
  expect((await judgeItems(alone.packages[0]!, ctx, [work("aims", "v0.8.0", true)], [release], state, null)).items).toEqual([work("aims", "v0.8.0", true)]);
  const moved = { ...release, tag_name: "v0.9.0" };
  const out = await judgeItems(alone.packages[0]!, ctx, [work("aims", "v0.9.0", true)], [moved], state, null);
  expect(out.items).toEqual([]);
  expect(out.notes.map((n) => [n.kind, n.reason])).toEqual([["invalid", "the draft was retagged from v0.8.0 to v0.9.0 after tapster began publishing it; delete the draft and release again"]]);
  expect((await judgeItems(alone.packages[0]!, ctx, [work("aims", "v0.9.0")], [moved], state, null)).items).toHaveLength(1);
});

test("a package added to a repository while one of its releases is half-published does not throw the staged files away", async () => {
  const EXTRA = "extra_0.8.0_linux_amd64.tar.gz";
  const initial = { [CLI_DARWIN]: unsignedTar, [CLI_LINUX]: linuxTar, [EXTRA]: Buffer.from("extra") };
  const sums = Buffer.from(writeChecksums(Object.entries(initial).map(([name, data]) => ({ name, sha256: sha256(data) }))));
  const gh = new FakeGitHub({ ...initial, "checksums.txt": sums });
  await manifest(gh, null);
  gh.failAt = `rename ${CLI_DARWIN}`;
  await publish(alone, gh);
  const staged = sha256(gh.byName("tapster-staging--checksums.txt")!);
  resetReportForTests();
  gh.failAt = null;
  gh.log = [];
  const grown = parseConfig(hubYaml(AIMS, `  - name: aims-extra\n    repo: o/aims\n    binaries: [extra]\n    assets: { linux-amd64: "extra_{version}_linux_amd64.tar.gz" }\n`), "o");
  const m = await loadManifest();
  m.items = [{ ...m.items[0]!, resume: true }, { ...m.items[0]!, package: "aims-extra", archives: [], resume: true }];
  await saveManifest(m);
  await publish(grown, gh);
  expect(rowsForTests().map((r) => `${r.item} ${r.result}`)).toEqual(["aims v0.8.0 published", "aims-extra v0.8.0 published"]);
  expect(gh.log.some((l) => l.startsWith("delete tapster-staging--"))).toBe(false);
  expect(sha256(gh.byName("checksums.txt")!)).toBe(staged);
  expect(gh.assets.map((a) => a.name).sort()).toEqual([CLI_DARWIN, CLI_LINUX, "checksums.txt", EXTRA]);
  const state = parseState(gh.state);
  expect([state.packages.aims?.[0], state.packages["aims-extra"]?.[0]]).toEqual([0, 1].map(() => ({ tag: "v0.8.0", releaseId: 7, checksums: staged, status: "published" })));
});

test("clearing a package's note clears stale notes with it, and the notes of all packages are read", () => {
  const usage = withNote("notes", "usage reason", "aims-usage");
  const stale = withNote(withNote(withNote(usage, "aims reason", "aims"), "old reason", "aims-old"), "unlabelled reason");
  expect(noteIn(stale)).toBe("tapster will not publish this draft: unlabelled reason; aims-old: old reason; aims: aims reason; aims-usage: usage reason");
  expect(clearNotes(stale, ["aims-usage"])).toBe(usage);
  expect(clearNotes(stale, [])).toBe("notes");
  expect(clearNotes(withNote("notes", "x"), [])).toBe("notes");
  expect(noteIn(usage)).toBe("tapster will not publish this draft: aims-usage: usage reason");
  expect(noteIn(withNote("notes", "x"))).toBe("tapster will not publish this draft: x");
  expect(noteIn("notes")).toBeNull();
});

test.each([false, true])("public casks commit together only under the checked configuration (changed: %s)", async (changed) => {
  const gh = draft(true);
  gh.getRepo = async () => ({ id: 1, private: false, description: "Track usage", html_url: "https://github.com/o/aims", default_branch: "main" });
  await manifest(gh, "sparkled");
  if (changed) gh.config = hubYaml(AIMS);
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(null)) as unknown as typeof fetch;
    await publish(shared, gh);
  } finally {
    globalThis.fetch = original;
  }
  if (changed) {
    expect(gh.commits).toEqual([]);
    expect(gh.checkpoint).toBeTruthy();
    expect(rowsForTests()[0]?.detail).toContain("configuration changed");
    return;
  }
  expect(gh.written).toEqual([".tapster/state.json", "Casks/aims.rb", "Casks/aims-usage.rb"]);
  expect(gh.commits).toHaveLength(1);
  expect(gh.checkpoint).toBeNull();
});

test("retry after GitHub published and main failed only finalizes the hub", async () => {
  const gh = draft(false);
  await manifest(gh, null);
  gh.failAt = "main";
  await publish(alone, gh);
  expect(gh.draft).toBe(false);
  expect(gh.state).toBeNull();
  expect(gh.checkpoint).toBeTruthy();
  const api = gh as unknown as GitHub;
  const hub = "o/homebrew-tap";
  const pending = await pendingIds(api, hub);
  expect([...pending]).toEqual([7]);
  const { recover } = await pendingWork(api, hub, "test-app-private-key", emptyState(), pending, alone.packages[0]!, [gh.release()]);
  expect(recover).toEqual([work("aims", gh.tag, true)]);
  gh.log = [];
  gh.failAt = null;
  await resuming(["aims"]);
  await publish(alone, gh);
  expect(gh.commits).toEqual(["aims v0.8.0"]);
  expect(gh.checkpoint).toBeNull();
  expect(gh.log).toEqual([]);
  expect((await pendingWork(api, hub, "test-app-private-key", parseState(gh.state), pending, alone.packages[0]!, [gh.release()])).recover).toEqual([]);
});

test("a modified checkpoint cannot authorize asset changes or publication", async () => {
  const gh = draft(false);
  await manifest(gh, null);
  gh.failAt = `rename ${CLI_DARWIN}`;
  await publish(alone, gh);
  gh.checkpoint = gh.checkpoint!.replace("aims", "other");
  gh.log = [];
  gh.failAt = null;
  resetReportForTests();
  await resuming(["aims"]);
  await publish(alone, gh);
  expect(rowsForTests()[0]?.detail).toContain("cannot authenticate");
  expect(gh.log).toEqual([]);
  expect(gh.state).toBeNull();
});
