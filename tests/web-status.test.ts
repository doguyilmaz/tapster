import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { useGhWrite } from "../src/cli/gh";
import { checkoutRoot } from "../src/fetch";
import { GitHub } from "../src/github";
import { withNote } from "../src/draftnote";
import type { AddView, AutoRunView, DiffView, FollowView, InspectView, ProjectStatus, ReachView, StatusView } from "../src/web/contract";
import { type SharedRelease, setupProblems } from "../src/web/api/status";
import { type HubCheck, reachFromCheck } from "../src/web/api/reach";
import { reachNote, readReachNote } from "../src/reachnote";
import { adaptGoreleaser, adaptReleaseWorkflow, bunWorkflow } from "../src/cli/add";
import { AUTO_FILE, autoWorkflow } from "../src/cli/auto";
import { listAims, originOf, pushTo, sampleHome } from "../scripts/demo";
import pins from "../templates/pins.json";
import { FakeHub } from "./helpers/fakehub";
import { type Call, webApp } from "./helpers/web";

const fake = new FakeHub("octo");
let home = "";
let call: Call;
let app: ReturnType<typeof webApp>;
const HUB = "octo/homebrew-tap";

beforeAll(async () => {
  const env = { policies: ["main"], custom: true, vars: new Map([["TAPSTER_APP_SLUG", "tapster-octo-tap"], ["TAPSTER_APP_ID", "777"]]), secrets: new Set(["TAPSTER_APP_PRIVATE_KEY"]) };
  fake.repo("homebrew-tap", { env, files: new Map([["tapster.yml", "version: 1\ntap: octo/tap\npackages: []\n"], [".tapster/state.json", '{"version":1,"packages":{}}\n'], [AUTO_FILE, "shared"]]) });
  home = await sampleHome(fake);
  listAims(fake);
  useGhWrite(fake.ghWrite);
  fake.installation = { id: 9, repos: ["octo/ebb"] };
  app = webApp(fake, home);
  call = app.call;
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  useGhWrite(async () => {
    throw new Error("gh is not available in tests");
  });
});

const statuses = async (query = "") => ((await call("GET", `/api/projects/status?hub=${HUB}${query}`)).data as unknown as StatusView).projects;
const aims = async () => (await statuses()).find((p) => p.name === "aims")!;

test("status counts commits once, keeps the count for large ranges and never marks divergent history as new", async () => {
  const fetch = fake.fetch;
  let calls = 0;
  let status = "ahead";
  let count = 2;
  fake.fetch = async (input, init) => {
    if (String(input).includes("/repos/octo/aims/compare/")) {
      calls++;
      return Response.json({ status, ahead_by: count, total_commits: count, commits: count > 1000 ? [] : Array.from({ length: count }, () => ({ commit: { message: "fix: crash" } })) });
    }
    return fetch(input, init);
  };
  try {
    expect((await aims()).release).toMatchObject({ changes: { since: "v0.2.1", commits: 2 }, suggest: { kind: "patch" }, notes: [{ kind: "Fix", text: "Crash" }] });
    expect(calls).toBe(1);
    count = 1001;
    expect((await aims()).release).toMatchObject({ changes: { since: "v0.2.1", commits: 1001 }, suggest: null });
    status = "diverged";
    expect((await aims()).release).toMatchObject({ changes: null, suggest: null });
  } finally { fake.fetch = fetch; }
});

test("path rules decide the suggestion from the branch history on GitHub, which is read once and not kept", async () => {
  const repo = fake.get("octo/aims")!;
  const path = ".github/tapster-release.json";
  const saved = { head: repo.head, tags: repo.tags };
  const fetch = fake.fetch;
  const root = checkoutRoot(home);
  let compared = 0;
  fake.fetch = async (input, init) => {
    if (String(input).includes("/repos/octo/aims/compare/")) {
      compared++;
      return Response.json({ status: "ahead", ahead_by: 1, total_commits: 1, commits: [{ commit: { message: "feat: new page" } }] });
    }
    return fetch(input, init);
  };
  try {
    repo.tags = new Map([["v0.2.1", repo.head!]]);
    const rules = '{"ignorePaths":["site/"]}';
    pushTo(fake, home, "octo/aims", { [path]: rules }, "chore: ignore the site");
    pushTo(fake, home, "octo/aims", { "site/index.html": "new" }, "feat: new page");
    repo.files!.set(path, rules);
    expect((await aims()).release).toMatchObject({ changes: { commits: 2 }, suggest: null, decision: expect.stringContaining("No changes remain") });
    pushTo(fake, home, "octo/aims", { "bin.ts": "new" }, "feat: a flag");
    expect((await aims()).release).toMatchObject({ changes: { commits: 3 }, suggest: { kind: "minor" } });
    expect(compared).toBe(0);
    const origin = originOf(home, "octo/aims");
    renameSync(origin, `${origin}-away`);
    try {
      expect((await aims()).release).toMatchObject({ changes: { commits: 3 }, suggest: { kind: "minor" } });
      repo.head = "6".repeat(40);
      expect((await aims()).release).toMatchObject({ changes: { commits: 1 }, suggest: null, decision: expect.stringContaining("could not be read") });
    } finally {
      renameSync(`${origin}-away`, origin);
    }
    expect(existsSync(root) ? readdirSync(root) : []).toEqual([]);
  } finally {
    Object.assign(repo, saved);
    repo.files!.delete(path);
    fake.fetch = fetch;
  }
});

test("release comparison starts while the pinned workflow is still loading", async () => {
  const fetch = fake.fetch;
  app.s.memo.clear();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let waiting = false;
  let compared = false;
  fake.fetch = async (input, init) => {
    const path = decodeURIComponent(String(input));
    if (path.includes("/repos/octo/aims/contents/.github/workflows/")) {
      waiting = true;
      await pending;
    }
    if (path.includes("/repos/octo/aims/compare/")) compared = true;
    return fetch(input, init);
  };
  const result = aims();
  try {
    for (let i = 0; i < 200 && !compared; i++) await Bun.sleep(5);
    expect(waiting).toBe(true);
    expect(compared).toBe(true);
  } finally {
    release();
    await result.finally(() => { fake.fetch = fetch; });
  }
});

test("project status distinguishes automatic releases from manual mode even when the key remains", async () => {
  const repo = fake.get("octo/aims")!;
  const before = repo.files!.get(AUTO_FILE);
  const initial = repo.head;
  const keys = repo.keys.slice();
  try {
    repo.keys.push({ title: "tapster tags", read_only: false });
    repo.head = "d".repeat(40);
    repo.files!.set(AUTO_FILE, autoWorkflow("daily", "main", { hub: HUB }));
    expect((await aims()).release).toMatchObject({ auto: "daily", autoTag: true });
    expect((await aims()).release.autoOutdated).toBeUndefined();
    const start = fake.calls.length;
    expect((await aims()).release.auto).toBe("daily");
    expect(fake.calls.slice(start)).not.toContain(`GET /repos/octo/aims/contents/${AUTO_FILE}`);
    expect(fake.calls.slice(start)).toContain("GET /repos/octo/aims/commits/HEAD");
    repo.head = "e".repeat(40);
    repo.files!.set(AUTO_FILE, autoWorkflow("off", "main", { hub: HUB }));
    expect((await aims()).release).toMatchObject({ auto: "off", autoTag: false });
  } finally {
    repo.head = initial;
    repo.keys.splice(0, repo.keys.length, ...keys);
    if (before === undefined) repo.files!.delete(AUTO_FILE); else repo.files!.set(AUTO_FILE, before);
  }
});

test("a tag whose release workflow failed before a draft is reported with its run", async () => {
  const repo = fake.get("octo/aims")!;
  const saved = { runs: repo.runs.slice(), tags: new Map(repo.tags) };
  const run = { id: 7001, event: "push", status: "in_progress", conclusion: null as string | null, created_at: "2026-10-20T10:00:00Z", html_url: "https://github.com/octo/aims/actions/runs/7001", head_branch: "v0.2.9" };
  try {
    repo.tags.set("v0.2.9", "9".repeat(40));
    repo.runs = [run];
    expect((await aims()).release.failedBuild).toBeUndefined();
    Object.assign(run, { status: "completed", conclusion: "failure" });
    expect((await aims()).release.failedBuild).toEqual({ tag: "v0.2.9", url: run.html_url, conclusion: "failure" });
    run.conclusion = "success";
    expect((await aims()).release.failedBuild).toBeUndefined();
  } finally { Object.assign(repo, saved); }
});

test("a waiting automatic release starts the project's workflow once, for the commit the page showed", async () => {
  const repo = fake.get("octo/aims")!;
  const before = repo.files!.get(AUTO_FILE);
  const saved = { head: repo.head, runs: repo.runs.slice(), tags: new Map(repo.tags), commit: { ...repo.commit } };
  const at = (head: string, mode: "push" | "off") => { repo.head = head.repeat(40); repo.files!.set(AUTO_FILE, autoWorkflow(mode, "main", { hub: HUB })); };
  const start = (sha = repo.head!) => call("POST", "/api/projects/auto-release", { hub: HUB, repo: "octo/aims", sha });
  const dispatch = "POST /repos/octo/aims/actions/workflows/tapster-auto.yml/dispatches";
  const from = fake.calls.length;
  const dispatched = () => fake.calls.slice(from).filter((x) => x === dispatch).length;
  try {
    at("1", "off");
    expect((await start()).data.error).toMatchObject({ reason: "octo/aims has no automatic releases on main" });
    at("2", "push");
    expect((await start("f".repeat(40))).data.error).toMatchObject({ reason: "main moved since this page read it" });
    repo.commit = { ...repo.commit, message: "Tidy [skip ci]" };
    expect((await start()).data.error).toMatchObject({ reason: "the latest commit on main says [skip ci]" });
    repo.commit = saved.commit;
    expect(dispatched()).toBe(0);
    const run = (await start()).data as unknown as AutoRunView;
    expect(run).toMatchObject({ status: "queued", conclusion: null, url: `https://github.com/octo/aims/actions/runs/${run.id}` });
    expect((await start()).data).toMatchObject({ id: run.id });
    expect((await call("POST", "/api/projects/auto-release", { hub: HUB, repo: "octo/aims", sha: repo.head, bump: "minor" })).data.error).toMatchObject({ reason: "tapster auto is already running" });
    expect(dispatched()).toBe(1);
    expect(repo.tags).toEqual(saved.tags);
    Object.assign(repo.runs.find((r) => r.id === run.id)!, { status: "completed", conclusion: "success" });
    const seen = (id: string) => call("GET", `/api/projects/auto-run?hub=${HUB}&repo=octo/aims&run=${id}`);
    expect((await seen(String(run.id))).data).toMatchObject({ id: run.id, status: "completed", conclusion: "success" });
    expect((await seen("1/../2")).status).toBe(400);
    const bump = () => call("POST", "/api/projects/auto-release", { hub: HUB, repo: "octo/aims", sha: repo.head, bump: "minor" });
    expect((await bump()).status).toBe(200);
    expect(fake.sent.at(-1)).toEqual({ ref: "main", return_run_details: true, inputs: { bump: "minor" } });
    repo.runs = saved.runs.slice();
    repo.head = "3".repeat(40);
    repo.files!.set(AUTO_FILE, autoWorkflow("push", "main", { hub: HUB }).replace(/    inputs:\n(?: {6,}.*\n)+/, ""));
    expect((await bump()).data.error).toMatchObject({ reason: "This project's automatic workflow cannot take a version choice yet" });
    expect((await aims()).release.autoOutdated).toBe(true);
  } finally {
    Object.assign(repo, saved);
    if (before === undefined) repo.files!.delete(AUTO_FILE); else repo.files!.set(AUTO_FILE, before);
  }
});

test("tapster's release setup is read from the files: drafts, attestation and no old Homebrew or signing parts", () => {
  const flow = 'on: { push: { tags: ["v*"] } }\njobs:\n  r:\n    steps:\n      - uses: goreleaser/goreleaser-action@v6\n        env:\n          HOMEBREW_TAP_GITHUB_TOKEN: x\n          MACOS_SIGN_P12: y\n';
  const go = "version: 2\nbrews: [{ name: x }]\nnotarize: { macos: [] }\n";
  expect(setupProblems({ kind: "go", branch: "main", workflowName: "release.yml", goreleaser: go, workflow: flow })).toEqual([
    "GoReleaser publishes releases instead of opening drafts",
    "GoReleaser still has notarize, brews, which the hub does now",
    "the workflow does not attest the archives",
    "the workflow still uses HOMEBREW_TAP_GITHUB_TOKEN, MACOS_SIGN_P12",
  ]);
  const attest = pins["actions/attest-build-provenance"];
  expect(setupProblems({ kind: "go", branch: "main", workflowName: "release.yml", goreleaser: adaptGoreleaser(go).text, workflow: adaptReleaseWorkflow(flow, attest.sha, attest.tag).text })).toEqual([]);
  expect(setupProblems({ kind: "bun", branch: "main", workflowName: "release.yml", goreleaser: null, workflow: bunWorkflow("t", "cli.ts", pins) })).toEqual([]);
  expect(setupProblems({ kind: "go", branch: "trunk", workflowName: "ship.yml", goreleaser: null, workflow: null })).toEqual(["there is no .goreleaser.yaml on trunk", "there is no .github/workflows/ship.yml on trunk"]);
});

test("an app riding on a Go package's release leaves the draft to GoReleaser and needs only its own archive packed", () => {
  const attest = pins["actions/attest-build-provenance"];
  const flow = `jobs:\n  app:\n    steps:\n      - run: tar -czf "dist/Aims-Usage-$version.app.tar.gz" app\n      - uses: actions/attest-build-provenance@${attest.sha}\n      - run: scripts/attach-app-release.sh "$TAG"\n`;
  const app = (shared?: SharedRelease) => setupProblems({ kind: "app", branch: "main", workflowName: "release.yml", goreleaser: null, workflow: flow, shared });
  expect(app()).toEqual(["the workflow publishes releases instead of opening drafts"]);
  expect(app({ draftedBy: "aims", stems: ["Aims-Usage-"] })).toEqual([]);
  expect(app({ draftedBy: null, stems: ["Aims-Usage-"] })).toEqual(["the workflow publishes releases instead of opening drafts"]);
  expect(app({ draftedBy: "aims", stems: ["Other-"] })).toEqual(["the workflow does not pack Other-{version}"]);
});

test("aims' status comes from GitHub: each fact done or the next step", async () => {
  const s = await aims();
  const repo = fake.get("octo/aims")!;
  expect(s).toMatchObject({
    repo: "octo/aims",
    kind: "go",
    defaultBranch: "main",
    setup: { ok: true, problems: [] },
    protection: { ok: true, off: false },
    entry: { state: "merged", pr: null },
    app: { reaches: null, how: null, reason: "the hub has not checked it yet", running: false },
    release: { latest: { tag: "v0.2.1", byHub: false }, draft: null, highest: "v0.2.1", next: "v0.2.2", autoTag: false, head: { sha: repo.head, subject: "Release through the tapster hub" } },
    secrets: { names: ["HOMEBREW_TAP_GITHUB_TOKEN", "MACOS_SIGN_P12", "MACOS_SIGN_PASSWORD"], published: false },
  } satisfies Partial<Record<keyof ProjectStatus, unknown>>);
  expect(s.app.installUrl).toBe(`https://github.com/apps/tapster-octo-tap/installations/new/permissions?suggested_target_id=42&repository_ids[]=${repo.id}`);
});

test("the status lists published releases newest first and the logos of the hub's projects are read apart", async () => {
  const { history } = (await aims()).release;
  expect(history.map((r) => r.tag)).toEqual(["v0.2.1", "v0.2.0"]);
  const { data } = await call("GET", `/api/projects/logos?hub=${HUB}`);
  expect(data).toEqual({ logos: { "octo/aims": null } });
});

test("a listed repository GitHub does not show gets its reason while the others still load", async () => {
  const hub = fake.get(HUB)!;
  const before = hub.files!.get("tapster.yml")!;
  hub.files!.set("tapster.yml", `${before}  - name: gone\n    repo: octo/gone\n    binaries: [gone]\n    assets: { linux-amd64: "gone_{version}_linux_amd64.tar.gz" }\n`);
  const list = await statuses();
  hub.files!.set("tapster.yml", before);
  expect(list.find((p) => p.name === "aims")!.unreadable).toBeNull();
  expect(list.find((p) => p.name === "gone")!.unreadable).toStartWith("GitHub GET /repos/octo/gone returned 404.");
});

test("GitHub refuses to list App installations to the gh sign-in, as FakeHub does", async () => {
  const res = await fake.fetch("https://api.github.com/user/installations");
  expect(res.status).toBe(403);
  expect(((await res.json()) as { message: string }).message).toBe("You must authenticate with an access token authorized to a GitHub App in order to list installations");
});

const check = (over: Partial<HubCheck> = {}): HubCheck => ({ conclusion: "failure", created: "2026-10-20T10:00:00Z", at: "2026-10-20T10:01:00Z", url: "u", listed: ["octo/aims"], failures: [], reached: null, ...over });

test("the check job notes per package, by name only, whether the App's token was minted", () => {
  const note = reachNote([{ name: "aims", reached: true }, { name: "pix", reached: false }]);
  expect(note).toBe("aims: yes, pix: no");
  expect(readReachNote(note)).toEqual({ aims: true, pix: false });
  expect(readReachNote("aims: maybe, x: yes; rm -rf /")).toEqual({});
});

test("only the hub's note proves that its App reached a project; other failures prove nothing", () => {
  expect(reachFromCheck("aims", "octo/aims", null, false)).toEqual({ reaches: null, how: null, reason: "the hub has not checked it yet" });
  expect(reachFromCheck("aims", "octo/aims", check({ reached: { aims: true } }), false)).toEqual({ reaches: true, how: "run", reason: null });
  expect(reachFromCheck("aims", "octo/aims", check({ reached: { aims: false }, failures: ["aims: the hub's App is not installed on octo/aims"] }), true)).toEqual({ reaches: false, how: "run", reason: "the hub's App is not installed on octo/aims" });
  expect(reachFromCheck("aims", "octo/aims", check({ reached: { aims: false }, failures: ["aims: unexpected TypeError"] }), false)).toEqual({ reaches: false, how: "run", reason: "unexpected TypeError" });
  expect(reachFromCheck("aims", "octo/aims", check({ failures: ["aims: the hub's App is not installed on octo/aims"] }), false)).toMatchObject({ reaches: false });
  expect(reachFromCheck("aims", "octo/aims", check({ failures: ["tapster: the App is not installed on any of your repositories"] }), false)).toMatchObject({ reaches: false });
  expect(reachFromCheck("aims", "octo/aims", check({ conclusion: "success" }), false)).toEqual({ reaches: null, how: null, reason: "the hub's last check did not say" });
  expect(reachFromCheck("aims", "octo/aims", check({ failures: ["aims: unexpected TypeError"] }), false).reaches).toBeNull();
  expect(reachFromCheck("aims", "octo/aims", check({ failures: ["aims: kind: Invalid option"] }), false).reaches).toBeNull();
  expect(reachFromCheck("aims", "octo/aims", check({ conclusion: "success", reached: { pix: true } }), false)).toEqual({ reaches: null, how: null, reason: "the hub's last check did not include aims" });
  expect(reachFromCheck("aims", "octo/aims", check({ failures: ["tapster: the App is installed on the hub"] }), false)).toEqual({ reaches: null, how: null, reason: "the App is installed on the hub" });
  expect(reachFromCheck("aims", "octo/aims", check({ reached: { aims: true }, listed: [] }), false)).toEqual({ reaches: null, how: null, reason: "aims was not in tapster.yml at the hub's last check" });
  expect(reachFromCheck("aims", "octo/aims", null, true)).toEqual({ reaches: true, how: "release", reason: null });
});

test("Check again starts one hub run, follows it and shows its verdict with its time", async () => {
  const reach = async () => (await call("GET", `/api/projects/reach?hub=${HUB}&repo=octo/aims`)).data as unknown as ReachView;
  const ask = async () => (await call("POST", "/api/projects/check", { hub: HUB })).data as { started: boolean };
  const hub = fake.get(HUB)!;
  expect((await aims()).app).toMatchObject({ reaches: null, reason: "the hub has not checked it yet", running: false });
  expect((await ask()).started).toBe(true);
  expect((await ask()).started).toBe(false);
  expect(hub.dispatches).toBe(1);
  expect(await reach()).toMatchObject({ running: true, run: hub.runs[0]!.html_url });
  const first = fake.completeRun(HUB);
  expect(await reach()).toMatchObject({ reaches: false, how: "run", reason: "the hub's App is not installed on octo/aims", since: first.created_at, at: first.jobs![0]!.completed_at, running: false });
  fake.installation = { id: 9, repos: ["octo/ebb", "octo/aims"] };
  expect((await ask()).started).toBe(true);
  expect(hub.dispatches).toBe(2);
  fake.completeRun(HUB);
  expect(await reach()).toMatchObject({ reaches: true, how: "run", reason: null });
  expect((await aims()).app.reaches).toBe(true);
  expect((await call("GET", `/api/projects/reach?hub=${HUB}&repo=nope`)).status).toBe(400);
  expect((await call("POST", "/api/hub/run", { hub: HUB })).data).toEqual({ started: true });
  expect((await call("POST", "/api/hub/run", { hub: HUB })).data).toEqual({ started: false });
  fake.completeRun(HUB);
});

test("a hub whose check job writes no reach note leaves the App's reach open even after a passing run", async () => {
  fake.installation = { id: 9, repos: ["octo/ebb", "octo/aims"] };
  fake.completeRun(HUB, { note: false });
  expect((await call("GET", `/api/projects/reach?hub=${HUB}&repo=octo/aims`)).data).toMatchObject({ reaches: null, reason: "the hub's last check did not say" });
  fake.completeRun(HUB);
  expect((await call("GET", `/api/projects/reach?hub=${HUB}&repo=octo/aims`)).data).toMatchObject({ reaches: true, how: "run" });
});

test("two requests at once start one hub run, and so does a second click before GitHub lists the first", async () => {
  const hub = fake.get(HUB)!;
  fake.completeRun(HUB);
  fake.listDelay = 300;
  const before = hub.dispatches;
  const ask = async () => ((await call("POST", "/api/projects/check", { hub: HUB })).data as { started: boolean }).started;
  expect((await Promise.all([ask(), ask()])).sort()).toEqual([false, true]);
  expect(await ask()).toBe(false);
  expect(hub.dispatches).toBe(before + 1);
  await Bun.sleep(350);
  expect(await ask()).toBe(false);
  fake.listDelay = 0;
  fake.completeRun(HUB);
  expect(await ask()).toBe(true);
  fake.completeRun(HUB);
});

test("right after creating the App, the session's key answers at once", async () => {
  app.s.apps.set(HUB, { id: "777", pem: fake.pem, slug: "tapster-octo-tap", at: Date.now() });
  fake.installation = { id: 9, repos: ["octo/ebb"] };
  expect((await aims()).app).toMatchObject({ reaches: false, how: "key" });
  fake.installation = { id: 9, repos: ["octo/ebb", "octo/aims"] };
  expect((await call("GET", `/api/projects/reach?hub=${HUB}&repo=octo/aims`)).data).toMatchObject({ reaches: true, how: "key" });
  app.s.apps.delete(HUB);
});

test("a project whose entry waits in a hub pull request is listed with the link; its setup says what main lacks", async () => {
  const hub = fake.get(HUB)!;
  hub.branches.set("tapster-add-ebb", new Map([["tapster.yml", `version: 1\ntap: octo/tap\npackages:\n  - name: ebb\n    repo: octo/ebb\n    binaries: [ebb]\n    assets: { linux-amd64: "ebb_{version}_linux_amd64.tar.gz" }\n`]]));
  hub.pulls.push({ number: 3, head: "tapster-add-ebb", html_url: "https://github.com/octo/homebrew-tap/pull/3", title: "Add ebb" });
  const ebb = (await statuses()).find((p) => p.name === "ebb")!;
  expect(ebb.entry).toMatchObject({ state: "proposed", pr: "https://github.com/octo/homebrew-tap/pull/3" });
  expect(ebb.setup).toEqual({ ok: false, problems: ["there is no .goreleaser.yaml on main", "there is no .github/workflows/release.yml on main"], triggers: [] });
  expect(ebb.release.next).toBe("v0.1.0");
  hub.pulls.length = 0;
  hub.branches.delete("tapster-add-ebb");
  expect((await statuses("&repo=octo/ebb"))[0]!.entry).toEqual({ state: "missing", pr: null, proposal: null, blocked: null });
});

test("a release tags the shown commit on GitHub and refuses a moved branch, a lower version and an existing tag", async () => {
  const repo = fake.get("octo/aims")!;
  const shown = (await aims()).release.head!.sha;
  const post = (tag: string, sha = shown) => call("POST", "/api/projects/release", { hub: HUB, repo: "octo/aims", tag, sha });
  const moved = await post("v0.2.2", "f".repeat(40));
  expect(moved.status).toBe(400);
  expect((moved.data.error as { reason: string }).reason).toBe("main moved since this page read it");
  expect((await post("v0.2.1")).data.error).toMatchObject({ reason: "v0.2.1 cannot be released", fix: "Pick a version higher than v0.2.1, the highest tag on GitHub." });
  expect((await post("0.2.2")).status).toBe(400);
  const real = fake.fetch;
  repo.tags.set("v0.3.0", "9".repeat(40));
  fake.fetch = async (input, init) => (String(input).includes("/matching-refs/") ? new Response("[]", { headers: { "content-type": "application/json" } }) : real(input, init));
  const taken = await post("v0.3.0");
  fake.fetch = real;
  repo.tags.delete("v0.3.0");
  expect((taken.data.error as { reason: string }).reason).toBe("v0.3.0 already exists on octo/aims");
  expect((await call("POST", "/api/projects/release", { hub: HUB, repo: "octo/notes", tag: "v1.0.0", sha: shown })).status).toBe(400);
  expect((await post("v0.2.2")).data).toEqual({ tag: "v0.2.2", sha: shown });
  expect(repo.tags.get("v0.2.2")).toBe(shown);
  expect((await aims()).release.next).toBe("v0.2.3");
});

test("a tip that already carries a version tag is not released again, lightweight or annotated", async () => {
  const repo = fake.get("octo/aims")!;
  const head = repo.head;
  const s = await aims();
  expect(s.release).toMatchObject({ atHead: "v0.2.2", next: "v0.2.3" });
  const again = await call("POST", "/api/projects/release", { hub: HUB, repo: "octo/aims", tag: "v0.2.3", sha: head });
  expect(again.data.error).toEqual({ reason: "main has nothing new since v0.2.2", fix: "Push the changes you want to release to main, then release again." });
  repo.head = "c".repeat(40);
  repo.annotated.set("d".repeat(40), repo.head);
  repo.tags.set("v0.3.0", "d".repeat(40));
  expect((await aims()).release.atHead).toBe("v0.3.0");
  repo.tags.delete("v0.3.0");
  expect((await aims()).release.atHead).toBeNull();
  repo.head = head;
});

test("a release stops when GitHub cannot list the tags and counts a tag it already made at that commit as done", async () => {
  const repo = fake.get("octo/aims")!;
  const head = repo.head;
  repo.head = "e".repeat(40);
  const real = fake.fetch;
  fake.fetch = async (input, init) => (String(input).includes("/matching-refs/") ? new Response("{}", { status: 500 }) : real(input, init));
  const blind = await call("POST", "/api/projects/release", { hub: HUB, repo: "octo/aims", tag: "v0.9.0", sha: repo.head });
  fake.fetch = real;
  expect(blind.data.error).toMatchObject({ reason: "GitHub did not list the tags of octo/aims" });
  expect(repo.tags.has("v0.9.0")).toBe(false);
  fake.fetch = async (input, init) => {
    if (String(input).endsWith("/repos/octo/aims/git/refs") && init?.method === "POST") await real(input, init);
    return real(input, init);
  };
  const twice = await call("POST", "/api/projects/release", { hub: HUB, repo: "octo/aims", tag: "v0.9.0", sha: repo.head });
  fake.fetch = real;
  expect(twice.data).toEqual({ tag: "v0.9.0", sha: "e".repeat(40) });
  repo.tags.delete("v0.9.0");
  repo.runs = repo.runs.filter((r) => r.head_branch !== "v0.9.0");
  repo.head = head;
});

test("following a release shows its run, then the draft with the hub's note, then the hub's publish", async () => {
  const follow = async () => (await call("GET", `/api/projects/follow?hub=${HUB}&repo=octo/aims&tag=v0.2.2`)).data as unknown as FollowView;
  const first = await follow();
  expect(first.run?.status).toBe("queued");
  expect([first.draft, first.published]).toEqual([null, null]);
  const repo = fake.get("octo/aims")!;
  const draft = { id: 22, tag_name: "v0.2.2", draft: true, prerelease: false, created_at: "2026-10-20T10:00:00Z", published_at: null, assets: [], body: withNote("notes", "a.tar.gz does not match checksums.txt"), html_url: "https://github.com/octo/aims/releases/tag/v0.2.2" };
  repo.releases.unshift(draft);
  const hub = fake.get(HUB)!;
  const publish = async () => (await call("POST", "/api/projects/publish", { hub: HUB, repo: "octo/aims" })).data;
  const before = hub.dispatches;
  expect(await publish()).toEqual({ started: true, run: null, doorbell: false });
  expect(await publish()).toMatchObject({ started: false, doorbell: false });
  expect(hub.dispatches).toBe(before + 1);
  expect((await follow()).hubRun).toMatchObject({ status: "queued", url: hub.runs[0]!.html_url });
  fake.completeRun(HUB);
  repo.repoVars.set("TAPSTER_DOORBELL", "https://bell.example.com");
  expect(await publish()).toEqual({ started: false, run: null, doorbell: true });
  expect(hub.dispatches).toBe(before + 1);
  repo.repoVars.delete("TAPSTER_DOORBELL");
  expect((await call("POST", "/api/projects/publish", { hub: HUB, repo: "octo/notes" })).status).toBe(400);
  expect((await follow()).draft).toEqual({ url: draft.html_url, note: "tapster will not publish this draft: a.tar.gz does not match checksums.txt" });
  expect((await aims()).release.draft).toMatchObject({ tag: "v0.2.2", note: "tapster will not publish this draft: a.tar.gz does not match checksums.txt" });
  Object.assign(draft, { draft: false, body: "notes", published_at: "2026-10-20T10:10:00Z" });
  fake.get(HUB)!.files!.set(".tapster/state.json", JSON.stringify({ version: 1, packages: { aims: [{ tag: "v0.2.2", releaseId: 22, checksums: "a".repeat(64), status: "published" }] } }));
  expect((await follow()).published).toEqual({ url: draft.html_url, byHub: true });
  const s = await aims();
  expect(s.release.latest).toMatchObject({ tag: "v0.2.2", byHub: true });
  expect(s.secrets.published).toBe(true);
  expect((await call("GET", `/api/projects/follow?hub=${HUB}&repo=octo/aims&tag=nope`)).status).toBe(400);
});

test("adding a project that already has tapster's files opens no pull request", async () => {
  const project = { hub: HUB, repo: "octo/aims" };
  expect((await call("POST", "/api/projects/inspect", project)).data).toMatchObject({ inHub: true, ready: true, setup: null });
  const options = { workflow: "release.yml", autoTag: false, dependabot: false, force: false };
  const diff = (await call("POST", "/api/projects/preview", { ...project, options })).data as unknown as DiffView;
  expect(diff.files.map((f) => f.change)).toEqual(["same", "same"]);
  const added = (await call("POST", "/api/projects/add", { ...project, snapshot: diff.snapshot, options })).data as unknown as AddView;
  expect(added.setup).toBeNull();
  expect(fake.get("octo/aims")!.pulls).toEqual([]);
  expect(added.lines.join("\n")).toContain("octo/homebrew-tap already has the entry for aims");
  expect((await call("POST", "/api/projects/inspect", { hub: HUB, repo: "octo/ebb" })).data.ready).toBe(false);
});

test("the status reads the hub's tapster.yml once, lists its pull requests once and keeps at most 32 GitHub calls in flight", async () => {
  const urls: string[] = [];
  let now = 0;
  let peak = 0;
  const counting = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    peak = Math.max(peak, ++now);
    try {
      await Bun.sleep(2);
      return await fake.fetch(input, init);
    } finally {
      now--;
    }
  }) as typeof fetch;
  const { call: counted } = webApp(fake, home, { github: async () => new GitHub("t", counting, async () => {}, "user") });
  const res = await counted("GET", `/api/projects/status?hub=${HUB}`);
  expect(res.status).toBe(200);
  expect((res.data as unknown as StatusView).projects.map((p) => p.name)).toEqual((await statuses()).map((p) => p.name));
  expect(urls.filter((u) => u.includes(`/repos/${HUB}/contents/tapster.yml?ref=main`))).toHaveLength(1);
  expect(urls.filter((u) => u.includes(`/repos/${HUB}/pulls?`))).toEqual([`https://api.github.com/repos/${HUB}/pulls?state=open&per_page=100`]);
  expect(peak).toBeGreaterThan(8);
  expect(peak).toBeLessThanOrEqual(32);
});

test("an unannotated draft uses only a matching failed job and cannot be blindly retried or retagged", async () => {
  const repo = fake.get("octo/aims")!;
  const hub = fake.get(HUB)!;
  const tag = "v0.9.0";
  const draft = { id: 777, tag_name: tag, draft: true, prerelease: false, created_at: "2026-10-21T10:00:00Z", published_at: null, assets: [], body: "notes", html_url: "https://github.com/octo/aims/releases/tag/v0.9.0" };
  repo.releases.unshift(draft);
  const failed = (id: number, name: string) => {
    const url = `https://github.com/${HUB}/actions/runs/${id}`;
    const shared = { status: "completed", conclusion: "failure" };
    const at = "2026-10-21T10:05:00Z";
    return { id, event: "workflow_dispatch", created_at: at, head_sha: hub.head, html_url: url, ...shared,
      jobs: [{ id: id + 100, name: "sign", completed_at: at, html_url: `${url}/job/${id + 100}`, ...shared,
        annotations: [{ title: "", annotation_level: "failure", message: `${name} ${tag}: the app's bundle id is different` }] }] };
  };
  hub.runs.unshift(failed(9902, "other"), failed(9901, "aims"));
  const count = hub.dispatches;
  const follow = () => call("GET", `/api/projects/follow?hub=${HUB}&repo=octo/aims&name=aims&tag=${tag}`);
  expect((await follow()).data.failure).toMatchObject({ run: 9901, step: "sign", url: hub.runs[1]!.jobs![0]!.html_url });
  expect((await aims()).release.failure?.run).toBe(9901);
  repo.releases.unshift({ ...draft, id: 778, tag_name: "v0.9.2" });
  expect((await aims()).release).toMatchObject({ multiple: true, draft: { id: 777 }, failure: { run: 9901 } });
  expect((await follow()).data.multiple).toBe(true);
  repo.releases.shift();
  expect((await call("GET", `/api/projects/follow?hub=${HUB}&repo=octo/aims&name=aims&tag=${tag}&draftId=778`)).status).toBe(400);
  const original = fake.fetch;
  fake.fetch = async (url, init) => String(url).includes("/actions/workflows/tapster.yml/runs") ? Response.json({}, { status: 403 }) : original(url, init);
  try {
    expect((await follow()).data.unverified).toBe(true);
    expect((await aims()).release.unverified).toBe(true);
  } finally { fake.fetch = original; }
  const retry = (draftId: number) => call("POST", "/api/projects/retry", { hub: HUB, name: "aims", repo: "octo/aims", tag, draftId });
  expect((await retry(776)).status).toBe(400);
  expect((await retry(777)).status).toBe(400);
  expect((await call("POST", "/api/projects/release", { hub: HUB, repo: "octo/aims", tag: "v0.9.1", sha: repo.head })).status).toBe(400);
  expect(hub.dispatches).toBe(count);
  expect(repo.tags.has("v0.9.1")).toBe(false);
  hub.runs.splice(0, 2);
  expect((await follow()).data.failure).toBeNull();
  expect((await retry(777)).data.started).toBe(true);
  expect((await retry(777)).data.started).toBe(false);
  expect(hub.dispatches).toBe(count + 1);
});
