import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { addOptions, prepare, setupAutoTag } from "../src/cli/add";
import { AUTO_FILE, autoJobs, autoMode, autoOutdated, autoSource, autoWorkflow, copyBehind, takesBump, checkAutoReleaseWorkflow } from "../src/cli/auto";
import { GitHubError } from "../src/errors";
import type { GitHub } from "../src/github";

const hub = { hub: "o/homebrew-tap" };
const copy = { pin: { sha: "a".repeat(40), tag: "v9.9.9" } };
const on = (branch: string) => ({ branch, from: hub });
const base = mkdtempSync(join(tmpdir(), "tapster-auto-workflow-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

test("auto is opt-in, defaults to daily, includes the tag key and supports disabling", () => {
  expect(addOptions([])).toMatchObject({ auto: null, autoTag: false });
  expect(addOptions(["--auto"])).toMatchObject({ auto: "daily", autoTag: true });
  expect(addOptions(["--auto", "push"])).toMatchObject({ auto: "push", autoTag: true });
  expect(addOptions(["--auto", "off"])).toMatchObject({ auto: "off", autoTag: false });
  expect(addOptions(["--auto", "--auto", "off"])).toMatchObject({ auto: "off", autoTag: false });
  expect(() => addOptions(["--auto", "hourly"])).toThrow("unknown automatic release mode");
  expect(() => addOptions(["--auto", "--workflow", "tapster-auto.yml"])).toThrow("different files");
});

test("a project's workflow only says when to run and calls the hub's shared jobs with the tag key alone", () => {
  for (const mode of ["daily", "push"] as const) {
    const text = autoWorkflow(mode, "trunk", hub);
    const flow = parse(text);
    expect(autoMode(text)).toBe(mode);
    expect(text.split("\n").length).toBeLessThan(35);
    expect(flow.permissions).toEqual({});
    expect(flow.concurrency).toEqual({ group: "tapster-auto", "cancel-in-progress": false });
    expect(flow.on.workflow_dispatch.inputs.bump).toMatchObject({ type: "choice", default: "auto", options: ["auto", "patch", "minor", "major"] });
    expect(Object.keys(flow.on).sort()).toEqual([mode === "daily" ? "schedule" : "push", "workflow_dispatch"].sort());
    expect(flow.jobs).toEqual({ release: { permissions: { contents: "read" }, uses: `o/homebrew-tap/${AUTO_FILE}@main`, secrets: { TAPSTER_TAG_KEY: "${{ secrets.TAPSTER_TAG_KEY }}" } } });
    if (mode === "push") {
      expect(flow.on.push.branches).toEqual(["trunk"]);
      expect(flow.on.push["paths-ignore"]).toEqual(expect.arrayContaining(["README.md", "docs/**", "doc/**", AUTO_FILE]));
      expect(flow.on.push["paths-ignore"]).not.toContain("site/**");
    }
  }
});

test("the shared jobs isolate the key, run on the default branch and pin every action, in the hub or copied into a project", () => {
  const shared = parse(autoJobs(copy.pin));
  expect(shared.on).toEqual({ workflow_call: { secrets: { TAPSTER_TAG_KEY: { required: false } } } });
  expect(shared.permissions).toEqual({});
  expect(parse(autoWorkflow("daily", "main", copy)).jobs).toEqual(shared.jobs);
  expect(shared.jobs.plan.permissions).toEqual({ contents: "read" });
  expect(JSON.stringify(shared.jobs.plan)).not.toContain("secrets.");
  expect(shared.jobs.tag.environment).toBe("release");
  expect(shared.jobs.tag.permissions).toEqual({ contents: "read" });
  for (const [mode, job] of Object.entries(shared.jobs) as [string, { if: string; steps: { uses: string; run?: string; with: Record<string, unknown> }[] }][]) {
    expect(job.if).toContain("github.event.repository.default_branch");
    expect(job.steps.every((s) => /^(actions\/checkout|doguyilmaz\/tapster\/auto)@[0-9a-f]{40}$/.test(s.uses) && !s.run)).toBe(true);
    expect(job.steps.at(-1)!.with).toEqual({ mode });
  }
});

test("a project calls the hub only when the hub is public and has the shared workflow", async () => {
  const gh = (isPrivate: boolean, shared: boolean) => ({
    getRepo: async () => ({ private: isPrivate }),
    json: async () => { if (!shared) throw new GitHubError("Not found", "", 404); return { content: "" }; },
  }) as unknown as GitHub;
  const pin = "b".repeat(40);
  expect(await autoSource(gh(false, true), "o/homebrew-tap", pin)).toEqual(hub);
  expect(await autoSource(gh(true, true), "o/homebrew-tap", pin)).toEqual({ pin: { sha: pin, tag: "main" } });
  expect(await autoSource(gh(false, false), "o/homebrew-tap", pin)).toEqual({ pin: { sha: pin, tag: "main" } });
  await expect(autoSource(gh(false, false), "o/homebrew-tap", null)).rejects.toThrow("built from a checkout");
});

test("a copy of the jobs is current until its text or the planner it pins changes", async () => {
  const text = autoWorkflow("daily", "main", copy);
  expect(autoOutdated(text, "daily", "main", { pin: { sha: "", tag: "" } })).toBe(false);
  expect(autoOutdated(text, "daily", "main", hub)).toBe(true);
  let asked = 0;
  const gh = (...files: string[]) => ({ json: async () => { asked++; return { status: "ahead", files: files.map((filename) => ({ filename })) }; } }) as unknown as GitHub;
  const now = { pin: { sha: "b".repeat(40), tag: "v10.0.0" } };
  expect(await copyBehind(gh("dist/auto-release.js"), text, now)).toBe(true);
  expect(await copyBehind(gh("dist/index.js", "templates/hub/tapster.yml"), text, now)).toBe(false);
  expect(asked).toBe(2);
  for (const from of [copy, hub, { pin: { sha: "", tag: "" } }]) expect(await copyBehind(gh("auto/action.yml"), text, from)).toBe(false);
  expect(asked).toBe(2);
});

test("an update keeps the time a project chose for its daily check", () => {
  const at = (cron: string) => autoWorkflow("daily", "main", hub).replace("23 3 * * *", cron);
  for (const cron of ["5 14 * * 1-5", "*/30 9,18 * * MON"]) {
    expect(autoWorkflow("daily", "main", hub, at(cron))).toBe(at(cron));
    expect(autoOutdated(at(cron), "daily", "main", hub)).toBe(false);
  }
  expect(autoWorkflow("daily", "main", hub, at("whenever"))).toBe(autoWorkflow("daily", "main", hub));
  expect(autoWorkflow("daily", "main", hub, autoWorkflow("push", "main", hub))).toBe(autoWorkflow("daily", "main", hub));
});

test("disabled automation has no key, schedule, push trigger or runnable job", () => {
  const text = autoWorkflow("off", "main", hub);
  expect(autoMode(text)).toBe("off");
  expect(parse(text).on).toEqual({ workflow_dispatch: null });
  expect(parse(text).jobs.disabled.if).toBe(false);
  expect(text).not.toContain("secrets.");
  expect(autoMode("name: custom\non: push\n")).toBeNull();
  expect(() => autoWorkflow("push", "${{secrets.BAD}}", hub)).toThrow("invalid");
});

test("automatic tags require a build workflow with explicit version tag triggers", () => {
  for (const tags of ['["v*"]', '["v[0-9]+.[0-9]+.[0-9]+"]']) checkAutoReleaseWorkflow(`on:\n  push:\n    tags: ${tags}\n`);
  for (const flow of ["on: push\n", "on: workflow_dispatch\n", 'on: { push: { branches: [main], tags: ["v*"] } }\n', 'on: { push: { paths: [src/**], tags: ["v*"] } }\n']) {
    expect(() => checkAutoReleaseWorkflow(flow)).toThrow();
  }
});

async function project(name: string) {
  const dir = join(base, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), '{"name":"tool","bin":"./src/main.ts"}');
  writeFileSync(join(dir, "bun.lock"), "{}");
  return dir;
}

test("refreshing push mode keeps project filters and still updates the branch and jobs", async () => {
  const dir = await project("filters");
  const opts = addOptions(["--auto", "push"]);
  await prepare(dir, "o/tool", "tool", opts, true, undefined, on("main"));
  const file = join(dir, AUTO_FILE);
  const base = readFileSync(file, "utf8").replace(/^    paths-ignore:.*\n/m, "");
  for (const filter of [
    'paths-ignore: ["site/**", "README.md", "docs/**", ".github/workflows/tapster-auto.yml", ".github/workflows/ci.yml", ".github/workflows/site.yml"]',
    'paths:\n      - "src/**"\n      - "!src/docs/**"',
  ]) {
    const custom = base.replace("  workflow_dispatch:", `    ${filter}\n  workflow_dispatch:`);
    writeFileSync(file, custom.replace("name: tapster auto", "name: old"));
    await prepare(dir, "o/tool", "tool", opts, true, undefined, on("trunk"));
    const refreshed = readFileSync(file, "utf8");
    expect(parse(refreshed).on.push).toEqual({ ...parse(custom).on.push, branches: ["trunk"] });
    expect(parse(refreshed).name).toBe("tapster auto");
    await prepare(dir, "o/tool", "tool", opts, true, undefined, on("trunk"));
    expect(readFileSync(file, "utf8")).toBe(refreshed);
  }
  writeFileSync(file, base);
  await prepare(dir, "o/tool", "tool", opts, true, undefined, on("main"));
  expect(parse(readFileSync(file, "utf8")).on.push["paths-ignore"]).toContain("docs/**");
});

test("invalid push filters stop setup before it overwrites the workflow", async () => {
  const dir = await project("bad-filters");
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  for (const filter of ["paths: [src/**]\n    paths-ignore: [docs/**]", "paths-ignore: [42]", "paths: []"]) {
    const text = autoWorkflow("push", "main", hub).replace(/^    paths-ignore:.*\n/m, "").replace("  workflow_dispatch:", `    ${filter}\n  workflow_dispatch:`);
    writeFileSync(join(dir, AUTO_FILE), text);
    await expect(prepare(dir, "o/tool", "tool", addOptions(["--auto", "push"]), true, undefined, on("main"))).rejects.toThrow("filter");
    expect(readFileSync(join(dir, AUTO_FILE), "utf8")).toBe(text);
    expect(existsSync(join(dir, ".github/workflows/release.yml"))).toBe(false);
  }
});

test("auto setup writes both workflows, a rerun preserves it and off disables it", async () => {
  const dir = await project("rerun");
  const made = await prepare(dir, "o/tool", "tool", addOptions(["--auto"]), true, undefined, on("trunk"));
  expect(made.files).toContain(AUTO_FILE);
  expect(autoMode(readFileSync(join(dir, AUTO_FILE), "utf8"))).toBe("daily");
  const before = readFileSync(join(dir, AUTO_FILE), "utf8");
  await prepare(dir, "o/tool", "tool", addOptions([]));
  expect(readFileSync(join(dir, AUTO_FILE), "utf8")).toBe(before);
  await prepare(dir, "o/tool", "tool", addOptions(["--auto", "off"]), true, undefined, on("trunk"));
  expect(autoMode(readFileSync(join(dir, AUTO_FILE), "utf8"))).toBe("off");
});

test("unsafe existing auto workflows and missing branch information fail before any file is written", async () => {
  const dir = await project("custom");
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(dir, AUTO_FILE), "mine\n");
  await expect(prepare(dir, "o/tool", "tool", addOptions(["--auto"]), true, undefined, on("main"))).rejects.toThrow("not tapster's");
  expect(existsSync(join(dir, ".github/workflows/release.yml"))).toBe(false);
  await expect(prepare(dir, "o/tool", "tool", addOptions(["--auto"]))).rejects.toThrow("default branch");
  expect(readFileSync(join(dir, AUTO_FILE), "utf8")).toBe("mine\n");
});

function existingKey(policy: unknown, policies: { name: string; type?: string }[], secrets = ["TAPSTER_TAG_KEY"]) {
  const calls: { method: string; path: string }[] = [];
  const gh = { json: async (method: string, path: string) => {
    calls.push({ method, path });
    if (path.endsWith("/keys")) return [{ title: "tapster tags", read_only: false }];
    if (path.endsWith("/environments/release")) return { deployment_branch_policy: policy };
    if (path.includes("/deployment-branch-policies")) return { branch_policies: policies };
    if (path.includes("/secrets")) return { secrets: secrets.map((name) => ({ name })) };
    throw new Error("Unexpected API call");
  } } as unknown as GitHub;
  return { gh, calls };
}
const restricted = { protected_branches: false, custom_branch_policies: true };

test("an existing key is reused only after environment restrictions and the secret are verified", async () => {
  const { gh, calls } = existingKey(restricted, [{ name: "main", type: "branch" }]);
  expect(await setupAutoTag(gh, "o/tool", "main")).toContain("only the default branch");
  expect(calls.every((c) => c.method === "GET")).toBe(true);
  for (const policies of [[{ name: "*" }], [{ name: "main", type: "tag" }], [{ name: "main" }, { name: "feature" }]]) {
    await expect(setupAutoTag(existingKey(restricted, policies).gh, "o/tool", "main")).rejects.toThrow("other branches or tags");
  }
  await expect(setupAutoTag(existingKey(null, []).gh, "o/tool", "main")).rejects.toThrow("does not restrict");
  await expect(setupAutoTag(existingKey(restricted, [{ name: "main" }], []).gh, "o/tool", "main")).rejects.toThrow("no TAPSTER_TAG_KEY");
});

test("environment API failures never fall back to an unrestricted repository secret", async () => {
  const calls: string[] = [];
  const gh = { json: async (_method: string, path: string) => {
    calls.push(path);
    if (path.endsWith("/keys")) return [];
    throw new GitHubError("Forbidden", "Check access.", 403);
  } } as unknown as GitHub;
  await expect(setupAutoTag(gh, "o/tool", "main")).rejects.toThrow();
  expect(calls.some((p) => p.includes("/actions/secrets"))).toBe(false);
});

test("a workflow counts as outdated for its code, not for newer pinned actions or its own path filter", () => {
  const current = autoWorkflow("push", "main", hub);
  const copied = autoWorkflow("push", "main", copy);
  expect(autoOutdated(current, "push", "main", hub)).toBe(false);
  expect(autoOutdated(current.replace(/paths-ignore: \[.*\]/, 'paths: ["src/**"]'), "push", "main", hub)).toBe(false);
  expect(autoOutdated(copied, "push", "main", hub)).toBe(true);
  expect(autoOutdated(copied, "push", "main", { pin: { sha: "c".repeat(40), tag: "v10.0.0" } })).toBe(false);
  expect(autoOutdated(copied.replace("timeout-minutes: 10", "timeout-minutes: 9"), "push", "main", copy)).toBe(true);
  expect(autoMode(current.replace("(v2)", "(v1)"))).toBe("push");
  expect(autoOutdated(current.replace("(v2)", "(v1)"), "push", "main", hub)).toBe(true);
  expect(takesBump(current)).toBe(true);
  expect(takesBump(current.replace("      bump:", "      other:"))).toBe(false);
});
