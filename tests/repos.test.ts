import { afterAll, beforeEach, expect, test } from "bun:test";
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { originOf, pushTo, sampleHome } from "../scripts/demo";
import { checkoutRoot } from "../src/fetch";
import { GitHub } from "../src/github";
import { repositories } from "../src/web/repos";
import { FakeHub } from "./helpers/fakehub";

const APP = "targets:\n  MyApp:\n    type: application\n    platform: macOS\n    info:\n      properties:\n        SUFeedURL: https://github.com/octo/notes/releases/latest/download/appcast.xml\n        CFBundleIdentifier: com.octo.MyApp\n";
let fake: FakeHub;
let home: string;
let asked: string[][];
const homes: string[] = [];
let broken = "";

beforeEach(async () => {
  fake = new FakeHub("octo");
  home = await sampleHome(fake);
  homes.push(home);
  asked = [];
  broken = "";
});
afterAll(() => homes.forEach((h) => rmSync(h, { recursive: true, force: true })));

const gh = () => new GitHub("t", async (url, init) => {
  if (url.endsWith("/graphql")) {
    const { ids } = (JSON.parse(String(init?.body)) as { variables: { ids?: string[] } }).variables;
    if (ids) asked.push(ids);
    if (ids && broken === "roots") return Response.json({ errors: [{ message: "timeout" }] });
  }
  return fake.fetch(url, init);
}, async () => {}, "user");
const source = () => ({ home, origin: (repo: string) => (broken === repo ? join(home, "missing") : originOf(home, repo)) });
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
  broken = "octo/aims";
  expect((await list(["octo/aims"])).find((r) => r.repo === "octo/aims")?.apps).toHaveLength(1);
});

test("a repository GitHub does not show is tried again, not remembered", async () => {
  pushTo(fake, home, "octo/notes", { "project.yml": APP });
  broken = "octo/notes";
  expect((await list()).find((r) => r.repo === "octo/notes")).toEqual({ repo: "octo/notes", kind: null, why: "tapster could not fetch it; refresh to try again" });
  broken = "roots";
  pushTo(fake, home, "octo/ebb", { x: "y" });
  expect((await list()).find((r) => r.repo === "octo/ebb")?.why).toContain("refresh to try again");
  broken = "";
  const repos = await list();
  expect(["octo/notes", "octo/ebb"].map((n) => repos.find((r) => r.repo === n)?.kind)).toEqual(["app", "go"]);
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
