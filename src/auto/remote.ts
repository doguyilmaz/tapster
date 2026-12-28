import { removeTemp } from "../cli/temp";
import { type Source, cacheDir, githubGit, urlOf } from "../fetch";
import type { GitHub } from "../github";
import type { BumpKind } from "../release";
import { AutoReleaseError, analyzeRelease } from "./analysis";

export type History = Awaited<ReturnType<typeof analyzeRelease>> | { unavailable: string };

// GitHub's API lists no files per commit, which the path rules need. This fetches the commits and folder listings of
// the branch without file contents into a temporary folder and removes it afterwards.
export async function analyzeHistory(gh: GitHub, repo: string, sha: string, highest: string | null, base: string | null, bump: BumpKind | "auto", source: Source): Promise<History> {
  if (![sha, ...(base ? [base] : [])].every((v) => /^[0-9a-f]{40,64}$/.test(v))) return { unavailable: "Invalid commit." };
  const dir = cacheDir(source.home);
  const run = githubGit(gh, dir, source);
  const git = async (...args: string[]) => {
    const r = await run(args, { timeoutMs: 30_000, maxOutput: 16 << 20 });
    if (r.code !== 0) throw new Error("Incomplete history");
    return r.stdout;
  };
  try {
    await git("init", "-q", "--bare", "--template=");
    await git("fetch", "-q", "--no-tags", "--filter=blob:none", urlOf(repo, source), sha);
    if (base) await git("merge-base", "--is-ancestor", base, sha);
    return await analyzeRelease(git, sha, highest, base, bump);
  } catch (e) {
    return { unavailable: e instanceof AutoReleaseError ? e.message : "The branch history could not be read from GitHub or does not contain the highest tag. Check the tag, then try again." };
  } finally {
    removeTemp(dir);
  }
}
