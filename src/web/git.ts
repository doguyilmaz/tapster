import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { readGit } from "../clone";
import { TapsterError } from "../errors";
import type { GitHub } from "../github";
import { readRegular } from "../cli/paths";

const safeBranch = (name: string) => /^[A-Za-z0-9._/-]+$/.test(name) && !name.startsWith("-") && !name.includes("..");

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reviewClone = () => new TapsterError("The clone or its GitHub branch changed", "Refresh this clone and review the changes again.");

export async function revisionOf(gh: GitHub, dir: string, repo: string, target: string) {
  if (!safeBranch(target)) throw reviewClone();
  const [local, branch, remote] = await Promise.all([
    readGit(dir, ["rev-parse", "--verify", "HEAD"]),
    readGit(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    gh.json<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(target)}`).then((r) => r.object.sha, () => ""),
  ]);
  const head = local.stdout.trim();
  const name = branch.stdout.trim();
  const revision = digest([dir, repo, name, target, head, remote]);
  const unknown = { revision, head, remote, branch: name, ahead: null, behind: null };
  if (![head, remote].every((s) => /^[a-f0-9]{40,64}$/.test(s))) return unknown;
  if (head === remote) return { ...unknown, ahead: 0, behind: 0 };
  const counts = await readGit(dir, ["rev-list", "--left-right", "--count", `${head}...${remote}`]);
  const m = /^(\d+)\s+(\d+)$/.exec(counts.stdout.trim());
  if (counts.code || !m) return unknown;
  return { ...unknown, ahead: Number(m[1]), behind: Number(m[2]) };
}

export async function checkRevision(gh: GitHub, dir: string, repo: string, expected?: string) {
  const target = (await gh.getRepo(repo)).default_branch;
  const state = await revisionOf(gh, dir, repo, target);
  if (expected && expected !== state.revision) throw reviewClone();
  if (state.branch !== target) throw new TapsterError(`the clone is on ${state.branch || "a detached HEAD"}, not ${target}`, "Switch to the default branch first.");
  if (state.behind === null) throw new TapsterError("Could not verify the GitHub branch", "Check access and fetch origin before continuing.");
  if (state.behind) throw new TapsterError(state.ahead ? "The clone and GitHub have diverged" : `The clone is ${state.behind} commits behind GitHub`, state.ahead ? "Reconcile both histories in your terminal first." : "Fast-forward a clean clone first.");
  return { ...state, target };
}

// Inspect blobs and the index directly. Status and a working-tree diff can run clone-specific filters.
export async function changedPaths(dir: string, files: string[]) {
  const unique = [...new Set(files)];
  if (!unique.length) return [];
  const [index, tree] = await Promise.all([
    readGit(dir, ["-c", "core.fsmonitor=false", "ls-files", "--stage", "-z", "--", ...unique]),
    readGit(dir, ["ls-tree", "-z", "HEAD", "--", ...unique]),
  ]);
  if (index.code || tree.code) return unique;
  const dirty: string[] = [];
  for (const path of unique) {
    const entries = (text: string) => text.split("\0").filter((l) => l.endsWith("\t" + path));
    const staged = entries(index.stdout);
    const before = entries(tree.stdout)[0]?.split("\t")[0]?.replace(" blob ", " ");
    const now = staged[0]?.split("\t")[0]?.replace(/ 0$/, "");
    if (staged.length > 1 || now !== before) { dirty.push(path); continue; }
    const file = join(dir, path);
    const disk = readRegular(file);
    if (disk === null) {
      if (existsSync(file) || before) dirty.push(path);
      continue;
    }
    const executable = (lstatSync(file).mode & 0o100) !== 0;
    if (!before || executable !== before.startsWith("100755")) { dirty.push(path); continue; }
    const oid = before.split(" ")[1]!;
    const hash = createHash(oid.length === 64 ? "sha256" : "sha1");
    if (hash.update(`blob ${disk.length}\0`).update(disk).digest("hex") !== oid) dirty.push(path);
  }
  return dirty;
}
