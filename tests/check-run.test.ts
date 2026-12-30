import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/action/check";
import { sha256 } from "../src/checksums";
import { parseConfig } from "../src/config";
import { resetMaskForTests } from "../src/mask";
import { findings, resetReportForTests, rowsForTests } from "../src/report";

const pkg = (name: string, repo = name) => `  - name: ${name}
    repo: o/${repo}
    binaries: [${name}]
    protection: off
    attestation: off
    assets: { linux-amd64: "${name}_{version}_linux_amd64.tar.gz" }
`;
const names = ["slow", "tool", "twin", "broken", "fast"];
const config = parseConfig(`version: 1\ntap: o/hub\npackages:\n${pkg("slow")}${pkg("tool", "pair")}${pkg("twin", "pair")}${pkg("broken")}${pkg("fast")}`, "o");
const ci = { login: "github-actions[bot]", type: "Bot" };
const realFetch = globalThis.fetch;
const env = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tapster-check-"));
  writeFileSync(join(dir, "output"), "");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  Object.assign(process.env, {
    TAPSTER_APP_ID: "1",
    TAPSTER_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    GITHUB_TOKEN: "hub-token",
    GITHUB_OUTPUT: join(dir, "output"),
  });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...env };
  resetReportForTests();
  resetMaskForTests();
});

test("the check reads repositories side by side, one repository's packages in turn, and lists the work in the order of tapster.yml", async () => {
  const files = names.map((n) => `${n}_1.0.0_linux_amd64.tar.gz`);
  const of = (repo: string) => (repo === "pair" ? [files[1]!, files[2]!] : files.filter((f) => f.startsWith(`${repo}_`)));
  const sums = (repo: string) => of(repo).map((f) => `${sha256(Buffer.from(f))}  ${f}\n`).join("");
  const live = new Map<string, number>();
  let peak = 0;
  const release = (repo: string) => ({
    id: names.indexOf(repo) + 10, tag_name: "v1.0.0", draft: true, prerelease: false, created_at: "2026-01-01T00:00:00Z", published_at: null, upload_url: "", body: "", author: ci,
    assets: [...of(repo).map((name, i) => ({ id: i + 1, name, size: 1, state: "uploaded", digest: `sha256:${sha256(Buffer.from(name))}`, browser_download_url: "", uploader: ci })), { id: 99, name: "checksums.txt", size: 1, state: "uploaded", digest: null, browser_download_url: "", uploader: ci }],
  });
  const answer = async (method: string, path: string): Promise<unknown> => {
    if (path.startsWith("/repos/o/hub/activity")) return [{ after: "a" }];
    if (path === "/repos/o/hub/git/ref/heads/main") return { object: { sha: "a" } };
    if (path.startsWith("/repos/o/hub/compare/")) return { status: "identical" };
    if (path.startsWith("/repos/o/hub/git/matching-refs/")) return [];
    if (path === "/users/o/installation" || path.endsWith("/installation")) return { id: 1 };
    if (path === "/app/installations/1/access_tokens") return { token: "installation-token" };
    if (path.startsWith("/installation/repositories")) return { repositories: ["slow", "pair", "broken", "fast"].map((r) => ({ full_name: `o/${r}` })) };
    if (path === "/installation/token") return {};
    const [, repo, rest] = /^\/repos\/o\/([a-z]+)(.*)$/.exec(path)!;
    if (rest === "") return { default_branch: "main", private: true };
    if (rest!.startsWith("/releases?")) {
      if (repo === "broken") return null;
      live.set(repo!, (live.get(repo!) ?? 0) + 1);
      expect(live.get(repo!)).toBe(1);
      peak = Math.max(peak, [...live.values()].reduce((a, b) => a + b));
      await Bun.sleep(repo === "slow" ? 30 : 5);
      live.set(repo!, 0);
      return [release(repo!)];
    }
    if (rest === "/releases/assets/99") return sums(repo!);
    if (rest!.startsWith("/git/ref/tags/")) return {};
    throw new Error(`${method} ${path}`);
  };
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const body = await answer(init.method!, url.replace("https://api.github.com", ""));
    if (body === null) return new Response("", { status: 403 });
    return new Response(typeof body === "string" ? body : JSON.stringify(body));
  }) as typeof fetch;
  await check({ hub: "o/hub", owner: "o", config, invalid: [], workspace: dir }, "hub-token");
  const out = readFileSync(join(dir, "output"), "utf8");
  const work = JSON.parse(/^work<<(\S+)\n(.*)\n\1$/m.exec(out)![2]!) as { package: string }[];
  expect(work.map((w) => w.package)).toEqual(["slow", "tool", "twin", "fast"]);
  expect(peak).toBeGreaterThan(1);
  expect(findings().map((f) => f.item)).toEqual(["broken"]);
  expect(rowsForTests().filter((r) => r.result === "failed").map((r) => r.item)).toEqual(["broken"]);
});
