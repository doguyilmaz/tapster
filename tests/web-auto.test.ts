import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { AUTO_FILE, autoMode } from "../src/cli/auto";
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
