import { analyzeRelease, AutoReleaseError } from "./analysis";
import { readGit } from "../clone";
import type { BumpKind } from "../release";

export async function analyzeClones(clones: string[], sha: string, highest: string | null, base: string | null, bump: BumpKind | "auto") {
  if (![sha, ...(base ? [base] : [])].every((v) => /^[0-9a-f]{40,64}$/.test(v))) return { unavailable: "Invalid commit." };
  for (const path of clones) {
    const git = async (...args: string[]) => {
      const r = await readGit(path, ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { maxOutput: 16 << 20 });
      if (r.code !== 0) throw new Error("Incomplete history");
      return r.stdout;
    };
    try {
      if ((await git("rev-parse", "--is-shallow-repository")).trim() !== "false") continue;
      if (base) await git("merge-base", "--is-ancestor", base, sha);
      return await analyzeRelease(git, sha, highest, base, bump);
    } catch (e) {
      if (e instanceof AutoReleaseError) return { unavailable: e.message };
    }
  }
  return { unavailable: "No complete local history verified for the default branch and highest tag. Check ancestry and sync a full clone before planning." };
}
