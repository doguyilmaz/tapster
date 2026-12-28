import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { findApp } from "../cli/add";
import { readSmall } from "../cli/paths";
import { dirname, join, resolve, sep } from "node:path";
import type { ProjectKind } from "./contract";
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

// "app": a Mac app is recognized by files deeper in the project, so projectKind looks there.
export function buildKind(entries: string[], file: (name: string) => boolean, manifest: () => string | null): Detection | "app" {
  const has = (f: string) => entries.includes(f) && file(f);
  if (entries.some((f) => f === PROJECT_FILE || f === "project.yml" || f === "Package.swift" || f.endsWith(".xcodeproj"))) return "app";
  if (has("go.mod")) return has(".goreleaser.yaml") || has(".goreleaser.yml") ? { kind: "go", why: null } : { kind: null, why: "a Go project without GoReleaser" };
  if (has("package.json")) {
    if (!has("bun.lock") && !has("bun.lockb")) return { kind: null, why: "a JavaScript project without Bun" };
    let bin: unknown = null;
    try {
      bin = (JSON.parse(manifest() ?? "{}") as { bin?: unknown }).bin;
    } catch {
      bin = null;
    }
    return bin ? { kind: "bun", why: null } : { kind: null, why: "a Bun project without a command (no bin in package.json)" };
  }
  return { kind: null, why: "no build that tapster knows" };
}

export function projectKind(dir: string, entries: string[]): Detection {
  const build = buildKind(entries, (f) => isFile(join(dir, f)), () => readSmall(join(dir, "package.json")));
  if (build !== "app") return build;
  if (entries.includes(PROJECT_FILE)) {
    try {
      const { path, bundle_id, architecture, bun } = readProjectApp(dir);
      return { kind: "app", why: null, declaredApp: { path, bundleId: bundle_id, architecture, bun } };
    } catch (e) {
      if (!(e instanceof TapsterError)) throw e;
      return { kind: null, why: e.reason };
    }
  }
  return findApp(dir) ? { kind: "app", why: null } : { kind: null, why: "an Xcode project without a Sparkle feed" };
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

function insideHome(path: string, home: string): boolean {
  return within(resolve(path), resolve(home)) || within(real(path), real(home));
}

export type ScanResult = { found: (Detection & { path: string; repo: string; owner: string })[]; truncated: boolean };

type ScanOptions = { depth?: number; maxDirs?: number; deadline?: number };

export function scanClones(roots: string[], o: ScanOptions = {}): ScanResult {
  const depth = o.depth ?? 3;
  const maxDirs = o.maxDirs ?? 4000;
  const deadline = o.deadline ?? Date.now() + 3000;
  const seen = new Set<string>();
  const found: ScanResult["found"] = [];
  let visited = 0;
  let truncated = false;
  const walk = (dir: string, level: number): void => {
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
      if (repo) found.push({ path: canonical, repo, owner: repo.split("/")[0]!, ...projectKind(canonical, entries.map((e) => e.name)) });
      return;
    }
    if (level >= depth) return;
    for (const entry of entries) {
      if (truncated) return;
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP.has(entry.name)) continue;
      walk(join(dir, entry.name), level + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  return { found, truncated };
}
