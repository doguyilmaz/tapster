import { expect, test } from "bun:test";
import type { HubView, ProjectStatus } from "../src/web/contract";
import { awaitingDraft, bumps, canRelease, followSteps, highestTag, nextTag, pendingAuto, suggestBump, projectNext, projectStop, projectSteps, projectUpdates, releaseMode, tagCommand, tagProblem, withRows } from "../src/web/status";
import { autoDecision } from "../src/release";
import { projectSummary } from "../src/web/summary";
import { stops } from "../src/web/steps";

const reach = (reaches: boolean | null): ProjectStatus["app"] => ({
  reaches,
  how: reaches === null ? null : "run",
  at: reaches === null ? null : "2026-10-20T10:00:00Z",
  since: reaches === null ? null : "2026-10-20T09:59:00Z",
  reason: reaches === false ? "the hub's App is not installed on octo/aims" : null,
  run: null,
  running: false,
  installUrl: "https://github.com/apps/x/installations/new",
});

const aims = (over: Partial<ProjectStatus> = {}): ProjectStatus => ({
  name: "aims",
  repo: "octo/aims",
  url: "https://github.com/octo/aims",
  kind: "go",
  defaultBranch: "main",
  setup: { ok: true, problems: [], triggers: [] },
  protection: { ok: true, off: false, problems: [] },
  entry: { state: "merged", pr: null, proposal: null, blocked: null },
  app: reach(true),
  release: { latest: null, draft: null, history: [], highest: null, next: "v0.1.0", autoTag: false, atHead: null, suggest: null, head: { sha: "a".repeat(40), subject: "Start", date: "2026-10-01T00:00:00Z", url: "https://github.com/octo/aims/commit/a" } },
  secrets: { names: [], published: false },
  unreadable: null,
  ...over,
});

test("the next tag is the next patch after the highest semver tag on GitHub", () => {
  expect(highestTag(["v0.2.0", "v0.2.1", "latest", "v0.1.9", "nightly-3"])).toBe("v0.2.1");
  expect(nextTag(highestTag(["v0.2.0", "v0.2.1"]))).toBe("v0.2.2");
  expect(highestTag(["v0.2.1", "v0.10.0"])).toBe("v0.10.0");
  expect(nextTag("v1.4.0-rc.2")).toBe("v1.4.0");
  expect(nextTag(null)).toBe("v0.1.0");
  expect(highestTag(["release", "1.0.0"])).toBeNull();
});

test("a chosen version must have the tag shape and be higher than every tag", () => {
  expect(tagProblem("v0.2.2", "v0.2.1")).toBeNull();
  expect(tagProblem("v0.3.0-rc.1", "v0.2.1")).toBeNull();
  expect(tagProblem("v1.0.0", null)).toBeNull();
  expect(tagProblem("0.2.2", "v0.2.1")).toContain("v1.2.3");
  expect(tagProblem("v0.2.1", "v0.2.1")).toContain("higher than v0.2.1");
  expect(tagProblem("v0.1.5", "v0.2.1")).toContain("higher than v0.2.1");
  expect(tagProblem("v0.2.1-rc.1", "v0.2.1")).toContain("higher than v0.2.1");
});

test("a published release cannot hide new commits, and the selected minor bump is shown", () => {
  const s = aims();
  s.release = { ...s.release, latest: { tag: "v1.2.3", url: "u", byHub: true }, highest: "v1.2.3", next: "v1.2.4", changes: { since: "v1.2.3", commits: 3 }, suggest: { kind: "minor", reason: "feat" } };
  expect(projectSteps(s).find((x) => x.id === "release")).toMatchObject({ state: "open", label: "Release v1.3.0" });
  expect(projectUpdates(s)).toMatchObject([{ id: "commits", label: "New commits", detail: expect.stringContaining("3 commits") }]);
  s.release.auto = "daily";
  s.release.autoTag = true;
  expect(projectSteps(s).find((x) => x.id === "release")).toMatchObject({ state: "open", label: "v1.3.0 is waiting" });
  expect(projectSummary(s)).toMatchObject({ title: "v1.3.0 is waiting", action: "Review release" });
  s.release.suggest = null;
  expect(projectSteps(s).find((x) => x.id === "release")).toMatchObject({ state: "open", label: "New commits on main" });
  s.release.suggest = { kind: "minor", reason: "feat" };
  s.release.draft = { tag: "v1.3.0", url: "d", note: null };
  expect(projectSteps(s).find((x) => x.id === "release")).toMatchObject({ state: "wait" });
  expect(projectUpdates(s)).toHaveLength(1);
  s.release.draft.note = "Missing asset";
  expect(projectSteps(s).find((x) => x.id === "release")).toMatchObject({ state: "attention" });
});

test("automatic mode names a waiting version only when it can still be tagged", () => {
  const s = aims();
  const release: ProjectStatus["release"] = { ...s.release, auto: "push", autoTag: true, latest: { tag: "v0.1.6", url: "u", byHub: true }, highest: "v0.1.6", next: "v0.1.7", changes: { since: "v0.1.6", commits: 2 }, suggest: { kind: "patch", reason: "code" } };
  const waiting = (over: Partial<ProjectStatus["release"]> = {}, project: Partial<ProjectStatus> = {}) => pendingAuto(aims({ ...project, release: { ...release, ...over } }));
  expect(waiting()).toEqual({ tag: "v0.1.7", kind: "patch", approve: false });
  expect(waiting({ auto: "daily" })?.tag).toBe("v0.1.7");
  expect(waiting({ auto: "off" })).toBeNull();
  expect(waiting({ auto: null })).toBeNull();
  expect(waiting({ suggest: null })).toBeNull();
  expect(waiting({ estimate: true })).toBeNull();
  expect(waiting({ draft: { tag: "v0.1.7", url: "d", note: null } })).toBeNull();
  expect(waiting({ atHead: "v0.1.6" })).toBeNull();
  expect(waiting({ latest: { tag: "v0.1.5", url: "u", byHub: true } })).toBeNull();
  expect(waiting({ head: { ...s.release.head!, skip: "[skip ci]" } })).toBeNull();
  expect(waiting({ unavailable: true })).toBeNull();
  expect(waiting({}, { paused: true })).toBeNull();
  expect(waiting({}, { setup: { ok: false, problems: ["x"], triggers: [] } })).toBeNull();
});

test("an automatic project without a version waits with its first one", () => {
  const s = aims();
  s.release = { ...s.release, auto: "push", autoTag: true, latest: null, highest: null, next: "v0.1.0", atHead: null, changes: null, suggest: null };
  expect(pendingAuto(s)).toEqual({ tag: "v0.1.0", kind: "patch", approve: false });
  expect(projectSummary(s)).toMatchObject({ group: "next", title: "v0.1.0 is waiting" });
});

test("a project read again replaces only its own rows and keeps their places", () => {
  const row = (name: string, repo: string, next = "old") => ({ ...aims(), name, repo, url: next });
  const list = [row("a", "o/a"), row("b", "o/b"), row("c", "o/b"), row("d", "o/d")];
  const now = withRows(list, "O/B", [row("b", "o/B", "new"), row("e", "o/B", "new")]);
  expect(now.map((s) => `${s.name}:${s.url}`)).toEqual(["a:old", "b:new", "d:old", "e:new"]);
});

test("a breaking change after 1.0.0 waits for the owner's approval as a major version", () => {
  const stopped = autoDecision([{ message: "feat!: drop the old flag", files: ["a.ts"] }], "v1.4.0", ["a.ts"]);
  expect(stopped).toMatchObject({ tag: null, blocked: true });
  const s = aims();
  s.release = { ...s.release, auto: "push", autoTag: true, latest: { tag: "v1.4.0", url: "u", byHub: true }, highest: "v1.4.0", next: "v1.4.1", changes: { since: "v1.4.0", commits: 1 }, suggest: null, decision: stopped.reason };
  expect(pendingAuto(s)).toEqual({ tag: "v2.0.0", kind: "major", approve: true });
  expect(projectSummary(s)).toMatchObject({ group: "attention", title: "Approve v2.0.0", focus: "release" });
  s.release.decision = "Invalid Release trailer. Use Release: patch, Release: minor or Release: major.";
  expect(pendingAuto(s)).toBeNull();
});

test("a tag whose build failed needs a look, then gives way to the next version", () => {
  const s = aims();
  s.release = { ...s.release, auto: "push", autoTag: true, latest: { tag: "v0.1.6", url: "u", byHub: true }, highest: "v0.1.7", next: "v0.1.8", atHead: "v0.1.7", failedBuild: { tag: "v0.1.7", url: "r", conclusion: "failure" } };
  expect(awaitingDraft(s.release)).toBeNull();
  expect(projectSummary(s)).toMatchObject({ group: "attention", title: "The build of v0.1.7 failed", focus: "release" });
  s.release = { ...s.release, atHead: null, changes: { since: "v0.1.7", commits: 1 }, suggest: { kind: "patch", reason: "fix" } };
  expect(pendingAuto(s)?.tag).toBe("v0.1.8");
  expect(projectSummary(s)).toMatchObject({ group: "next", title: "v0.1.8 is waiting", detail: expect.stringContaining("The build of v0.1.7 failed.") });
});

test("an unpublished tag awaits a draft while a published tag has nothing new", () => {
  const s = aims();
  s.release = { ...s.release, latest: { tag: "v1.2.3", url: "u", byHub: true }, highest: "v1.2.4", atHead: "v1.2.4" };
  expect(projectSteps(s).find((x) => x.id === "release")).toMatchObject({ state: "wait", label: "Tagged v1.2.4; awaiting draft" });
  s.release.highest = s.release.atHead = "v1.2.3";
  expect(projectSteps(s).find((x) => x.id === "release")).toMatchObject({ state: "done", label: "Published v1.2.3" });
  expect(projectUpdates(s)).toEqual([]);
});

test("configuration changes and their pending PR remain visible independently from release state", () => {
  const s = aims();
  s.config = { entry: "old", update: "new", from: [], manual: [], pending: null };
  expect(projectUpdates(s)).toMatchObject([{ id: "config", label: "Config update" }]);
  s.config.pending = { pr: "https://github.com/o/tap/pull/1", head: "h", entry: "new", blocked: null };
  expect(projectUpdates(s)).toMatchObject([{ id: "config", label: "Config PR" }]);
  s.config.pending.blocked = "The entry changed";
  expect(projectUpdates(s)).toMatchObject([{ id: "config", label: "Review config", tone: "warn" }]);
  s.release.changes = { since: "v1.2.3", commits: 1 };
  expect(projectUpdates(s).map((x) => x.id)).toEqual(["commits", "config"]);
  s.unreadable = "Unavailable";
  expect(projectUpdates(s)).toEqual([]);
});

test("the release mode distinguishes built-in automation, custom workflow tags and manual releases", () => {
  const s = aims();
  expect(releaseMode(s)?.label).toBe("Manual");
  s.release.autoTag = true;
  expect(releaseMode(s)?.label).toBe("Tag key");
  s.release.auto = "daily";
  expect(releaseMode(s)?.label).toBe("Auto · daily");
  s.release.auto = "push";
  expect(releaseMode(s)?.label).toBe("Auto · push");
  s.release.auto = "off";
  expect(releaseMode(s)?.label).toBe("Manual");
  s.unreadable = "Unavailable";
  expect(releaseMode(s)).toBeNull();
});

test("the tag command tags the commit on GitHub, never the local clone", () => {
  expect(tagCommand("octo/aims", "v0.2.2", { sha: "b".repeat(40) })).toBe(`gh api --method POST repos/octo/aims/git/refs -f ref=refs/tags/v0.2.2 -f sha=${"b".repeat(40)}`);
  expect(tagCommand("octo/aims", "v0.2.2", { branch: "main" })).toStartWith('gh api --method POST repos/octo/aims/git/refs -f ref=refs/tags/v0.2.2 -f sha="$(gh api repos/octo/aims/commits/main --jq ');
  expect(tagCommand("octo/aims", "v0.2.2", { branch: "x;rm -rf /" })).toBeNull();
});

test("each fact is a done step or the next step, in the order of the card", () => {
  const s = aims({
    app: reach(false),
    entry: { state: "proposed", pr: "https://github.com/octo/homebrew-tap/pull/7", proposal: null, blocked: null },
    secrets: { names: ["HOMEBREW_TAP_GITHUB_TOKEN"], published: false },
  });
  expect(projectSteps(s).map((x) => [x.id, x.state])).toEqual([
    ["setup", "done"],
    ["protect", "done"],
    ["entry", "open"],
    ["app", "open"],
    ["release", "open"],
  ]);
  expect(projectNext(s)?.label).toBe("Merge the hub entry");
  expect(projectNext(aims({ app: reach(false) }))?.label).toBe("Install the App");
  expect(projectNext(aims({ release: { ...aims().release, highest: "v0.2.1", next: "v0.2.2" } }))?.label).toBe("Release v0.2.2");
});

test("old release secrets become a step only once the hub has published a release", () => {
  const published = { tag: "v0.2.2", url: "u", byHub: true };
  const done = aims({ release: { ...aims().release, latest: published }, secrets: { names: ["MACOS_SIGN_P12"], published: true } });
  expect(projectSteps(done).map((x) => [x.id, x.state])).toEqual([
    ["setup", "done"],
    ["protect", "done"],
    ["entry", "done"],
    ["app", "done"],
    ["release", "done"],
    ["secrets", "open"],
  ]);
  expect(projectNext(done)?.label).toBe("Delete 1 old secret");
  expect(projectNext({ ...done, secrets: { names: [], published: true } })).toBeNull();
});

test("a draft the hub refused needs attention and one it has not reached yet waits", () => {
  const refused = aims({ release: { ...aims().release, draft: { tag: "v0.2.2", url: "u", note: "the tag does not exist" } } });
  expect(projectNext(refused)).toMatchObject({ id: "release", state: "attention", label: "Fix the draft v0.2.2" });
  const waiting = aims({ release: { ...aims().release, draft: { tag: "v0.2.2", url: "u", note: null } } });
  expect(projectNext(waiting)).toMatchObject({ id: "release", state: "wait", label: "The hub publishes v0.2.2 next" });
});

test("a project GitHub does not show needs attention and offers no release", () => {
  const gone = aims({ unreadable: "GitHub GET /repos/octo/aims returned 404. Check the name." });
  expect(projectSteps(gone)).toEqual([{ id: "setup", state: "attention", label: "GitHub did not show it" }]);
  expect(canRelease(gone)).toEqual({ ok: false, why: "GitHub GET /repos/octo/aims returned 404. Check the name." });
  expect(projectStop([gone], 1)).toEqual({ done: false, status: "aims: GitHub did not show it" });
});

test("a default branch whose tip already carries an unpublished version tag cannot be tagged again", () => {
  const done = aims({ release: { ...aims().release, highest: "v0.2.2", next: "v0.2.3", atHead: "v0.2.2" } });
  expect(canRelease(done)).toEqual({ ok: false, why: "Nothing new on main since v0.2.2." });
  expect(projectSteps(done).find((x) => x.id === "release")).toEqual({ id: "release", state: "wait", label: "Tagged v0.2.2; awaiting draft" });
});

test("an App reach the hub has not checked yet is a step but blocks no release", () => {
  const unknown = aims({ app: reach(null) });
  expect(projectSteps(unknown).find((x) => x.id === "app")).toEqual({ id: "app", state: "open", label: "Let the hub check its App" });
  expect(canRelease(unknown)).toEqual({ ok: true, why: null });
  expect(projectSteps(aims({ app: { ...reach(null), running: true } })).find((x) => x.id === "app")).toEqual({ id: "app", state: "wait", label: "The hub checks its App" });
});

test("the release button waits for tapster's workflow but not for the App and never replaces a tagging workflow", () => {
  expect(canRelease(aims())).toEqual({ ok: true, why: null });
  expect(canRelease(aims({ setup: { ok: false, problems: ["x"], triggers: [] } }))).toEqual({ ok: false, why: "First the release workflow on main must be tapster's." });
  expect(canRelease(aims({ app: reach(false) }))).toEqual({ ok: true, why: null });
  expect(canRelease(aims({ release: { ...aims().release, autoTag: true } }))).toEqual({ ok: false, why: "A tag key is configured. Check your tagging workflow or choose a mode in Release settings." });
  expect(canRelease(aims({ release: { ...aims().release, head: null } })).ok).toBe(false);
});

test("the setup route's project stop reads the project statuses", () => {
  const h: HubView = {
    name: "octo/homebrew-tap",
    url: "u",
    private: false,
    empty: false,
    protect: { done: true, environment: true, checks: [], others: [] },
    app: { id: "1", slug: "s", key: true, held: false, install: null },
    apple: { needed: null, certificate: null, certificateStored: false, notary: false },
    files: { config: true, state: true, readme: true, workflow: "current", pinned: null, update: null, every: null },
    packages: [{ name: "aims", repo: "octo/aims", kind: "go" }],
    invalid: [],
    issue: null,
    extras: { doorbell: { on: false, origin: null, app: null, install: null, key: false, cloudflare: null, accounts: null, tokenPage: "" }, linux: { wanted: false, stored: false, gpg: false, keystore: null, maintainer: null, tools: [], left: [] }, sparkle: [], certificates: [] },
  };
  const project = (list: ProjectStatus[] | null) => stops(h, "no", Date.now(), list).find((s) => s.id === "project")!;
  expect(project(null)).toMatchObject({ state: "done", status: ["1 in the hub"] });
  expect(project([aims({ app: reach(false) })])).toMatchObject({ state: "now", status: ["aims: Install the App"] });
});

test("the route's project stop sums up the projects the same way", () => {
  expect(projectStop(null, 2)).toEqual({ done: true, status: "2 in the hub" });
  expect(projectStop(null, 0)).toEqual({ done: false, status: "None yet" });
  expect(projectStop([aims()], 1)).toEqual({ done: true, status: "1 in the hub" });
  expect(projectStop([aims({ entry: { state: "proposed", pr: "p", proposal: null, blocked: null } })], 0)).toEqual({ done: false, status: "aims: Merge the hub entry" });
  const other = aims({ name: "ebb", repo: "octo/ebb", app: reach(false) });
  expect(projectStop([aims({ entry: { state: "proposed", pr: "p", proposal: null, blocked: null } }), other], 1)).toEqual({ done: false, status: "2 projects need you" });
});

test("Release offers the next patch, minor and major after the highest tag", () => {
  expect(bumps("v0.2.2")).toEqual({ patch: "v0.2.3", minor: "v0.3.0", major: "v1.0.0" });
  expect(bumps("v1.4.0-rc.2")).toEqual({ patch: "v1.4.0", minor: "v1.4.0", major: "v2.0.0" });
  expect(bumps(null)).toEqual({ patch: "v0.1.0", minor: "v0.1.0", major: "v1.0.0" });
});

test("each release step waits while it is really in progress, so steps can overlap", () => {
  const f = (o: Partial<Parameters<typeof followSteps>[0]>) => followSteps({ run: "none", draft: "none", published: false, hubBusy: false, ...o });
  expect(f({})).toEqual(["wait", "wait", "open"]);
  expect(f({ run: "running", draft: "open", hubBusy: true })).toEqual(["wait", "done", "wait"]);
  expect(f({ run: "ok", draft: "open" })).toEqual(["done", "done", "wait"]);
  expect(f({ run: "failed" })).toEqual(["attention", "open", "open"]);
  expect(f({ run: "ok", draft: "note" })).toEqual(["done", "attention", "open"]);
  expect(f({ run: "ok", draft: "open", published: true })).toEqual(["done", "done", "done"]);
});

test("the suggested bump follows Conventional Commits since the highest tag", () => {
  expect(suggestBump(["fix: crash on start", "docs: typo"], "v1.4.2")).toEqual({ kind: "patch", reason: "1 commit fixes something (fix:)" });
  expect(suggestBump(["feat: dark mode", "feat(ui): picker", "fix: x"], "v1.4.2")).toEqual({ kind: "minor", reason: "2 commits add features (feat:)" });
  expect(suggestBump(["feat!: drop the old config", "fix: x"], "v1.4.2")).toEqual({ kind: "major", reason: "1 commit marks a breaking change" });
  expect(suggestBump(["refactor: x\n\nBREAKING CHANGE: the flag is gone"], "v1.4.2")).toEqual({ kind: "major", reason: "1 commit marks a breaking change" });
  expect(suggestBump(["feat!: drop it"], "v0.4.2")).toEqual({ kind: "minor", reason: "1 commit marks a breaking change; before 1.0.0 that bumps the minor version" });
  expect(suggestBump(["Say in setup whether moving the pin changes the hub"], "v1.6.3")).toEqual({ kind: "patch", reason: "no commit since v1.6.3 uses Conventional Commits types, so pick the bump yourself" });
  expect(suggestBump([], null).kind).toBe("patch");
});

test("a failed draft takes priority over unfinished setup and can never look published", () => {
  const draft = { tag: "v0.2.2", url: "draft", note: null };
  const failure = { step: "Signing", reason: "Unexpected bundle identifier", url: "job", head: "abc", run: 7 };
  const s = aims({ app: reach(false), release: { ...aims().release, draft, failure } });
  expect(projectSummary(s)).toMatchObject({ title: "Signing failed", detail: failure.reason, group: "attention", focus: "failure" });
  expect(projectSummary({ ...s, unreadable: "Not found" }).title).toBe("Repository unavailable");
  expect(projectSummary({ ...s, release: { ...s.release, unverified: true } }).title).toBe("Release status unverified");
});

test("tracking keeps the unpublished tag when the branch advances before the draft opens", () => {
  const release = { ...aims().release, highest: "v0.2.2", atHead: null, changes: { since: "v0.2.2", commits: 2 } };
  expect(awaitingDraft(release)).toBe("v0.2.2");
  expect(projectSummary(aims({ release }))).toMatchObject({ group: "active", title: "Tagged v0.2.2" });
  expect(awaitingDraft({ ...release, latest: { tag: "v0.2.2", url: "release", byHub: true } })).toBeNull();
  expect(awaitingDraft({ ...release, draft: { tag: "v0.2.2", url: "draft", note: null } })).toBeNull();
});

test("the project summary distinguishes a held draft, a tagged build and a published version", () => {
  const draft = { tag: "v0.2.2", url: "draft", note: null, waiting: ["companion"] };
  const release = { ...aims().release, highest: draft.tag, atHead: draft.tag };
  expect(projectSummary(aims({ release: { ...release, draft } })).detail).toContain("companion");
  expect(projectSummary(aims({ release }))).toMatchObject({ group: "active", action: "Track release" });
  const olderTag = { ...release, atHead: "v0.2.1" };
  expect(projectSummary(aims({ release: olderTag }))).toMatchObject({ group: "next", title: "Tagged v0.2.1" });
  const published = { ...release, latest: { tag: draft.tag, url: "release", byHub: true } };
  expect(projectSummary(aims({ release: published }))).toMatchObject({ group: "current", title: "Published v0.2.2" });
  expect(projectSummary(aims({ release: published, paused: true }))).toMatchObject({ group: "paused", focus: "manage" });
});

test("project actions follow setup, access and automatic tagging", () => {
  expect(projectSummary(aims({ setup: { ok: false, problems: ["Workflow missing"], triggers: [] } }))).toMatchObject({ focus: "setup", detail: "Workflow missing" });
  expect(projectSummary(aims({ app: reach(null) }))).toMatchObject({ group: "next", focus: "app" });
  expect(projectSummary(aims({ app: reach(false) }))).toMatchObject({ group: "attention", focus: "app" });
  expect(projectSummary(aims({ release: { ...aims().release, autoTag: true, auto: "daily" } }))).toMatchObject({ title: "v0.1.0 is waiting", action: "Review release" });
  expect(projectSummary(aims({ release: { ...aims().release, autoTag: true, auto: null } })).action).toBe("Review automation");
  expect(projectSummary(aims()).action).toBe("Review release");
});

test("the summary separates reviews from running jobs and gives skip markers priority over automation", () => {
  const s = aims();
  expect(projectSummary(s).group).toBe("next");
  expect(projectSummary(aims({ app: { ...reach(null), running: true } })).group).toBe("active");
  const release = { ...s.release, autoTag: true, auto: "push" as const, head: { ...s.release.head!, skip: "[skip ci]" } };
  expect(projectSummary(aims({ release })).detail).toContain("[skip ci]");
});

test("an automatic project whose new commits need no release is done, not next", () => {
  const s = aims();
  s.release = { ...s.release, latest: { tag: "v1.2.3", url: "u", byHub: true }, highest: "v1.2.3", next: "v1.2.4", changes: { since: "v1.2.3", commits: 1 }, auto: "push", autoTag: true, nothing: true };
  expect(projectSteps(s).find((x) => x.id === "release")).toMatchObject({ state: "done", label: "Published v1.2.3" });
  expect(projectUpdates(s)).toEqual([]);
  expect(projectSummary(s)).toMatchObject({ group: "current", title: "Published v1.2.3" });
  expect(canRelease(s)).toMatchObject({ ok: false, why: expect.stringContaining("Nothing to release") });
  s.release.autoOutdated = true;
  expect(projectSummary(s).group).toBe("current");
  expect(projectUpdates(s).map((u) => u.id)).toEqual(["workflow"]);
  s.release.highest = "v1.2.4";
  expect(projectSteps(s).find((x) => x.id === "release")!.state).not.toBe("done");
  s.release.highest = "v1.2.3";
  s.release.auto = "off";
  expect(projectUpdates(s).map((u) => u.id)).toContain("commits");
});
