import { expect, test } from "bun:test";
import { type RangeCommit, completeNotes, directCommits, withDirectCommits } from "../src/directcommits";
import type { GitHub } from "../src/github";

const commit = (sha: string, message: string, ...parents: string[]): RangeCommit => ({ sha, parents: parents.map((p) => ({ sha: p })), commit: { message } });
const LINK = "**Full Changelog**: https://github.com/octo/lantern/compare/v1.0.0...v1.1.0";
const range = [
  commit("a", "fix: read the wick setting", "base"),
  commit("p1", "feat: dim the light", "a"),
  commit("m", "Merge pull request #7 from octo/dim\n\nDim the light after sunset", "a", "p1"),
  commit("s", "Start faster (#8)", "m"),
  commit("b1", "feat: a flag from a branch", "s"),
  commit("l", "Merge branch 'flag'", "s", "b1"),
  commit("d", "docs: explain it", "l"),
  commit("t", "Thank @octo for <b>\n\nmore", "d"),
];

test("only commits without a pull request are direct", () => {
  expect(directCommits(range).map((m) => m.split("\n")[0])).toEqual(["Thank @octo for <b>", "docs: explain it", "feat: a flag from a branch", "fix: read the wick setting"]);
  expect(directCommits([])).toEqual([]);
});

test("GitHub's notes get the commits it leaves out, once and without waking anyone", () => {
  const body = `## What's Changed\n* Dim the light after sunset by @octo in https://github.com/octo/lantern/pull/7\n\n\n${LINK}`;
  const next = withDirectCommits(body, range);
  expect(next).toBe(`## What's Changed\n* Dim the light after sunset by @octo in https://github.com/octo/lantern/pull/7\n\n\n## Other changes\n* A flag from a branch\n* Read the wick setting\n* Thank @<!-- -->octo for &lt;b>\n\n${LINK}`);
  expect(withDirectCommits(next, range)).toBe(next);
  expect(withDirectCommits(LINK, [commit("a", "feat!: drop the old flag", "base")])).toBe(`## Other changes\n* **Breaking:** Drop the old flag\n\n${LINK}`);
});

test("notes a person or another tool wrote stay as they are", async () => {
  const asked: string[] = [];
  const gh = { json: async (_: string, url: string) => (asked.push(url), { commits: range }) } as unknown as GitHub;
  for (const body of [null, "", "My notes", LINK.replace("v1.1.0", "v1.2.0"), "**Full Changelog**: https://github.com/octo/lantern/commits/v1.1.0"]) expect(await completeNotes(gh, "octo/lantern", "v1.1.0", body)).toBeNull();
  expect(asked).toEqual([]);
  expect(await completeNotes(gh, "octo/lantern", "v1.1.0", LINK)).toContain("* Read the wick setting");
  expect(asked).toEqual(["/repos/octo/lantern/compare/v1.0.0...v1.1.0"]);
  expect(await completeNotes({ json: async () => ({ commits: [range[2]!] }) } as unknown as GitHub, "octo/lantern", "v1.1.0", LINK)).toBeNull();
});
