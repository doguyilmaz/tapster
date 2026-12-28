import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { installationProblems } from "../src/action/check";
import { GitHub } from "../src/github";
import { handle, serve, TOOLS } from "../src/mcp/server";
import type { Deps } from "../src/web/server";
import { sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";

const fake = new FakeHub("octo");
let home = "";
let ctx: { deps: Deps; gh: () => Promise<GitHub> };

beforeAll(async () => {
  fake.repo("homebrew-tap", { files: new Map([["tapster.yml", "version: 1\ntap: octo/tap\npackages:\n  - { name: ebb, repo: octo/ebb, binaries: [ebb], assets: { linux-amd64: \"ebb_{version}_linux_amd64.tar.gz\" } }\n"], [".tapster/state.json", '{"version":1,"packages":{"ebb":[{"tag":"v1.0.0","releaseId":3,"checksums":"' + "a".repeat(64) + '","status":"published"}]}}']]) });
  fake.get("octo/homebrew-tap")!.env = { policies: [], custom: false, vars: new Map(), secrets: new Set() };
  home = await sampleHome(fake);
  fake.get("octo/ebb")!.releases = [
    { id: 4, tag_name: "v1.1.0", draft: true, prerelease: false, created_at: "2026-10-20T00:00:00Z", published_at: null, assets: [{ id: 1, name: "checksums.txt" }], body: "<!-- tapster -->\n> **tapster will not publish this draft:** checksums.txt lists a file that is not attached\n<!-- /tapster -->\n\nnotes" },
    { id: 3, tag_name: "v1.0.0", draft: false, prerelease: false, created_at: "2026-10-01T00:00:00Z", published_at: "2026-10-01T01:00:00Z", assets: [], body: "" },
  ];
  const gh = new GitHub("t", (url, init) => fake.fetch(url, init), async () => {}, "user");
  ctx = {
    deps: { github: async () => gh, fetch: fake.fetch as typeof fetch, home, cwd: home, pin: null, log: () => {}, open: () => {}, notary: async () => false, keychain: async () => null, gpg: async () => null, store: () => null, platform: "darwin", where: { exec: "", script: "", sha: null }, run: async () => ({ code: 1, stdout: "", stderr: "" }), exit: () => {} },
    gh: async () => gh,
  };
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

const call = async (name: string, args: Record<string, unknown> = {}) => (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx)) as { result: { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean } };

test("initialize agrees on a protocol version and says what tapster can and cannot do", async () => {
  const res = (await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, ctx)) as { result: Record<string, unknown> };
  expect(res.result.protocolVersion).toBe("2025-06-18");
  expect(res.result.capabilities).toEqual({ tools: { listChanged: false } });
  expect(String(res.result.instructions)).toContain("bunx @doguyilmaz/tapster setup");
  const other = (await handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, ctx)) as { result: { protocolVersion: string } };
  expect(other.result.protocolVersion).toBe("2025-11-25");
  expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx)).toBeNull();
});

test("tools are listed with JSON schemas and only run_hub writes", async () => {
  const res = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx)) as { result: { tools: { name: string; inputSchema: { type: string }; annotations: { readOnlyHint: boolean } }[] } };
  expect(res.result.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
  expect(res.result.tools.every((t) => t.inputSchema.type === "object")).toBe(true);
  expect(res.result.tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)).toEqual(["run_hub"]);
});

test("a clone of someone else's tap in the current folder does not stop the tools", async () => {
  const dir = join(home, "Developer", "theirs");
  await Bun.$`git init -q ${dir} && git -C ${dir} remote add origin https://github.com/Homebrew/homebrew-core.git && git -C ${dir} config tapster.hub Homebrew/homebrew-core`.quiet();
  const there = { ...ctx, deps: { ...ctx.deps, cwd: dir } };
  const res = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hub_runs", arguments: {} } }, there)) as { result: { structuredContent?: { hub: string } } };
  expect(res.result.structuredContent?.hub).toBe("octo/homebrew-tap");
});

test("hub_status finds the user's only hub and reports its steps and projects", async () => {
  const res = await call("hub_status");
  expect(res.result.isError).toBeUndefined();
  const s = res.result.structuredContent as { hub: string; steps: { step: string; state: string; status: string }[]; projects: { name: string }[] };
  expect(s.hub).toBe("octo/homebrew-tap");
  expect(s.steps[0]).toEqual({ step: "Protect the hub", state: "now", status: "Not protected yet" });
  expect(s.projects.map((p) => p.name)).toEqual(["ebb"]);
});

test("release_status shows what the hub wrote on a refused draft and what it published", async () => {
  const s = (await call("release_status", { repo: "octo/ebb" })).result.structuredContent as { releases: { tag: string; draft: boolean; hubNote: string | null }[]; publishedByHub: { tag: string; status: string }[]; inHub: string };
  expect(s.inHub).toBe("ebb");
  expect(s.releases[0]).toMatchObject({ tag: "v1.1.0", draft: true, hubNote: "tapster will not publish this draft: checksums.txt lists a file that is not attached" });
  expect(s.publishedByHub).toEqual([{ tag: "v1.0.0", status: "published" }]);
});

test("release_status says when the tip carries a skip marker and when an update of the entry waits, and says nothing of either otherwise", async () => {
  const quiet = (await call("release_status", { repo: "octo/ebb" })).result.structuredContent!;
  expect(Object.keys(quiet)).toEqual(["hub", "repo", "inHub", "releases", "publishedByHub"]);
  const ebb = fake.get("octo/ebb")!;
  const hub = fake.get("octo/homebrew-tap")!;
  ebb.commit = { message: "Merge pull request #9 from octo/docs [skip ci]", date: "2026-10-20T00:00:00Z", parent: { sha: "d".repeat(40), message: "Docs" } };
  const yml = hub.files!.get("tapster.yml")!;
  hub.branches.set("tapster-update-ebb", new Map([...hub.files!, ["tapster.yml", yml.replace("binaries: [ebb],", "binaries: [ebb], license: MIT,")]]));
  hub.bases.set("tapster-update-ebb", new Map(hub.files!));
  hub.pulls.push({ number: 12, head: "tapster-update-ebb", html_url: "https://github.com/octo/homebrew-tap/pull/12", title: "Update ebb" });
  const s = (await call("release_status", { repo: "octo/ebb" })).result.structuredContent as { tipSkipsWorkflows: Record<string, unknown>; entryUpdate: Record<string, unknown> };
  expect(s.tipSkipsWorkflows).toMatchObject({ branch: "main", marker: "[skip ci]", commitBeforeWithoutMarker: "d".repeat(40) });
  expect(String(s.tipSkipsWorkflows.what)).toContain("so GitHub may not start the release workflow for a tag on it");
  expect(s.entryUpdate).toMatchObject({ waitsIn: "https://github.com/octo/homebrew-tap/pull/12", blocked: null });
  expect(String(s.entryUpdate.change)).toContain("+ - { name: ebb, repo: octo/ebb, binaries: [ebb], license: MIT,");
  ebb.commit = { message: "Start", date: "2026-10-01T09:00:00Z" };
  hub.pulls.length = 0;
  hub.branches.delete("tapster-update-ebb");
});

test("release_status offers no commit to tag when the tags cannot be read, and reads a refused draft's archive once", async () => {
  const ebb = fake.get("octo/ebb")!;
  const hub = fake.get("octo/homebrew-tap")!;
  const yml = hub.files!.get("tapster.yml")!;
  const draft = ebb.releases[0]!;
  const assets = draft.assets;
  ebb.commit = { message: "Docs [skip ci]", date: "2026-10-20T00:00:00Z", parent: { sha: "d".repeat(40), message: "Docs" } };
  const real = fake.fetch;
  fake.fetch = async (input, init) => (String(input).includes("/matching-refs/") ? new Response("{}", { status: 403 }) : real(input, init));
  const blind = (await call("release_status", { repo: "octo/ebb" })).result.structuredContent as { tipSkipsWorkflows: { commitBeforeWithoutMarker: string | null; what: string } };
  fake.fetch = real;
  expect(blind.tipSkipsWorkflows.commitBeforeWithoutMarker).toBeNull();
  expect(blind.tipSkipsWorkflows.what).not.toContain("Or tag");
  ebb.commit = { message: "Start", date: "2026-10-01T09:00:00Z" };
  hub.files!.set("tapster.yml", yml.replace('assets: { linux-amd64: "ebb_{version}_linux_amd64.tar.gz" }', 'assets: { darwin-arm64: "ebb_{version}_darwin_arm64.tar.gz", linux-amd64: "ebb_{version}_linux_amd64.tar.gz" }'));
  hub.env!.vars.set("TAPSTER_TEAM_ID", "ABCDE12345");
  hub.env!.vars.set("TAPSTER_APP_SLUG", "tapster-octo-tap");
  const broken = Buffer.from("not a tar.gz");
  fake.blobs.set(901, broken);
  draft.assets = [...assets, { id: 901, name: "ebb_1.1.0_darwin_arm64.tar.gz", size: broken.length, digest: `sha256:${createHash("sha256").update(broken).digest("hex")}` }];
  const before = fake.downloads;
  await call("release_status", { repo: "octo/ebb" });
  await call("release_status", { repo: "octo/ebb" });
  expect(fake.downloads - before).toBe(1);
  draft.assets = assets;
  hub.files!.set("tapster.yml", yml);
  hub.env!.vars.delete("TAPSTER_TEAM_ID");
  hub.env!.vars.delete("TAPSTER_APP_SLUG");
});

test("local_projects exposes declared Mac settings without the build command", async () => {
  const dir = realpathSync(join(home, "Developer", "ebb"));
  const file = join(dir, "tapster.project.yml");
  await Bun.write(file, `version: 1
app:
  path: dist/Example.app
  bundle_id: com.example.app
  architecture: universal
  bun: "1.5.0"
  build: echo build-command
`);
  try {
    const local = (await call("local_projects")).result;
    const projects = local.structuredContent!.projects as { path: string; declaredApp?: unknown }[];
    expect(projects.find((p) => p.path === dir)?.declaredApp).toEqual({
      path: "dist/Example.app", bundleId: "com.example.app", architecture: "universal", bun: "1.5.0",
    });
    expect(JSON.stringify(local)).not.toContain("build-command");
    await Bun.write(file, "version: 1\napp: {}");
    const invalid = (await call("local_projects")).result.structuredContent!.projects as { path: string }[];
    expect(invalid.find((p) => p.path === dir)).toMatchObject({ kind: null, notSupported: "tapster.project.yml has invalid app.path" });
  } finally {
    rmSync(file, { force: true });
  }
});

test("release_status distinguishes current signing settings from an older release with the same tag", async () => {
  const files = fake.get("octo/homebrew-tap")!.files!;
  const config = files.get("tapster.yml")!;
  const state = files.get(".tapster/state.json")!;
  const project = fake.get("octo/ebb")!;
  const privacy = project.private;
  const app = { identifiers: ["com.example.old"], build: "7", macos: "sequoia" };
  try {
    project.private = true;
    files.set("tapster.yml", `version: 1
tap: octo/tap
packages:
  - name: ebb
    repo: octo/ebb
    kind: app
    app: Example.app
    bundle_id: com.example.app
    assets: { darwin-arm64: "Example-{version}.app.tar.gz" }
    dmg: { name: "Example-{version}.dmg" }
    code:
      Contents/MacOS/helper: { identifier: com.example.app.helper }
`);
    const history = JSON.parse(state);
    Object.assign(history.packages.ebb[0], { app, releaseId: 1 });
    files.set(".tapster/state.json", JSON.stringify(history));
    const status = (await call("release_status", { repo: "octo/ebb" })).result.structuredContent!;
    expect(status.privateRepo).toBe(true);
    expect(status.appSigning).toEqual({
      app: "Example.app", bundleId: "com.example.app", helpers: [{ path: "Contents/MacOS/helper", identifier: "com.example.app.helper" }],
    });
    expect(status.publishedByHub).toEqual([{ tag: "v1.0.0", status: "published", app, releaseIdMismatch: true }]);
  } finally {
    project.private = privacy;
    files.set("tapster.yml", config);
    files.set(".tapster/state.json", state);
  }
});

test("local_projects, doctor and run_hub work; bad input is an error result, not a crash", async () => {
  const local = (await call("local_projects")).result.structuredContent as { projects: { repo: string; inHub: boolean }[] };
  expect(local.projects.find((p) => p.repo === "octo/ebb")?.inHub).toBe(true);
  expect(((await call("doctor")).result.structuredContent as { problems: unknown[] }).problems.length).toBeGreaterThan(0);
  expect((await call("run_hub")).result.structuredContent).toMatchObject({ started: true });
  expect(fake.get("octo/homebrew-tap")!.dispatches).toBe(1);
  expect((await call("release_status", { repo: "not a repo" })).result.isError).toBe(true);
  expect((await call("hub_status", { hub: "someone/homebrew-x" })).result.isError).toBe(true);
  const unknown = (await handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "nope" } }, ctx)) as { error: { code: number } };
  expect(unknown.error.code).toBe(-32602);
});

test("the stdio loop answers one JSON line per request and survives garbage", async () => {
  const out: string[] = [];
  const input = Readable.from([`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`, "not json\n", "null\n", "[1, 2]\n", `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "nope" })}\n`]);
  await serve(ctx, input, (l) => out.push(l));
  expect(out.map((l) => JSON.parse(l))).toEqual([
    { jsonrpc: "2.0", id: 1, result: {} },
    { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: send one JSON-RPC object per line" } },
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: send one JSON-RPC object per line" } },
    { jsonrpc: "2.0", id: 2, error: { code: -32601, message: "unknown method nope" } },
  ]);
});

test("a refused draft blocks planning and the explanation includes the hub's reason", async () => {
  for (const tool of ["plan_release", "explain_blocker"]) {
    const result = (await call(tool, { repo: "octo/ebb" })).result.structuredContent!;
    expect(result.tag).toBeNull();
    expect(JSON.stringify(result.blockers)).toContain("checksums.txt lists a file that is not attached");
  }
  expect((await call("plan_release", { repo: "octo/ebb", bump: "force" })).result.isError).toBe(true);
});

test("an app whose Sparkle key the hub lacks has a blocker with the command that stores it", async () => {
  const hub = fake.get("octo/homebrew-tap")!;
  const before = hub.files!.get("tapster.yml")!;
  const blockers = async (tool: string) => JSON.stringify((await call(tool, { repo: "octo/ebb" })).result.structuredContent!.blockers);
  try {
    hub.files!.set("tapster.yml", `version: 1\ntap: octo/tap\npackages:\n  - { name: ebb, repo: octo/ebb, kind: app, app: Ebb.app, bundle_id: com.octo.Ebb, assets: { darwin-arm64: "Ebb-{version}.app.tar.gz" }, dmg: { name: "Ebb-{version}.dmg" }, sparkle: { key: ebb, public_key: "${"A".repeat(43)}=", next_key: later, next_public_key: "${"B".repeat(43)}=" } }\n`);
    for (const tool of ["plan_release", "explain_blocker"]) {
      expect(await blockers(tool)).toContain("The hub does not hold the Sparkle key ebb.");
      expect(await blockers(tool)).toContain("tapster init --sparkle ebb");
    }
    hub.env!.secrets.add("SPARKLE_KEY_EBB");
    expect(await blockers("explain_blocker")).not.toContain("Sparkle key");
  } finally {
    hub.env!.secrets.delete("SPARKLE_KEY_EBB");
    hub.files!.set("tapster.yml", before);
  }
});

test("a run that stops the whole hub explains a waiting draft and names the fix", async () => {
  const hub = fake.get("octo/homebrew-tap")!;
  const saved = hub.runs;
  const run = (id: number, message: string, conclusion = "failure", job = "check") => ({
    id, event: "schedule", status: "completed", conclusion, created_at: `2026-10-21T00:0${id}:00Z`, html_url: `https://github.com/octo/homebrew-tap/actions/runs/${id}`,
    jobs: [{ id: id * 10, name: job, status: "completed", conclusion, completed_at: null, html_url: "", annotations: [{ annotation_level: "failure", title: "", message: "tapster: some items failed; see the summary" }, { annotation_level: "failure", title: "", message }, { annotation_level: "warning", title: "", message: "tapster: not this" }] }],
  });
  const reason = installationProblems(["octo/Homebrew-Tap", "octo/ebb"], "octo/homebrew-tap", ["octo/ebb"]).fatal!;
  const blockers = async (tool = "explain_blocker") => JSON.stringify((await call(tool, { repo: "octo/ebb" })).result.structuredContent!.blockers);
  try {
    hub.runs = [{ ...run(3, ""), status: "in_progress", conclusion: null }, run(2, `tapster: ${reason}`), run(1, "tapster: older")];
    const { lastFailure } = (await call("hub_runs")).result.structuredContent as { lastFailure: { log: string; failures: { reason: string; fix: string; stopsEveryProject: boolean }[] } };
    expect(lastFailure.log).toEndWith("/runs/2");
    expect(lastFailure.failures).toEqual([{ reason, stopsEveryProject: true, fix: expect.stringContaining("https://github.com/settings/installations") }]);
    expect(await blockers()).toContain(`stopped before publishing any project: ${reason}.`);
    expect(await blockers("plan_release")).not.toContain(reason);
    hub.runs = [run(2, "ebb v1.1.0: checksums.txt lists a file", "failure", "sign")];
    expect(((await call("hub_runs")).result.structuredContent as { lastFailure: { failures: unknown[] } }).lastFailure.failures).toEqual([{ reason: "ebb v1.1.0: checksums.txt lists a file", stopsEveryProject: false }]);
    expect(await blockers()).not.toContain("latest hub run");
    hub.runs = [run(3, "", "success"), run(2, `tapster: ${reason}`)];
    expect((await call("hub_runs")).result.structuredContent!.lastFailure).toBeNull();
    expect(await blockers()).not.toContain(reason);
  } finally {
    hub.runs = saved;
  }
});

test("upgrade preview lists changes without writing files or returning their contents", async () => {
  const before = fake.get("octo/homebrew-tap")!.files!;
  const snapshot = [...before];
  ctx.deps.pin = "a".repeat(40);
  try {
    const result = (await call("preview_upgrade")).result.structuredContent!;
    expect(result.changes).toContainEqual({ path: ".github/workflows/tapster.yml", change: "create" });
    expect(JSON.stringify(result)).not.toContain("TAPSTER_APP_PRIVATE_KEY");
    expect([...before]).toEqual(snapshot);
  } finally {
    ctx.deps.pin = null;
  }
});

test("MCP plans with remote objects and committed path rules, never tagging or reading dirty files", async () => {
  const cwd = join(home, "preview");
  await Bun.$`git init -q ${cwd} && git -C ${cwd} remote add origin https://github.com/octo/ebb.git`.quiet();
  const git = async (...args: string[]) => (await Bun.$`git -C ${cwd} -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false ${args}`.quiet()).text().trim();
  await git("commit", "--allow-empty", "-m", "start");
  const base = await git("rev-parse", "HEAD");
  await Bun.write(join(cwd, "bin.ts"), "source");
  await Bun.write(join(cwd, ".github/tapster-release.json"), '{"minorPaths":["bin.ts"]}');
  await git("add", ".");
  await git("commit", "-m", "fix: update command");
  await Bun.write(join(cwd, ".github/tapster-release.json"), "broken");
  const ebb = fake.get("octo/ebb")!;
  const saved = { head: ebb.head, releases: ebb.releases, tags: ebb.tags, commit: ebb.commit };
  const previous = ctx.deps.cwd;
  ctx.deps.cwd = cwd;
  try {
    ebb.releases = [];
    ebb.head = await git("rev-parse", "HEAD");
    ebb.commit = { message: "fix: update command", date: "2026-10-20T00:00:00Z" };
    ebb.tags = new Map([["v1.0.0", base]]);
    const args = { repo: "octo/ebb", hub: "octo/homebrew-tap" };
    expect((await call("plan_release", args)).result.structuredContent).toMatchObject({ highest: "v1.0.0", tag: "v1.1.0", commits: 1 });
    expect((await call("plan_release", { ...args, bump: "major" })).result.structuredContent?.tag).toBe("v2.0.0");
    await Bun.write(join(cwd, ".github/tapster-release.json"), '{"ignorePaths":["bin.ts"]}');
    await git("commit", "-am", "Configure path rules");
    ebb.head = await git("rev-parse", "HEAD");
    expect((await call("plan_release", args)).result.structuredContent).toMatchObject({ tag: null, blocked: false, commits: 2 });
    ebb.head = "e".repeat(40);
    expect((await call("plan_release", args)).result.structuredContent?.tag).toBeNull();
    expect(await git("tag")).toBe("");
    expect(ebb.tags.size).toBe(1);
  } finally {
    ctx.deps.cwd = previous;
    Object.assign(ebb, saved);
  }
});
