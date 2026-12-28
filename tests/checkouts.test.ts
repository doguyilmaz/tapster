import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { GitHub } from "../src/github";
import { checkoutRoot } from "../src/fetch";
import { Checkouts } from "../src/web/checkouts";
import { originOf, pushTo, sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";

const fake = new FakeHub("octo");
const gh = new GitHub("token-in-tests", fake.fetch, async () => {}, "user");
let home = "";
beforeAll(async () => {
  home = await sampleHome(fake);
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const open = (idle?: number) => new Checkouts({ home, origin: (repo) => originOf(home, repo) }, idle);
const copies = () => (existsSync(checkoutRoot(home)) ? readdirSync(checkoutRoot(home)) : []);
const gone = async () => {
  for (let i = 0; i < 100 && copies().length; i++) await Bun.sleep(10);
  return copies();
};

test("a copy is private, holds GitHub's commit without the sign-in and goes away once nobody reads it", async () => {
  const dir = await open(20).use(gh, "octo/ebb", async (c) => {
    expect(c.head).toBe(fake.get("octo/ebb")!.head);
    expect(c.dir.startsWith(join(home, ".tapster", "cache"))).toBe(true);
    expect(statSync(checkoutRoot(home)).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(c.dir, "go.mod"), "utf8")).toContain("octo/ebb");
    expect(readFileSync(join(c.dir, ".git", "config"), "utf8")).not.toMatch(/token|basic|extraheader/i);
    expect(existsSync(join(c.dir, ".git", "hooks"))).toBe(false);
    return c.dir;
  });
  expect(await gone()).toEqual([]);
  expect(existsSync(dir)).toBe(false);
});

test("readers of the same commit share a copy, and a new commit or another project replaces an idle one", async () => {
  const c = open();
  const dirs = await Promise.all([1, 2, 3].map(() => c.use(gh, "octo/ebb", async ({ dir }) => dir)));
  expect(new Set(dirs).size).toBe(1);
  pushTo(fake, home, "octo/ebb", { "new.txt": "new\n" });
  const next = await c.use(gh, "octo/ebb", async ({ dir }) => [dir, existsSync(join(dir, "new.txt"))]);
  expect(next).toEqual([expect.not.stringContaining(dirs[0]!), true]);
  expect(copies()).toHaveLength(1);
  await c.use(gh, "octo/hafifpix", async () => {});
  expect(copies()).toHaveLength(1);
});

test("a copy in use stays until its reader is done", async () => {
  const c = open();
  await c.use(gh, "octo/ebb", async ({ dir }) => {
    pushTo(fake, home, "octo/ebb", { "later.txt": "later\n" });
    await c.use(gh, "octo/ebb", async (newer) => expect(newer.dir).not.toBe(dir));
    expect(existsSync(join(dir, "go.mod"))).toBe(true);
    await c.use(gh, "octo/hafifpix", async () => {});
    expect(existsSync(join(dir, "go.mod"))).toBe(true);
  });
  expect(copies()).toHaveLength(2);
});

test("a failed fetch leaves nothing behind and the next one starts over", async () => {
  rmSync(checkoutRoot(home), { recursive: true, force: true });
  let broken = true;
  const c = new Checkouts({ home, origin: (repo) => (broken ? join(home, "missing") : originOf(home, repo)) });
  await expect(c.use(gh, "octo/ebb", async () => {})).rejects.toMatchObject({ reason: "tapster could not fetch octo/ebb from GitHub" });
  expect(copies()).toEqual([]);
  broken = false;
  expect(await c.use(gh, "octo/ebb", async () => "read")).toBe("read");
});

test("a start removes what a killed process left and keeps the copies of a running one", async () => {
  rmSync(checkoutRoot(home), { recursive: true, force: true });
  const dead = Bun.spawn(["/usr/bin/true"]);
  await dead.exited;
  const make = (name: string) => mkdirSync(join(checkoutRoot(home), name, "deep"), { recursive: true });
  make(`${dead.pid}-left`);
  make(`${process.pid}-now`);
  make(`${process.pid}-old`);
  make("notes");
  utimesSync(join(checkoutRoot(home), `${process.pid}-old`), new Date(0), new Date(0));
  open();
  expect(copies().sort()).toEqual([`${process.pid}-now`, "notes"]);
});

test("a process that ends takes its copies with it", async () => {
  rmSync(checkoutRoot(home), { recursive: true, force: true });
  const script = `
    import { Checkouts } from ${JSON.stringify(join(import.meta.dir, "../src/web/checkouts.ts"))};
    const gh = { getRepo: async () => ({ default_branch: "main" }), json: async () => ({ object: { sha: ${JSON.stringify(fake.get("octo/ebb")!.head)} } }), gitHeader: () => "" };
    await new Checkouts({ home: ${JSON.stringify(home)}, origin: () => ${JSON.stringify(originOf(home, "octo/ebb"))} }).use(gh, "octo/ebb", async ({ dir }) => console.log(dir));
    if (process.argv.includes("wait")) await Bun.sleep(60_000);`;
  for (const signal of [null, "SIGTERM"] as const) {
    const child = Bun.spawn([process.execPath, "-e", script, ...(signal ? ["wait"] : [])], { stdout: "pipe" });
    const { value } = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toContain(checkoutRoot(home));
    if (signal) child.kill(signal);
    await child.exited;
    expect(copies()).toEqual([]);
  }
});

test("GoReleaser's Homebrew section is still found in the history after an earlier run removed it", async () => {
  await open().use(gh, "octo/aims", async ({ dir }) => {
    const { homebrewFromHistory } = await import("../src/cli/add");
    expect(readFileSync(join(dir, ".goreleaser.yaml"), "utf8")).not.toContain("brews:");
    expect(await homebrewFromHistory(dir)).toContain("license: MIT");
  });
});
