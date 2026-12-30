import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHub } from "../src/github";
import { adaptGoreleaser, adaptReleaseWorkflow } from "../src/cli/add";
import { useGhWrite } from "../src/cli/gh";
import { rulesetBodies } from "../src/rulesets";
import pins from "../templates/pins.json";
import { newSparkleKey } from "../src/cli/keystore";
import { AUTO_FILE, autoWorkflow } from "../src/cli/auto";
import { run } from "../src/run";
import type { Deps } from "../src/web/server";
import { setup } from "../src/web/start";
import { findGpg } from "../src/cli/linuxkey";
import { FakeCloudflare, both } from "../tests/helpers/fakecloudflare";
import { FakeHub } from "../tests/helpers/fakehub";
import { memoryStore } from "../tests/helpers/memstore";
import { webApp } from "../tests/helpers/web";

const EBB = {
  "go.mod": "module github.com/octo/ebb\n\ngo 1.25\n",
  "main.go": "package main\n\nfunc main() {}\n",
  ".goreleaser.yaml": "version: 2\nbuilds:\n  - binary: ebb\n    goos: [darwin, linux]\n    goarch: [amd64, arm64]\nbrews:\n  - repository: { owner: octo, name: homebrew-tap }\n",
  ".github/workflows/release.yml": "name: release\non:\n  push:\n    tags: [\"v*\"]\njobs:\n  release:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/checkout@v4\n      - uses: goreleaser/goreleaser-action@v6\n        with: { args: release --clean }\n        env:\n          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n          HOMEBREW_TAP_GITHUB_TOKEN: ${{ secrets.HOMEBREW_TAP_GITHUB_TOKEN }}\n",
  ".github/dependabot.yml": "version: 2\nupdates: []\n",
};

const AIMS_GORELEASER = `version: 2
builds:
  - binary: aims
    goos: [darwin, linux]
    goarch: [amd64, arm64]
brews:
  - repository: { owner: octo, name: homebrew-tap }
    description: "Run several AI coding accounts side by side"
    homepage: "https://aims.example.com"
    license: MIT
    completions: { zsh: completions/aims.zsh }
`;

export const AIMS_ENTRY = `  - name: aims
    repo: octo/aims
    binaries: [aims]
    assets:
      darwin-arm64: "aims_{version}_darwin_arm64.tar.gz"
      linux-amd64: "aims_{version}_linux_amd64.tar.gz"
    description: "Run several AI coding accounts side by side"
    homepage: "https://aims.example.com"
    license: MIT
    completions:
      zsh: completions/aims.zsh
`;

export function listAims(fake: FakeHub): void {
  const hub = fake.get(`${fake.login}/homebrew-tap`)!;
  const now = hub.files!.get("tapster.yml") ?? `version: 1\ntap: ${fake.login}/tap\npackages: []\n`;
  hub.files!.set("tapster.yml", `${now.replace(/packages: \[\]\n?$/, "packages:\n").trimEnd()}\n${AIMS_ENTRY}`);
}

// The repository as GitHub has it, apart from the clones under Developer.
export const originOf = (home: string, repo: string) => join(home, "origin", repo.split("/")[1]!);

const COMMIT = ["-c", "user.name=Demo", "-c", "user.email=demo@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m"];

// Commits files to a repository on GitHub's side, as a push of someone would.
export function pushTo(fake: FakeHub, home: string, repo: string, files: Record<string, string>, message = "Update"): string {
  const dir = originOf(home, repo);
  const git = (...args: string[]) => {
    const done = Bun.spawnSync(["/usr/bin/git", "-C", dir, ...args]);
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
    return done.stdout.toString().trim();
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
    git("add", "--", path);
  }
  git(...COMMIT, message);
  return (fake.get(repo)!.head = git("rev-parse", "HEAD"));
}

export async function sampleHome(fake: FakeHub): Promise<string> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "tapster-demo-")));
  const git = (dir: string, args: string[]) => run("git", ["-C", dir, ...args]);
  const save = async (dir: string, files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    await git(dir, ["add", "-A"]);
    await git(dir, [...COMMIT, message]);
  };
  const clone = async (name: string, files: Record<string, string>, owner = fake.login, at = name) => {
    const dir = join(home, "Developer", at);
    mkdirSync(dir, { recursive: true });
    await git(dir, ["init", "-q", "-b", "main"]);
    await git(dir, ["remote", "add", "origin", `git@github.com:${owner}/${name}.git`]);
    await save(dir, files, "Start");
    if (owner === fake.login && !fake.get(`${owner}/${name}`)) fake.repo(name, { description: `${name}, a sample project` });
    return dir;
  };
  await clone("ebb", EBB);
  const twin = await clone("ebb", EBB, fake.login, "FORK/discain");
  await git(twin, ["checkout", "-q", "-b", "experiment"]);
  const aims = await clone("aims", { "go.mod": "module github.com/octo/aims\n\ngo 1.25\n", "main.go": "package main\n\nfunc main() {}\n", ".goreleaser.yaml": AIMS_GORELEASER, ".github/workflows/release.yml": EBB[".github/workflows/release.yml"] });
  const goreleaser = adaptGoreleaser(AIMS_GORELEASER).text;
  const workflow = adaptReleaseWorkflow(EBB[".github/workflows/release.yml"], pins["actions/attest-build-provenance"].sha, pins["actions/attest-build-provenance"].tag).text;
  await save(aims, { ".goreleaser.yaml": goreleaser, ".github/workflows/release.yml": workflow }, "Release through the tapster hub");
  const released = (tag: string, id: number, day: string) => ({ id, tag_name: tag, draft: false, prerelease: false, created_at: `2026-10-${day}T10:00:00Z`, published_at: `2026-10-${day}T10:05:00Z`, assets: [], body: "", html_url: `https://github.com/${fake.login}/aims/releases/tag/${tag}` });
  Object.assign(fake.get(`${fake.login}/aims`)!, {
    description: "Run several AI coding accounts side by side",
    files: new Map([[".goreleaser.yaml", goreleaser], [".github/workflows/release.yml", workflow]]),
    tags: new Map([["v0.2.0", "1".repeat(40)], ["v0.2.1", "2".repeat(40)]]),
    releases: [released("v0.2.1", 21, "12"), released("v0.2.0", 20, "05")],
    rulesets: rulesetBodies(false).map((r, i) => ({ ...r, id: 900 + i })),
    actionSecrets: ["HOMEBREW_TAP_GITHUB_TOKEN", "MACOS_SIGN_P12", "MACOS_SIGN_PASSWORD"],
    commit: { message: "Release through the tapster hub", date: "2026-10-19T16:20:00Z" },
  });
  await clone("hafifpix", { "package.json": JSON.stringify({ name: "hafifpix", bin: { hafifpix: "./src/cli.ts" } }, null, 2), "bun.lock": "{}\n", "src/cli.ts": "console.log('hi');\n" });
  await clone("lockstep", { "go.mod": "module github.com/octo/lockstep\n", ".goreleaser.yaml": "version: 2\n" });
  await clone("notes", { "README.md": "# notes\n" });
  await clone("website", { "package.json": "{}\n", "package-lock.json": "{}\n" });
  await clone("borrowed", { "go.mod": "module x\n" }, "someone");
  for (const name of ["aims", "ebb", "hafifpix", "lockstep", "notes", "website"]) {
    const repo = fake.get(`${fake.login}/${name}`)!;
    repo.files ??= new Map();
    const dir = join(home, "Developer", name);
    repo.head = (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();
    cpSync(dir, originOf(home, `octo/${name}`), { recursive: true });
  }
  fake.tip = (full) => {
    const dir = originOf(home, full);
    if (!existsSync(dir)) return null;
    const names = Bun.spawnSync(["/usr/bin/git", "-C", dir, "ls-files"]).stdout.toString().trim().split("\n");
    return new Map(names.map((f) => [f, readFileSync(join(dir, f), "utf8")]));
  };
  fake.land = (full, files, message) => (existsSync(originOf(home, full)) ? pushTo(fake, home, full, Object.fromEntries(files), message) : null);
  return home;
}

const icon = (from: string, to: string, art: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="url(#g)"/><g fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">${art}</g></svg>\n`;

const SHOW: { name: string; icon: string | null; auto: "daily" | "push" | null; since: string[]; published: [tag: string, hoursAgo: number][]; draft?: string }[] = [
  { name: "ferry", icon: icon("#5aa9ff", "#2451c9", '<path d="M14 38h36l-5 10H19z"/><path d="M22 38V25h20v13M32 25v-9"/>'), auto: "daily", since: ["feat!: ask for a harbor on every crossing", "fix: keep the timetable in local time"], published: [["v1.8.0", 52], ["v1.7.2", 170]] },
  { name: "lantern", icon: icon("#ffc65c", "#ee6a2e", '<path d="M32 14v5M22 24h20l-3 24H25z"/><path d="M32 32v8"/>'), auto: "daily", since: ["feat: dim the light after sunset", "fix: start without a config file", "fix: read the wick setting"], published: [["v0.9.3", 75], ["v0.9.2", 99]] },
  { name: "orbit", icon: icon("#8f7bff", "#4a2fb8", '<circle cx="32" cy="32" r="8"/><path d="M14 42c-6-12 24-32 36-20s-24 32-36 20z"/>'), auto: "daily", since: ["fix: follow the moon through midnight"], published: [["v2.4.1", 27], ["v2.4.0", 51]] },
  { name: "pebble", icon: null, auto: "push", since: [], published: [["v0.3.0", 146]], draft: "v0.4.0" },
  { name: "quill", icon: icon("#4fd1a5", "#12775c", '<path d="M18 48c4-18 14-30 30-32-1 16-11 26-24 26"/>'), auto: "daily", since: [], published: [["v1.2.0", 6], ["v1.1.4", 30], ["v1.1.3", 54]] },
  { name: "tern", icon: icon("#ff8fa3", "#c33a5e", '<path d="M12 30c8-8 14-6 20 4 6-10 12-12 20-4"/>'), auto: "daily", since: [], published: [["v3.0.2", 7], ["v3.0.1", 126]] },
];

// A finished hub with projects in every state the panel shows.
export async function showcase(fake: FakeHub, home: string, now = Date.now()): Promise<void> {
  const hub = `${fake.login}/homebrew-tap`;
  const repo = fake.get(hub)!;
  const app = webApp(fake, home, { fetch: both(fake.fetch, new FakeCloudflare()) });
  await app.call("POST", "/api/hub/protect", { hub });
  repo.env!.vars.set("TAPSTER_APP_ID", "777");
  repo.env!.vars.set("TAPSTER_APP_SLUG", "tapster-octo-tap");
  repo.env!.secrets.add("TAPSTER_APP_PRIVATE_KEY");
  for (const s of ["MACOS_SIGN_P12", "MACOS_SIGN_PASSWORD", "MACOS_NOTARY_KEY", "MACOS_NOTARY_KEY_ID", "MACOS_NOTARY_ISSUER_ID"]) repo.env!.secrets.add(s);
  repo.env!.vars.set("TAPSTER_TEAM_ID", "DEMO123456");
  repo.env!.vars.set("TAPSTER_CERT_EXPIRES", new Date(now + 300 * 86_400_000).toISOString().slice(0, 10));
  const files = { hub, every: 10, remove: [], readme: false };
  const { approval } = (await app.call("POST", "/api/hub/files/preview", files)).data;
  await app.call("POST", "/api/hub/files", { ...files, approval });
  const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const goreleaser = adaptGoreleaser(AIMS_GORELEASER).text;
  const workflow = adaptReleaseWorkflow(EBB[".github/workflows/release.yml"], pins["actions/attest-build-provenance"].sha, pins["actions/attest-build-provenance"].tag).text;
  const packages: Record<string, unknown[]> = {};
  let entries = "";
  let id = 1000;
  for (const p of SHOW) {
    const full = `${fake.login}/${p.name}`;
    const at = originOf(home, full);
    const mine: Record<string, string> = {
      "go.mod": `module github.com/${full}\n`, ".goreleaser.yaml": goreleaser.replaceAll("aims", p.name), ".github/workflows/release.yml": workflow,
      ...(p.icon ? { "assets/icon.svg": p.icon } : {}),
      ...(p.auto ? { [AUTO_FILE]: autoWorkflow(p.auto, "main", { hub }) } : {}),
    };
    mkdirSync(at, { recursive: true });
    Bun.spawnSync(["/usr/bin/git", "-C", at, "init", "-q", "-b", "main"]);
    const r = fake.repo(p.name, { description: `${p.name}, a sample project`, files: new Map(Object.entries(mine)), rulesets: rulesetBodies(false).map((x, i) => ({ ...x, id: 900 + i })) });
    const tagged = pushTo(fake, home, full, mine, "Start");
    p.published.forEach(([tag], i) => r.tags.set(tag, i ? String(i).repeat(40) : tagged));
    for (const message of p.since) pushTo(fake, home, full, { "main.go": `package main\n\n// ${message}\nfunc main() {}\n` }, message);
    if (p.since.length) r.since = p.since;
    r.commit = { message: p.since.at(-1) ?? "Start", date: ago(3) };
    r.keys.push({ title: "tapster tags", read_only: false });
    r.env = { policies: ["main"], custom: true, vars: new Map(), secrets: new Set(["TAPSTER_TAG_KEY"]) };
    const release = (tag: string, at: string, draft: boolean) => ({ id: id++, tag_name: tag, draft, prerelease: false, created_at: at, published_at: draft ? null : at, assets: [], body: "", html_url: `https://github.com/${full}/releases/tag/${tag}` });
    r.releases = p.published.map(([tag, hours]) => release(tag, ago(hours), false));
    packages[p.name] = r.releases.map((x) => ({ tag: x.tag_name, releaseId: x.id, checksums: "a".repeat(64), status: "published" }));
    if (p.draft) {
      r.releases.unshift(release(p.draft, ago(0.05), true));
      r.tags.set(p.draft, r.head);
    }
    entries += AIMS_ENTRY.replaceAll("aims", p.name).replace("Run several AI coding accounts side by side", "Sample project for the demo");
  }
  repo.files!.set("tapster.yml", `version: 1\ntap: ${hub.replace("homebrew-", "")}\npackages:\n${entries}`);
  repo.files!.set(".tapster/state.json", JSON.stringify({ version: 1, packages }));
  fake.installation = { id: 9, repos: SHOW.map((p) => `${fake.login}/${p.name}`) };
  fake.track(hub);
  fake.completeRun(hub);
}

export async function demo(port: number, log: (line: string) => void, ready = false): Promise<{ fake: FakeHub; cf: FakeCloudflare; home: string; done: Promise<void>; sparkle: { seed: string; publicKey: string }; deps: Deps }> {
  const sparkle = newSparkleKey();
  const fake = new FakeHub("octo");
  fake.repo("homebrew-tap", { files: new Map([["README.md", "# octo/tap\n"], [".github/workflows/tests.yml", "jobs:\n  t:\n    steps:\n      - uses: Homebrew/actions/setup-homebrew@master\n"]]) });
  const home = await sampleHome(fake);
  fake.runDelay = 2500;
  const cf = new FakeCloudflare();
  const store = memoryStore();
  useGhWrite(fake.ghWrite);
  const pin = "0123456789abcdef0123456789abcdef01234567";
  const deps: Deps = {
    github: async () => new GitHub("demo", fake.fetch, async () => {}, "user"),
    fetch: both(fake.fetch, cf),
    home,
    origin: (repo) => originOf(home, repo),
    cwd: join(home, "Developer", "ebb"),
    pin,
    log,
    open: () => {},
    notary: async () => true,
    keychain: async (account) => (account === "ed25519" ? sparkle.seed : null),
    gpg: () => findGpg(),
    store: () => store,
    platform: process.platform,
    where: { exec: "", script: "", sha: null },
    run: async (argv) => {
      throw new Error(`the demo runs no ${argv[0]}`);
    },
    exit: () => {},
  };
  if (ready) await showcase(fake, home);
  const done = setup(["--port", String(port), "--no-open"], deps);
  return { fake, cf, home, done, sparkle, deps };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const { done } = await demo(Number(args.find((a) => /^\d+$/.test(a)) ?? 8288), (line) => console.log(line), args.includes("--ready"));
  await done;
}
