import { type BumpKind, type CommitChange, type PathRules, MAX_RELEASE_COMMITS, autoDecision, releaseChanges } from "../release";

export class AutoReleaseError extends Error {}

type Git = (...args: string[]) => string | Promise<string>;
const shaPattern = /^[0-9a-f]{40,64}$/;

export const RELEASE_CONFIG = ".github/tapster-release.json";

function validPaths(paths: unknown): paths is string[] {
  return Array.isArray(paths) && paths.length <= 100 &&
    paths.every((p) => typeof p === "string" && !/[\x00-\x1f*?\\]/.test(p) &&
      p.replace(/\/$/, "").split("/").every((part) => part && part !== "." && part !== ".."));
}

// Only literal repository paths are accepted. Read the committed blob, never a
// checked-out symlink, and never interpolate repository text into the run log.
async function pathRules(git: Git, sha: string): Promise<PathRules> {
  const entry = await git("ls-tree", "-l", sha, "--", RELEASE_CONFIG);
  if (!entry) return {};
  const blob = /^100(?:644|755) blob ([a-f0-9]{40,64})\s+(\d+)\t/.exec(entry);
  if (!blob || Number(blob[2]) > 16_384) throw new AutoReleaseError("Use a regular .github/tapster-release.json file up to 16 KiB.");
  try {
    const config = JSON.parse(await git("cat-file", "blob", blob[1]!));
    const keys = Object.keys(config);
    if (keys.length && keys.every((key) =>
      (key === "minorPaths" || key === "ignorePaths") && validPaths(config[key]))) return config;
  } catch { /* Do not print JSON or repository content. */ }
  throw new AutoReleaseError("Expected .github/tapster-release.json with minorPaths or ignorePaths. Each list accepts up to 100 literal paths.");
}

// One Git walk. A NUL before each hash separates commits even when a commit
// has no paths. Only Git's first newline is removed from the first pathname.
async function history(git: Git, range: string): Promise<CommitChange[]> {
  const raw = await git("log", "--no-notes", "--no-show-signature", "--no-ext-diff", "--no-textconv", "--no-renames",
    "--diff-merges=first-parent", "--root", "--name-only", "-z", "--format=tformat:%x00%H%x00%B",
    `--max-count=${MAX_RELEASE_COMMITS + 1}`, range, "--");
  if (!raw) return [];
  const fields = raw.split("\0");
  const changes: CommitChange[] = [];
  for (let i = 0; i < fields.length - 1;) {
    if (fields[i++] !== "" || !shaPattern.test(fields[i++] ?? "") || fields[i] === undefined) throw new AutoReleaseError("Could not read the full commit range.");
    const message = fields[i++]!;
    const files: string[] = [];
    while (fields[i]) {
      const path = fields[i++]!;
      files.push(files.length ? path : path.replace(/^\n/, ""));
    }
    changes.push({ message, files });
  }
  if (changes.length > MAX_RELEASE_COMMITS) throw new AutoReleaseError(`More than ${MAX_RELEASE_COMMITS} commits need analysis. Make a manual release first.`);
  return changes;
}

// Both callers supply verified Git objects. The MCP reader has no network or write path.
export async function analyzeRelease(git: Git, sha: string, highest: string | null, base: string | null, bump: BumpKind | "auto") {
  const changes = await history(git, base ? `${base}..${sha}` : sha);
  const paths = base ? await git("diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", base, sha)
    : await git("ls-tree", "-r", "--name-only", "-z", sha);
  const netFiles = paths.split("\0").filter(Boolean);
  const rules = await pathRules(git, sha);
  const decision = autoDecision(changes, highest, netFiles, { ...rules, bump });
  const messages = releaseChanges(changes, netFiles, rules).relevant.map((c) => c.message);
  return { decision, commits: changes.length, paths: netFiles.length, messages };
}
