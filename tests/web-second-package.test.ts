import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useGhWrite } from "../src/cli/gh";
import type { AddView, DiffView, InspectView, ScanView } from "../src/web/contract";
import { listAims, pushTo, sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";
import { type Call, webApp } from "./helpers/web";

const fake = new FakeHub("octo");
const HUB = "octo/homebrew-tap";
let home = "";
let aims = "";
let call: Call;

const XCODEGEN = `name: AimsUsage
targets:
  AimsUsage:
    type: application
    info:
      properties:
        SUFeedURL: https://github.com/octo/aims/releases/latest/download/aims-usage.xml
        SUPublicEDKey: ${"A".repeat(43)}=
    settings: { base: { PRODUCT_BUNDLE_IDENTIFIER: com.octo.aims.usage, PRODUCT_NAME: Aims Usage } }
`;

beforeAll(async () => {
  const env = { policies: ["main"], custom: true, vars: new Map([["TAPSTER_APP_SLUG", "tapster-octo-tap"], ["TAPSTER_APP_ID", "777"], ["TAPSTER_TEAM_ID", "TEAM123456"]]), secrets: new Set(["TAPSTER_APP_PRIVATE_KEY"]) };
  fake.repo("homebrew-tap", { env, files: new Map([["tapster.yml", "version: 1\ntap: octo/tap\npackages: []\n"], [".tapster/state.json", '{"version":1,"packages":{}}\n']]) });
  home = await sampleHome(fake);
  listAims(fake);
  aims = join(home, "Developer", "aims");
  mkdirSync(join(aims, "macos", "AimsUsage"), { recursive: true });
  writeFileSync(join(aims, "macos", "AimsUsage", "project.yml"), XCODEGEN);
  pushTo(fake, home, "octo/aims", { "macos/AimsUsage/project.yml": XCODEGEN });
  useGhWrite(fake.ghWrite);
  call = webApp(fake, home).call;
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  useGhWrite(async () => {
    throw new Error("gh is not available in tests");
  });
});

const options = { workflow: "release.yml", autoTag: false, dependabot: false, force: false };

test("the projects page offers an app the hub does not list beside its repository's package", async () => {
  const scan = (await call("POST", "/api/projects/scan", { hub: HUB, extra: [] })).data as unknown as ScanView;
  expect(scan.projects.find((p) => p.repo === "octo/aims")).toMatchObject({ kind: "go", inHub: false, proposed: null, adds: "aims-usage" });
  expect(scan.projects.find((p) => p.repo === "octo/ebb")?.adds).toBeUndefined();
  const info = (await call("POST", "/api/projects/inspect", { hub: HUB, repo: "octo/aims" })).data as unknown as InspectView;
  expect(info).toMatchObject({ repo: "octo/aims", name: "aims-usage", kind: "app", inHub: false, proposed: null, shares: ["aims"], releaseFlow: "ours", ready: false, workflow: null });
});

test("adding it from the page proposes its own entry and leaves the release workflow alone", async () => {
  const preview = (await call("POST", "/api/projects/preview", { hub: HUB, repo: "octo/aims", options })).data as unknown as DiffView;
  expect(preview.files).toEqual([]);
  const added = (await call("POST", "/api/projects/add", { hub: HUB, repo: "octo/aims", snapshot: preview.snapshot, options })).data as unknown as AddView;
  expect(added.lines.join("\n")).toContain("aims-usage is a new package of octo/aims, beside aims");
  expect(added.setup).toBeNull();
  expect(fake.get("octo/aims")!.pulls).toEqual([]);
  expect(added.pr).toBe(fake.get(HUB)!.pulls[0]!.html_url);
  expect(fake.get(HUB)!.pulls.map((p) => p.head)).toEqual(["tapster-add-aims-usage"]);
  const scan = (await call("POST", "/api/projects/scan", { hub: HUB, extra: [] })).data as unknown as ScanView;
  expect(scan.projects.find((p) => p.repo === "octo/aims")).toMatchObject({ inHub: true, proposed: null });
  expect(scan.projects.find((p) => p.repo === "octo/aims")?.adds).toBeUndefined();

  for (let refresh = 0; refresh < 2; refresh++) {
    const start = fake.calls.length;
    const view = await call("GET", `/api/projects/status?hub=${HUB}`);
    expect(view.data.projects).toHaveLength(2);
    const calls = fake.calls.slice(start);
    for (const path of ["releases", "keys", "actions/secrets", "git/matching-refs/tags/v"]) {
      expect(calls.filter((c) => c === `GET /repos/octo/aims/${path}`)).toHaveLength(1);
    }
  }
});
