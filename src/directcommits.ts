import type { GitHub } from "./github";
import { releaseNotes, subjectOf } from "./release";

const LINK = /^\*\*Full Changelog\*\*: https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/compare\/(\S+?)\.\.\.(\S+?)\s*$/m;
const HEADING = "## Other changes";

export type RangeCommit = { sha: string; parents: { sha: string }[]; commit: { message: string } };

// The commits that reached the branch without a pull request, newest first.
export function directCommits(commits: RangeCommit[]): string[] {
  const known = new Map(commits.map((c) => [c.sha, c]));
  const next = commits.length ? [commits.at(-1)!.sha] : [];
  const messages: string[] = [];
  for (let sha = next.shift(); sha !== undefined; sha = next.shift()) {
    const c = known.get(sha);
    if (!c) continue;
    known.delete(sha);
    const subject = c.commit.message.split(/\r?\n/)[0]!.trim();
    const pull = /^Merge pull request #\d+\b/.test(subject);
    next.push(...(pull ? c.parents.slice(0, 1) : c.parents).map((p) => p.sha));
    if (!pull && c.parents.length < 2 && !/\(#\d+\)$/.test(subject)) messages.push(c.commit.message);
  }
  return messages;
}

const safe = (text: string) => text.replaceAll("<", "&lt;").replace(/@(?=\w)/g, "@<!-- -->");

// GitHub's generated notes name pull requests only. This adds what was pushed without one; other notes stay as they are.
export function withDirectCommits(body: string, commits: RangeCommit[]): string {
  const at = LINK.exec(body)?.index;
  if (at === undefined || body.includes(HEADING)) return body;
  const lines = releaseNotes(directCommits(commits).filter((m) => !body.includes(subjectOf(m))))
    .map((n) => `* ${n.kind === "Breaking" ? "**Breaking:** " : ""}${safe(n.text)}`);
  return lines.length ? `${body.slice(0, at)}${HEADING}\n${lines.join("\n")}\n\n${body.slice(at)}` : body;
}

export async function completeNotes(gh: GitHub, repo: string, tag: string, body: string | null | undefined): Promise<string | null> {
  const [, from, to] = LINK.exec(body ?? "") ?? [];
  if (!from || to !== tag) return null;
  const { commits } = await gh.json<{ commits: RangeCommit[] }>("GET", `/repos/${repo}/compare/${encodeURIComponent(from)}...${encodeURIComponent(tag)}`);
  const next = withDirectCommits(body!, commits);
  return next === body ? null : next;
}
