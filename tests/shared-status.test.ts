import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useGhWrite } from "../src/cli/gh";
import { GitHub } from "../src/github";
import { handle } from "../src/mcp/server";
import type { FollowView, ProjectStatus, ReachView, StatusView } from "../src/web/contract";
import { projectSteps } from "../src/web/status";
import { listAims, sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";
import { type Call, webApp } from "./helpers/web";
import type { Deps } from "../src/web/server";

const fake = new FakeHub("octo");
const HUB = "octo/homebrew-tap";
let home = "";
let call: Call;

const USAGE = `  - name: aims-usage
    repo: octo/aims
    kind: app
    app: Aims Usage.app
    bundle_id: com.octo.aims.usage
    assets:
      darwin-arm64: "Aims-Usage-{version}.app.tar.gz"
    dmg:
      name: "Aims-Usage-{version}.dmg"
`;

beforeAll(async () => {
  const env = { policies: ["main"], custom: true, vars: new Map([["TAPSTER_APP_SLUG", "tapster-octo-tap"], ["TAPSTER_APP_ID", "777"]]), secrets: new Set(["TAPSTER_APP_PRIVATE_KEY"]) };
  const hub = fake.repo("homebrew-tap", { env, files: new Map([["tapster.yml", "version: 1\ntap: octo/tap\npackages: []\n"], [".tapster/state.json", '{"version":1,"packages":{}}\n']]) });
  home = await sampleHome(fake);
  listAims(fake);
  hub.files!.set("tapster.yml", `${hub.files!.get("tapster.yml")!}${USAGE}`);
  const aims = fake.get("octo/aims")!;
  aims.tags.set("v0.2.2", "3".repeat(40));
  aims.releases.unshift({
    id: 22,
    tag_name: "v0.2.2",
    draft: true,
    prerelease: false,
    created_at: "2026-10-20T10:00:00Z",
    published_at: null,
    assets: ["aims_0.2.2_darwin_arm64.tar.gz", "aims_0.2.2_linux_amd64.tar.gz", "checksums.txt"].map((name, i) => ({ id: 300 + i, name })),
    body: "",
    html_url: "https://github.com/octo/aims/releases/tag/v0.2.2",
  });
  useGhWrite(fake.ghWrite);
  call = webApp(fake, home).call;
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  useGhWrite(async () => {
    throw new Error("gh is not available in tests");
  });
});

const statuses = async (query = "") => ((await call("GET", `/api/projects/status?hub=${HUB}${query}`)).data as unknown as StatusView).projects;
const brief = (p: ProjectStatus) => ({ name: p.name, repo: p.repo, kind: p.kind, shares: p.shares, draft: p.release.draft && { tag: p.release.draft.tag, waiting: p.release.draft.waiting } });

test("status shows each package of a shared repository with its own state", async () => {
  const all = (await statuses()).filter((p) => p.repo === "octo/aims");
  expect(all.map(brief)).toEqual([
    { name: "aims", repo: "octo/aims", kind: "go", shares: ["aims-usage"], draft: { tag: "v0.2.2", waiting: ["aims-usage"] } },
    { name: "aims-usage", repo: "octo/aims", kind: "app", shares: ["aims"], draft: { tag: "v0.2.2", waiting: undefined } },
  ]);
  expect(projectSteps(all[0]!).find((x) => x.id === "release")).toMatchObject({ id: "release", state: "wait", label: "v0.2.2 waits for aims-usage" });
  expect(all[1]!.setup.problems).toEqual(["the workflow does not pack Aims-Usage-{version}"]);
  const ebb = (await statuses()).find((p) => p.repo === "octo/ebb");
  expect(ebb?.shares).toBeUndefined();
});

test("a repository's status answers all its packages, and a name narrows it to one", async () => {
  expect((await statuses("&repo=octo/aims")).map((p) => p.name)).toEqual(["aims", "aims-usage"]);
  expect((await statuses("&repo=octo/aims&name=aims-usage")).map(brief)).toEqual([{ name: "aims-usage", repo: "octo/aims", kind: "app", shares: ["aims"], draft: { tag: "v0.2.2", waiting: undefined } }]);
});

test("the draft stops waiting once it carries the files of every package", async () => {
  const draft = fake.get("octo/aims")!.releases[0]!;
  draft.assets.push({ id: 310, name: "Aims-Usage-0.2.2.app.tar.gz" });
  try {
    expect((await statuses("&repo=octo/aims")).map((p) => p.release.draft?.waiting)).toEqual([undefined, undefined]);
  } finally {
    draft.assets.pop();
  }
});

test("reach and follow answer for the package named", async () => {
  const reach = await call("GET", `/api/projects/reach?hub=${HUB}&repo=octo/aims&name=aims-usage`);
  expect(reach.status).toBe(200);
  expect((reach.data as unknown as ReachView).reason).toBe("the hub has not checked it yet");
  expect((await call("GET", `/api/projects/reach?hub=${HUB}&repo=octo/aims&name=nope`)).status).toBe(400);
  const follow = await call("GET", `/api/projects/follow?hub=${HUB}&repo=octo/aims&name=aims-usage&tag=v0.2.2`);
  expect((follow.data as unknown as FollowView).draft).toMatchObject({ url: "https://github.com/octo/aims/releases/tag/v0.2.2" });
});

const mcp = async (name: string, args: Record<string, unknown>) => {
  const gh = new GitHub("t", (url, init) => fake.fetch(url, init), async () => {}, "user");
  const deps = { github: async () => gh, fetch: fake.fetch as typeof fetch, home, cwd: home, pin: null, log: () => {}, open: () => {}, notary: async () => false, keychain: async () => null, gpg: async () => null, store: () => null, platform: "darwin", where: { exec: "", script: "", sha: null }, run: async () => ({ code: 1, stdout: "", stderr: "" }), exit: () => {} } as unknown as Deps;
  const res = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { deps, gh: async () => gh })) as { result: { structuredContent: Record<string, unknown> } };
  return res.result.structuredContent;
};

test("release_status reports both packages of a shared repository and the draft that waits for one", async () => {
  const s = await mcp("release_status", { hub: HUB, repo: "octo/aims" });
  expect(s.inHub).toBe("aims");
  expect(s.appSigning).toBeUndefined();
  expect(s.packages).toMatchObject([{ name: "aims" }, { appSigning: { bundleId: "com.octo.aims.usage" } }]);
  expect((s.packages as { name: string; kind: string }[]).map((p) => [p.name, p.kind])).toEqual([["aims", "go"], ["aims-usage", "app"]]);
  expect(String(s.sharedReleases)).toContain("octo/aims publishes aims and aims-usage");
  expect((s.releases as { tag: string; waitingFor?: string[] }[])[0]).toMatchObject({ tag: "v0.2.2", waitingFor: ["aims-usage"] });
  expect((s.releases as { waitingFor?: string[] }[])[1]!.waitingFor).toBeUndefined();
});

test("local_projects names the new package a clone's unlisted app would add beside the listed one", async () => {
  const dir = join(home, "Developer", "aims", "macos", "AimsBar");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "project.yml"), `name: AimsBar\ntargets:\n  AimsBar:\n    type: application\n    info:\n      properties:\n        SUFeedURL: https://github.com/octo/aims/releases/latest/download/aims-bar.xml\n    settings: { base: { PRODUCT_BUNDLE_IDENTIFIER: com.octo.aims.bar, PRODUCT_NAME: Aims Bar } }\n`);
  const usage = join(home, "Developer", "aims", "macos", "AimsUsage");
  mkdirSync(usage, { recursive: true });
  writeFileSync(join(usage, "project.yml"), `name: AimsUsage\ntargets:\n  AimsUsage:\n    type: application\n    info:\n      properties:\n        SUFeedURL: https://github.com/octo/aims/releases/latest/download/appcast.xml\n    settings: { base: { PRODUCT_BUNDLE_IDENTIFIER: com.octo.aims.usage, PRODUCT_NAME: Aims Usage } }\n`);
  try {
    const projects = (await mcp("local_projects", { hub: HUB })).projects as { repo: string; inHub: boolean; adds?: string }[];
    expect(projects.find((p) => p.repo === "octo/aims")).toMatchObject({ inHub: false, adds: "aims-bar" });
    expect(projects.find((p) => p.repo === "octo/ebb")?.adds).toBeUndefined();
  } finally {
    rmSync(join(home, "Developer", "aims", "macos"), { recursive: true, force: true });
  }
  const after = (await mcp("local_projects", { hub: HUB })).projects as { repo: string; inHub: boolean; adds?: string }[];
  expect(after.find((p) => p.repo === "octo/aims")).toMatchObject({ inHub: true });
});
