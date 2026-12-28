import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/run";
import { useGhWrite } from "../src/cli/gh";
import { foreignWrites } from "../src/foreign";
import { GitHub } from "../src/github";
import type { AddView, DiffView, InspectView } from "../src/web/contract";
import { type OneGo, addInOneGo } from "../src/web/oneclick";
import { originOf, pushTo, sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";
import { type Call, webApp } from "./helpers/web";

const HUB = "octo/homebrew-tap";
const fake = new FakeHub("octo");
const OPTIONS = { workflow: "release.yml", autoTag: false, dependabot: false, force: false };
let home = "";
let call: Call;

beforeAll(async () => {
  const env = { policies: ["main"], custom: true, vars: new Map([["TAPSTER_APP_SLUG", "tapster-octo-tap"], ["TAPSTER_APP_ID", "777"]]), secrets: new Set(["TAPSTER_APP_PRIVATE_KEY"]) };
  fake.repo("homebrew-tap", { env, files: new Map([["tapster.yml", "version: 1\ntap: octo/tap\npackages: []\n"], [".tapster/state.json", '{"version":1,"packages":{}}\n']]) });
  fake.track(HUB);
  home = await sampleHome(fake);
  useGhWrite(fake.ghWrite);
  ({ call } = webApp(fake, home));
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  useGhWrite(async () => {
    throw new Error("gh is not available in tests");
  });
});

const send = async <T>(path: string, body: unknown): Promise<T> => {
  const r = await call("POST", path, body);
  if (r.status !== 200) throw { problem: r.data.error };
  return r.data as T;
};
const inspect = (repo: string) => send<InspectView>("/api/projects/inspect", { hub: HUB, repo });
const preview = (repo: string) => send<DiffView>("/api/projects/preview", { hub: HUB, repo, options: OPTIONS });
const add = (repo: string, snapshot: string | null) => call("POST", "/api/projects/add", { hub: HUB, repo, snapshot, options: OPTIONS });
const merge = (repo: string, number: number, sha: string) => call("POST", "/api/projects/setup/merge", { repo, number, sha });
const steps = (r: OneGo) => r.steps.map((s) => `${s.id}:${s.state}`);
const reason = (r: { data: Record<string, unknown> }) => (r.data.error as { reason: string } | undefined)?.reason;
const writes = (from: number) => fake.calls.slice(from).filter((c) => !c.startsWith("GET "));
const state = async (name: string) => {
  const git = async (...args: string[]) => (await run("git", ["-C", join(home, "Developer", name), ...args])).stdout;
  return [await git("rev-parse", "HEAD"), await git("status", "--porcelain"), await git("config", "--list", "--local"), await git("for-each-ref")];
};

test("reviewing the changes shows the diff and writes nothing", async () => {
  const start = fake.calls.length;
  const view = await preview("octo/ebb");
  expect(view.files.map((f) => [f.path, f.change])).toEqual([
    [".goreleaser.yaml", "update"],
    [".github/workflows/release.yml", "update"],
  ]);
  expect(view.files[0]!.before).toContain("brews:");
  expect(view.files[0]!.after).toContain("draft: true");
  expect(writes(start)).toEqual([]);
});

test("a clone on another branch, behind and with changes of its own does not matter and stays as it is", async () => {
  const path = join(home, "Developer", "ebb");
  await run("git", ["-C", path, "switch", "-q", "-c", "unfinished"]);
  await Bun.write(join(path, ".goreleaser.yaml"), "version: 2 # mine\n");
  const before = await state("ebb");
  const tip = pushTo(fake, home, "octo/ebb", { "README.md": "# ebb\n" });
  const view = await preview("octo/ebb");
  expect(view.files[0]!.before).not.toContain("# mine");
  const r = await add("octo/ebb", view.snapshot);
  const { setup } = r.data as unknown as AddView;
  const repo = fake.get("octo/ebb")!;
  expect(repo.pulls).toMatchObject([{ number: setup!.number, head: "tapster-setup", title: "Release through the tapster hub" }]);
  expect(repo.branches.get("tapster-setup")!.get(".goreleaser.yaml")).toBe(view.files[0]!.after);
  expect(repo.head).toBe(tip);
  expect(await state("ebb")).toEqual(before);
});

test("an open setup pull request is shown, merged only as shown and not opened twice", async () => {
  const { setup, ready } = await inspect("octo/ebb");
  expect(ready).toBe(false);
  expect(reason(await add("octo/ebb", (await preview("octo/ebb")).snapshot))).toBe("an earlier setup pull request of this project is still open");
  expect(reason(await merge("octo/ebb", setup!.number, "f".repeat(40)))).toBe("the pull request changed since this page read it");
  expect(reason(await merge("octo/ebb", setup!.number + 1, setup!.head))).toBe("the pull request is not open any more");
  expect((await merge("octo/ebb", setup!.number, setup!.head)).data).toEqual({ merged: true });
  const repo = fake.get("octo/ebb")!;
  expect(repo.pulls[0]!.merged).toBe("squash");
  expect(repo.branches.has("tapster-setup")).toBe(false);
  expect(await inspect("octo/ebb")).toMatchObject({ setup: null, ready: true });
});

test("another repository's owner is refused before anything is fetched", async () => {
  for (const r of [await call("POST", "/api/projects/inspect", { hub: HUB, repo: "someone/borrowed" }), await add("someone/borrowed", null), await merge("someone/borrowed", 1, "a".repeat(40))]) {
    expect(reason(r)).toBe("someone/borrowed does not belong to octo");
  }
  expect((await call("POST", "/api/projects/inspect", { hub: HUB, repo: "../octo/ebb" })).status).toBe(400);
});

test("a change on GitHub after the review stops Add before any write", async () => {
  const { snapshot } = await preview("octo/aims");
  const text = await Bun.file(join(originOf(home, "octo/aims"), ".goreleaser.yaml")).text();
  pushTo(fake, home, "octo/aims", { ".goreleaser.yaml": `${text}# someone else\n` });
  const start = fake.calls.length;
  expect(reason(await add("octo/aims", snapshot))).toBe("The project changed on GitHub since this page showed the changes");
  expect(writes(start)).toEqual([]);
});

test("one go stops after adding when the hub's pull request could not be opened", async () => {
  const hub = fake.get(HUB)!;
  hub.branches.set("tapster-add-hafifpix", new Map(hub.files!));
  const r = await addInOneGo(send, { hub: HUB, info: await inspect("octo/hafifpix"), options: OPTIONS }, () => {});
  expect(steps(r)).toEqual(["add:attention", "setup:open", "merge:open"]);
  expect(r.steps[0]!.problem!.reason).toBe("tapster could not open the hub's pull request");
  expect(r.added!.lines.join("\n")).toContain("the hub already has a branch tapster-add-hafifpix");
  hub.branches.delete("tapster-add-hafifpix");
  const repo = fake.get("octo/hafifpix")!;
  expect(repo.files!.size).toBe(0);
  await new GitHub("t", fake.fetch).json("PATCH", `/repos/octo/hafifpix/pulls/${r.added!.setup!.number}`, { state: "closed" });
});

test("one go stops when GitHub does not merge and reuses the branch of a closed pull request", async () => {
  const repo = fake.get("octo/hafifpix")!;
  const left = fake.branchHead("octo/hafifpix", "tapster-setup");
  repo.merges = [];
  const r = await addInOneGo(send, { hub: HUB, info: await inspect("octo/hafifpix"), options: OPTIONS }, () => {});
  expect(steps(r)).toEqual(["add:done", "setup:attention", "merge:open"]);
  expect(r.steps[1]!.problem!.reason).toBe("GitHub did not merge the pull request");
  expect(fake.branchHead("octo/hafifpix", "tapster-setup")).not.toBe(left);
  expect(fake.get(HUB)!.pulls.find((p) => p.head === "tapster-add-hafifpix")!.merged).toBeUndefined();
  const repeated = await addInOneGo(send, { hub: HUB, info: await inspect("octo/hafifpix"), options: OPTIONS }, () => {});
  expect(repeated.steps[0]!.problem!.reason).toBe("This project already has a hub entry or proposal");
});

test("a branch with commits no pull request holds is not overwritten", async () => {
  const repo = fake.get("octo/lockstep")!;
  pushTo(fake, home, "octo/lockstep", { ".github/workflows/release.yml": await Bun.file(join(originOf(home, "octo/ebb"), ".github/workflows/release.yml")).text() });
  repo.branches.set("tapster-setup", new Map([["mine.txt", "mine"]]));
  expect(reason(await add("octo/lockstep", (await preview("octo/lockstep")).snapshot))).toBe("octo/lockstep already has a branch tapster-setup with other commits");
  expect(repo.branches.get("tapster-setup")!.get("mine.txt")).toBe("mine");
  expect(repo.rulesets).toEqual([]);
  repo.branches.delete("tapster-setup");
});

test("one go adds the project, merges its release files and then the hub entry", async () => {
  const seen: string[][] = [];
  const done = await addInOneGo(send, { hub: HUB, info: await inspect("octo/lockstep"), options: OPTIONS }, (r) => seen.push(steps(r)));
  expect(steps(done)).toEqual(["add:done", "setup:done", "merge:done"]);
  expect(seen.map((s) => s.find((x) => x.endsWith(":wait")))).toContain("setup:wait");
  expect(fake.get("octo/lockstep")!.files!.get(".goreleaser.yaml")).toContain("draft: true");
  const hub = fake.get(HUB)!;
  expect(hub.files!.get("tapster.yml")).toContain(done.added!.entry!);
  expect(hub.branches.has("tapster-add-lockstep")).toBe(false);
  expect(await foreignWrites(new GitHub("ghs_actions", fake.fetch), HUB, "octo")).toEqual([]);
});
