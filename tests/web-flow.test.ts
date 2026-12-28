import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseHub } from "../src/config";
import { run } from "../src/run";
import { useGhWrite } from "../src/cli/gh";
import { FLOW, patchCertificateEnv } from "../src/cli/hubfiles";
import { newSparkleKey, sparkleRef } from "../src/cli/keystore";
import { storeSparkleSecret } from "../src/cli/init";
import { GitHub } from "../src/github";
import { certificateViews } from "../src/web/api/hub";
import type { AddView, FilesView, HubView, InspectView, ScanView } from "../src/web/contract";
import { sampleHome } from "../scripts/demo";
import { FakeHub } from "./helpers/fakehub";
import { memoryStore } from "./helpers/memstore";
import { type Call, webApp } from "./helpers/web";

const fake = new FakeHub("octo");
const sparkle = newSparkleKey();
let home = "";
let call: Call;
let handle: ReturnType<typeof webApp>["handle"];

beforeAll(async () => {
  fake.repo("homebrew-tap", { files: new Map([["README.md", "# mine\n"], [".github/workflows/tests.yml", "jobs:\n  t:\n    steps:\n      - uses: Homebrew/actions/setup-homebrew@master\n"]]) });
  home = await sampleHome(fake);
  useGhWrite(fake.ghWrite);
  const store = memoryStore();
  await store.save({ ...sparkleRef("ed25519"), comment: `Public key (SUPublicEDKey value) for this key is: ${sparkle.publicKey}` }, sparkle.seed);
  ({ call, handle } = webApp(fake, home, { store: () => store, keychain: async (account) => (account === "ed25519" ? sparkle.seed : null) }));
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  useGhWrite(async () => {
    throw new Error("gh is not available in tests");
  });
});

const hubView = async () => (await call("GET", "/api/hub?hub=octo/homebrew-tap")).data as unknown as HubView;

test("the account and the hub list come from the signed-in user, never other owners", async () => {
  expect((await call("GET", "/api/account")).data).toEqual({ state: "ok", login: "octo", missing: [] });
  const hubs = (await call("GET", "/api/hubs")).data.hubs as { name: string }[];
  expect(hubs.map((h) => h.name)).toEqual(["octo/homebrew-tap"]);
  expect((await call("GET", "/api/hub?hub=someone/homebrew-tap")).status).toBe(400);
  expect((await call("GET", "/api/hub?hub=octo/not-a-tap")).status).toBe(400);
});

test("a fresh tap shows every step open and warns about its old workflows", async () => {
  const h = await hubView();
  expect(h.protect.done).toBe(false);
  expect(h.protect.others).toEqual([{ file: "tests.yml", actions: ["Homebrew/actions/setup-homebrew@master"] }]);
  expect(h.app).toEqual({ id: null, slug: null, key: false, held: false, install: null });
  expect(h.files.workflow).toBe("missing");
});

test("the App waits for the protection, which creates the environment its key goes into", async () => {
  const early = await call("POST", "/api/hub/app", { hub: "octo/homebrew-tap" });
  expect(early.status).toBe(400);
  expect((early.data.error as { reason: string }).reason).toBe("octo/homebrew-tap's tapster environment is not locked to main");
});

test("protecting the hub turns every protection on", async () => {
  expect((await call("POST", "/api/hub/protect", { hub: "octo/homebrew-tap" })).status).toBe(200);
  const h = await hubView();
  expect(h.protect.checks.every((c) => c.ok)).toBe(true);
});

test("the App goes through GitHub and back with a single-use state, and its key lands in the hub only", async () => {
  const start = (await call("POST", "/api/hub/app", { hub: "octo/homebrew-tap" })).data as { action: string; manifest: string };
  const state = new URL(start.action).searchParams.get("state")!;
  expect(JSON.parse(start.manifest).redirect_url).toBe("http://127.0.0.1:8277/app/callback");
  fake.failWrites = true;
  const back = await handle(new Request(`http://127.0.0.1:8277/app/callback?code=abc&state=${state}`, { headers: { host: "127.0.0.1:8277" } }));
  expect(back.headers.get("location")).toStartWith("/setup?app=unstored&hub=octo%2Fhomebrew-tap");
  fake.failWrites = false;
  const waiting = await hubView();
  expect([waiting.app.held, waiting.app.key]).toEqual([true, false]);
  expect((await call("POST", "/api/hub/app/store", { hub: "octo/homebrew-tap" })).data).toEqual({ stored: true });
  const again = await handle(new Request(`http://127.0.0.1:8277/app/callback?code=abc&state=${state}`, { headers: { host: "127.0.0.1:8277" } }));
  expect(again.headers.get("location")).toBe("/setup?app=unknown");
  const repo = fake.get("octo/homebrew-tap")!;
  expect([...repo.env!.secrets]).toContain("TAPSTER_APP_PRIVATE_KEY");
  expect(repo.env!.vars.get("TAPSTER_APP_SLUG")).toBe("tapster-octo-tap");
  const h = await hubView();
  expect(h.app.key).toBe(true);
  expect(h.app.install).toBe("https://github.com/apps/tapster-octo-tap/installations/new");
  expect((await call("GET", "/api/hub/installation?hub=octo/homebrew-tap")).data).toEqual({ checked: true, id: null, onHub: false, repos: [] });
  fake.installation = { id: 5, repos: ["octo/ebb", "octo/homebrew-tap"] };
  expect((await call("GET", "/api/hub/installation?hub=octo/homebrew-tap")).data).toEqual({ checked: true, id: 5, onHub: true, repos: ["octo/ebb", "octo/homebrew-tap"] });
  fake.installation = { id: 5, repos: ["octo/ebb"] };
});

test("a .p12 is checked before it is stored, and a wrong password stores nothing", async () => {
  await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(home, "k.pem"), "-out", join(home, "c.pem"), "-days", "30", "-subj", "/CN=Developer ID Application: Octo (ABCDE12345)/OU=ABCDE12345"]);
  await run("openssl", ["pkcs12", "-export", "-in", join(home, "c.pem"), "-inkey", join(home, "k.pem"), "-out", join(home, "t.p12"), "-passout", "pass:right"]);
  const form = (password: string) => {
    const f = new FormData();
    f.set("hub", "octo/homebrew-tap");
    f.set("password", password);
    f.set("p12", new File([readFileSync(join(home, "t.p12"))], "cert.p12"));
    return f;
  };
  const wrong = await call("POST", "/api/hub/certificate", form("wrong"));
  expect(wrong.status).toBe(400);
  expect(fake.get("octo/homebrew-tap")!.env!.secrets.has("MACOS_SIGN_P12")).toBe(false);
  const ok = await call("POST", "/api/hub/certificate", form("right"));
  expect(ok.data.team).toBe("ABCDE12345");
  expect((await hubView()).apple.certificate?.team).toBe("ABCDE12345");
});

test("the notary key needs its IDs and is stored with them", async () => {
  const f = new FormData();
  f.set("hub", "octo/homebrew-tap");
  f.set("keyId", "ABCDE12345");
  f.set("issuerId", "00000000-0000-4000-8000-000000000000");
  f.set("p8", new File(["-----BEGIN PRIVATE KEY-----\nMIG\n-----END PRIVATE KEY-----\n"], "AuthKey_ABCDE12345.p8"));
  expect((await call("POST", "/api/hub/notary", f)).data).toEqual({ checked: false });
  expect((await hubView()).apple.notary).toBe(true);
  f.set("keyId", "nope");
  expect((await call("POST", "/api/hub/notary", f)).status).toBe(400);
});

test("hub files are previewed, then written in one commit that removes the old workflow and keeps the README", async () => {
  const body = { hub: "octo/homebrew-tap", every: 15, remove: ["tests.yml"], readme: false };
  const view = (await call("POST", "/api/hub/files/preview", body)).data as unknown as FilesView;
  expect(view.files.map((f) => [f.path, f.change])).toEqual([
    ["tapster.yml", "create"],
    [".tapster/state.json", "create"],
    [".github/workflows/tapster.yml", "create"],
    [".github/workflows/tests.yml", "remove"],
  ]);
  expect(view.readme).toBe(true);
  expect(view.foreign).toEqual([]);
  expect((await call("POST", "/api/hub/files", { ...body, approval: (await call("POST", "/api/hub/files/preview", body)).data.approval })).data).toEqual({ result: "committed" });
  const files = fake.get("octo/homebrew-tap")!.files!;
  expect(files.get("README.md")).toBe("# mine\n");
  expect(files.has(".github/workflows/tests.yml")).toBe(false);
  expect(files.get(".github/workflows/tapster.yml")).toContain('cron: "7-59/15 * * * *"');
  expect((await hubView()).files.workflow).toBe("current");
});

test("the scan lists the user's clones with their kind and leaves other owners out", async () => {
  const scan = (await call("POST", "/api/projects/scan", { hub: "octo/homebrew-tap", extra: [] })).data as unknown as ScanView;
  const byRepo = Object.fromEntries(scan.projects.map((p) => [p.repo, p.kind ?? p.why]));
  expect(scan.projects.filter((p) => p.repo === "octo/ebb").map((p) => [p.path, p.others])).toEqual([[realpathSync(join(home, "Developer", "ebb")), [realpathSync(join(home, "Developer", "FORK", "discain"))]]]);
  expect(byRepo).toEqual({
    "octo/aims": "go",
    "octo/ebb": "go",
    "octo/hafifpix": "bun",
    "octo/lockstep": "go",
    "octo/notes": "no build that tapster knows",
    "octo/website": "a JavaScript project without Bun",
  });
  expect(scan.others).toBe(1);
  expect((await call("POST", "/api/projects/scan", { hub: "octo/homebrew-tap", extra: ["/etc"] })).status).toBe(200);
});

test("a project is inspected, added, diffed and committed, touching only tapster's files", async () => {
  const path = join(home, "Developer", "ebb");
  const info = (await call("POST", "/api/projects/inspect", { hub: "octo/homebrew-tap", path })).data as unknown as InspectView;
  expect(info).toMatchObject({ repo: "octo/ebb", kind: "go", workflows: ["release.yml"], workflow: "release.yml", dependabot: true, protected: false, inHub: false, apple: true });
  expect((await call("POST", "/api/projects/inspect", { hub: "octo/homebrew-tap", path: "/etc" })).status).toBe(400);
  expect((await call("POST", "/api/projects/inspect", { hub: "octo/homebrew-tap", path: join(home, "Developer", "borrowed") })).status).toBe(400);
  const added = (await call("POST", "/api/projects/add", { revision: (await call("POST", "/api/projects/inspect", { hub: "octo/homebrew-tap", path: path })).data.revision, hub: "octo/homebrew-tap", path, options: { workflow: "release.yml", autoTag: false, dependabot: true, force: false } })).data as unknown as AddView;
  expect(added.files).toEqual([".goreleaser.yaml", ".github/workflows/release.yml"]);
  expect(added.pr).toContain("/pull/");
  expect(added.entry).toContain("protection: dependabot");
  expect(added.installUrl).toContain("repository_ids[]=");
  const diff = (await call("POST", "/api/projects/diff", { path, files: added.files })).data as { files: { path: string; before: string | null; after: string }[] };
  expect(diff.files[0]!.before).toContain("brews:");
  expect(diff.files[0]!.after).toContain("draft: true");
  expect(diff.files[0]!.after).not.toContain("brews:");
  expect((await call("POST", "/api/projects/diff", { path, files: ["../../etc/passwd"] })).status).toBe(400);
  await run("git", ["-C", path, "config", "user.name", "Test"]);
  await run("git", ["-C", path, "config", "user.email", "t@example.com"]);
  await run("git", ["-C", path, "config", "commit.gpgsign", "false"]);
  await Bun.write(join(path, "unrelated.txt"), "mine");
  await run("git", ["-C", path, "add", "unrelated.txt"]);
  expect((await call("POST", "/api/projects/commit", { path, files: added.files, revision: info.revision, snapshot: added.snapshot })).data).toMatchObject({ committed: true, ahead: 1 });
  const last = (await run("git", ["-C", path, "show", "--name-only", "--format=%s", "HEAD"])).stdout;
  expect(last).toContain("Release through the tapster hub");
  expect(last).toContain(".goreleaser.yaml");
  expect(last).not.toContain("unrelated.txt");
  expect((await run("git", ["-C", path, "config", "--get", "tapster.hub"])).stdout.trim()).toBe("octo/homebrew-tap");
  const scan = (await call("POST", "/api/projects/scan", { hub: "octo/homebrew-tap", extra: [] })).data as unknown as ScanView;
  expect(scan.projects.find((p) => p.repo === "octo/ebb")!.proposed).toBe(added.pr);
  expect(existsSync(join(path, ".github", "workflows", "release.yml"))).toBe(true);
});

test("health runs doctor's checks and starts the hub on request", async () => {
  const health = (await call("GET", "/api/hub/health?hub=octo/homebrew-tap")).data as { checks: { name: string; ok: boolean }[] };
  expect(health.checks.find((c) => c.name === "tapster.yml is valid")?.ok).toBe(true);
  expect((await call("POST", "/api/hub/run", { hub: "octo/homebrew-tap" })).data).toEqual({ started: true });
  expect(fake.get("octo/homebrew-tap")!.dispatches).toBe(1);
});

test("opening a clone never runs commands from its own git config", async () => {
  const path = join(home, "Developer", "hafifpix");
  const marker = join(home, "filter-ran");
  await run("git", ["-C", path, "config", "filter.trap.clean", `touch ${marker}; cat`]);
  await run("git", ["-C", path, "config", "core.fsmonitor", `touch ${marker}`]);
  await Bun.write(join(path, ".gitattributes"), "* filter=trap\n");
  await Bun.write(join(path, "src", "cli.ts"), "console.log('changed');\n");
  await Bun.write(join(path, ".github", "workflows", "release.yml"), "name: mine\n");
  const info = (await call("POST", "/api/projects/inspect", { hub: "octo/homebrew-tap", path })).data as unknown as InspectView;
  expect(info.dirty).toEqual([".github/workflows/release.yml"]);
  expect(info.releaseFlow).toBe("other");
  await call("POST", "/api/projects/diff", { path, files: [".github/workflows/release.yml", "src/cli.ts"] });
  await call("POST", "/api/projects/scan", { hub: "octo/homebrew-tap", extra: [] });
  expect(existsSync(marker)).toBe(false);
});

test("opening a partial clone never fetches a missing object through its own remote", async () => {
  const path = join(home, "Developer", "hafifpix");
  const marker = join(home, "fetch-ran");
  const file = (await run("git", ["-C", path, "ls-tree", "-r", "--name-only", "HEAD"])).stdout.split("\n")[0]!;
  const blob = (await run("git", ["-C", path, "rev-parse", `HEAD:${file}`])).stdout.trim();
  rmSync(join(path, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  for (const [k, v] of [["core.repositoryformatversion", "1"], ["extensions.partialClone", "lazy"], ["remote.lazy.promisor", "true"], ["remote.lazy.url", `ext::sh -c touch% ${marker}`], ["protocol.ext.allow", "always"]]) {
    await run("git", ["-C", path, "config", k!, v!]);
  }
  await call("POST", "/api/projects/inspect", { hub: "octo/homebrew-tap", path });
  await call("POST", "/api/projects/diff", { path, files: [file] });
  expect(existsSync(marker)).toBe(false);
});

test("a new tap starts empty, gets protected and receives tapster's README as its first commit", async () => {
  expect((await call("POST", "/api/hubs", { name: "homebrew-fresh", private: false })).data).toEqual({ hub: "octo/homebrew-fresh" });
  const view = (await call("GET", "/api/hub?hub=octo/homebrew-fresh")).data as unknown as HubView;
  expect(view.empty).toBe(true);
  expect(view.files.config).toBe(false);
  expect((await call("POST", "/api/hub/protect", { hub: "octo/homebrew-fresh" })).status).toBe(200);
  const body = { hub: "octo/homebrew-fresh", every: null, remove: [], readme: false };
  const preview = (await call("POST", "/api/hub/files/preview", body)).data as unknown as FilesView;
  expect(preview.files.map((f) => f.path)).toEqual(["tapster.yml", ".tapster/state.json", "README.md", ".github/workflows/tapster.yml"]);
  expect((await call("POST", "/api/hub/files", { ...body, approval: (await call("POST", "/api/hub/files/preview", body)).data.approval })).data).toEqual({ result: "committed" });
  const files = fake.get("octo/homebrew-fresh")!.files!;
  expect(files.get("README.md")).toContain("brew trust octo/fresh");
  expect(files.has(".github/workflows/tapster.yml")).toBe(true);
  fake.get("octo/homebrew-fresh")!.env!.policies.push("dev");
  const notary = new FormData();
  notary.set("hub", "octo/homebrew-fresh");
  notary.set("keyId", "ABCDE12345");
  notary.set("issuerId", "00000000-0000-4000-8000-000000000000");
  notary.set("p8", new File(["-----BEGIN PRIVATE KEY-----\nMIG\n-----END PRIVATE KEY-----\n"], "AuthKey.p8"));
  const refused = await call("POST", "/api/hub/notary", notary);
  expect((refused.data.error as { reason: string }).reason).toBe("octo/homebrew-fresh's tapster environment is not locked to main");
  expect(fake.get("octo/homebrew-fresh")!.env!.secrets.has("MACOS_NOTARY_KEY")).toBe(false);
  expect(((await call("GET", "/api/hub?hub=octo/homebrew-fresh")).data as unknown as HubView).protect.environment).toBe(false);
});

test("a Sparkle key goes to the hub only after the user pasted the very key the keychain holds", async () => {
  const hub = fake.get("octo/homebrew-tap")!;
  const app = `  - { name: pix, repo: octo/pix, kind: app, app: Pix.app, bundle_id: com.octo.Pix, assets: { darwin-arm64: "Pix-{version}.app.tar.gz" }, dmg: { name: "Pix-{version}.dmg" }, sparkle: { key: pix, public_key: "${sparkle.publicKey}" } }\n`;
  hub.files!.set("tapster.yml", `version: 1\ntap: octo/tap\npackages:\n${app}`);
  expect((await hubView()).extras.sparkle).toEqual([{ label: "pix", stored: false, account: "ed25519" }]);
  const ask = { hub: "octo/homebrew-tap", label: "pix", account: "ed25519" };
  expect((await call("POST", "/api/hub/sparkle/read", { ...ask, label: "other" })).status).toBe(400);
  expect((await call("POST", "/api/hub/sparkle/read", { ...ask, account: "missing" })).status).toBe(400);
  const read = (await call("POST", "/api/hub/sparkle/read", ask)).data as { publicKey: string; users: string[]; key: string };
  expect(read).toEqual({ publicKey: sparkle.publicKey, users: ["pix"], key: sparkle.seed });
  const wrong = await call("POST", "/api/hub/sparkle/store", { hub: "octo/homebrew-tap", label: "pix", pasted: "Z".repeat(44) });
  expect(wrong.status).toBe(400);
  expect(hub.env!.secrets.has("SPARKLE_KEY_PIX")).toBe(false);
  expect((await call("POST", "/api/hub/sparkle/store", { hub: "octo/homebrew-tap", label: "pix", pasted: ` ${sparkle.seed}\n` })).data).toEqual({ stored: true, workflow: "committed" });
  expect(hub.env!.secrets.has("SPARKLE_KEY_PIX")).toBe(true);
  expect((await hubView()).extras.sparkle).toEqual([{ label: "pix", stored: true, account: null }]);
  expect(hub.files!.get(".github/workflows/tapster.yml")).toContain('SPARKLE_KEY_PIX: "${{ secrets.SPARKLE_KEY_PIX }}"');
  expect((await call("POST", "/api/hub/sparkle/store", { hub: "octo/homebrew-tap", label: "pix", pasted: sparkle.seed })).status).toBe(400);
});

test("a Sparkle key stored before any entry uses it is still passed to the workflow", async () => {
  const hub = fake.get("octo/homebrew-tap")!;
  hub.files!.set("tapster.yml", "version: 1\ntap: octo/tap\npackages: []\n");
  const gh = new GitHub("t", fake.fetch, async () => {}, "user");
  expect(await storeSparkleSecret(gh, "octo/homebrew-tap", "later", sparkle.seed)).toBe("committed");
  expect(hub.env!.secrets.has("SPARKLE_KEY_LATER")).toBe(true);
  expect(hub.files!.get(FLOW)).toContain('SPARKLE_KEY_LATER: "${{ secrets.SPARKLE_KEY_LATER }}"');
  expect(await storeSparkleSecret(gh, "octo/homebrew-tap", "later", sparkle.seed)).toBe("unchanged");
  expect(await storeSparkleSecret(gh, "octo/homebrew-tap", "second", sparkle.seed)).toBe("committed");
  expect(hub.files!.get(FLOW)).toContain('SPARKLE_KEY_LATER: "${{ secrets.SPARKLE_KEY_LATER }}", SPARKLE_KEY_SECOND: "${{ secrets.SPARKLE_KEY_SECOND }}" }');
});

const labeledApps = `version: 1\ntap: octo/tap\npackages:
  - { name: pix, repo: octo/pix, kind: app, app: Pix.app, bundle_id: com.octo.Pix, certificate: acme, assets: { darwin-arm64: "Pix-{version}.app.tar.gz" }, dmg: { name: "Pix-{version}.dmg" } }
  - { name: note, repo: octo/note, kind: app, app: Note.app, bundle_id: com.octo.Note, certificate: beta, assets: { darwin-arm64: "Note-{version}.app.tar.gz" }, dmg: { name: "Note-{version}.dmg" } }
  - { name: tool, repo: octo/tool, binaries: [tool], certificate: acme, assets: { darwin-arm64: "tool_{version}.tar.gz" } }
`;

// Records the names gh writes, so a test sees that the hub's own certificate names stay untouched.
const recordWrites = () => {
  const names: string[] = [];
  useGhWrite(async (args, stdin) => {
    names.push(`${args[0]} ${args[1]} ${args[2]}`);
    return fake.ghWrite(args, stdin);
  });
  return names;
};

const labeledP12 = (label: string | null, file: string, password = "right") => {
  const f = new FormData();
  f.set("hub", "octo/homebrew-tap");
  f.set("password", password);
  f.set("p12", new File([readFileSync(join(home, file))], "cert.p12"));
  if (label !== null) f.set("label", label);
  return f;
};

const labeledKey = (label: string) => {
  const f = new FormData();
  f.set("hub", "octo/homebrew-tap");
  f.set("keyId", "QWERT67890");
  f.set("issuerId", "00000000-0000-4000-8000-000000000001");
  f.set("p8", new File(["-----BEGIN PRIVATE KEY-----\nMIG\n-----END PRIVATE KEY-----\n"], "AuthKey_QWERT67890.p8"));
  f.set("label", label);
  return f;
};

test("a labeled .p12 goes to the label's names and the hub workflow on main passes it", async () => {
  const hub = fake.get("octo/homebrew-tap")!;
  hub.files!.set("tapster.yml", labeledApps);
  const before = hub.files!.get(FLOW)!;
  const hubVars = [hub.env!.vars.get("TAPSTER_TEAM_ID"), hub.env!.vars.get("TAPSTER_CERT_EXPIRES")];
  expect((await hubView()).extras.certificates).toEqual([
    { label: "acme", packages: ["pix", "tool"], stored: false, team: null, expires: null, notary: null, wired: false },
    { label: "beta", packages: ["note"], stored: false, team: null, expires: null, notary: null, wired: false },
  ]);
  const writes = recordWrites();
  const refused = async (label: string, reason: string) => {
    const res = await call("POST", "/api/hub/certificate", labeledP12(label, "t.p12"));
    expect(res.status).toBe(400);
    expect((res.data.error as { reason: string }).reason).toBe(reason);
  };
  await refused("gamma", "no package in octo/homebrew-tap's tapster.yml signs with the certificate gamma");
  await refused("id", "the label id is reserved");
  await refused("Acme", "Acme is not a valid label");
  await refused("", "the form named no certificate label");
  expect((await call("POST", "/api/hub/certificate", labeledP12("acme", "t.p12", "wrong"))).status).toBe(400);
  expect(writes).toEqual([]);
  expect([...hub.env!.secrets].filter((s) => /_(ACME|BETA|GAMMA)$/.test(s) || s === "MACOS_SIGN_P12_ID")).toEqual([]);
  const stored = await call("POST", "/api/hub/certificate", labeledP12("acme", "t.p12"));
  expect(stored.data).toMatchObject({ team: "ABCDE12345", workflow: "committed", notary: "hub", removed: false });
  expect(writes).toEqual(["secret set MACOS_SIGN_P12_ACME", "secret set MACOS_SIGN_PASSWORD_ACME", "variable set TAPSTER_TEAM_ID_ACME", "variable set TAPSTER_CERT_EXPIRES_ACME"]);
  expect(hub.env!.vars.get("TAPSTER_TEAM_ID_ACME")).toBe("ABCDE12345");
  expect(hub.env!.vars.get("TAPSTER_CERT_EXPIRES_ACME")).toBe(stored.data.expires as string);
  expect([hub.env!.vars.get("TAPSTER_TEAM_ID"), hub.env!.vars.get("TAPSTER_CERT_EXPIRES")]).toEqual(hubVars);
  expect(hub.files!.get(FLOW)).toBe(patchCertificateEnv(before, ["acme", "beta"]));
  expect(hub.files!.get(FLOW)).toContain("MACOS_SIGN_P12_ACME: ${{ secrets.MACOS_SIGN_P12_ACME }}");
  expect((await call("POST", "/api/hub/certificate", labeledP12("acme", "t.p12"))).data).toMatchObject({ workflow: "unchanged", notary: "hub" });
  const view = (await hubView()).extras.certificates;
  expect(view[0]).toEqual({ label: "acme", packages: ["pix", "tool"], stored: true, team: "ABCDE12345", expires: stored.data.expires as string, notary: "hub", wired: true });
  expect(view[1]!.stored).toBe(false);
  useGhWrite(fake.ghWrite);
});

test("a certificate of another team asks for that team's notary key, stored under the label's names", async () => {
  const hub = fake.get("octo/homebrew-tap")!;
  await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(home, "k2.pem"), "-out", join(home, "c2.pem"), "-days", "30", "-subj", "/CN=Developer ID Application: Other (QWERT67890)/OU=QWERT67890"]);
  await run("openssl", ["pkcs12", "-export", "-in", join(home, "c2.pem"), "-inkey", join(home, "k2.pem"), "-out", join(home, "t2.p12"), "-passout", "pass:right"]);
  expect((await call("POST", "/api/hub/certificate", labeledP12("beta", "t2.p12"))).data).toMatchObject({ team: "QWERT67890", workflow: "unchanged", notary: "needed", removed: false });
  expect((await hubView()).extras.certificates[1]).toMatchObject({ label: "beta", stored: true, team: "QWERT67890", notary: "needed" });
  const key = labeledKey;
  const writes = recordWrites();
  expect((await call("POST", "/api/hub/notary", key("gamma"))).status).toBe(400);
  expect((await call("POST", "/api/hub/notary", key("id"))).status).toBe(400);
  expect(writes).toEqual([]);
  expect((await call("POST", "/api/hub/notary", key("beta"))).data).toEqual({ checked: false });
  expect(writes).toEqual(["secret set MACOS_NOTARY_KEY_BETA", "secret set MACOS_NOTARY_KEY_ID_BETA", "secret set MACOS_NOTARY_ISSUER_ID_BETA"]);
  expect((await hubView()).extras.certificates[1]!.notary).toBe("own");
  writes.length = 0;
  expect((await call("POST", "/api/hub/certificate", labeledP12("beta", "t.p12"))).data).toMatchObject({ team: "ABCDE12345", notary: "hub", removed: true });
  expect(writes.slice(0, 3)).toEqual(["secret delete MACOS_NOTARY_KEY_BETA", "secret delete MACOS_NOTARY_KEY_ID_BETA", "secret delete MACOS_NOTARY_ISSUER_ID_BETA"]);
  expect(writes.slice(3)).toEqual(["secret set MACOS_SIGN_P12_BETA", "secret set MACOS_SIGN_PASSWORD_BETA", "variable set TAPSTER_TEAM_ID_BETA", "variable set TAPSTER_CERT_EXPIRES_BETA"]);
  expect((await hubView()).extras.certificates[1]).toMatchObject({ team: "ABCDE12345", notary: "hub" });
  useGhWrite(fake.ghWrite);
});

test("a certificate moved to a third team removes the second team's key, so the card asks for the third team's key", async () => {
  const hub = fake.get("octo/homebrew-tap")!;
  await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(home, "k3.pem"), "-out", join(home, "c3.pem"), "-days", "30", "-subj", "/CN=Developer ID Application: Third (THIRD00001)/OU=THIRD00001"]);
  await run("openssl", ["pkcs12", "-export", "-in", join(home, "c3.pem"), "-inkey", join(home, "k3.pem"), "-out", join(home, "t3.p12"), "-passout", "pass:right"]);
  const keyNames = ["MACOS_NOTARY_KEY_BETA", "MACOS_NOTARY_KEY_ID_BETA", "MACOS_NOTARY_ISSUER_ID_BETA"];
  expect((await call("POST", "/api/hub/certificate", labeledP12("beta", "t2.p12"))).data).toMatchObject({ team: "QWERT67890", notary: "needed", removed: false });
  expect((await call("POST", "/api/hub/notary", labeledKey("beta"))).data).toEqual({ checked: false });
  expect(keyNames.every((s) => hub.env!.secrets.has(s))).toBe(true);
  expect((await hubView()).extras.certificates[1]).toMatchObject({ team: "QWERT67890", notary: "own" });
  const writes = recordWrites();
  expect((await call("POST", "/api/hub/certificate", labeledP12("beta", "t3.p12"))).data).toMatchObject({ team: "THIRD00001", notary: "needed", removed: true });
  expect(writes.slice(0, 3)).toEqual(keyNames.map((s) => `secret delete ${s}`));
  expect(writes).toHaveLength(7);
  expect(keyNames.some((s) => hub.env!.secrets.has(s))).toBe(false);
  expect((await hubView()).extras.certificates[1]).toMatchObject({ team: "THIRD00001", notary: "needed" });
  useGhWrite(fake.ghWrite);
});

test("a label's notary state needs all three of its secrets or none with the hub's team", () => {
  const config = parseHub(labeledApps, "octo").config;
  const vars: Record<string, string> = { TAPSTER_TEAM_ID: "ABCDE12345", TAPSTER_TEAM_ID_ACME: "ABCDE12345", TAPSTER_TEAM_ID_BETA: "QWERT67890" };
  const v = (n: string) => vars[n] ?? null;
  const stored = ["MACOS_SIGN_P12_ACME", "MACOS_SIGN_PASSWORD_ACME", "MACOS_SIGN_P12_BETA", "MACOS_SIGN_PASSWORD_BETA"];
  expect(certificateViews(config, stored, v, null).map((c) => c.notary)).toEqual(["hub", "needed"]);
  expect(certificateViews(config, [...stored, "MACOS_NOTARY_KEY_ACME"], v, null)[0]!.notary).toBe("needed");
  expect(certificateViews(config, [...stored, "MACOS_NOTARY_KEY_BETA", "MACOS_NOTARY_KEY_ID_BETA", "MACOS_NOTARY_ISSUER_ID_BETA"], v, null)[1]!.notary).toBe("own");
  expect(certificateViews(config, stored.slice(1), v, null)[0]).toMatchObject({ stored: false, notary: null });
  expect(certificateViews(config, stored, (n) => (n === "TAPSTER_TEAM_ID_BETA" ? null : v(n)), null)[1]).toMatchObject({ stored: false, team: null, notary: null });
});

test("a hub whose macOS entries all name a certificate needs none of its own, and a card says when the workflow lacks one", async () => {
  const files = fake.get("octo/homebrew-fresh")!.files!;
  const config = files.get("tapster.yml")!;
  const flow = files.get(FLOW)!;
  const view = async () => (await call("GET", "/api/hub?hub=octo/homebrew-fresh")).data as unknown as HubView;
  try {
    files.set("tapster.yml", labeledApps);
    const labeled = await view();
    expect([labeled.apple.needed, labeled.apple.certificate, labeled.apple.notary]).toEqual([null, null, false]);
    expect(labeled.extras.certificates.map((c) => c.wired)).toEqual([false, false]);
    files.set(FLOW, patchCertificateEnv(flow, ["acme"]));
    expect((await view()).extras.certificates.map((c) => c.wired)).toEqual([true, false]);
    files.set("tapster.yml", `${labeledApps}  - { name: plain, repo: octo/plain, binaries: [plain], assets: { darwin-arm64: "plain_{version}.tar.gz" } }\n`);
    expect((await view()).apple.needed).toBe(true);
  } finally {
    files.set("tapster.yml", config);
    files.set(FLOW, flow);
  }
});

test("the files step says whether moving the pin changes what runs in the hub", async () => {
  const files = fake.get("octo/homebrew-fresh")!.files!;
  const flow = files.get(".github/workflows/tapster.yml")!;
  files.set(".github/workflows/tapster.yml", flow.replace(/doguyilmaz\/tapster@[0-9a-f]{40} # \S+/g, `doguyilmaz/tapster@${"a".repeat(40)} # v1.0.0`));
  const body = { hub: "octo/homebrew-fresh", every: null, remove: [], readme: false };
  const impact = async () => (await call("GET", `/api/hub/update-impact?hub=${body.hub}&version=1.7.5`)).data;
  const start = fake.calls.length;
  fake.tapsterCompare = { status: "ahead" };
  expect(await impact()).toEqual({ update: null });
  expect(fake.calls.slice(start).some((c) => c.endsWith(`/compare/${"a".repeat(40)}...v1.7.5`))).toBe(true);
  expect(fake.calls.slice(start).every((c) => c.startsWith("GET "))).toBe(true);
  fake.tapsterCompare = { status: "ahead", files: [{ filename: "src/web/client/setup.tsx" }, { filename: "README.md" }] };
  expect(await impact()).toEqual({ update: "optional" });
  expect(((await call("POST", "/api/hub/files/preview", body)).data as unknown as FilesView).hubCode).toMatchObject({ from: "v1.0.0", changed: [] });
  fake.tapsterCompare = { status: "ahead", files: [{ filename: "dist/index.js" }, { filename: "src/action/check.ts" }] };
  expect(((await call("POST", "/api/hub/files/preview", body)).data as unknown as FilesView).hubCode).toMatchObject({ changed: ["dist/index.js"] });
  expect(await impact()).toEqual({ update: "needed" });
  fake.tapsterCompare = null;
  files.set(".github/workflows/tapster.yml", flow);
  expect(((await call("POST", "/api/hub/files/preview", body)).data as unknown as FilesView).hubCode).toBeNull();
});
