import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHub } from "../src/github";
import { logoCandidates, logoUri, logos } from "../src/web/logos";

const home = mkdtempSync(join(tmpdir(), "logos-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const best = (paths: string[], project = "lantern") => logoCandidates(paths.map((path, i) => ({ path, sha: String(i), size: 5000 })), project)[0]?.path ?? null;

const png = (w: number, h: number) => {
  const data = Buffer.alloc(200);
  data.writeUInt32BE(0x89504e47, 0);
  data.writeUInt32BE(w, 16);
  data.writeUInt32BE(h, 20);
  return data;
};

test("the project's own square logo wins over its variants, screenshots and other people's icons", () => {
  expect(best(["docs/screenshot.png", "assets/logo-dark.png", "assets/logo.png", "node_modules/x/icon.png"])).toBe("assets/logo.png");
  expect(best(["site/public/favicon.svg", "App/Assets.xcassets/AppIcon.appiconset/icon_256x256.png"])).toBe("App/Assets.xcassets/AppIcon.appiconset/icon_256x256.png");
  expect(best(["App/AppIcon.appiconset/icon_16.png", "App/AppIcon.appiconset/icon_256.png"])).toBe("App/AppIcon.appiconset/icon_256.png");
  expect(best(["art/lantern.svg", "art/tern.svg"])).toBe("art/lantern.svg");
  expect(best(["examples/app/icon.png", "tests/fixtures/logo.png", "AppIcon.icon/Assets/icon.png"])).toBeNull();
  expect(best(["README.md", "docs/setup.png"])).toBeNull();
  expect(logoCandidates([{ path: "icon.png", sha: "a", size: 2 << 20 }], "lantern")).toEqual([]);
});

test("only a square image whose bytes match its name is shown", () => {
  expect(logoUri("icon.png", png(256, 256))).toStartWith("data:image/png;base64,");
  expect(logoUri("icon.png", png(600, 200))).toBeNull();
  expect(logoUri("icon.png", png(16, 16))).toBeNull();
  expect(logoUri("icon.png", Buffer.from("<html>".repeat(20)))).toBeNull();
  expect(logoUri("icon.svg", Buffer.from('<svg xmlns="x" viewBox="0 0 24 24"/>'))).toStartWith("data:image/svg+xml;base64,");
  expect(logoUri("icon.svg", Buffer.from('<svg width="40" height="40"/>'))).not.toBeNull();
  expect(logoUri("icon.svg", Buffer.from('<svg viewBox="0 0 120 24"/>'))).toBeNull();
  expect(logoUri("icon.svg", Buffer.from("not an image"))).toBeNull();
});

test("a logo is read once a day and stays when GitHub does not answer", async () => {
  const calls: string[] = [];
  let up = true;
  const gh = new GitHub("t", (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (!up) return new Response("{}", { status: 404 });
    if (path.includes("/git/trees/")) return Response.json({ tree: path.includes("Lantern") ? [{ path: "logo.png", type: "blob", sha: "s1", size: 200 }] : [] });
    return Response.json({ content: png(128, 128).toString("base64") });
  }) as typeof fetch, async () => {}, "user");
  const repos = ["Octo/Lantern", "octo/plain"];
  const first = await logos(gh, repos, home);
  expect(first["octo/lantern"]).toStartWith("data:image/png");
  expect(first["octo/plain"]).toBeNull();
  const after = calls.length;
  expect(await logos(gh, repos, home)).toEqual(first);
  expect(calls).toHaveLength(after);
  up = false;
  const later = Date.now;
  Date.now = () => later() + 2 * 86_400_000;
  try {
    expect(await logos(gh, repos, home)).toEqual(first);
    expect(calls.length).toBeGreaterThan(after);
  } finally {
    Date.now = later;
  }
});
