import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { originOf, pushTo, sampleHome } from "../scripts/demo";
import { checkoutRoot } from "../src/fetch";
import { GitHub } from "../src/github";
import { repositories } from "../src/web/repos";
import { FakeHub } from "./helpers/fakehub";

const APP = "targets:\n  MyApp:\n    type: application\n    platform: macOS\n    info:\n      properties:\n        SUFeedURL: https://github.com/octo/notes/releases/latest/download/appcast.xml\n        CFBundleIdentifier: com.octo.MyApp\n";
const PLIST = "<plist><dict><key>CFBundleIdentifier</key><string>com.octo.MyApp</string><key>SUFeedURL</key><string>https://github.com/octo/website/releases/latest/download/appcast.xml</string></dict></plist>";
let fake: FakeHub;
let home: string;
let asked: string[][];
const homes: string[] = [];
let broken = "";
let partial: { path?: (string | number)[] } | null = null;

beforeEach(async () => {
  fake = new FakeHub("octo");
  home = await sampleHome(fake);
  homes.push(home);
  asked = [];
  broken = "";
  partial = null;
});
afterAll(() => homes.forEach((h) => rmSync(h, { recursive: true, force: true })));

const gh = () => new GitHub("t", async (url, init) => {
  if (url.endsWith("/graphql")) {
    const { ids } = (JSON.parse(String(init?.body)) as { variables: { ids?: string[] } }).variables;
    if (ids) asked.push(ids);
    if (ids && broken === "roots") return Response.json({ errors: [{ message: "timeout" }] });
    if (ids && partial) {
      const { data } = (await (await fake.fetch(url, init)).json()) as { data: { nodes: { root: unknown }[] } };
      for (const n of data.nodes) n.root = null;
      return Response.json({ data, errors: [{ message: "limit", ...partial }] });
    }
  }
  return fake.fetch(url, init);
}, async () => {}, "user");
const source = () => ({ home, origin: (repo: string) => (broken === repo ? join(home, "missing") : originOf(home, repo)) });
const all = () => repositories(gh(), "octo", new Set(), source());
const list = async (inHub: string[] = []) => (await repositories(gh(), "octo", new Set(inHub), source())).repos;
const file = () => join(checkoutRoot(home), "projects.json");

test("only repositories pushed to since the last look are read again and deleted ones leave the saved list", async () => {
  expect((await list()).find((r) => r.repo === "octo/notes")).toEqual({ repo: "octo/notes", kind: null, why: "no build that tapster knows" });
  expect(asked.flat()).toHaveLength(6);
  asked = [];
  await list();
  expect(asked).toEqual([]);
  pushTo(fake, home, "octo/notes", { "go.mod": "module x\n", ".goreleaser.yml": "version: 2\n" });
  fake.repos.delete("octo/website");
  const next = await list();
  expect(asked).toEqual([["octo/notes"]]);
  expect(next.find((r) => r.repo === "octo/notes")?.kind).toBe("go");
  expect(Object.keys(JSON.parse(readFileSync(file(), "utf8")).repos)).not.toContain("octo/website");
});

test("a Mac app is recognized from a few files, whose copy does not stay", async () => {
  pushTo(fake, home, "octo/notes", { "project.yml": APP, "Sources/huge.bin": "x" });
  pushTo(fake, home, "octo/website", { "App.xcodeproj/project.pbxproj": "" });
  const repos = await list();
  expect(repos.find((r) => r.repo === "octo/notes")).toMatchObject({ kind: "app", why: null, apps: [{ name: "MyApp", feed: "appcast.xml" }] });
  expect(repos.find((r) => r.repo === "octo/website")).toMatchObject({ kind: null, why: "an Xcode project without a Sparkle feed" });
  expect(readdirSync(checkoutRoot(home))).toEqual(["projects.json"]);
  expect(statSync(file()).mode & 0o777).toBe(0o600);
});

test("apps deeper in a repository are looked for once the hub lists it", async () => {
  pushTo(fake, home, "octo/aims", { "macos/App/project.yml": APP });
  expect((await list()).find((r) => r.repo === "octo/aims")?.apps).toBeUndefined();
  expect((await list(["octo/aims"])).find((r) => r.repo === "octo/aims")).toMatchObject({ kind: "go", apps: [{ name: "MyApp", at: "macos/App" }] });
  pushTo(fake, home, "octo/website", { "macos/MyApp.xcodeproj/project.pbxproj": "", "macos/MyApp/Info.plist": PLIST });
  expect((await list(["octo/website"])).find((r) => r.repo === "octo/website")?.apps).toMatchObject([{ name: "MyApp", at: "macos" }]);
  broken = "octo/aims";
  expect((await list(["octo/aims"])).find((r) => r.repo === "octo/aims")?.apps).toHaveLength(1);
});

test("a repository GitHub does not show is tried again, not remembered", async () => {
  pushTo(fake, home, "octo/notes", { "project.yml": APP });
  broken = "octo/notes";
  expect((await list()).find((r) => r.repo === "octo/notes")).toEqual({ repo: "octo/notes", kind: null, why: "tapster could not fetch it; refresh to try again" });
  broken = "roots";
  pushTo(fake, home, "octo/ebb", { x: "y" });
  expect(await all()).toMatchObject({ unread: 2, repos: expect.arrayContaining([{ repo: "octo/notes", kind: null, why: "GitHub did not show its files; refresh to try again" }]) });
  broken = "";
  const repos = await list();
  expect(["octo/notes", "octo/ebb"].map((n) => repos.find((r) => r.repo === n)?.kind)).toEqual(["app", "go"]);
});

test("an answer with missing files is not remembered as a repository without a build", async () => {
  for (const [cut, unread] of [[{ path: ["nodes", 0, "root"] }, 1], [{}, 6]] as const) {
    rmSync(file(), { force: true });
    asked = [];
    partial = { ...cut } as typeof partial;
    const first = await all();
    expect(first.unread).toBe(unread);
    const hidden = asked.flat().slice(0, unread);
    partial = null;
    asked = [];
    expect((await all()).unread).toBe(0);
    expect(asked.flat()).toEqual(hidden);
  }
});

test("a repository keeps its last known kind while a new push cannot be read", async () => {
  await list();
  pushTo(fake, home, "octo/aims", { x: "y" });
  broken = "roots";
  for (let i = 0; i < 2; i++) {
    const { repos, unread } = await all();
    expect(unread).toBe(1);
    expect(repos.find((r) => r.repo === "octo/aims")?.kind).toBe("go");
  }
  broken = "";
  expect((await all()).unread).toBe(0);
});

test("the list is shown even if it cannot be saved", async () => {
  mkdirSync(file(), { recursive: true });
  expect(await list()).toHaveLength(6);
  expect(readdirSync(checkoutRoot(home))).toEqual(["projects.json"]);
});

test("a damaged saved list or one of another account is read anew", async () => {
  await list();
  for (const text of ["{", readFileSync(file(), "utf8").replace('"login":"octo"', '"login":"other"')]) {
    writeFileSync(file(), text);
    asked = [];
    await list();
    expect(asked.flat()).toHaveLength(6);
  }
});
