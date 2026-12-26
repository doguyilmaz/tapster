import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { findApp } from "../cli/add";
import { readSmall } from "../cli/paths";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { LocalProject, ProjectKind } from "./contract";
import { parse } from "yaml";
import { PROJECT_FILE, readProjectApp } from "../project-app";
import { TapsterError } from "../errors";

const SKIP = new Set(["node_modules", "Library", "Applications", "Pictures", "Music", "Movies", "Documents", "Desktop", "Downloads", "Public", "vendor", "Pods", "DerivedData", "build", "dist", "target", "out"]);
const HOME_ROOTS = ["Developer", "Projects", "projects", "code", "Code", "src", "dev", "git", "GitHub", "repos", "workspace", "work"];

export { readSmall };

// Used only to offer signing settings, never to decide which artifacts to build or sign. Unknown configurations
// keep the option available; an explicit Linux/Windows-only release should not ask for Apple credentials.
export function releaseMacos(kind: ProjectKind, goreleaser: string | null, workflow: string | null): boolean | null {
  if (kind === "app" || (kind === "bun" && workflow === null)) return true;
  try {
    const config = parse((kind === "go" ? goreleaser : workflow) ?? "") as Record<string, unknown> | null;
    if (!config || typeof config !== "object" || Array.isArray(config)) return null;
    if (kind === "go") {
      if (config.builds === undefined) return true; // GoReleaser's default includes darwin.
      if (!Array.isArray(config.builds)) return null;
      if (config.builds.length === 0) return true;
      let unknown = false;
      for (const build of config.builds) {
        if (!build || typeof build !== "object") { unknown = true; continue; }
        if (build.goos === undefined || (Array.isArray(build.goos) && build.goos.includes("darwin"))) return true;
        if (!Array.isArray(build.goos) || build.goos.some((os: unknown) => typeof os !== "string" || /[{}$]/.test(os))) unknown = true;
      }
      return unknown ? null : false;
    }
    // Read parsed jobs so YAML comments and workflow titles cannot opt a project into macOS signing.
    if (!config.jobs || typeof config.jobs !== "object") return null;
    const jobs = JSON.stringify(config.jobs);
    if (/\b(?:darwin|macos)(?:\b|[-_])/.test(jobs)) return true;
    return /\b(?:linux|windows)[-_]/.test(jobs) ? false : null;
  } catch {
    return null;
  }
}

const isFile = (path: string) => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

export function originRepo(config: string): string | null {
  const section = /\[remote "origin"\]([\s\S]*?)(?=\n\s*\[|$)/.exec(config)?.[1] ?? "";
  const url = /^\s*url\s*=\s*(\S+)\s*$/m.exec(section)?.[1] ?? "";
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null;
}

type Detection = {
  kind: ProjectKind | null;
  why: string | null;
  declaredApp?: { path: string; bundleId: string; architecture: "arm64" | "universal"; bun?: string };
};

export function projectKind(dir: string, entries: string[]): Detection {
  const has = (f: string) => entries.includes(f) && isFile(join(dir, f));
  if (entries.includes(PROJECT_FILE)) {
    try {
      const { path, bundle_id, architecture, bun } = readProjectApp(dir);
      return { kind: "app", why: null, declaredApp: { path, bundleId: bundle_id, architecture, bun } };
    } catch (e) {
      if (!(e instanceof TapsterError)) throw e;
      return { kind: null, why: e.reason };
    }
  }
  if (entries.some((f) => f === "project.yml" || f === "Package.swift" || f.endsWith(".xcodeproj"))) {
    return findApp(dir) ? { kind: "app", why: null } : { kind: null, why: "an Xcode project without a Sparkle feed" };
  }
  if (has("go.mod")) return has(".goreleaser.yaml") || has(".goreleaser.yml") ? { kind: "go", why: null } : { kind: null, why: "a Go project without GoReleaser" };
  if (has("package.json")) {
    if (!has("bun.lock") && !has("bun.lockb")) return { kind: null, why: "a JavaScript project without Bun" };
    let bin: unknown = null;
    try {
      bin = (JSON.parse(readSmall(join(dir, "package.json")) ?? "{}") as { bin?: unknown }).bin;
    } catch {
      bin = null;
    }
    return bin ? { kind: "bun", why: null } : { kind: null, why: "a Bun project without a command (no bin in package.json)" };
  }
  return { kind: null, why: "no build that tapster knows" };
}

export function defaultRoots(home: string, cwd: string): string[] {
  return [cwd, dirname(cwd), ...HOME_ROOTS.map((r) => join(home, r))].filter((r) => insideHome(r, home) && r !== resolve(home));
}

const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

export function insideHome(path: string, home: string): boolean {
  return within(resolve(path), resolve(home)) || within(real(path), real(home));
}

export type ScanResult = { found: (LocalProject & Detection & { owner: string })[]; truncated: boolean };

type ScanOptions = { depth?: number; maxDirs?: number; deadline?: number };

function* walkRoots(roots: string[], o: ScanOptions): Generator<void, ScanResult> {
  const depth = o.depth ?? 3;
  const maxDirs = o.maxDirs ?? 4000;
  const deadline = o.deadline ?? Date.now() + 3000;
  const seen = new Set<string>();
  const found: ScanResult["found"] = [];
  let visited = 0;
  let truncated = false;
  function* walk(dir: string, level: number): Generator<void> {
    if (visited >= maxDirs || Date.now() > deadline) {
      truncated = true;
      return;
    }
    let canonical: string;
    try {
      canonical = realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(canonical)) return;
    seen.add(canonical);
    visited++;
    if (visited % 32 === 0) yield;
    let entries;
    try {
      entries = readdirSync(canonical, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === ".git")) {
      let git: ReturnType<typeof lstatSync> | null = null;
      try {
        git = lstatSync(join(canonical, ".git"));
      } catch {
        git = null;
      }
      const config = git?.isDirectory() ? readSmall(join(canonical, ".git", "config"), 64 * 1024) : null;
      const repo = config ? originRepo(config) : null;
      if (repo) found.push({ path: canonical, repo, owner: repo.split("/")[0]!, inHub: false, proposed: null, others: [], ...projectKind(canonical, entries.map((e) => e.name)) });
      return;
    }
    if (level >= depth) return;
    for (const entry of entries) {
      if (truncated) return;
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
      yield* walk(join(dir, entry.name), level + 1);
    }
  }
  for (const root of roots) yield* walk(root, 0);
  return { found, truncated };
}

export function scanClones(roots: string[], options: ScanOptions = {}): ScanResult {
  const walk = walkRoots(roots, options);
  let step = walk.next();
  while (!step.done) step = walk.next();
  return step.value;
}

export async function scanFolders(roots: string[], options: ScanOptions = {}): Promise<ScanResult> {
  const walk = walkRoots(roots, options);
  let step = walk.next();
  while (!step.done) {
    await new Promise<void>((resume) => setImmediate(resume));
    step = walk.next();
  }
  return step.value;
}

export type CloneFacts = { branch: string | null; defaultBranch: string | null; changed: number };

export function cloneFacts(dir: string): CloneFacts {
  const ref = (path: string, prefix: string) => new RegExp(`^ref: ${prefix}(.+)$`).exec(readSmall(join(dir, ".git", path), 4096)?.trim() ?? "")?.[1] ?? null;
  const mtime = (path: string) => {
    try {
      return lstatSync(join(dir, ".git", path)).mtimeMs;
    } catch {
      return 0;
    }
  };
  return { branch: ref("HEAD", "refs/heads/"), defaultBranch: ref(join("refs", "remotes", "origin", "HEAD"), "refs/remotes/origin/"), changed: Math.max(mtime("HEAD"), mtime("index"), mtime(join("logs", "HEAD"))) };
}

const onDefault = (c: CloneFacts) => c.branch !== null && c.branch === (c.defaultBranch ?? (c.branch === "main" || c.branch === "master" ? c.branch : null));

const named = (f: { path: string; repo: string }) => basename(f.path).toLowerCase() === f.repo.split("/")[1]!.toLowerCase();

export function oneClonePerRepo<T extends { path: string; repo: string }>(found: T[], facts: (dir: string) => CloneFacts = cloneFacts): (T & { others: string[] })[] {
  const groups = new Map<string, T[]>();
  for (const f of found) groups.set(f.repo.toLowerCase(), [...(groups.get(f.repo.toLowerCase()) ?? []), f]);
  return [...groups.values()].map((list) => {
    const ranked = list.length === 1 ? list : list.map((f) => ({ f, c: facts(f.path) })).sort((a, b) => Number(named(b.f)) - Number(named(a.f)) || Number(onDefault(b.c)) - Number(onDefault(a.c)) || b.c.changed - a.c.changed).map((x) => x.f);
    return { ...ranked[0]!, others: ranked.slice(1).map((f) => f.path) };
  });
}
