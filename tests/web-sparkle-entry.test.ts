import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { useGhWrite } from "../src/cli/gh";
import { newSparkleKey, sparkleRef } from "../src/cli/keystore";
import { parseHub } from "../src/config";
import { entryText } from "../src/hubentry";
import type { HubView } from "../src/web/contract";
import { FakeHub } from "./helpers/fakehub";
import { memoryStore } from "./helpers/memstore";
import { webApp } from "./helpers/web";

const HUB = "octo/homebrew-tap";
const pinned = newSparkleKey();
const YML = `version: 1
tap: octo/tap
packages:
  # keep this comment
  - name: my-pix
    repo: octo/pix
    kind: app
    app: Pix.app
    bundle_id: com.octo.Pix
    assets: { darwin-arm64: "Pix-{version}.app.tar.gz" }
    dmg: { name: "Pix-{version}.dmg" }
  - { name: note, repo: octo/note, kind: app, app: Note.app, bundle_id: com.octo.Note, assets: { darwin-arm64: "Note-{version}.app.tar.gz" }, dmg: { name: "Note-{version}.dmg" }, sparkle: { key: note, public_key: "${pinned.publicKey}" } }
  - { name: tool, repo: octo/tool, binaries: [tool], assets: { darwin-arm64: tool.tar.gz } }
`;
const pix = { hub: HUB, name: "my-pix", repo: "octo/pix" };
const homes: string[] = [];
afterEach(() => {
  homes.splice(0).forEach((h) => rmSync(h, { recursive: true, force: true }));
  useGhWrite(async () => { throw new Error("real gh may not run in tests"); });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "tapster-sparkle-")); homes.push(home);
  const fake = new FakeHub();
  const repo = fake.repo("homebrew-tap", { files: new Map([["tapster.yml", YML]]), env: { policies: ["main"], custom: true, vars: new Map(), secrets: new Set() } });
  fake.track(HUB);
  const store = memoryStore();
  useGhWrite(fake.ghWrite);
  const app = webApp(fake, home, { store: () => store });
  const preview = (label: string, target: object = pix) => app.call("POST", "/api/projects/entry/sparkle", { ...target, label });
  return { ...app, fake, repo, store, preview };
}

test("a new key goes from the keychain into the app's entry, then waits under the keys to store", async () => {
  const { call, repo, store, preview } = fixture();
  expect((await preview("mypix")).data).toEqual({ before: entryText(YML, "my-pix"), entry: null, publicKey: null });
  const made = (await call("POST", "/api/hub/sparkle/new", { hub: HUB, label: "mypix" })).data;
  const plan = (await preview("mypix")).data;
  expect(plan.publicKey).toBe(made.publicKey);
  expect(repo.files!.get("tapster.yml")).toBe(YML);
  const opened = (await call("POST", "/api/projects/entry/propose", { ...pix, entry: plan.entry, before: plan.before })).data;
  expect((await call("POST", "/api/projects/entry/merge", { ...pix, entry: opened.entry, before: plan.before, sha: opened.head })).status).toBe(200);
  const text = repo.files!.get("tapster.yml")!;
  expect(parseHub(text, "octo").invalid).toEqual([]);
  expect(parse(entryText(text, "my-pix")!)[0]).toEqual({ ...parse(entryText(YML, "my-pix")!)[0], sparkle: { key: "mypix", public_key: made.publicKey } });
  expect(text).toContain("# keep this comment");
  expect(entryText(text, "note")).toBe(entryText(YML, "note"));
  const view = (await call("GET", `/api/hub?hub=${encodeURIComponent(HUB)}`)).data as unknown as HubView;
  expect(view.packages.map((p) => p.sparkle)).toEqual(["mypix", "note", undefined]);
  expect(view.extras.sparkle).toContainEqual({ label: "mypix", stored: false, account: "mypix" });
  expect(JSON.stringify([plan, opened, view])).not.toContain(store.items.get("https://sparkle-project.org mypix")!);
});

test("a key that is already in the keychain is used as it is, with or without a note beside it", async () => {
  const { store, preview } = fixture();
  const key = newSparkleKey();
  await store.save({ ...sparkleRef("noted"), comment: `Public key (SUPublicEDKey value) for this key is:\\012\\012${key.publicKey}` }, key.seed);
  await store.save(sparkleRef("plain"), key.seed);
  store.read = async (ref) => (ref.account === "plain" ? key.seed : Promise.reject(new Error("the note makes reading the key needless")));
  for (const label of ["noted", "plain"]) {
    const plan = (await preview(label)).data;
    expect(plan.publicKey).toBe(key.publicKey);
    expect(parse(plan.entry as string)[0].sparkle).toEqual({ key: label, public_key: key.publicKey });
    expect(JSON.stringify(plan)).not.toContain(key.seed);
  }
  store.read = async () => null;
  expect((await preview("plain")).status).toBe(400);
});

test("only a Mac app without a key gets one, under a label no other key holds", async () => {
  const { store, preview, repo, s } = fixture();
  await store.save(sparkleRef("note"), newSparkleKey().seed);
  await store.save(sparkleRef("tool"), newSparkleKey().seed);
  expect((await preview("note")).status).toBe(400);
  expect((await preview("other", { ...pix, name: "note", repo: "octo/note" })).status).toBe(400);
  expect((await preview("tool", { ...pix, name: "tool", repo: "octo/tool" })).status).toBe(400);
  expect((await preview("tool", { ...pix, repo: "octo/other" })).status).toBe(400);
  expect((await preview("tool", { ...pix, hub: "someone/homebrew-tap" })).status).toBe(400);
  expect((await preview("My-Pix")).status).toBe(400);
  s.deps.store = () => null;
  expect((await preview("tool")).status).toBe(400);
  expect(repo.files!.get("tapster.yml")).toBe(YML);
});
