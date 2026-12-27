import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/run";
import { AUTO_FILE, autoMode } from "../src/cli/auto";
import type { DiffView, InspectView } from "../src/web/contract";
import { listAims, sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";
import { type Call, webApp } from "./helpers/web";

const fake = new FakeHub("octo");
const HUB = "octo/homebrew-tap";
let home = "";
let path = "";
let call: Call;

beforeAll(async () => {
  fake.repo("homebrew-tap", { env: { policies: ["main"], custom: true, vars: new Map([["TAPSTER_APP_SLUG", "tapster-octo-tap"]]), secrets: new Set() }, files: new Map([["tapster.yml", "version: 1\ntap: octo/tap\npackages: []\n"]]) });
  home = await sampleHome(fake);
  listAims(fake);
  path = join(home, "Developer", "aims");
  const repo = fake.get("octo/aims")!;
  repo.keys.push({ title: "tapster tags", read_only: false });
  repo.env = { policies: ["main"], custom: true, vars: new Map(), secrets: new Set(["TAPSTER_TAG_KEY"]) };
  ({ call } = webApp(fake, home));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));
const options = { workflow: "release.yml", autoTag: false, dependabot: false, force: false };

async function commitWorkflow() {
  await run("git", ["-C", path, "add", AUTO_FILE]);
  await run("git", ["-C", path, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "apply mode"]);
  fake.get("octo/aims")!.head = (await run("git", ["-C", path, "rev-parse", "HEAD"])).stdout.trim();
}

test("automatic mode can be previewed in the browser without writing a workflow or changing keys", async () => {
  const res = await call("POST", "/api/projects/preview", { hub: HUB, path, options: { ...options, auto: "push" } });
  expect(res.status).toBe(200);
  const file = (res.data as unknown as DiffView).files.find((f) => f.path === AUTO_FILE)!;
  expect(autoMode(file.after)).toBe("push");
  expect(existsSync(join(path, AUTO_FILE))).toBe(false);
  const custom = file.after!.replace(/^    paths-ignore:.*$/m, '    paths-ignore: ["site/**", "README.md", "docs/**"]');
  await Bun.write(join(path, AUTO_FILE), custom);
  await commitWorkflow();
  const again = await call("POST", "/api/projects/preview", { hub: HUB, path, options: { ...options, auto: "push" } });
  expect(again.status).toBe(200);
  const preview = (again.data as unknown as DiffView).files.find((f) => f.path === AUTO_FILE);
  expect(preview?.change).toBe("same");
  expect(preview?.after).toBe(custom);
  expect(fake.get("octo/aims")!.keys).toHaveLength(1);
});

test("the browser enables and disables automatic releases and detects the changed workflow", async () => {
  for (const auto of ["daily", "off"] as const) {
    const res = await call("POST", "/api/projects/add", { revision: (await call("POST", "/api/projects/inspect", { hub: HUB, path: path })).data.revision, hub: HUB, path, options: { ...options, auto } });
    expect(res.status).toBe(200);
    expect(autoMode(readFileSync(join(path, AUTO_FILE), "utf8"))).toBe(auto);
    const info = (await call("POST", "/api/projects/inspect", { hub: HUB, path })).data as unknown as InspectView;
    expect(info.auto).toBe(auto);
    expect(info.dirty).toContain(AUTO_FILE);
    await commitWorkflow();
  }
  expect(fake.get("octo/aims")!.keys).toHaveLength(1);
});
