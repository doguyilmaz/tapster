import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type AppAt, findApps } from "../cli/add";
import { removeTemp } from "../cli/temp";
import { TapsterError } from "../errors";
import { type Source, cacheDir, checkoutRoot, githubGit, urlOf } from "../fetch";
import type { GitHub } from "../github";
import { TAPSTER } from "../version";
import type { ProjectKind } from "./contract";
import { buildKind, projectKind } from "./scan";

export type Repository = { repo: string; kind: ProjectKind | null; why: string | null; apps?: AppAt[] };

const PAGES = 10;
const BATCH = 25;
const AT_ONCE = 4;

const found = z.looseObject({ kind: z.enum(["go", "bun", "app"]).nullable(), why: z.string().nullable(), pushedAt: z.string(), apps: z.array(z.custom<AppAt>()).optional() });
const saved = z.object({ version: z.string(), login: z.string(), repos: z.record(z.string(), found) });
type Found = z.infer<typeof found>;

const LIST = `query($after: String) { viewer { repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false, isArchived: false, orderBy: { field: PUSHED_AT, direction: DESC }) {
  pageInfo { hasNextPage endCursor } nodes { id nameWithOwner pushedAt } } } }`;
const ROOTS = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Repository { id
  root: object(expression: "HEAD:") { ... on Tree { entries { name type } } }
  manifest: object(expression: "HEAD:package.json") { ... on Blob { text } } } } }`;

type Page = { viewer: { repositories: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (Listed | null)[] } } };
type Listed = { id: string; nameWithOwner: string; pushedAt: string | null };
type Root = { id?: string; root?: { entries?: { name: string; type: string }[] } | null; manifest?: { text?: string | null } | null };

type Answer<T> = { data: T; errors?: { path?: (string | number)[] }[] };

async function query<T>(gh: GitHub, text: string, variables: object): Promise<Answer<T>> {
  const res = await gh.json<Partial<Answer<T>>>("POST", "/graphql", { query: text, variables });
  if (!res.data) throw new TapsterError("GitHub did not list your repositories", "Check that gh auth status shows your account, then refresh.");
  return { data: res.data, errors: res.errors };
}

async function each<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}

// Mac apps are recognized by files deeper in the project, so this fetches only those files.
const APP_FILES = ["Info.plist", "Makefile", "Package.swift", "project.yml", "tapster.project.yml", "**/*.xcodeproj/project.pbxproj"];

async function look(gh: GitHub, repo: string, source: Source): Promise<{ kind: ProjectKind | null; why: string | null; apps: AppAt[] }> {
  const dir = cacheDir(source.home);
  const run = githubGit(gh, dir, source);
  const git = async (...args: string[]) => {
    if ((await run(args)).code !== 0) throw new Error("Incomplete copy");
  };
  try {
    await git("init", "-q", "--template=");
    await git("fetch", "-q", "--no-tags", "--depth=1", "--filter=blob:none", urlOf(repo, source), "HEAD");
    await git("sparse-checkout", "set", "--no-cone", ...APP_FILES);
    await git("checkout", "-q", "--detach", "FETCH_HEAD");
    const { kind, why } = projectKind(dir, readdirSync(dir));
    return { kind, why, apps: findApps(dir) };
  } finally {
    removeTemp(dir);
  }
}

const cacheFile = (home: string) => join(checkoutRoot(home), "projects.json");

function load(home: string, login: string): Record<string, Found> {
  try {
    const file = saved.parse(JSON.parse(readFileSync(cacheFile(home), "utf8")));
    return file.version === TAPSTER.version && file.login === login ? file.repos : {};
  } catch {
    return {};
  }
}

function save(home: string, login: string, repos: Record<string, Found>): void {
  const dir = cacheDir(home);
  try {
    const next = join(dir, "projects.json");
    writeFileSync(next, JSON.stringify({ version: TAPSTER.version, login, repos }), { mode: 0o600 });
    renameSync(next, cacheFile(home));
  } catch {
    // Without a saved list the next look asks GitHub again.
  } finally {
    removeTemp(dir);
  }
}

// The account's own repositories and what tapster can publish from them. A repository is looked at again only after a
// push. inHub: the repositories the hub lists, which are also searched for apps it does not list yet.
export async function repositories(gh: GitHub, login: string, inHub: Set<string>, source: Source): Promise<{ repos: Repository[]; truncated: boolean; unread: number }> {
  const listed: Listed[] = [];
  let after: string | null = null;
  let more = true;
  for (let page = 0; more && page < PAGES; page++) {
    const { pageInfo, nodes }: Page["viewer"]["repositories"] = (await query<Page>(gh, LIST, { after })).data.viewer.repositories;
    listed.push(...nodes.filter((n) => n !== null));
    after = pageInfo.endCursor;
    more = pageInfo.hasNextPage;
  }
  const known = load(source.home, login);
  const next: Record<string, Found> = {};
  const failed = new Map<string, string>();
  const pushed = (r: Listed) => r.pushedAt ?? "";
  const stale = listed.filter((r) => {
    const kept = known[r.nameWithOwner];
    if (kept?.pushedAt === pushed(r)) next[r.nameWithOwner] = kept;
    return !next[r.nameWithOwner];
  });
  const apps = new Set<string>();
  const batches = Array.from({ length: Math.ceil(stale.length / BATCH) }, (_, i) => stale.slice(i * BATCH, (i + 1) * BATCH));
  await each(batches, async (batch) => {
    // GitHub can answer in part: an error names the place of the repository whose files are missing from the answer.
    const roots = await query<{ nodes: (Root | null)[] }>(gh, ROOTS, { ids: batch.map((r) => r.id) }).then(
      ({ data, errors = [] }) => (errors.some((e) => typeof e.path?.[1] !== "number") ? [] : data.nodes.map((n, i) => (errors.some((e) => e.path![1] === i) ? null : n))),
      () => [],
    );
    for (const r of batch) {
      const root = roots.find((n) => n?.id === r.id);
      if (!root) {
        failed.set(r.nameWithOwner, "GitHub did not show its files; refresh to try again");
        continue;
      }
      const entries = root.root?.entries ?? [];
      const kind = buildKind(entries.map((e) => e.name), (f) => entries.some((e) => e.name === f && e.type === "blob"), () => root.manifest?.text ?? null);
      if (kind === "app") apps.add(r.nameWithOwner);
      else next[r.nameWithOwner] = { ...kind, pushedAt: pushed(r) };
    }
  });
  const deeper = listed.filter((r) => apps.has(r.nameWithOwner) || (inHub.has(r.nameWithOwner.toLowerCase()) && next[r.nameWithOwner] && !next[r.nameWithOwner]!.apps));
  await each(deeper, async (r) => {
    const name = r.nameWithOwner;
    try {
      const seen = await look(gh, name, source);
      next[name] = { ...(apps.has(name) ? { kind: seen.kind, why: seen.why } : next[name]!), pushedAt: pushed(r), apps: seen.apps };
    } catch {
      if (apps.has(name)) failed.set(name, "tapster could not fetch it; refresh to try again");
    }
  });
  // What the last look found stays until the repository can be read again; its older push date keeps it due.
  for (const name of failed.keys()) if (known[name]) next[name] = known[name];
  if (JSON.stringify(next) !== JSON.stringify(known)) save(source.home, login, next);
  return {
    repos: listed.map(({ nameWithOwner: repo }) => {
      const f = next[repo];
      return f ? { repo, kind: f.kind, why: f.why, ...(f.apps ? { apps: f.apps } : {}) } : { repo, kind: null, why: failed.get(repo) ?? null };
    }),
    truncated: more,
    unread: failed.size,
  };
}
