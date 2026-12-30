import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { fetchMode } from "../src/action/fetch";
import { sha256 } from "../src/checksums";
import { parseConfig } from "../src/config";
import { resetMaskForTests } from "../src/mask";
import { resetReportForTests } from "../src/report";
import { loadManifest } from "../src/workdir";

const NAMES = ["linux_amd64", "linux_arm64", "a", "b", "c", "d"].map((x) => `aims_1.0.0_${x}.tar.gz`);
const config = parseConfig(
  `version: 1
tap: o/tap
packages:
  - name: aims
    repo: o/aims
    binaries: [aims]
    attestation: off
    assets:
      linux-amd64: "aims_{version}_linux_amd64.tar.gz"
      linux-arm64: "aims_{version}_linux_arm64.tar.gz"
`,
  "o",
);
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEYS = ["RUNNER_TEMP", "INPUT_WORK", "TAPSTER_APP_ID", "TAPSTER_APP_PRIVATE_KEY"];
const real = globalThis.fetch;
let env: (string | undefined)[] = [];
let temp = "";
let revoked = 0;

beforeEach(() => {
  env = KEYS.map((k) => process.env[k]);
  temp = mkdtempSync(join(tmpdir(), "fetch-run-"));
  revoked = 0;
  process.env.RUNNER_TEMP = temp;
  process.env.INPUT_WORK = JSON.stringify([{ package: "aims", tag: "v1.0.0", releaseId: 1, resume: false }]);
  process.env.TAPSTER_APP_ID = "1";
  process.env.TAPSTER_APP_PRIVATE_KEY = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
});
afterEach(() => {
  globalThis.fetch = real;
  KEYS.forEach((k, i) => { if (env[i] === undefined) delete process.env[k]; else process.env[k] = env[i]; });
  rmSync(temp, { recursive: true, force: true });
  resetMaskForTests();
  resetReportForTests();
});

async function run(broken: string | null): Promise<void> {
  const files = new Map(NAMES.map((n) => [n, gzipSync(Buffer.alloc(1024))]));
  const sums = [...files].map(([n, data]) => `${sha256(data)}  ${n}`).join("\n") + "\n";
  const all = [...files.keys(), "checksums.txt"];
  const by = { login: "github-actions[bot]", type: "Bot" };
  const assets = all.map((name, id) => ({ id, name, size: 1, state: "uploaded", digest: null, browser_download_url: "", uploader: by }));
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const asset = url.match(/\/releases\/assets\/(\d+)$/);
    if (asset) {
      const name = all[Number(asset[1])]!;
      return new Response(name === "checksums.txt" ? sums : name === broken ? "other bytes" : new Uint8Array(files.get(name)!));
    }
    if (url.endsWith("/repos/o/aims/installation")) return Response.json({ id: 7 });
    if (url.endsWith("/access_tokens")) return Response.json({ token: "ghs_fetchruntoken" });
    if (url.endsWith("/installation/token") && init?.method === "DELETE") { revoked++; return new Response(null, { status: 204 }); }
    if (url.endsWith("/repos/o/aims/releases/1")) return Response.json({ id: 1, tag_name: "v1.0.0", draft: true, prerelease: false, created_at: "2026-01-01T00:00:00Z", published_at: null, upload_url: "", author: by, assets });
    if (url.endsWith("/repos/o/aims")) return Response.json({ private: false, default_branch: "main" });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  await fetchMode({ hub: "o/homebrew-tap", owner: "o", config, invalid: [], workspace: temp });
}

test("a release whose files all match its checksums goes on to signing", async () => {
  await run(null);
  expect((await loadManifest()).items).toMatchObject([{ package: "aims", status: "fetched" }]);
  expect(revoked).toBe(1);
});

test.each([NAMES[0]!, NAMES[3]!, NAMES[5]!])("a release where only %s does not match is left out", async (name) => {
  await run(name);
  expect((await loadManifest()).items).toEqual([]);
  expect(revoked).toBe(1);
});
