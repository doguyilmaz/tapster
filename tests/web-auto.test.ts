import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { AUTO_FILE, autoMode, autoWorkflow } from "../src/cli/auto";
import { otherWorkflows } from "../src/web/api/hub";
import type { AddView, DiffView } from "../src/web/contract";
import { listAims, pushTo, sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";
import { type Call, webApp } from "./helpers/web";

const fake = new FakeHub("octo");
const HUB = "octo/homebrew-tap";
let home = "";
let call: Call;

beforeAll(async () => {
  fake.repo("homebrew-tap", { env: { policies: ["main"], custom: true, vars: new Map([["TAPSTER_APP_SLUG", "tapster-octo-tap"]]), secrets: new Set() }, files: new Map([["tapster.yml", "version: 1\ntap: octo/tap\npackages: []\n"]]) });
  home = await sampleHome(fake);
  listAims(fake);
  const repo = fake.get("octo/aims")!;
  repo.keys.push({ title: "tapster tags", read_only: false });
  repo.env = { policies: ["main"], custom: true, vars: new Map(), secrets: new Set(["TAPSTER_TAG_KEY"]) };
  ({ call } = webApp(fake, home));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));
const options = { workflow: "release.yml", autoTag: false, dependabot: false, force: false };

test("automatic mode can be previewed in the browser without writing a workflow or changing keys", async () => {
  const res = await call("POST", "/api/projects/preview", { hub: HUB, repo: "octo/aims", options: { ...options, auto: "push" } });
  expect(res.status).toBe(200);
  const file = (res.data as unknown as DiffView).files.find((f) => f.path === AUTO_FILE)!;
  expect(autoMode(file.after)).toBe("push");
  const custom = file.after!.replace(/^    paths-ignore:.*$/m, '    paths-ignore: ["site/**", "README.md", "docs/**"]');
  pushTo(fake, home, "octo/aims", { [AUTO_FILE]: custom });
  const again = await call("POST", "/api/projects/preview", { hub: HUB, repo: "octo/aims", options: { ...options, auto: "push" } });
  expect(again.status).toBe(200);
  const preview = (again.data as unknown as DiffView).files.find((f) => f.path === AUTO_FILE);
  expect(preview?.change).toBe("same");
  expect(preview?.after).toBe(custom);
  expect(fake.get("octo/aims")!.keys).toHaveLength(1);
});

test("the browser enables and disables automatic releases and detects the changed workflow", async () => {
  for (const auto of ["daily", "off"] as const) {
    const project = { hub: HUB, repo: "octo/aims" };
    const { snapshot } = (await call("POST", "/api/projects/preview", { ...project, options: { ...options, auto } })).data as unknown as DiffView;
    const res = await call("POST", "/api/projects/add", { ...project, snapshot, options: { ...options, auto } });
    expect(res.status).toBe(200);
    const { setup } = res.data as unknown as AddView;
    expect(autoMode(fake.get("octo/aims")!.branches.get("tapster-setup")!.get(AUTO_FILE)!)).toBe(auto);
    await call("POST", "/api/projects/setup/merge", { repo: "octo/aims", number: setup!.number, sha: setup!.head });
    expect((await call("POST", "/api/projects/inspect", project)).data).toMatchObject({ auto, setup: null });
  }
  expect(fake.get("octo/aims")!.keys).toHaveLength(1);
});

test("one request brings an old workflow to the hub's shared one and keeps its mode, branch and path filter", async () => {
  const project = { hub: HUB, repo: "octo/aims" };
  const hub = fake.get("homebrew-tap") ?? fake.get(HUB)!;
  const repo = fake.get("octo/aims")!;
  const old = autoWorkflow("push", "main", { pin: { sha: "a".repeat(40), tag: "v1.0.0" } }).replace("(v2)", "(v1)").replace(/paths-ignore: \[.*\]/, 'paths: ["src/**"]');
  hub.files!.set(AUTO_FILE, "shared");
  pushTo(fake, home, "octo/aims", { [AUTO_FILE]: old });
  expect((await call("POST", "/api/projects/workflow", project)).data).toEqual({ updated: true });
  const now = repo.files!.get(AUTO_FILE)!;
  expect(now).toBe(autoWorkflow("push", "main", { hub: HUB }, old));
  expect(now).toContain('paths: ["src/**"]');
  expect(repo.pulls.at(-1)).toMatchObject({ title: "Update automatic releases" });
  expect((await call("POST", "/api/projects/workflow", project)).data).toEqual({ updated: false });
  pushTo(fake, home, "octo/aims", { [AUTO_FILE]: autoWorkflow("off", "main", { hub: HUB }) });
  expect((await call("POST", "/api/projects/workflow", project)).data.error).toMatchObject({ reason: "octo/aims has no automatic releases on main" });
});

test("a retry merges the waiting pull request when it holds only the expected workflow", async () => {
  const project = { hub: HUB, repo: "octo/aims" };
  const repo = fake.get("octo/aims")!;
  const wanted = autoWorkflow("push", "main", { hub: HUB });
  pushTo(fake, home, "octo/aims", { [AUTO_FILE]: wanted.replace("permissions: {}\n", "") });
  const wait = (files: Record<string, string>) => {
    repo.bases.set("tapster-setup", new Map(repo.files));
    repo.branches.set("tapster-setup", new Map([...repo.files!, ...Object.entries(files)]));
    const pull = { number: 900 + repo.pulls.length, head: "tapster-setup", html_url: "https://github.com/octo/aims/pull/900", title: "Update automatic releases" };
    repo.pulls.push(pull);
    return pull;
  };
  const other = wait({ [AUTO_FILE]: wanted, "src/main.go": "package other\n" });
  expect((await call("POST", "/api/projects/workflow", project)).data.error).toMatchObject({ reason: "an earlier setup pull request of this project is still open" });
  Object.assign(other, { state: "closed" });
  const count = wait({ [AUTO_FILE]: wanted }) && repo.pulls.length;
  expect((await call("POST", "/api/projects/workflow", project)).data).toEqual({ updated: true });
  expect(repo.pulls).toHaveLength(count);
  expect(repo.files!.get(AUTO_FILE)).toBe(wanted);
});

test("tapster's own actions are allowed in the hub only when pinned", () => {
  const flow = (uses: string) => ({ "auto.yml": `jobs:\n  a:\n    steps:\n      - uses: ${uses}\n` });
  expect(otherWorkflows(flow(`doguyilmaz/tapster/auto@${"a".repeat(40)}`))).toEqual([]);
  expect(otherWorkflows(flow("doguyilmaz/tapster/auto@main"))).toHaveLength(1);
  expect(otherWorkflows(flow(`doguyilmaz/tapster-other@${"a".repeat(40)}`))).toHaveLength(1);
});
