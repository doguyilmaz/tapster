import { appFromProjectYml, feedName, helpersOf, plistDict } from "../../appsource";
import { hasHomebrew } from "../../cli/hubpr";
import { type EntrySources, deriveUpdate, draftApp } from "../../entryupdate";
import { GitHubError, TapsterError } from "../../errors";
import type { GitHub, Release } from "../../github";
import { readHubFile } from "../../hubcommit";
import { entryText } from "../../hubentry";
import type { ConfigView } from "../contract";
import { type Pull, openPull, proposal, signingChange } from "./entry";

const SKIP = /(^|\/)(\.git|\.build|build|dist|DerivedData|node_modules|Pods|Carthage)\/|\.(app|xcodeproj)\//;

// Only an answer that the thing is not there counts as absent; a rate limit or an outage must not look like it.
const gone = (e: unknown) => e instanceof GitHubError && (e.status === 404 || e.status === 409);
const emptyIfGone = <T>(empty: T) => (e: unknown) => (gone(e) ? empty : Promise.reject(e));

async function bytesAt(gh: GitHub, repo: string, path: string, ref: string): Promise<Buffer | null> {
  try {
    const f = await gh.json<{ content?: unknown; encoding?: string }>("GET", `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`);
    return f.encoding !== "none" && typeof f.content === "string" && f.content !== "" ? Buffer.from(f.content, "base64") : null;
  } catch (e) {
    if (gone(e)) return null;
    throw e;
  }
}

// A file at a commit never changes, so the session keeps it by the commit's sha.
export function fileAt(gh: GitHub, repo: string, path: string, sha: string, memo?: Map<string, unknown>): Promise<string | null> {
  const key = `file:${repo}:${path}@${sha}`;
  const known = memo?.get(key) as Promise<string | null> | undefined;
  if (known) return known;
  const p = readHubFile(gh, repo, path, sha);
  memo?.set(key, p);
  p.catch(() => memo?.delete(key));
  return p;
}

// GoReleaser's Homebrew section as it stood before the project moved to the hub, from the file's own history on GitHub.
async function homebrewHistory(gh: GitHub, repo: string, ref: string, memo?: Map<string, unknown>): Promise<string | null> {
  for (const file of [".goreleaser.yaml", ".goreleaser.yml"]) {
    const list = await gh.json<{ sha: string }[]>("GET", `/repos/${repo}/commits?path=${file}&sha=${encodeURIComponent(ref)}&per_page=6`).catch(emptyIfGone([]));
    for (const c of list.slice(1, 6)) {
      const text = await fileAt(gh, repo, file, c.sha, memo);
      if (text !== null && hasHomebrew(text)) return text;
    }
    if (list.length) return null;
  }
  return null;
}

async function plistsAt(gh: GitHub, repo: string, ref: string): Promise<Buffer[]> {
  const tree = await gh.json<{ tree: { path: string; type: string }[] }>("GET", `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`).catch(emptyIfGone({ tree: [] }));
  const paths = tree.tree.filter((t) => t.type === "blob" && /(^|\/)Info\.plist$/.test(t.path) && !SKIP.test(t.path) && t.path.split("/").length <= 7).map((t) => t.path).slice(0, 8);
  return (await Promise.all(paths.map((p) => bytesAt(gh, repo, p, ref)))).filter((b): b is Buffer => b !== null);
}

export type ConfigInput = {
  hub: string;
  apple: boolean;
  hubText: string | null;
  name: string;
  repo: string;
  kind: "go" | "bun" | "app";
  ref: string;
  goreleaser: string | null;
  workflow: { name: string; text: string } | null;
  releases: Release[];
  memo?: Map<string, unknown>;
  pulls?: Promise<Pull[]>;
};

export function remoteSources(gh: GitHub, o: ConfigInput): EntrySources {
  const memo = /^[0-9a-f]{40,64}$/.test(o.ref) ? o.memo : undefined;
  const once = <T>(key: string, f: () => Promise<T>): (() => Promise<T>) => {
    const k = `${key}:${o.repo}@${o.ref}`;
    return () => {
      const known = memo?.get(k) as Promise<T> | undefined;
      if (known) return known;
      const p = f();
      memo?.set(k, p);
      p.catch(() => memo?.delete(k));
      return p;
    };
  };
  return {
    kind: o.kind,
    apple: o.apple,
    currentGoReleaser: o.goreleaser,
    homebrewSource: once("goreleaser", async () => (o.goreleaser !== null && hasHomebrew(o.goreleaser) ? o.goreleaser : homebrewHistory(gh, o.repo, o.ref, o.memo))),
    plists: once("plists", () => plistsAt(gh, o.repo, o.ref)),
    app: once("app", async () => {
      const yml = await readHubFile(gh, o.repo, "project.yml", encodeURIComponent(o.ref));
      const fromYml = yml === null ? null : appFromProjectYml(yml);
      if (fromYml) return { feed: fromYml.feed, helpers: helpersOf(yml!) };
      for (const p of await plistsAt(gh, o.repo, o.ref)) {
        const feed = feedName(plistDict(p)?.SUFeedURL);
        if (feed) return { feed, helpers: [] };
      }
      return null;
    }),
    workflow: o.workflow,
    file: (path) => bytesAt(gh, o.repo, path, o.ref),
    draft: (assets, commands, purpose) => draftApp(gh, o.repo, assets, o.releases, commands, o.memo, purpose),
  };
}

// The same view for a caller that has not read the project's files yet.
export async function readConfig(gh: GitHub, o: Omit<ConfigInput, "goreleaser" | "workflow"> & { workflowFile: string }): Promise<ConfigView | null> {
  const read = (path: string) => readHubFile(gh, o.repo, path, encodeURIComponent(o.ref));
  const goreleaser = o.kind === "go" ? ((await read(".goreleaser.yaml")) ?? (await read(".goreleaser.yml"))) : null;
  const name = `.github/workflows/${o.workflowFile}`;
  const text = await read(name);
  return configOf(gh, { ...o, goreleaser, workflow: text === null ? null : { name, text } });
}

// The Configuration section of a project in the hub: its entry, an update waiting in a pull request or what tapster
// can add to the entry from the project itself.
export async function configOf(gh: GitHub, o: ConfigInput): Promise<ConfigView | null> {
  const entry = o.hubText === null ? null : entryText(o.hubText, o.name);
  if (entry === null) return null;
  const pull = await openPull(gh, o.hub, "update", o.name, o.pulls);
  if (pull) {
    try {
      const p = await proposal(gh, o.hub, o.name, "main", "update", o.pulls);
      const warning = { identityChange: signingChange(entry, p.entry) };
      return { entry, ...warning, update: null, from: [], manual: [], pending: { pr: p.url, head: p.head, entry: p.entry, blocked: null } };
    } catch (e) {
      if (!(e instanceof TapsterError)) throw e;
      return { entry, update: null, from: [], manual: [], pending: { pr: pull.html_url, head: null, entry: null, blocked: `${e.reason}. ${e.fix}` } };
    }
  }
  const found = await deriveUpdate(entry, remoteSources(gh, o)).catch((e) => (e instanceof GitHubError ? { entry: null, from: [], manual: [] } : Promise.reject(e)));
  const view: ConfigView = { entry, update: found.entry, from: found.from, manual: found.manual, pending: null };
  const identityChange = found.entry === null ? undefined : (("identityChange" in found && found.identityChange) || signingChange(entry, found.entry));
  if (identityChange) view.identityChange = identityChange;
  return view;
}
