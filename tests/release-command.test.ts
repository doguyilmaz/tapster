import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { AUTO_FILE, autoWorkflow } from "../src/cli/auto";
import { type ReleaseDeps, release, releasePlan, statusCommand } from "../src/cli/release";
import type { ProjectStatus } from "../src/web/contract";
import { listAims, pushTo, sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";
import { webApp } from "./helpers/web";

const fake = new FakeHub("octo");
const real = fake.fetch;
const HUB = "octo/homebrew-tap";
let home = "";
let lines: string[] = [];
let answers: boolean[] = [];
let deps: ReleaseDeps;

beforeAll(async () => {
  const env = { policies: ["main"], custom: true, vars: new Map([["TAPSTER_APP_SLUG", "tapster-octo-tap"], ["TAPSTER_APP_ID", "777"]]), secrets: new Set(["TAPSTER_APP_PRIVATE_KEY"]) };
  fake.repo("homebrew-tap", { env, files: new Map([["tapster.yml", "version: 1\ntap: octo/tap\npackages: []\n"], [".tapster/state.json", '{"version":1,"packages":{}}\n']]) });
  home = await sampleHome(fake);
  listAims(fake);
  fake.installation = { id: 9, repos: ["octo/aims", "octo/ebb"] };
  deps = {
    ...webApp(fake, home).s.deps,
    cwd: join(home, "Developer", "aims"),
    say: (line) => void lines.push(line),
    confirm: async (question) => { lines.push(question); return answers.shift() ?? false; },
  };
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const repo = () => fake.get("octo/aims")!;
let saved: { head: string | null | undefined; tags: Map<string, string>; runs: ReturnType<typeof repo>["runs"]; auto: string | undefined };
beforeEach(() => {
  lines = [];
  answers = [];
  saved = { head: repo().head, tags: new Map(repo().tags), runs: repo().runs.slice(), auto: repo().files!.get(AUTO_FILE) };
  fake.fetch = async (input, init) => String(input).includes("/repos/octo/aims/compare/")
    ? Response.json({ status: "ahead", ahead_by: 1, total_commits: 1, commits: [{ commit: { message: "fix: crash" } }] })
    : real(input, init);
});
afterEach(() => {
  fake.fetch = real;
  Object.assign(repo(), { head: saved.head, tags: saved.tags, runs: saved.runs });
  if (saved.auto === undefined) repo().files!.delete(AUTO_FILE); else repo().files!.set(AUTO_FILE, saved.auto);
});

test("tapster release suggests the version, asks once and tags the commit it showed", async () => {
  await release([], deps);
  expect(lines[0]).toBe("octo/aims v0.2.1 -> v0.2.2");
  expect(lines).toContain("Release v0.2.2? [Y/n] ");
  expect(lines.at(-1)).toBe("Nothing was released.");
  expect(repo().tags.has("v0.2.2")).toBe(false);
  answers = [true];
  await release(["minor", "--hub", HUB], deps);
  expect(repo().tags.get("v0.3.0")).toBe(saved.head!);
  expect(repo().tags.has("v0.2.2")).toBe(false);
});

test("without a terminal it shows the plan and releases only with --yes", async () => {
  await expect(release([], { ...deps, confirm: null })).rejects.toThrow("nobody can answer");
  expect(lines[0]).toBe("octo/aims v0.2.1 -> v0.2.2");
  expect(repo().tags.has("v0.2.2")).toBe(false);
  await release(["--yes", "--repo", "octo/aims"], { ...deps, cwd: home, confirm: null });
  expect(repo().tags.has("v0.2.2")).toBe(true);
});

test("options and versions it does not know change nothing", async () => {
  await expect(release(["huge"], deps)).rejects.toThrow("huge is not a version choice");
  await expect(release(["--force"], deps)).rejects.toThrow("unknown option --force");
  await expect(release(["patch", "minor"], deps)).rejects.toThrow("unknown option patch minor");
  await expect(release(["--repo", "someone/else", "--yes"], deps)).rejects.toThrow("not one of your repositories");
  expect(repo().tags).toEqual(saved.tags);
});

const waiting = (over: Partial<ProjectStatus["release"]> = {}) => ({
  name: "aims", repo: "octo/aims", defaultBranch: "main", setup: { ok: true, problems: [], triggers: [] }, protection: { ok: true, off: false, problems: [] },
  entry: { state: "merged", pr: null, proposal: null, blocked: null }, app: { reaches: true }, secrets: { names: [], published: true },
  release: { latest: { tag: "v1.2.3", url: "", byHub: true }, draft: null, highest: "v1.2.3", next: "v1.2.4", autoTag: true, auto: "push", atHead: null, changes: { since: "v1.2.3", commits: 1 }, suggest: { kind: "minor", reason: "feat: a page" }, head: { sha: "a".repeat(40), subject: "feat: a page", date: null, skip: null }, ...over },
}) as unknown as ProjectStatus;

test("an automatic project starts its own workflow, never below the bump its commits ask for", () => {
  expect(releasePlan(waiting(), null)).toEqual({ tag: "v1.3.0", why: "feat: a page", auto: {} });
  expect(releasePlan(waiting(), "major")).toEqual({ tag: "v2.0.0", why: "feat: a page", auto: { bump: "major" } });
  expect(() => releasePlan(waiting(), "patch")).toThrow("tapster auto releases v1.3.0 at least");
  const breaking = waiting({ suggest: null, decision: "Breaking changes need a major version." });
  expect(() => releasePlan(breaking, null)).toThrow("v2.0.0 needs your approval");
  expect(releasePlan(breaking, "major")).toMatchObject({ tag: "v2.0.0", auto: { bump: "major" } });
  expect(() => releasePlan(waiting({ atHead: "v1.2.3", changes: null }), null)).toThrow("nothing new to release since v1.2.3");
});

test("a manual project without a suggestion needs a choice", () => {
  const manual = { auto: null, autoTag: false, suggest: null } as const;
  expect(() => releasePlan(waiting(manual), null)).toThrow("tapster has no version to suggest");
  expect(releasePlan(waiting(manual), "patch")).toEqual({ tag: "v1.2.4", why: "", auto: null });
  expect(releasePlan(waiting({ ...manual, latest: null, highest: null, changes: null }), null)).toMatchObject({ tag: "v0.1.0", auto: null });
});

test("a breaking change of a manual project waits for tapster release major", () => {
  const major = { auto: null, autoTag: false, estimate: true, suggest: { kind: "major", reason: "feat!: drop a flag" } } as const;
  expect(() => releasePlan(waiting(major), null)).toThrow("v2.0.0 needs your approval");
  expect(releasePlan(waiting(major), "major")).toMatchObject({ tag: "v2.0.0", auto: null });
  expect(releasePlan(waiting(major), "minor")).toMatchObject({ tag: "v1.3.0", auto: null });
});

test("a tag without its draft holds the next one until a version is named", () => {
  const tagged = { auto: null, autoTag: false, estimate: true, highest: "v1.2.4", changes: { since: "v1.2.4", commits: 1 }, suggest: { kind: "patch", reason: "fix: crash" } } as const;
  expect(() => releasePlan(waiting(tagged), null)).toThrow("v1.2.4 is tagged and has no draft yet");
  expect(releasePlan(waiting(tagged), "patch")).toMatchObject({ tag: "v1.2.5", auto: null });
});

test("the first version of an automatic project comes from its workflow", () => {
  const first = { latest: null, highest: null, next: "v0.1.0", changes: null, suggest: null };
  expect(releasePlan(waiting(first), null)).toEqual({ tag: "v0.1.0", why: "", auto: {} });
  expect(releasePlan(waiting(first), "major")).toMatchObject({ tag: "v1.0.0", auto: { bump: "major" } });
  expect(() => releasePlan(waiting({ ...first, head: { ...waiting().release.head!, skip: "[skip ci]" } }), null)).toThrow("cannot be released now");
});

test("releasing an automatic project starts tapster auto and tags nothing itself", async () => {
  repo().tags = new Map([["v0.2.1", repo().head!]]);
  repo().files!.set(AUTO_FILE, autoWorkflow("push", "main", { hub: HUB }));
  pushTo(fake, home, "octo/aims", { "bin.ts": "new" }, "feat: a flag");
  const json: string[] = [];
  await statusCommand(["--repo", "octo/aims", "--json"], { ...deps, say: (line) => void json.push(line) });
  expect(JSON.parse(json.join(""))).toMatchObject({ hub: HUB, projects: [{ name: "aims", latest: "v0.2.1", next: { tag: "v0.3.0", how: "automatic" } }] });
  answers = [true];
  await release([], deps);
  expect(lines[0]).toBe("octo/aims v0.2.1 -> v0.3.0");
  expect(lines.join("\n")).toContain("Started tapster auto");
  expect(fake.sent.at(-1)).toEqual({ ref: "main", return_run_details: true });
  expect([...repo().tags.keys()]).toEqual(["v0.2.1"]);
});

test("tapster status lists the projects by state with the next version", async () => {
  await statusCommand([], deps);
  const line = lines.find((l) => l.startsWith("  aims "));
  expect(line).toContain("v0.2.1 -> v0.2.2");
  expect(["Needs attention", "Next up"]).toContain(lines[0]!);
});
