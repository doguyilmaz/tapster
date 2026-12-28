import { existsSync, lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { TapsterError } from "../../errors";
import { protectionProblems } from "../../rulesets";
import { readGit } from "../../clone";
import { addOptions, addProject, addTarget, appStem, prepare, projectName } from "../../cli/add";
import { type HubEntry, binName, hubEntries, hubFacts } from "../../cli/hubpr";
import type { AddView, DiffView, InspectView, ScanView, SetupPull } from "../contract";
import { digest } from "../git";
import { defaultRoots, insideHome, oneClonePerRepo, projectKind, readSmall, releaseMacos, scanFolders } from "../scan";
import { type Ctx, type Routes, readJson } from "../server";
import { mergeSetupPull, openSetupPull, setupPull } from "../setuppull";
import { checkHub, me } from "./hub";
import { setupProblems } from "./status";
import { AUTO_FILE, autoMode } from "../../cli/auto";

// The project as GitHub has it: no clone on this computer is read or changed here.
function ownRepo(repo: string, login: string): string {
  if (repo.split("/")[0]!.toLowerCase() !== login.toLowerCase()) throw new TapsterError(`${repo} does not belong to ${login}`, "tapster publishes repositories of your own account.");
  return repo;
}

async function committed(dir: string, path: string): Promise<string | null> {
  const res = await readGit(dir, ["cat-file", "-p", `HEAD:${path}`]);
  return res.code === 0 ? res.stdout : null;
}

const repoName = z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/);
const hubBody = { hub: z.string(), repo: repoName };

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
  const listing = hubEntries(gh, hub).catch(() => []);
  // Publish the promise before yielding so a slower scan cannot overwrite a newer one.
  const scan = scanFolders(roots);
  c.s.scans.set(hub, scan.then(({ found }) => found.map(({ repo, path }) => ({ repo, path })), () => []));
  const { found, truncated } = await scan;
  const entries = await listing;
  const entry = (repo: string) => entries.find((e) => e.repo.toLowerCase() === repo.toLowerCase());
  const mine = found.filter((f) => f.owner.toLowerCase() === login.toLowerCase() && f.repo.toLowerCase() !== hub.toLowerCase());
  const unique = oneClonePerRepo([...new Map(mine.map((f) => [f.path, f])).values()]);
  return {
    projects: unique.map(({ owner: _, ...p }) => {
      const more = adds(p.path, p.repo, entries);
      return { ...p, inHub: !more && entry(p.repo)?.state === "merged", proposed: more ? null : (entry(p.repo)?.pr ?? null), ...(more ? { adds: more } : {}) };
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
  const body = await readJson(c.req, z.object(hubBody).strict());
  const { gh, login } = await me(c.s);
  const hub = checkHub(body.hub, login);
  const repo = ownRepo(body.repo, login);
  return c.s.checkouts.use(gh, repo, async ({ dir, project }) => {
    let name = projectName(repo);
    const entries = readdirSync(dir);
    let { kind, why } = projectKind(dir, entries);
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
    if (kind === null) throw new TapsterError(`tapster cannot publish ${repo} yet: ${why}`, `tapster reads ${project.default_branch} on GitHub. Check its GoReleaser, Bun or Mac app build files.`);
    const branch = project.default_branch;
    const [facts, listed] = await Promise.all([hubFacts(gh, hub).catch(() => null), hubEntries(gh, hub).catch(() => [])]);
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
    const policy = listed.find((e) => e.repo.toLowerCase() === repo.toLowerCase() && e.state === "merged")?.protection;
    const [setup, problems] = await Promise.all([
      setupPull(gh, repo, branch),
      protectionProblems(gh, repo, branch, "admin", policy === "dependabot").catch(() => ["unknown"]),
    ]);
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
      auto: autoMode(readSmall(join(dir, AUTO_FILE))),
      repo,
      name,
      kind,
      defaultBranch: branch,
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
      setup,
      policy: policy === "off" || policy === "dependabot" ? policy : policy ? "on" : undefined,
      ...(shared ? { shares: shared.others } : {}),
    };
  });
}

const options = z.object({ strict: z.boolean().optional(), workflow: z.string().regex(/^[A-Za-z0-9._-]+\.ya?ml$/), autoTag: z.boolean(), auto: z.enum(["daily", "push", "off"]).nullable().optional(), certificate: z.string().regex(/^[a-z0-9]{1,40}$/).refine((v) => v !== "id").optional(), dependabot: z.boolean(), force: z.boolean() }).strict();
const snapshot = z.string().regex(/^[a-f0-9]{64}$/);

const optionsOf = (o: z.infer<typeof options>) => ({ ...addOptions([...(o.strict ? ["--strict"] : []), ...(o.force ? ["--force"] : []), ...(o.autoTag ? ["--auto-tag"] : []), ...(o.auto ? ["--auto", o.auto] : []), ...(o.certificate ? ["--certificate", o.certificate] : []), ...(o.dependabot ? ["--allow-dependabot"] : []), "--workflow", o.workflow]), update: "show" as const });

async function fileChanges(dir: string, writes: Map<string, string>): Promise<DiffView> {
  const files = await Promise.all([...writes].map(async ([path, after]): Promise<DiffView["files"][number]> => {
    const before = await committed(dir, path);
    return { path, before, after, change: before === null ? "create" : before === after ? "same" : "update" };
  }));
  return { files, snapshot: digest(files) };
}

async function preview(c: Ctx): Promise<DiffView> {
  const body = await readJson(c.req, z.object({ ...hubBody, options }).strict());
  const { gh, login } = await me(c.s);
  const hub = checkHub(body.hub, login);
  const repo = ownRepo(body.repo, login);
  const [facts, entries] = await Promise.all([hubFacts(gh, hub), hubEntries(gh, hub)]);
  return c.s.checkouts.use(gh, repo, async ({ dir, project }) => {
    const writes = new Map<string, string>();
    const target = entries.some((p) => p.repo.toLowerCase() === repo.toLowerCase()) ? addTarget(dir, repo, entries) : null;
    const certificate = target?.sibling ? undefined : entries.find((p) => p.repo.toLowerCase() === repo.toLowerCase())?.certificate;
    await prepare(dir, repo, target?.name ?? projectName(repo), optionsOf(body.options), facts.apple || Boolean(certificate), async (rel, content) => void writes.set(rel, content), project.default_branch, target?.sibling ?? null);
    return fileChanges(dir, writes);
  });
}

// snapshot: the changes the page showed. Without it the person chose to add the project in one go.
async function add(c: Ctx): Promise<AddView> {
  const body = await readJson(c.req, z.object({ ...hubBody, snapshot: snapshot.nullable(), options }).strict());
  const { gh, login } = await me(c.s);
  const hub = checkHub(body.hub, login);
  const repo = ownRepo(body.repo, login);
  const facts = await hubFacts(gh, hub);
  if (body.snapshot === null && (await hubEntries(gh, hub)).some((p) => p.repo.toLowerCase() === repo.toLowerCase())) {
    throw new TapsterError("This project already has a hub entry or proposal", "Refresh and review the existing entry before continuing.");
  }
  return c.s.checkouts.use(gh, repo, async ({ dir, head, project }) => {
    const lines: string[] = [];
    let setup: SetupPull | null = null;
    const added = await addProject(gh, dir, repo, hub, facts, optionsOf(body.options), (line) => lines.push(line), undefined, async (writes) => {
      const changes = await fileChanges(dir, writes);
      if (body.snapshot && changes.snapshot !== body.snapshot) throw new TapsterError("The project changed on GitHub since this page showed the changes", "Review the changes again.");
      const files = changes.files.filter((f) => f.change !== "same").map((f) => ({ path: f.path, content: f.after }));
      if (files.length) setup = await openSetupPull(gh, repo, hub, project.default_branch, head, files);
    });
    return { lines, pr: added.pr, head: added.head, entry: added.entry, installUrl: added.installUrl, setup };
  });
}

async function mergeSetup(c: Ctx): Promise<{ merged: true }> {
  const body = await readJson(c.req, z.object({ repo: repoName, number: z.number().int().positive(), sha: z.string().regex(/^[0-9a-f]{40,64}$/) }).strict());
  const { gh, login } = await me(c.s);
  await mergeSetupPull(gh, ownRepo(body.repo, login), body);
  return { merged: true };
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
  "POST /api/projects/setup/merge": mergeSetup,
};
