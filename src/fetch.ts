import { join } from "node:path";
import { tempDir } from "./cli/temp";
import type { GitHub } from "./github";
import { type RunResult, TOOLS, runPath } from "./run";
import { privateDir } from "./web/service";

// origin stands in for github.com in tests.
export type Source = { home: string; origin?: (repo: string) => string };

export const checkoutRoot = (home: string) => join(home, ".tapster", "cache");

export function cacheDir(home: string): string {
  const root = checkoutRoot(home);
  privateDir(root);
  return tempDir(`${process.pid}-`, root);
}

// git for a folder tapster made itself. The user's git config could add filters and helpers, so git reads none of it.
// The sign-in stays in the environment of each command.
export function githubGit(gh: GitHub, dir: string, source: Source): (args: string[], o?: { timeoutMs?: number; maxOutput?: number }) => Promise<RunResult> {
  const env = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: source.origin ? "file" : "https",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: gh.gitHeader(),
  };
  return (args, o = {}) => runPath(TOOLS.git, "git", ["-C", dir, ...args], { env, allowFail: true, timeoutMs: o.timeoutMs ?? 100_000, maxOutput: o.maxOutput ?? 4 << 20 });
}

export const urlOf = (repo: string, source: Source) => source.origin?.(repo) ?? `https://github.com/${repo}.git`;
