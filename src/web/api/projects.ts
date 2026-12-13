import { existsSync, lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { z } from "zod";
import { TapsterError } from "../../errors";
import { protectionProblems } from "../../rulesets";
import { readGit } from "../../clone";
import { TOOLS, runPath } from "../../run";
import { addOptions, addProject, addTarget, appStem, findApp, prepare, projectName } from "../../cli/add";
import { type HubEntry, binName, hubEntries, hubFacts } from "../../cli/hubpr";
import type { AddView, CommitResult, DiffView, InspectView, ScanView, SyncView, Unpushed } from "../contract";
import { changedPaths, checkRevision, digest, pushProblem, reviewClone, revisionOf } from "../git";
import { syncClone } from "../sync";
import { cloneFacts, defaultRoots, insideHome, oneClonePerRepo, originRepo, projectKind, readSmall, releaseMacos, scanClones } from "../scan";
import { type Ctx, type Routes, readJson } from "../server";
import { checkHub, me } from "./hub";
import { oneGoProblem } from "../oneclick";
import { setupProblems } from "./status";
import { AUTO_FILE, autoMode } from "../../cli/auto";

const COMMIT_MESSAGE = "Release through the tapster hub";
const TAPSTER_FILES = [".github/workflows/release.yml", AUTO_FILE, ".goreleaser.yaml", ".goreleaser.yml"];

export function clonePath(path: unknown, home: string): string {
  if (typeof path !== "string" || !isAbsolute(path)) throw new TapsterError("that is not a full folder path", "Give the folder's full path, such as /Users/you/Developer/my-tool.");
  const dir = resolve(normalize(path));
  if (!insideHome(dir, home)) throw new TapsterError(`${dir} is outside your home folder`, "tapster reads clones inside your home folder only.");
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    throw new TapsterError(`${dir} does not exist`, "Check the path.");
  }
  if (!st.isDirectory()) throw new TapsterError(`${dir} is not a folder`, "Give the folder of the clone.");
  if (!existsSync(join(dir, ".git")) || !lstatSync(join(dir, ".git")).isDirectory()) throw new TapsterError(`${dir} is not a git clone`, "Give the top folder of a clone, the one that holds .git.");
  return dir;
}

function cloneRepo(dir: string, login: string): string {
  const repo = originRepo(readSmall(join(dir, ".git", "config"), 64 * 1024) ?? "");
  if (!repo) throw new TapsterError("this clone's origin is not a GitHub repository", "tapster adds clones whose origin is on github.com.");
  if (repo.split("/")[0]!.toLowerCase() !== login.toLowerCase()) throw new TapsterError(`${repo} does not belong to ${login}`, "tapster publishes repositories of your own account.");
  return repo;
}

async function git(dir: string, args: string[], o: { user?: boolean; timeoutMs?: number } = {}) {
  if (!o.user) return readGit(dir, args, o);
  const env: Record<string, string> = { ...(process.env as Record<string, string>), GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
  return runPath(TOOLS.git, "git", ["-C", dir, ...args], { env, allowFail: true, timeoutMs: o.timeoutMs ?? 20_000, maxOutput: 4 << 20 });
}

// Reading a clone must not run its own config: status and diff would run clean filters and fsmonitor from .git/config.
async function committed(dir: string, path: string): Promise<string | null> {
  const res = await readGit(dir, ["cat-file", "-p", `HEAD:${path}`]);
  return res.code === 0 ? res.stdout : null;
}

function branchOf(dir: string): string {
  const head = readSmall(join(dir, ".git", "HEAD"), 4096)?.trim() ?? "";
  return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? "a detached HEAD";
}

async function changed(dir: string, paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    const now = readSmall(join(dir, p));
    if (now !== null && now !== (await committed(dir, p))) out.push(p);
  }
  return out;
}

const hubBody = { hub: z.string() };

// The package tapster add would propose for an app of the clone that the hub does not list beside its repository's packages.
function adds(dir: string, repo: string, entries: HubEntry[]): string | null {
  if (!entries.some((e) => e.repo.toLowerCase() === repo.toLowerCase())) return null;
  try {
    const t = addTarget(dir, repo, entries);
    return t.sibling ? t.name : null;
  } catch {
    return null;
  }
}

async function scan(c: Ctx): Promise<ScanView> {
  const body = await readJson(c.req, z.object({ hub: z.string(), extra: z.array(z.string()).max(10) }).strict());
  const { gh, login } = await me(c.s);
  const hub = checkHub(body.hub, login);
  const extra = body.extra.map((p) => resolve(p)).filter((p) => isAbsolute(p) && insideHome(p, c.s.deps.home) && existsSync(p));
  const roots = [...new Set([...extra, ...defaultRoots(c.s.deps.home, c.s.deps.cwd)])].filter((p) => existsSync(p));
  const { found, truncated } = scanClones(roots);
  c.s.memo.set(`clones:${hub}`, found.map(({ repo, path }) => ({ repo, path })));
  const entries = await hubEntries(gh, hub).catch(() => []);
  const entry = (repo: string) => entries.find((e) => e.repo.toLowerCase() === repo.toLowerCase());
  const mine = found.filter((f) => f.owner.toLowerCase() === login.toLowerCase() && f.repo.toLowerCase() !== hub.toLowerCase());
  const unique = oneClonePerRepo([...new Map(mine.map((f) => [f.path, f])).values()]);
  return {
    projects: unique.map(({ owner: _, ...p }) => {
      const more = adds(p.path, p.repo, entries);
      const details = p.others.length ? [p.path, ...p.others].map((path) => ({ path, ...cloneFacts(path) })) : undefined;
      return { ...p, details, inHub: !more && entry(p.repo)?.state === "merged", proposed: more ? null : (entry(p.repo)?.pr ?? null), ...(more ? { adds: more } : {}) };
    }).sort((a, b) => Number(b.kind !== null) - Number(a.kind !== null) || a.repo.localeCompare(b.repo)),
    roots,
    others: found.length - mine.length,
    truncated,
  };
}

function goWorkflows(dir: string): string[] {
  const flows = join(dir, ".github", "workflows");
  let names: string[];
  try {
    names = readdirSync(flows).filter((f) => /^[A-Za-z0-9._-]+\.ya?ml$/.test(f));
  } catch {
    return [];
  }
  return names.filter((f) => (readSmall(join(flows, f)) ?? "").includes("goreleaser/goreleaser-action")).sort();
}

async function inspect(c: Ctx): Promise<InspectView> {
  const body = await readJson(c.req, z.object({ ...hubBody, path: z.string() }).strict());
  const { gh, login } = await me(c.s);
  const hub = checkHub(body.hub, login);
  const dir = clonePath(body.path, c.s.deps.home);
  const repo = cloneRepo(dir, login);
  let name = projectName(repo);
  const entries = readdirSync(dir);
  let { kind, why } = projectKind(dir, entries);
  if (kind === "app" && !findApp(dir)) {
    kind = null;
    why = "an Xcode project without a Sparkle feed (SUFeedURL ending in /releases/latest/download/<name>.xml)";
  }
  if (kind === "bun") {
    const pkg = readSmall(join(dir, "package.json"));
    let parsed: unknown = null;
    try {
      parsed = pkg ? JSON.parse(pkg) : null;
    } catch {
      parsed = null;
    }
    if (!parsed || !binName(parsed as { bin?: string }, name)) {
      kind = null;
      why = "package.json has no bin entry, so there is no command to publish";
    }
  }
  if (kind === null) throw new TapsterError(`tapster cannot publish ${repo} yet: it is ${why}`, "tapster publishes GoReleaser Go tools, Bun command line tools and Mac apps that update with Sparkle.");
  const branch = branchOf(dir);
  const [project, facts, listed] = await Promise.all([gh.getRepo(repo), hubFacts(gh, hub).catch(() => null), hubEntries(gh, hub).catch(() => [])]);
  // An app the hub does not list beside the repository's packages is added as a package of its own.
  const sibling = listed.some((e) => e.repo.toLowerCase() === repo.toLowerCase()) ? addTarget(dir, repo, listed) : null;
  if (sibling?.sibling) {
    kind = "app";
    name = sibling.name;
  }
  const shared = sibling?.sibling ?? null;
  const workflows = kind === "go" ? goWorkflows(dir) : [];
  const releaseFile = `.github/workflows/${shared?.workflow ?? "release.yml"}`;
  const release = readSmall(join(dir, releaseFile));
  const live = await revisionOf(gh, dir, repo, project.default_branch);
  const dirty = await changedPaths(dir, [...TAPSTER_FILES, releaseFile, ...workflows.map((w) => `.github/workflows/${w}`)]);
  const policy = listed.find((e) => e.repo.toLowerCase() === repo.toLowerCase() && e.state === "merged")?.protection;
  const problems = await protectionProblems(gh, repo, project.default_branch, "admin", policy === "dependabot").catch(() => ["unknown"]);
  const entry = shared ? undefined : listed.find((e) => e.repo.toLowerCase() === repo.toLowerCase());
  if (!facts) throw new TapsterError(`${hub} has no App yet`, "Finish the hub's setup first.");
  const workflow = workflows.includes("release.yml") ? "release.yml" : (workflows[0] ?? (kind === "go" ? null : "release.yml"));
  const local = (path: string) => readSmall(join(dir, path));
  // A second package's files ride on the existing workflow, which is ready once it packs and attests them too.
  const ready = shared
    ? release !== null && release.includes(`${appStem(shared.app)}-`) && release.includes("actions/attest-build-provenance@")
    : workflow !== null &&
      setupProblems({ kind, branch, workflowName: workflow, goreleaser: kind === "go" ? (local(".goreleaser.yaml") ?? local(".goreleaser.yml")) : null, workflow: local(`.github/workflows/${workflow}`) }).length === 0;
  return {
    path: dir,
    auto: autoMode(readSmall(join(dir, AUTO_FILE))),
    repo,
    name,
    kind,
    branch,
    defaultBranch: project.default_branch,
    dirty: [...new Set(dirty)],
    workflows,
    workflow: kind === "go" ? workflow : null,
    releaseFlow: release === null ? "missing" : release.includes("Ring the tapster hub") ? "ours" : "other",
    dependabot: [".github/dependabot.yml", ".github/dependabot.yaml"].some((f) => existsSync(join(dir, f))),
    private: project.private,
    protected: problems.length === 0,
    inHub: entry?.state === "merged",
    proposed: entry?.pr ?? null,
    apple: facts.apple || Boolean(entry?.certificate),
    macos: releaseMacos(kind, local(".goreleaser.yaml") ?? local(".goreleaser.yml"), release),
    ready,
    ...(await unpushed(dir, live.remote)),
    policy: policy === "off" || policy === "dependabot" ? policy : policy ? "on" : undefined, revision: live.revision, behind: live.behind, ahead: live.ahead,
    ...(shared ? { shares: shared.others } : {}),
  };
}

const options = z.object({ strict: z.boolean().optional(), workflow: z.string().regex(/^[A-Za-z0-9._-]+\.ya?ml$/), autoTag: z.boolean(), auto: z.enum(["daily", "push", "off"]).nullable().optional(), certificate: z.string().regex(/^[a-z0-9]{1,40}$/).refine((v) => v !== "id").optional(), dependabot: z.boolean(), force: z.boolean() }).strict();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const addBody = z.object({ ...hubBody, revision, path: z.string(), options, oneGo: z.boolean().optional() }).strict();

const optionsOf = (o: z.infer<typeof options>) => ({ ...addOptions([...(o.strict ? ["--strict"] : []), ...(o.force ? ["--force"] : []), ...(o.autoTag ? ["--auto-tag"] : []), ...(o.auto ? ["--auto", o.auto] : []), ...(o.certificate ? ["--certificate", o.certificate] : []), ...(o.dependabot ? ["--allow-dependabot"] : []), "--workflow", o.workflow]), update: "show" as const });

async function unpushed(dir: string, base: string): Promise<{ ahead: number | null; unpushed: Unpushed[] }> {
  if (!base) return { ahead: null, unpushed: [] };
  const [count, list] = await Promise.all([git(dir, ["rev-list", "--count", `${base}..HEAD`]), git(dir, ["rev-list", "--max-count=20", "--format=%H %s", `${base}..HEAD`])]);
  const commits = list.stdout.split("\n").flatMap((line) => {
    const m = /^([0-9a-f]{40,64}) (.*)$/.exec(line);
    return m ? [{ sha: m[1]!, subject: m[2]!.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 120), tapster: m[2] === COMMIT_MESSAGE }] : [];
  });
  return { ahead: count.code === 0 && /^\d+$/.test(count.stdout.trim()) ? Number(count.stdout.trim()) : null, unpushed: commits };
}

async function add(c: Ctx): Promise<AddView> {
  const body = await readJson(c.req, addBody);
  const { gh, login } = await me(c.s);
  const hub = checkHub(body.hub, login);
  const dir = clonePath(body.path, c.s.deps.home);
  const repo = cloneRepo(dir, login);
  const opts = optionsOf(body.options);
  const facts = await hubFacts(gh, hub);
  if (!c.s.deps.push) await checkPushOrigin(dir, repo);
  const live = await checkRevision(gh, dir, repo, body.revision);
  const dirty = await changedPaths(dir, [...TAPSTER_FILES, `.github/workflows/${opts.workflow}`]);
  if (dirty.length) throw new TapsterError(`the clone has changes of its own in ${dirty.join(", ")}`, "Commit or stash those changes first.");
  if (body.oneGo) {
    const problem = oneGoProblem({ branch: live.branch, defaultBranch: live.target, dirty, ahead: live.ahead });
    if (problem) throw new TapsterError(problem, "Review the clone before continuing.");
    const existing = (await hubEntries(gh, hub)).find((p) => p.repo.toLowerCase() === repo.toLowerCase());
    if (existing) throw new TapsterError("This project already has a hub entry or proposal", "Refresh and review the existing entry before continuing.");
  }
  await git(dir, ["config", "tapster.hub", hub], { user: true });
  const lines: string[] = [];
  const added = await addProject(gh, dir, repo, hub, facts, opts, (line) => lines.push(line), undefined, live.revision);
  const files = await changed(dir, added.files);
  return { lines, pr: added.pr, head: added.head, entry: added.entry, installUrl: added.installUrl, files, snapshot: snapshot(dir, files) };
}

async function preview(c: Ctx): Promise<DiffView> {
  const body = await readJson(c.req, z.object({ ...hubBody, path: z.string(), options }).strict());
  const { gh, login } = await me(c.s);
  const hub = checkHub(body.hub, login);
  const dir = clonePath(body.path, c.s.deps.home);
  const repo = cloneRepo(dir, login);
  const writes = new Map<string, string>();
  const [facts, project, entries] = await Promise.all([hubFacts(gh, hub), gh.getRepo(repo), hubEntries(gh, hub)]);
  const target = entries.some((p) => p.repo.toLowerCase() === repo.toLowerCase()) ? addTarget(dir, repo, entries) : null;
  const certificate = target?.sibling ? undefined : entries.find((p) => p.repo.toLowerCase() === repo.toLowerCase())?.certificate;
  await prepare(dir, repo, target?.name ?? projectName(repo), optionsOf(body.options), facts.apple || Boolean(certificate), async (rel, content) => void writes.set(rel, content), project.default_branch, target?.sibling ?? null);
  const files: DiffView["files"] = [];
  for (const [path, after] of writes) {
    const before = await committed(dir, path);
    files.push({ path, before, after, change: before === null ? "create" : before === after ? "same" : "update" });
  }
  return { files };
}

function relFiles(files: string[]): string[] {
  for (const f of files) {
    if (isAbsolute(f) || normalize(f).startsWith("..") || !/^[A-Za-z0-9._/-]+$/.test(f)) throw new TapsterError(`${f} is not a file of this clone`, "Reload the page and try again.");
  }
  return files;
}

const snapshot = (dir: string, files: string[]) => digest(files.map((f) => [f, readSmall(join(dir, f))]));

const filesBody = z.object({ path: z.string(), files: z.array(z.string()).min(1).max(10) }).strict();

async function diff(c: Ctx): Promise<DiffView> {
  const body = await readJson(c.req, filesBody);
  const { login } = await me(c.s);
  const dir = clonePath(body.path, c.s.deps.home);
  cloneRepo(dir, login);
  const out: DiffView["files"] = [];
  for (const f of relFiles(body.files)) {
    const before = await committed(dir, f);
    const after = readSmall(join(dir, f));
    out.push({ path: f, before, after, change: before === null ? "create" : after === null ? "remove" : before === after ? "same" : "update" });
  }
  return { files: out, snapshot: digest(out.filter((f) => f.change !== "same").map((f) => [f.path, f.after])) };
}

async function commit(c: Ctx): Promise<CommitResult> {
  const body = await readJson(c.req, filesBody.extend({ revision, snapshot: revision }));
  const { gh, login } = await me(c.s);
  const dir = clonePath(body.path, c.s.deps.home);
  const repo = cloneRepo(dir, login);
  const files = relFiles(body.files);
  if (!c.s.deps.push) await checkPushOrigin(dir, repo);
  const live = await checkRevision(gh, dir, repo, body.revision);
  if ((await changedPaths(dir, files, "commit")).length || snapshot(dir, files) !== body.snapshot) throw reviewClone();
  const added = await git(dir, ["add", "--intent-to-add", "--", ...files], { user: true });
  if (added.code !== 0) throw new TapsterError("git could not stage the files", "Run git status in the clone.");
  const done = await git(dir, ["commit", "-m", COMMIT_MESSAGE, "--", ...files], { user: true, timeoutMs: 60_000 });
  const said = `${done.stdout}\n${done.stderr}`;
  if (done.code !== 0 && !/nothing to commit|no changes added/i.test(said)) {
    throw new TapsterError("git could not commit", `Review git status and commit in a terminal: git commit -m "${COMMIT_MESSAGE}" -- ${files.join(" ")}`);
  }
  const next = await revisionOf(gh, dir, repo, live.target);
  if (next.remote !== live.remote || next.branch !== live.branch) throw reviewClone();
  return { committed: done.code === 0, revision: next.revision, ...(await unpushed(dir, next.remote)) };
}

async function push(c: Ctx) {
  const body = await readJson(c.req, z.object({ path: z.string(), revision }).strict());
  const { gh, login } = await me(c.s);
  const dir = clonePath(body.path, c.s.deps.home);
  const repo = cloneRepo(dir, login);
  if (!c.s.deps.push) await checkPushOrigin(dir, repo);
  const live = await checkRevision(gh, dir, repo, body.revision);
  const res = await (c.s.deps.push ?? pushOrigin)(dir, repo, live.head, live.target);
  if (res.code !== 0) throw pushProblem(res.stderr + "\n" + res.stdout);
  return { pushed: true };
}

async function checkPushOrigin(dir: string, repo: string) {
  const urls = await git(dir, ["remote", "get-url", "--push", "--all", "origin"], { user: true });
  if (urls.code || urls.stdout.trim().split("\n").length !== 1 || originRepo(`[remote "origin"]\nurl = ${urls.stdout.trim()}`)?.toLowerCase() !== repo.toLowerCase()) throw reviewClone();
}

async function pushOrigin(dir: string, repo: string, head: string, branch: string) {
  await checkPushOrigin(dir, repo);
  return git(dir, ["push", "--no-follow-tags", "origin", `${head}:refs/heads/${branch}`], { user: true, timeoutMs: 90_000 }).catch((e) => {
    if (e instanceof TapsterError) throw pushProblem(e.reason);
    throw e;
  });
}

async function sync(c: Ctx): Promise<SyncView> {
  const body = await readJson(c.req, z.object({ path: z.string(), revision, stash: z.boolean() }).strict());
  const { gh, login } = await me(c.s);
  const dir = clonePath(body.path, c.s.deps.home);
  const repo = cloneRepo(dir, login);
  const run = (args: string[], timeoutMs?: number) =>
    git(dir, args, { user: true, timeoutMs }).catch((e) => {
      if (e instanceof TapsterError) return { code: 1, stdout: "", stderr: e.reason, bytes: Buffer.alloc(0) };
      throw e;
    });
  const branch = (await gh.getRepo(repo)).default_branch;
  const live = await revisionOf(gh, dir, repo, branch);
  if (!live.remote || live.revision !== body.revision) throw reviewClone();
  const origin = await git(dir, ["remote", "get-url", "origin"], { user: true });
  if (origin.code || originRepo(`[remote "origin"]\nurl = ${origin.stdout.trim()}`)?.toLowerCase() !== repo.toLowerCase()) throw reviewClone();
  return syncClone(run, dir, branch, body.stash, live.remote);
}

async function chooseFolder(c: Ctx) {
  if (c.s.deps.platform !== "darwin") throw new TapsterError("Folder picker unavailable", "Enter the folder path.");
  const result = await c.s.deps.run(["/usr/bin/osascript", "-e", 'POSIX path of (choose folder with prompt "Choose a project folder for tapster")']);
  if (result.code !== 0 && result.stderr.includes("-128")) return { path: null };
  const path = result.stdout.trim();
  if (result.code !== 0 || !isAbsolute(path) || !insideHome(path, c.s.deps.home)) {
    throw new TapsterError("Could not select a project folder", "Choose a folder in your home directory or enter its path.");
  }
  return { path: resolve(path) };
}

export const projectRoutes: Routes = {
  "POST /api/projects/folder": chooseFolder,
  "POST /api/projects/scan": scan,
  "POST /api/projects/inspect": inspect,
  "POST /api/projects/add": add,
  "POST /api/projects/preview": preview,
  "POST /api/projects/diff": diff,
  "POST /api/projects/commit": commit,
  "POST /api/projects/push": push,
  "POST /api/projects/sync": sync,
};
