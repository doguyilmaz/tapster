import { GitHubError, TapsterError } from "../errors";
import type { GitHub } from "../github";
import { readHubFile } from "../hubcommit";
import type { SetupPull } from "./contract";

const BRANCH = "tapster-setup";
export const SETUP_MESSAGE = "Release through the tapster hub";

type Pull = { number: number; html_url: string; head: { ref: string; sha: string; repo: { full_name: string } | null }; base: { ref: string } };

const pullsFrom = async (gh: GitHub, repo: string, state: "open" | "closed") =>
  (await gh.json<Pull[]>("GET", `/repos/${repo}/pulls?state=${state}&head=${encodeURIComponent(`${repo.split("/")[0]}:${BRANCH}`)}&per_page=100`)).filter(
    (p) => p.head.ref === BRANCH && p.head.repo?.full_name.toLowerCase() === repo.toLowerCase(),
  );

export async function setupPull(gh: GitHub, repo: string, base: string): Promise<SetupPull | null> {
  const p = (await pullsFrom(gh, repo, "open")).find((x) => x.base.ref === base);
  return p ? { url: p.html_url, number: p.number, head: p.head.sha } : null;
}

// Whether a pull request changes this one file and to exactly this content.
export async function onlyChanges(gh: GitHub, repo: string, pull: SetupPull, file: { path: string; content: string }): Promise<boolean> {
  const changed = await gh.json<{ filename: string }[]>("GET", `/repos/${repo}/pulls/${pull.number}/files?per_page=2`);
  return changed.length === 1 && changed[0]!.filename === file.path && (await readHubFile(gh, repo, file.path, pull.head)) === file.content;
}

export async function openSetupPull(gh: GitHub, repo: string, hub: string, base: string, head: string, files: { path: string; content: string }[], title = SETUP_MESSAGE): Promise<SetupPull> {
  const waiting = await setupPull(gh, repo, base);
  if (waiting) throw new TapsterError("an earlier setup pull request of this project is still open", `Merge or close ${waiting.url} first.`);
  const commit = await gh.json<{ tree: { sha: string } }>("GET", `/repos/${repo}/git/commits/${head}`);
  const tree = await gh.json<{ sha: string }>("POST", `/repos/${repo}/git/trees`, { base_tree: commit.tree.sha, tree: files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })) });
  const { sha } = await gh.json<{ sha: string }>("POST", `/repos/${repo}/git/commits`, { message: title, tree: tree.sha, parents: [head] });
  try {
    await gh.json("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${BRANCH}`, sha });
  } catch (e) {
    if (!(e instanceof GitHubError) || e.status !== 422) throw e;
    // A closed pull request keeps its commits, so moving the branch it left behind loses nothing.
    const [tip, closed] = await Promise.all([gh.json<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${BRANCH}`), pullsFrom(gh, repo, "closed")]);
    if (!closed.some((p) => p.head.sha === tip.object.sha)) throw new TapsterError(`${repo} already has a branch ${BRANCH} with other commits`, "Delete or rename it on GitHub, then try again.");
    await gh.json("PATCH", `/repos/${repo}/git/refs/heads/${BRANCH}`, { sha, force: true });
  }
  const body = [`These files let ${hub} publish the releases of ${repo}:`, "", ...files.map((f) => `- \`${f.path}\``)].join("\n");
  const pr = await gh.json<{ number: number; html_url: string }>("POST", `/repos/${repo}/pulls`, { title, head: BRANCH, base, body });
  return { url: pr.html_url, number: pr.number, head: sha };
}

export async function mergeSetupPull(gh: GitHub, repo: string, shown: { number: number; sha: string }): Promise<void> {
  const project = await gh.json<{ default_branch: string; allow_squash_merge?: boolean; allow_merge_commit?: boolean }>("GET", `/repos/${repo}`);
  const pr = await setupPull(gh, repo, project.default_branch);
  if (!pr || pr.number !== shown.number) throw new TapsterError("the pull request is not open any more", "Close this project and open it again.");
  if (pr.head !== shown.sha) throw new TapsterError("the pull request changed since this page read it", "Review it on GitHub, then close this project and open it again.");
  // GitHub answers null while it still works out whether a new pull request merges cleanly.
  for (let i = 0; i < 5; i++) {
    const { mergeable } = await gh.json<{ mergeable?: boolean | null }>("GET", `/repos/${repo}/pulls/${pr.number}`);
    if (mergeable !== null) break;
    await Bun.sleep(1000);
  }
  const merge_method = project.allow_squash_merge !== false ? "squash" : project.allow_merge_commit !== false ? "merge" : "rebase";
  try {
    await gh.json("PUT", `/repos/${repo}/pulls/${pr.number}/merge`, { sha: pr.head, merge_method });
  } catch (e) {
    if (!(e instanceof GitHubError) || ![403, 405, 409, 422].includes(e.status)) throw e;
    throw new TapsterError("GitHub did not merge the pull request", `It may wait for a check or a review or conflict with ${project.default_branch}. Open ${pr.url} to see why.`);
  }
  await gh.json("DELETE", `/repos/${repo}/git/refs/heads/${BRANCH}`).catch((e) => {
    if (!(e instanceof GitHubError)) throw e;
  });
}
