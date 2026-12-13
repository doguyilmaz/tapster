import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { useGhWrite } from "../src/cli/gh";
import { sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";
import { type Call, webApp } from "./helpers/web";

const HUB = "octo/homebrew-tap";
const YML = "version: 1\ntap: octo/tap\npackages:\n  - { name: ebb, repo: octo/ebb, binaries: [ebb], assets: { linux-amd64: ebb.tgz } }\n";
const fake = new FakeHub("octo");
const real = fake.fetch;
let home = "";
let call: Call;

beforeAll(async () => {
  const env = { policies: ["main"], custom: true, vars: new Map([["TAPSTER_APP_SLUG", "tapster-octo-tap"]]), secrets: new Set<string>() };
  fake.repo("homebrew-tap", { env, files: new Map([["tapster.yml", YML]]) });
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

const hub = () => fake.get(HUB)!;
const reason = (r: { data: Record<string, unknown> }) => (r.data.error as { reason: string } | undefined)?.reason;
const push = async (path: string, text: string, actor: string) => {
  fake.actor = actor;
  await real(`https://api.github.com/repos/${HUB}/contents/${path}`, { method: "PUT", body: JSON.stringify({ message: `Write ${path}`, content: Buffer.from(text).toString("base64"), branch: "main" }) });
  fake.actor = "octo";
};
const between = (act: () => Promise<void>) => {
  let fired = false;
  fake.fetch = async (input, init = {}) => {
    if (!fired && (init.method ?? "GET").toUpperCase() === "POST" && new URL(String(input)).pathname === `/repos/${HUB}/git/trees`) {
      fired = true;
      await act();
    }
    return real(input, init);
  };
};
const since = (from: number, what: string) => fake.calls.slice(from).filter((c) => c === what).length;
const linux = () => call("POST", "/api/hub/linux/config", { hub: HUB, maintainer: "Octo Cat <octo@example.com>", tools: [{ name: "ebb", was: false, on: true }] });

test("a push by someone else between the check and the write is refused, not built on", async () => {
  const before = hub().files!.get("tapster.yml");
  between(() => push("README.md", "mine now\n", "mallory"));
  const at = fake.calls.length;
  const raced = await linux();
  fake.fetch = real;
  expect(raced.status).toBe(400);
  expect(reason(raced)).toStartWith("main changed in ways only you may change it: README.md changed after your last push");
  expect(since(at, `PATCH /repos/${HUB}/git/refs/heads/main`)).toBe(1);
  expect(since(at, `GET /repos/${HUB}/activity`)).toBe(2);
  expect(hub().files!.get("tapster.yml")).toBe(before);
  expect(hub().files!.get("README.md")).toBe("mine now\n");
  expect(reason(await linux())).toStartWith("main changed in ways only you may change it");
  hub().files!.delete("README.md");
  await push("README.md", "reviewed\n", "octo");
});

test("the owner's own push in between gets a fresh check, then the change is planned again on the new main", async () => {
  between(() => push("NOTES.md", "mine\n", "octo"));
  const at = fake.calls.length;
  const done = await linux();
  fake.fetch = real;
  expect(done.data).toEqual({ result: "committed" });
  expect(since(at, `GET /repos/${HUB}/activity`)).toBe(2);
  expect(since(at, `PATCH /repos/${HUB}/git/refs/heads/main`)).toBe(2);
  expect(hub().files!.get("NOTES.md")).toBe("mine\n");
  expect(hub().files!.get("tapster.yml")).toContain('linux: { maintainer: "Octo Cat <octo@example.com>" }');
  expect(hub().history!.activity[0]).toMatchObject({ actor: "octo", after: hub().head });
});

test("the hub files write refuses the same race", async () => {
  between(() => push(".github/workflows/evil.yml", "jobs: {}\n", "mallory"));
  const raced = await call("POST", "/api/hub/files", { hub: HUB, every: null, remove: [], readme: false, approval: (await call("POST", "/api/hub/files/preview", { hub: HUB, every: null, remove: [], readme: false })).data.approval });
  fake.fetch = real;
  expect(reason(raced)).toStartWith("main changed in ways only you may change it: .github/workflows/evil.yml changed after your last push");
  expect(hub().files!.has(".github/workflows/tapster.yml")).toBe(false);
});

test("an entry update's merge is built on the checked main: a push in between stops it and the hub's check then names that push", async () => {
  hub().files!.delete(".github/workflows/evil.yml");
  await push(".keep", "reviewed\n", "octo");
  const before = ((await call("POST", "/api/projects/entry/check", { hub: HUB, name: "ebb", repo: "octo/ebb", entry: "x" })).data as { before: string }).before;
  const entry = before.replace(/ }$/, ", license: MIT }");
  const opened = (await call("POST", "/api/projects/entry/propose", { hub: HUB, name: "ebb", repo: "octo/ebb", entry, before })).data as { head: string; entry: string };
  const merge = () => call("POST", "/api/projects/entry/merge", { hub: HUB, name: "ebb", repo: "octo/ebb", entry: opened.entry, before, sha: opened.head });
  const yml = hub().files!.get("tapster.yml");
  between(() => push("README.md", "mine now\n", "mallory"));
  const at = fake.calls.length;
  const raced = await merge();
  fake.fetch = real;
  expect(reason(raced)).toMatch(/^main changed while tapster merged the entry: [0-9a-f]{7} Write README\.md$/);
  expect((raced.data.error as { fix: string }).fix).toBe("Nothing was merged. Review those commits on GitHub, then click Merge the update again.");
  expect(since(at, `PATCH /repos/${HUB}/git/refs/heads/main`)).toBe(1);
  expect(hub().files!.get("tapster.yml")).toBe(yml);
  expect(reason(await merge())).toStartWith("main changed in ways only you may change it: README.md changed after your last push");
  hub().files!.delete("README.md");
  await push("README.md", "reviewed\n", "octo");
  expect((await merge()).data).toEqual({ merged: true, deleted: true });
  expect(hub().files!.get("tapster.yml")).toContain("license: MIT }");
  expect(hub().history!.activity[0]).toMatchObject({ actor: "octo", after: hub().head });
});

test("moving main with force: false takes any fast-forward and lets a rewind to an ancestor through, as GitHub does", async () => {
  const api = (method: string, path: string, body?: unknown) => real(`https://api.github.com/repos/${HUB}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  const commitOn = async (parent: string, content: string) => {
    const base = (await (await api("GET", `/git/commits/${parent}`)).json()) as { tree: { sha: string } };
    const tree = (await (await api("POST", "/git/trees", { base_tree: base.tree.sha, tree: [{ path: "ff.txt", content }] })).json()) as { sha: string };
    return ((await (await api("POST", "/git/commits", { message: content, tree: tree.sha, parents: [parent] })).json()) as { sha: string }).sha;
  };
  const start = hub().head;
  const a = await commitOn(start, "a");
  const b = await commitOn(a, "b");
  expect((await api("PATCH", "/git/refs/heads/main", { sha: b, force: false })).status).toBe(200);
  expect(hub().head).toBe(b);
  const side = await commitOn(start, "side");
  expect((await api("PATCH", "/git/refs/heads/main", { sha: side, force: false })).status).toBe(422);
  hub().head = start;
  expect((await api("PATCH", "/git/refs/heads/main", { sha: b, force: false })).status).toBe(200);
});

test("a new owner commit invalidates an approved workflow plan", async () => {
  const q = { hub: HUB, every: null, remove: [], readme: false };
  const { approval } = (await call("POST", "/api/hub/files/preview", q)).data;
  await push("NOTES.md", "new owner edit\n", "octo");
  const result = await call("POST", "/api/hub/files", { ...q, approval });
  expect(reason(result)).toBe("The hub changed after your review");
});

test("management previews are read-only, reuse a matching PR and reject a stale merge", async () => {
  await push("tapster.yml", YML, "octo");
  const q = { hub: HUB, repo: "octo/ebb", name: "ebb", action: "pause" };
  const request = (stage: string, approval?: unknown, head?: unknown) => call("POST", "/api/projects/manage", { ...q, stage, approval, head });
  const before = fake.calls.length;
  const preview = await request("preview");
  expect(preview.data.affected).toEqual(["ebb"]);
  expect(fake.calls.slice(before).every((c) => c.startsWith("GET "))).toBe(true);
  expect((await request("propose", "invalid")).status).toBe(400);
  const { approval } = preview.data;
  const opened = await request("propose", approval);
  const pull = opened.data.pull as { head: string; url: string };
  expect(pull?.head).toBeTruthy();
  expect((await request("propose", approval)).data.pull).toMatchObject(pull);
  expect(hub().files!.get("tapster.yml")).toBe(YML);
  expect((await request("merge", approval, "0".repeat(40))).status).toBe(400);
  await push("tapster.yml", YML + "# owner edit\n", "octo");
  expect((await request("merge", approval, pull.head)).status).toBe(400);
  await push("tapster.yml", YML, "octo");
  expect((await request("merge", approval, pull.head)).data).toMatchObject({ merged: true });
  expect(hub().files!.get("tapster.yml")).toContain("paused: true");
  expect(hub().branches.has("tapster-pause-ebb")).toBe(false);
});

test("a retry after the proposal commit opens its PR without rewriting the branch", async () => {
  await push("tapster.yml", YML, "octo");
  const q = { hub: HUB, repo: "octo/ebb", name: "ebb", action: "disconnect" };
  const preview = (await call("POST", "/api/projects/manage", { ...q, stage: "preview" })).data;
  const propose = () => call("POST", "/api/projects/manage", { ...q, stage: "propose", approval: preview.approval });
  const branch = "tapster-disconnect-ebb";
  const main = hub().head;
  const at = fake.calls.length;
  let failed = false;
  fake.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (!failed && init?.method === "POST" && path === `/repos/${HUB}/pulls`) {
      failed = true;
      return Response.json({ message: "temporarily unavailable" }, { status: 403 });
    }
    if (path === `/repos/${HUB}/compare/${main}...${fake.branchHead(HUB, branch)}`) {
      return Response.json({ total_commits: 1, merge_base_commit: { sha: main }, files: [{ filename: "tapster.yml", status: "modified" }] });
    }
    return real(input, init);
  };
  try {
    expect((await propose()).status).not.toBe(200);
    expect(failed).toBe(true);
    expect(hub().branches.get(branch)?.get("tapster.yml")).toBe(preview.after as string);
    const second = await propose();
    expect(second.data.pull).toMatchObject({ head: fake.branchHead(HUB, branch) });
    expect(since(at, `PUT /repos/${HUB}/contents/tapster.yml`)).toBe(1);
    expect(hub().files!.get("tapster.yml")).toBe(YML);
  } finally { fake.fetch = real; }
});
