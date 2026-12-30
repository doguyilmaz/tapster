import { RELEASE_CONFIG } from "../../auto/analysis";
import { type History, analyzeHistory } from "../../auto/remote";
import { releaseFailure } from "./failure";
import { parse } from "yaml";
import { z } from "zod";
import { noteIn } from "../../draftnote";
import { GitHubError, TapsterError } from "../../errors";
import { type GitHub, type Release as GitHubRelease, type Repo, early, limited } from "../../github";
import type { Source } from "../../fetch";
import { readHubFile } from "../../hubcommit";
import { type PackageConfig, parseHub, siblings, waitingSiblings } from "../../config";
import { protectionProblems } from "../../rulesets";
import { TAG, compareSemver, parseTag } from "../../semver";
import type { State } from "../../state";
import { type HubEntry, type TagRef, hubEntries, hubFacts, installLink, releaseSecrets, tagAt, tagCommit, tagRefs } from "../../cli/hubpr";
import type { AutoRunView, CommitView, FollowView, LogosView, ProjectStatus, ReleaseNote, StatusView } from "../contract";
import { type Ctx, type Routes, type Session, readJson } from "../server";
import { BUMPS, changesRelease, highestTag, nextTag, skipFix, skipMarker, suggestBump, tagProblem } from "../status";
import { configOf, fileAt } from "./config";
import { type Pull, proposal } from "./entry";
import { checkHub, hubRunList, me, startHubRun } from "./hub";
import { type HubChecks, hubChecks, reachOf, reachRoutes, stateOf } from "./reach";
import { AUTO_FILE, type AutoSource, autoMode, autoOutdated, copyBehind, currentSource, takesBump } from "../../cli/auto";
import { type BumpKind, MAX_RELEASE_COMMITS, releaseNotes } from "../../release";
import { logos } from "../logos";

const HOMEBREW_KEYS = ["notarize", "homebrew_casks", "brews", "scoops"];

const or = (items: string[]) => (items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);

// What starts the release workflow besides a version tag or a manual run; a merge that matches one starts a release.
export async function sinceTag(gh: GitHub, repo: string, tag: string, sha: string, onRange?: (ahead: number) => void): Promise<string[]> {
  const messages: string[] = [];
  for (let page = 1; page <= MAX_RELEASE_COMMITS / 100; page++) {
    const cmp = await gh.json<{ status?: string; ahead_by?: number; total_commits?: number; commits?: { commit: { message: string } }[] }>("GET", `/repos/${repo}/compare/${encodeURIComponent(tag)}...${sha}?per_page=100&page=${page}`);
    const ahead = cmp.ahead_by ?? cmp.total_commits;
    // The count is known before pagination. Large ranges and a later API failure must not hide new commits.
    if (page === 1 && cmp.status === "ahead" && ahead !== undefined && Number.isSafeInteger(ahead) && ahead > 0) onRange?.(ahead);
    if (!Array.isArray(cmp.commits) || cmp.status === "diverged" || cmp.status === "behind") throw new Error("The version's commit range could not be read completely.");
    messages.push(...cmp.commits.map((c) => c.commit.message));
    if (cmp.total_commits !== undefined && (!Number.isSafeInteger(cmp.total_commits) || cmp.total_commits < 0 || cmp.total_commits > MAX_RELEASE_COMMITS)) break;
    if (cmp.commits.length < 100) {
      if (cmp.total_commits !== undefined && messages.length !== cmp.total_commits) throw new Error("GitHub returned an incomplete commit range.");
      return messages;
    }
    if (messages.length === cmp.total_commits) return messages;
  }
  throw new Error(`Could not verify the full history within ${MAX_RELEASE_COMMITS} commits. Make a manual version decision.`);
}

export function releaseTriggers(workflow: string): string[] {
  let on: unknown;
  try {
    on = (parse(workflow) as { on?: unknown } | null)?.on;
  } catch {
    return [];
  }
  const named = typeof on === "string" || Array.isArray(on) ? Object.fromEntries(list(on).map((e) => [e, null])) : on && typeof on === "object" ? (on as Record<string, unknown>) : {};
  const out: string[] = [];
  if ("push" in named) {
    const push = (named.push ?? {}) as Record<string, unknown>;
    const branches = list(push.branches);
    const paths = list(push.paths);
    const onlyTags = "tags" in push && !("branches" in push) && !("branches-ignore" in push) && !("paths" in push) && !("paths-ignore" in push);
    if (!onlyTags) {
      const where = branches.length ? `pushes to ${or(branches)}` : Object.keys(push).length ? "pushes to any branch" : "every push";
      out.push(paths.length ? `${where} that change ${or(paths)}` : where);
    }
  }
  if ("schedule" in named) out.push("a schedule");
  if ("workflow_run" in named) out.push("another workflow finishing");
  return out;
}

// shared: the package shares its repository's releases. draftedBy names a Go package of that repository whose GoReleaser
// opens the draft. stems are the starts of the package's own archive names; its workflow must pack them.
export type SharedRelease = { draftedBy: string | null; stems: string[] };

export function setupProblems(o: { kind: string; branch: string; workflowName: string; goreleaser: string | null; workflow: string | null; shared?: SharedRelease }): string[] {
  const out: string[] = [];
  if (o.kind === "go") {
    let cfg: Record<string, unknown> | null = null;
    try {
      cfg = o.goreleaser === null ? null : ((parse(o.goreleaser) ?? {}) as Record<string, unknown>);
    } catch {
      out.push("GoReleaser's config is not valid YAML");
    }
    if (o.goreleaser === null) out.push(`there is no .goreleaser.yaml on ${o.branch}`);
    if (cfg) {
      if ((cfg.release as { draft?: unknown } | undefined)?.draft !== true) out.push("GoReleaser publishes releases instead of opening drafts");
      const left = HOMEBREW_KEYS.filter((k) => k in cfg!);
      if (left.length) out.push(`GoReleaser still has ${left.join(", ")}, which the hub does now`);
    }
  }
  if (o.workflow === null) return [...out, `there is no .github/workflows/${o.workflowName} on ${o.branch}`];
  if (o.kind !== "go" && !o.shared?.draftedBy && !/--draft\b/.test(o.workflow)) out.push("the workflow publishes releases instead of opening drafts");
  for (const stem of o.kind === "go" ? [] : (o.shared?.stems ?? [])) if (!o.workflow.includes(stem)) out.push(`the workflow does not pack ${stem}{version}`);
  if (!o.workflow.includes("actions/attest-build-provenance@")) out.push("the workflow does not attest the archives");
  const secrets = [...new Set(o.workflow.match(/\b(?:MACOS|HOMEBREW_TAP)_[A-Z0-9_]+/g) ?? [])];
  if (secrets.length) out.push(`the workflow still uses ${secrets.join(", ")}`);
  return out;
}

// The hub's reads, started together with the projects' own and awaited only where a value needs them. failed rejects
// with the first of them that failed, which fails the whole answer.
type Shared = {
  gh: GitHub;
  hub: string;
  source: Source;
  memo: Map<string, unknown>;
  hubText: Promise<string | null>;
  pulls: Promise<Pull[]>;
  facts: Promise<{ slug: string; apple: boolean } | null>;
  state: Promise<State>;
  ownerId: Promise<number>;
  checks: Promise<HubChecks>;
  packages: Promise<PackageConfig[]>;
  // What current automatic workflows run.
  auto: Promise<AutoSource>;
  failed: Promise<unknown>;
};

function shared(s: Session, gh: GitHub, hub: string, login: string): Shared {
  if (s.memo.size > 500) s.memo.clear();
  const hubText = early(readHubFile(gh, hub, "tapster.yml", "main"));
  const pulls = early(gh.json<Pull[]>("GET", `/repos/${hub}/pulls?state=open&per_page=100`));
  const facts = early(hubFacts(gh, hub).catch((e) => (e instanceof TapsterError ? null : Promise.reject(e))));
  const state = early(readHubFile(gh, hub, ".tapster/state.json", "main").then(stateOf));
  const ownerId = early(gh.json<{ id: number }>("GET", `/users/${login}`).then((o) => o.id));
  const checks = early(hubChecks(s, gh, hub));
  const packages = early(hubText.then((t) => (t ? parseHub(t, hub.split("/")[0]!).config.packages : []), () => []));
  const auto = early(currentSource(gh, hub, s.deps.pin));
  return { gh, hub, source: s.deps, memo: s.memo, hubText, pulls, facts, state, ownerId, checks, packages, auto, failed: early(Promise.all([facts, state, ownerId, checks, hubText])) };
}

// A range between two commits never changes, so the page fetches it once.
async function historyOf(sh: Shared, repo: string, sha: string, highest: string, base: string): Promise<History> {
  const key = `history ${repo.toLowerCase()} ${sha} ${highest} ${base}`;
  const kept = (sh.memo.get(key) as Promise<History> | undefined) ?? analyzeHistory(sh.gh, repo, sha, highest, base, "auto", sh.source);
  sh.memo.set(key, kept);
  const history = await kept.catch((): History => ({ unavailable: "The branch history could not be read." }));
  if ("unavailable" in history) sh.memo.delete(key);
  return history;
}

const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();

type Release = GitHubRelease & { html_url: string };

const newest = (list: Release[]) => list.filter((r) => TAG.test(r.tag_name)).sort((a, b) => compareSemver(parseTag(b.tag_name)!, parseTag(a.tag_name)!))[0] ?? null;

const HISTORY = 12;
const published = (list: Release[]) => list.filter((r) => !r.draft && r.published_at && TAG.test(r.tag_name))
  .sort((a, b) => Date.parse(b.published_at!) - Date.parse(a.published_at!)).slice(0, HISTORY)
  .map((r) => ({ tag: r.tag_name, url: r.html_url, at: r.published_at! }));

const notesOf = (messages: string[]): ReleaseNote[] => releaseNotes(messages).slice(0, 30);

type Commit = { sha: string; html_url: string; commit: { message: string; committer: { date: string } | null }; parents?: { sha: string }[]; files?: { filename: string }[] };

const subjectOf = (c: Commit) => clean(c.commit.message.split("\n")[0] ?? "").slice(0, 120);

// Pass refs only when GitHub listed them: without them parent.tag stays unknown and nothing is offered.
export async function withParentTag(gh: GitHub, repo: string, head: CommitView | null, refs: TagRef[] | null): Promise<CommitView | null> {
  if (!refs || !head?.parent || head.parent.skip) return head;
  return { ...head, parent: { ...head.parent, tag: await tagAt(gh, repo, refs, head.parent.sha) } };
}

export async function headOf(gh: GitHub, repo: string, branch: string): Promise<CommitView | null> {
  let sha: string;
  try {
    sha = (await gh.json<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`)).object.sha;
  } catch (e) {
    if (e instanceof GitHubError) return null;
    throw e;
  }
  return commitAt(gh, repo, sha);
}

// ref: a commit's sha or HEAD, the latest commit on the default branch.
async function commitAt(gh: GitHub, repo: string, ref: string): Promise<CommitView | null> {
  try {
    const c = await gh.json<Commit>("GET", `/repos/${repo}/commits/${ref}`);
    const head: CommitView = { sha: c.sha, subject: subjectOf(c), date: c.commit.committer?.date ?? "", url: c.html_url };
    const skip = skipMarker(c.commit.message);
    if (!skip) return head;
    const first = c.parents?.[0]?.sha;
    const before = first ? await gh.json<Commit>("GET", `/repos/${repo}/commits/${first}`).catch(() => null) : null;
    const files = c.files?.map((f) => f.filename);
    return {
      ...head,
      skip,
      parent: before && { sha: before.sha, subject: subjectOf(before), url: before.html_url, skip: skipMarker(before.commit.message) },
      changesRelease: !files || files.length >= 300 || changesRelease(files),
    };
  } catch (e) {
    if (e instanceof GitHubError) return null;
    throw e;
  }
}

// The two reads every later step waits on, started for all projects before the rest of their reads.
type Start = { project: Promise<Repo>; tip: Promise<CommitView | null> };

const begin = (gh: GitHub, repo: string, project = gh.getRepo(repo)): Start => ({ project: early(project), tip: early(commitAt(gh, repo, "HEAD")) });

async function failedBuild(gh: GitHub, repo: string, workflow: string, tag: string): Promise<ProjectStatus["release"]["failedBuild"]> {
  const runs = await gh.json<{ workflow_runs: { status: string; conclusion: string | null; html_url: string }[] }>("GET", `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?event=push&branch=${encodeURIComponent(tag)}&per_page=1`).catch(() => null);
  const run = runs?.workflow_runs[0];
  return run?.status === "completed" && run.conclusion && run.conclusion !== "success" ? { tag, url: run.html_url, conclusion: run.conclusion } : null;
}

async function projectStatus(sh: Shared, e: Listed, start: Start): Promise<ProjectStatus> {
  const { gh } = sh;
  // Read files at the same revision as the release decision, even if the branch moves during refresh.
  const read = (path: string) => start.tip.then((tip) =>
    tip && /^[0-9a-f]{40,64}$/.test(tip.sha)
      ? fileAt(gh, e.repo, path, tip.sha, sh.memo)
      : readHubFile(gh, e.repo, path, "HEAD"),
  );
  // Comparing the tip and checking drafts need tags and releases, independent of the workflow files.
  const versions = early(Promise.all([
    gh.listReleases(e.repo).catch(() => null) as Promise<Release[] | null>,
    tagRefs(gh, e.repo).catch(() => null),
    start.tip,
  ]));
  const reads = early(
    Promise.all([
      e.kind === "go" ? read(".goreleaser.yaml").then((t) => t ?? read(".goreleaser.yml")) : Promise.resolve(null),
      read(`.github/workflows/${e.workflow}`),
      gh.json<{ title: string }[]>("GET", `/repos/${e.repo}/keys`).catch(() => []),
      gh.json<{ secrets: { name: string }[] }>("GET", `/repos/${e.repo}/actions/secrets?per_page=100`).then((r) => releaseSecrets(r.secrets.map((x) => x.name)), () => []),
      e.state === "proposed"
        ? proposal(gh, sh.hub, e.name, "main", "add", sh.pulls).then(
            (p) => ({ proposal: { head: p.head, entry: p.entry }, blocked: null }),
            (err) => (err instanceof TapsterError ? { proposal: null, blocked: `${err.reason}. ${err.fix}` } : Promise.reject(err)),
          )
        : Promise.resolve({ proposal: null, blocked: null }),
      read(AUTO_FILE).catch(() => null),
    ]),
  );
  const project = await start.project;
  const branch = project.default_branch;
  const problemsP = early(e.protection === "off" ? Promise.resolve([]) : protectionProblems(gh, e.repo, branch, "admin", e.protection === "dependabot").catch(() => ["GitHub did not show the repository's rulesets"]));
  const [releaseList, listed, tip] = await versions;
  const releases = releaseList ?? [];
  const refs = listed ?? [];
  const latest = newest(releases.filter((r) => !r.draft));
  const highest = highestTag([...refs.map((r) => r.name), ...releases.map((r) => r.tag_name)]);
  const headP = early(withParentTag(gh, e.repo, tip, listed));
  const atHeadP = early(tip ? tagAt(gh, e.repo, refs, tip.sha) : Promise.resolve(null));
  const comparisonP = early(atHeadP.then(async (atHead) => {
    let changes: ProjectStatus["release"]["changes"] = null;
    if (!tip || !highest || atHead) return { changes, suggest: null };
    const ref = refs.find((r) => r.name === highest);
    const base = ref ? await tagCommit(gh, e.repo, ref).catch(() => null) : null;
    const history = base ? await historyOf(sh, e.repo, tip.sha, highest, base) : null;
    if (history && "decision" in history) {
      const { kind, reason, blocked } = history.decision;
      return { changes: history.commits ? { since: highest, commits: history.commits } : null, notes: notesOf(history.messages), suggest: kind ? { kind, reason } : null, decision: reason, nothing: !kind && !blocked };
    }
    const messages = await sinceTag(gh, e.repo, highest, tip.sha, (commits) => { changes = { since: highest, commits }; }).catch(() => null);
    if (messages?.length && (await read(RELEASE_CONFIG).catch(() => undefined)) !== null) {
      return { changes, notes: notesOf(messages), suggest: null, decision: history?.unavailable ?? "The highest tag could not be read." };
    }
    return { changes, notes: notesOf(messages ?? []), estimate: true, suggest: messages?.length ? suggestBump(messages, highest) : null };
  }));
  const drafts = releases.filter((r) => r.draft && TAG.test(r.tag_name));
  const settings = (await sh.packages).find((p) => p.name === e.name);
  const matching = drafts.filter((r) => settings && Object.values(settings.assets).some((pattern) =>
    r.assets.some((asset) => asset.name === pattern.replaceAll("{version}", r.tag_name.slice(1)))));
  const candidates = matching.length ? matching : drafts;
  let draft = newest(candidates);
  let unverified = false;
  let failure = null;
  if (draft) {
    try {
      const runs = await hubRunList(gh, sh.hub, true);
      for (const item of [draft, ...candidates.filter((r) => r !== draft)]) {
        failure = await releaseFailure(gh, sh.hub, runs, e.name, item, sh.memo);
        if (failure) { draft = item; break; }
      }
    } catch { unverified = true; }
  }
  const [goreleaser, workflow, keys, secrets, proposed, autoText] = await reads;
  const auto = autoMode(autoText);
  const behindP = early(sh.auto.then((from) => autoText && (auto === "daily" || auto === "push") ? autoOutdated(autoText, auto, branch, from) || copyBehind(gh, autoText, from) : false));
  const configP = early(
    e.state === "merged"
      ? Promise.all([sh.hubText, sh.facts]).then(([hubText, facts]) =>
          configOf(gh, { hub: sh.hub, apple: (facts?.apple ?? false) || Boolean(e.certificate), hubText, name: e.name, repo: e.repo, kind: e.kind, ref: tip?.sha ?? branch, goreleaser, workflow: workflow === null ? null : { name: `.github/workflows/${e.workflow}`, text: workflow }, releases: failure && draft ? [draft] : releases, memo: sh.memo, pulls: sh.pulls }).catch((err) =>
            err instanceof TapsterError || err instanceof GitHubError ? null : Promise.reject(err),
          ),
        )
      : Promise.resolve(null),
  );
  const buildP = early(!drafts.length && highest && refs.some((r) => r.name === highest) && !releases.some((r) => r.tag_name === highest) ? failedBuild(gh, e.repo, e.workflow, highest) : Promise.resolve(null));
  const [build, head, atHead, comparison, config, problems, state, facts, ownerId, checks, packages, behind] = await Promise.all([buildP, headP, atHeadP, comparisonP, configP, problemsP, sh.state, sh.facts, sh.ownerId, sh.checks, sh.packages, behindP]);
  const pkg = packages.find((p) => p.name === e.name && p.repo.toLowerCase() === e.repo.toLowerCase());
  const waiting = draft && pkg ? waitingSiblings(pkg, packages, draft.tag_name.slice(1), draft.assets.map((a) => a.name)) : [];
  const byHub = state.packages[e.name] ?? [];
  const others = pkg ? siblings(pkg, packages) : [];
  const shared = pkg && others.length ? { draftedBy: others.find((q) => q.kind === "go")?.name ?? null, stems: Object.values(pkg.assets).map((n) => n.split("{version}")[0]!) } : undefined;
  const setup = setupProblems({ kind: e.kind, branch, workflowName: e.workflow, goreleaser, workflow, shared });
  return {
    name: e.name,
    repo: e.repo,
    url: project.html_url,
    kind: e.kind,
    ...(project.private ? { private: true } : {}),
    ...(e.paused || others.some((p) => p.paused) ? { paused: true } : {}),
    defaultBranch: branch,
    setup: { ok: setup.length === 0, problems: setup, triggers: workflow ? releaseTriggers(workflow) : [] },
    protection: { ok: problems.length === 0, dependabot: e.protection === "dependabot", off: e.protection === "off", problems },
    entry: { state: e.state, pr: e.pr, ...proposed },
    app: { ...reachOf(checks, e.name, e.repo, state), installUrl: facts?.slug ? installLink(facts.slug, ownerId, project.id) : "" },
    release: {
      ...(!releaseList || releaseList.length >= 1000 ? { unavailable: true } : {}),
      ...(unverified ? { unverified: true } : {}),
      ...(drafts.length > 1 ? { multiple: true } : {}),
      ...(failure ? { failure } : {}),
      ...(build ? { failedBuild: build } : {}),
      latest: latest ? { tag: latest.tag_name, url: latest.html_url, byHub: byHub.some((p) => p.tag === latest.tag_name && p.status === "published") } : null,
      draft: draft ? { id: draft.id, tag: draft.tag_name, url: draft.html_url, note: noteIn(draft.body), ...(waiting.length ? { waiting } : {}) } : null,
      history: published(releases),
      ...(comparison.notes?.length ? { notes: comparison.notes } : {}),
      highest,
      next: nextTag(highest),
      autoTag: auto === "daily" || auto === "push" || (auto !== "off" && keys.some((k) => k.title === "tapster tags")),
      auto,
      ...(behind ? { autoOutdated: true } : {}),
      atHead,
      ...(comparison.decision ? { decision: comparison.decision } : {}),
      ...(comparison.nothing ? { nothing: true } : {}),
      ...(comparison.estimate && comparison.suggest ? { estimate: true } : {}),
      suggest: comparison.suggest,
      changes: comparison.changes,
      head,
    },
    secrets: { names: secrets, published: byHub.some((p) => p.status === "published") },
    unreadable: null,
    config,
  };
}

type Listed = HubEntry | (Omit<HubEntry, "state" | "pr"> & { state: "missing"; pr: null });

async function statusOrReason(sh: Shared, e: Listed, start: Start): Promise<ProjectStatus> {
  try {
    return await projectStatus(sh, e, start);
  } catch (err) {
    await sh.failed;
    if (!(err instanceof TapsterError)) throw err;
    return {
      name: e.name,
      repo: e.repo,
      url: `https://github.com/${e.repo}`,
      kind: e.kind,
      defaultBranch: "main",
      setup: { ok: false, problems: [], triggers: [] },
      protection: { ok: false, off: false, problems: [] },
      entry: { state: e.state, pr: e.pr, proposal: null, blocked: null },
      app: { reaches: null, how: null, at: null, since: null, reason: null, run: null, running: false, installUrl: "" },
      release: { latest: null, draft: null, history: [], highest: null, next: "v0.1.0", autoTag: false, atHead: null, suggest: null, head: null },
      secrets: { names: [], published: false },
      unreadable: `${err.reason}. ${err.fix}`,
    };
  }
}

async function guessKind(gh: GitHub, repo: string, branch: string): Promise<"go" | "bun" | "app"> {
  const has = async (path: string) => (await readHubFile(gh, repo, path, encodeURIComponent(branch)).catch(() => null)) !== null;
  if ((await has(".goreleaser.yaml")) || (await has(".goreleaser.yml"))) return "go";
  return (await has("package.json")) ? "bun" : "app";
}

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

// all: every entry of the hub, so a package names the others its repository publishes.
// The packages of one repository share its first reads.
const begun = (gh: GitHub, list: Listed[]): Start[] => {
  const by = new Map<string, Start>();
  return list.map((e) => by.get(e.repo.toLowerCase()) ?? by.set(e.repo.toLowerCase(), begin(gh, e.repo)).get(e.repo.toLowerCase())!);
};

async function statuses(sh: Shared, list: Listed[], started = begun(sh.gh, list), all: Listed[] = list): Promise<StatusView> {
  const [, projects] = await Promise.all([sh.failed, Promise.all(list.map((e, i) => statusOrReason(sh, e, started[i]!)))]);
  return {
    projects: projects.map((p) => {
      const shares = all.filter((o) => o.name !== p.name && o.repo.toLowerCase() === p.repo.toLowerCase()).map((o) => o.name);
      return shares.length ? { ...p, shares } : p;
    }),
  };
}

async function status(c: Ctx): Promise<StatusView> {
  const { gh, login } = await me(c.s);
  return readStatus(c.s, gh, checkHub(c.url.searchParams.get("hub"), login), login, c.url.searchParams.get("repo"), c.url.searchParams.get("name"));
}

async function logoList(c: Ctx): Promise<LogosView> {
  const { gh, login } = await me(c.s);
  const hub = checkHub(c.url.searchParams.get("hub"), login);
  const entries = await hubEntries(gh, hub);
  return { logos: await logos(limited(gh, 8), [...new Set(entries.map((e) => e.repo))], c.s.deps.home) };
}

export async function readStatus(s: Session, direct: GitHub, hub: string, login: string, only: string | null = null, name: string | null = null): Promise<StatusView> {
  if (only !== null && (!REPO.test(only) || only.split("/")[0]!.toLowerCase() !== login.toLowerCase())) throw new TapsterError(`${only} is not one of your repositories`, "Reload the page and try again.");
  const gh = limited(direct, 32);
  // Packages share reads only within this status response. A refresh always checks GitHub again.
  const reads = new Map<string, Promise<unknown>>();
  const json = gh.json.bind(gh);
  gh.json = <T>(method: string, url: string, body?: unknown): Promise<T> => {
    if (method !== "GET" || body !== undefined) return json<T>(method, url, body);
    const result = reads.get(url) ?? json<T>(method, url);
    reads.set(url, result);
    return result as Promise<T>;
  };
  const sh = shared(s, gh, hub, login);
  const entries = await hubEntries(gh, hub, { text: sh.hubText, pulls: sh.pulls });
  if (only === null) return statuses(sh, entries, begun(gh, entries), entries);
  // Every package of the repository, each with its own state; name narrows the answer to one of them.
  const found = entries.filter((e) => e.repo.toLowerCase() === only.toLowerCase());
  const named = found.filter((e) => name === null || e.name === name);
  if (named.length) return statuses(sh, named, begun(gh, named), entries);
  const project = early(gh.getRepo(only));
  const kind = await guessKind(gh, only, (await project).default_branch);
  return statuses(sh, [{ name: only.split("/")[1]!.toLowerCase().replace(/[^a-z0-9-]/g, "-"), repo: only, kind, workflow: "release.yml", protection: "on", description: null, state: "missing", pr: null }], [begin(gh, only, project)], entries);
}

const releaseBody = z.object({ hub: z.string(), repo: z.string().regex(REPO), tag: z.string().max(100), sha: z.string().regex(/^[0-9a-f]{40,64}$/) }).strict();

// name: one package of the repository; without it, the first the hub lists, as tags and the doorbell serve them all.
export async function hubProject(gh: GitHub, hub: string, repo: string, name?: string | null): Promise<HubEntry> {
  const entries = (await hubEntries(gh, hub)).filter((e) => e.repo.toLowerCase() === repo.toLowerCase());
  const entry = entries.find((e) => !name || e.name === name);
  if (!entry) throw new TapsterError(`${name ? `${name} of ${repo}` : repo} is not in ${hub}`, "Add the project to the hub first.");
  return entries.some((p) => p.paused) ? { ...entry, paused: true } : entry;
}

// The project's latest commit, only while it is still the one the page showed.
async function shownTip(gh: GitHub, hub: string, body: { repo: string; sha: string }) {
  const entry = await hubProject(gh, hub, body.repo);
  if (entry.paused) throw new TapsterError("Publishing is paused", "Resume the project before tagging.");
  const branch = (await gh.getRepo(entry.repo)).default_branch;
  const head = await headOf(gh, entry.repo, branch);
  if (!head) throw new TapsterError(`GitHub did not show the latest commit on ${branch}`, "Try again in a moment.");
  if (head.sha !== body.sha) throw new TapsterError(`${branch} moved since this page read it`, `It now ends at ${head.sha.slice(0, 7)}, ${head.subject}. Check that commit, then release again.`);
  return { entry, branch, head };
}

async function release(c: Ctx) {
  const body = await readJson(c.req, releaseBody);
  const { gh, login } = await me(c.s);
  return tagRelease(gh, checkHub(body.hub, login), body);
}

export async function tagRelease(gh: GitHub, hub: string, body: { repo: string; tag: string; sha: string }) {
  const { entry, branch, head } = await shownTip(gh, hub, body);
  const [refs, releases] = await Promise.all([tagRefs(gh, entry.repo), gh.listReleases(entry.repo)]).catch(() => {
    throw new TapsterError(`GitHub did not list the tags of ${entry.repo}`, "Try again in a moment. tapster releases only once it has checked the versions.");
  });
  if (head.skip) throw new TapsterError(`the latest commit on ${branch} says ${head.skip}`, skipFix(branch, (await withParentTag(gh, entry.repo, head, refs))!));
  const done = { tag: body.tag, sha: body.sha };
  const at = await tagAt(gh, entry.repo, refs, head.sha);
  if (at === body.tag) return done;
  const pending = releases.find((r) => r.draft && TAG.test(r.tag_name));
  if (pending || releases.length >= 1000) throw new TapsterError(pending ? `Draft ${pending.tag_name} is still open` : "Could not verify every draft", "Review existing drafts before creating another tag.");
  if (at) throw new TapsterError(`${branch} has nothing new since ${at}`, `Push the changes you want to release to ${branch}, then release again.`);
  const problem = tagProblem(body.tag, highestTag([...refs.map((r) => r.name), ...releases.map((r) => r.tag_name)]));
  if (problem) throw new TapsterError(`${body.tag} cannot be released`, `${problem}.`);
  try {
    await gh.json("POST", `/repos/${entry.repo}/git/refs`, { ref: `refs/tags/${body.tag}`, sha: body.sha });
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 422)) throw e;
    const now = await gh.json<{ object: { sha: string; type?: string } }>("GET", `/repos/${entry.repo}/git/ref/tags/${encodeURIComponent(body.tag)}`).catch(() => null);
    if (now && (await tagCommit(gh, entry.repo, { sha: now.object.sha, type: now.object.type ?? "commit" })) === body.sha) return done;
    throw new TapsterError(`${body.tag} already exists on ${entry.repo}`, "Pick the next version and release again.");
  }
  return done;
}

type AutoRun = { id: number; html_url: string; status: string; conclusion: string | null };
const autoRunView = (r: AutoRun): AutoRunView => ({ id: r.id, url: r.html_url, status: r.status, conclusion: r.conclusion });

async function autoRelease(c: Ctx): Promise<AutoRunView> {
  const body = await readJson(c.req, releaseBody.omit({ tag: true }).extend({ bump: z.enum(BUMPS).optional() }));
  const { gh, login } = await me(c.s);
  return startAuto(gh, checkHub(body.hub, login), body);
}

// Starts the project's own automatic release workflow, which picks the version and tags it. A run that has not finished
// reads the branch tip too, so it is followed instead of starting another.
export async function startAuto(gh: GitHub, hub: string, body: { repo: string; sha: string; bump?: BumpKind }): Promise<AutoRunView> {
  const { entry, branch, head } = await shownTip(gh, hub, body);
  if (head.skip) throw new TapsterError(`the latest commit on ${branch} says ${head.skip}`, skipFix(branch, head));
  const text = await readHubFile(gh, entry.repo, AUTO_FILE, head.sha);
  const mode = autoMode(text);
  if (mode !== "daily" && mode !== "push") throw new TapsterError(`${entry.repo} has no automatic releases on ${branch}`, "Refresh the project, then choose a version yourself.");
  if (body.bump && !takesBump(text!)) throw new TapsterError("This project's automatic workflow cannot take a version choice yet", "Update the workflow with the Update button on this page, then release again.");
  const flow = `/repos/${entry.repo}/actions/workflows/${AUTO_FILE.split("/").at(-1)}`;
  const { workflow_runs } = await gh.json<{ workflow_runs: AutoRun[] }>("GET", `${flow}/runs?per_page=20`);
  const live = workflow_runs.find((r) => r.status !== "completed");
  if (live && body.bump) throw new TapsterError("tapster auto is already running", "Wait for that run to finish, then choose the version again.");
  if (live) return autoRunView(live);
  const started = await gh.json<{ workflow_run_id?: number } | null>("POST", `${flow}/dispatches`, { ref: branch, return_run_details: true, ...(body.bump ? { inputs: { bump: body.bump } } : {}) });
  const id = started?.workflow_run_id;
  if (!id) throw new TapsterError("GitHub started tapster auto without naming its run", `Follow it under Actions on ${entry.repo}.`);
  return { id, url: `https://github.com/${entry.repo}/actions/runs/${id}`, status: "queued", conclusion: null };
}

async function autoRun(c: Ctx): Promise<AutoRunView> {
  const { gh, login } = await me(c.s);
  const entry = await hubProject(gh, checkHub(c.url.searchParams.get("hub"), login), c.url.searchParams.get("repo") ?? "");
  const id = c.url.searchParams.get("run") ?? "";
  if (!/^\d{1,15}$/.test(id)) throw new TapsterError("This is not a workflow run", "Reload the page and try again.");
  return autoRunView(await gh.json<AutoRun>("GET", `/repos/${entry.repo}/actions/runs/${id}`));
}

async function follow(c: Ctx): Promise<FollowView> {
  const { gh, login } = await me(c.s);
  const hub = checkHub(c.url.searchParams.get("hub"), login);
  const tag = c.url.searchParams.get("tag") ?? "";
  if (!TAG.test(tag)) throw new TapsterError(`${tag} is not a version tag`, "Reload the page and try again.");
  const entry = await hubProject(gh, hub, c.url.searchParams.get("repo") ?? "", c.url.searchParams.get("name"));
  const [runs, releases, stateText, hubRuns] = await Promise.all([
    gh.json<{ workflow_runs: { status: string; conclusion: string | null; html_url: string }[] }>("GET", `/repos/${entry.repo}/actions/workflows/${encodeURIComponent(entry.workflow)}/runs?event=push&branch=${encodeURIComponent(tag)}&per_page=5`),
    gh.listReleases(entry.repo) as Promise<Release[]>,
    readHubFile(gh, hub, ".tapster/state.json", "main").catch(() => null),
    hubRunList(gh, hub, true).catch(() => null),
  ]);
  const state = stateOf(stateText);
  const run = runs.workflow_runs[0];
  const latest = hubRuns?.find((r) => r.status !== "completed");
  const id = c.url.searchParams.get("draftId");
  const found = releases.find((r) => r.tag_name === tag && (!id || String(r.id) === id));
  if (id && !found) throw new TapsterError("The draft changed or was removed", "Refresh the project to see its current releases.");
  let unverified = !hubRuns;
  const failure = found?.draft && hubRuns ? await releaseFailure(gh, hub, hubRuns, entry.name, found, c.s.memo).catch(() => { unverified = true; return null; }) : null;
  const byHub = (state.packages[entry.name] ?? []).some((p) => p.tag === tag && p.status === "published");
  return {
    ...(found?.draft ? { draftId: found.id, failure } : {}),
    ...(unverified ? { unverified: true } : {}),
    ...(releases.filter((r) => r.draft && TAG.test(r.tag_name)).length > 1 ? { multiple: true } : {}),
    run: run ? { status: run.status, conclusion: run.conclusion, url: run.html_url } : null,
    draft: found?.draft ? { url: found.html_url, note: noteIn(found.body) } : null,
    published: found && !found.draft ? { url: found.html_url, byHub } : null,
    hub: `https://github.com/${hub}/actions/workflows/tapster.yml`,
    hubRun: latest ? { status: latest.status, conclusion: latest.conclusion, url: latest.html_url } : null,
  };
}

async function retry(c: Ctx) {
  const body = await readJson(c.req, z.object({ hub: z.string(), repo: z.string().regex(REPO), name: z.string(), tag: z.string().regex(TAG), draftId: z.number().int() }).strict());
  const { gh, login } = await me(c.s);
  const hub = checkHub(body.hub, login);
  const entry = await hubProject(gh, hub, body.repo, body.name);
  const releases = await gh.listReleases(entry.repo);
  const open = releases.filter((r) => r.draft && TAG.test(r.tag_name));
  if (open.length > 1 || releases.length >= 1000) throw new TapsterError("The hub checks all drafts for this repository", "Resolve the other drafts on GitHub before retrying this one.");
  const draft = open.find((r) => r.id === body.draftId && r.tag_name === body.tag);
  if (!draft || entry.state !== "merged" || entry.paused) throw new TapsterError("This draft is no longer ready for a retry", "Refresh the project.");
  const failure = await releaseFailure(gh, hub, await hubRunList(gh, hub, true), entry.name, draft, c.s.memo);
  if (failure && /bundle[ _-]?(id|identifier)|helper path/i.test(failure.reason)) {
    const identityAt = async (ref: string) => {
      if (!ref) return null;
      const text = await readHubFile(gh, hub, "tapster.yml", ref);
      const pkg = text && parseHub(text, login).config.packages.find((p) => p.name === entry.name && p.repo.toLowerCase() === entry.repo.toLowerCase());
      if (!pkg) return null;
      return "bundle_id" in pkg ? JSON.stringify([pkg.bundle_id, pkg.cask.binaries, pkg.code]) : JSON.stringify([pkg.app?.bundle_id, pkg.app?.binaries]);
    };
    const [old, current] = await Promise.all([identityAt(failure.head), identityAt("main")]);
    if (!old || !current || old === current) throw new TapsterError("The signing configuration still needs review", "Correct the identity under Hub entry and merge the update first.");
  }
  return startHubRun(c.s, gh, hub, entry.name);
}

async function publish(c: Ctx): Promise<{ started: boolean; run: string | null; doorbell: boolean }> {
  const body = await readJson(c.req, z.object({ hub: z.string(), repo: z.string().regex(REPO) }).strict());
  const { gh, login } = await me(c.s);
  const hub = checkHub(body.hub, login);
  const entry = await hubProject(gh, hub, body.repo);
  const bell = await gh.json("GET", `/repos/${entry.repo}/actions/variables/TAPSTER_DOORBELL`).then(
    () => true,
    (e) => (e instanceof GitHubError && e.status === 404 ? false : Promise.reject(e)),
  );
  if (bell) return { started: false, run: null, doorbell: true };
  return { ...(await startHubRun(c.s, gh, hub)), doorbell: false };
}

export const statusRoutes: Routes = {
  ...reachRoutes,
  "GET /api/projects/status": status,
  "GET /api/projects/logos": logoList,
  "POST /api/projects/release": release,
  "POST /api/projects/auto-release": autoRelease,
  "GET /api/projects/auto-run": autoRun,
  "GET /api/projects/follow": follow,
  "POST /api/projects/publish": publish,
  "POST /api/projects/retry": retry,
};
