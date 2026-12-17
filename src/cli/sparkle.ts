import { createHash, createPublicKey, verify } from "node:crypto";
import { parseDocument } from "yaml";
import { extractFeed } from "../appcast";
import { dmgName } from "../appcheck";
import { type AppPackage, NAME, imageApp, isApp, toolImages, parseConfig, parseTag, versionOf } from "../config";
import { TapsterError } from "../errors";
import type { GitHub, Release } from "../github";
import { readHubFile } from "../hubcommit";
import { entryText, withEntryText } from "../hubentry";
import { checkHub, checkedMain, lockedEnvironment, or404 } from "../web/api/access";
import { currentRepo, setEnvSecret, userGitHub } from "./gh";
import { FLOW, patchSparkleEnv, sparkleLabels } from "./hubfiles";
import { newSparkleKey, requireStore, type Store } from "./keystore";
import { mustRead, writeInside } from "./paths";
import { backup, backupPath, recover, recoveryLabel, restore, signingRef } from "./sparkle-backup";

export const sparkleHelp = `tapster sparkle backup <account> <file>
tapster sparkle info <file>
tapster sparkle verify <file> [--recovery-stdin]
tapster sparkle restore <new-account> <file> [--recovery-stdin]
tapster sparkle rotate <package> <new-label> <file>
tapster sparkle finish <package> <file>

Backups use a random recovery code saved separately in the local keychain.
Keep independent copies of the file and code. Never put the code in arguments.
Run rotate and finish in a hub clone. Review and merge each change separately.
Between them publish the app with its new SUPublicEDKey and the same Developer ID.`;

const fail = (reason: string) => new TapsterError(reason, "Check tapster sparkle --help and the hub configuration.");
const config = "tapster.yml";

function app(text: string, owner: string, name: string) {
  const pkg = parseConfig(text, owner).packages.find(p => p.name === name);
  if (!pkg || !pkg.sparkle || pkg.paused) throw fail("choose an active app using Sparkle");
  return pkg;
}

type App = AppPackage & { sparkle: NonNullable<AppPackage["sparkle"]> };

export function rotatePlan(text: string, flow: string, owner: string, name: string, next?: { label: string; publicKey: string }) {
  const pkg = app(text, owner, name);
  const s = pkg.sparkle!;
  const entry = entryText(text, name);
  if (!entry) throw fail("cannot edit this package separately");
  const doc = parseDocument(entry);
  const field = (key: string) => [0, "sparkle", key];
  const before = parseConfig(text, owner);
  const labels = sparkleLabels(before);
  if (next) {
    if (s.next_key || !/^[a-z0-9]+$/.test(next.label) || labels.includes(next.label)) throw fail("choose an unused label for an app without a pending rotation");
    if (before.packages.some(p => p.sparkle && [p.sparkle.public_key, p.sparkle.next_public_key].includes(next.publicKey))) throw fail("the new key is already in use");
    doc.setIn(field("next_key"), next.label);
    doc.setIn(field("next_public_key"), next.publicKey);
  } else {
    if (!s.next_key || !s.next_public_key || s.next_key === s.key || s.next_public_key === s.public_key) throw fail("no distinct next key to promote");
    doc.setIn(field("key"), s.next_key);
    doc.setIn(field("public_key"), s.next_public_key);
    doc.deleteIn(field("next_key"));
    doc.deleteIn(field("next_public_key"));
  }
  const after = withEntryText(text, name, doc.toString({ lineWidth: 0, flowCollectionPadding: false }), owner);
  const keep = sparkleLabels(parseConfig(after, owner));
  for (const match of flow.matchAll(/SPARKLE_KEY_([A-Z0-9]+): /g)) {
    const label = match[1]!.toLowerCase();
    if (!labels.includes(label) && !keep.includes(label)) keep.push(label);
  }
  return { text: after, flow: patchSparkleEnv(flow, keep) };
}

function valid(key: string, bytes: Buffer, signature: string) {
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key, "base64")]);
  return verify(null, bytes, createPublicKey({ key: der, format: "der", type: "spki" }), Buffer.from(signature, "base64"));
}

export async function verifyTransition(gh: GitHub, pkg: App) {
  const s = pkg.sparkle;
  const r = await gh.json<Release>("GET", "/repos/" + pkg.repo + "/releases/latest");
  if (!s.next_public_key || r.draft || r.prerelease || parseTag(r.tag_name)?.pre !== null) throw fail("a published transition release is required");
  async function asset(name: string, limit: number) {
    const a = r.assets.find(x => x.name === name);
    if (!a || a.state !== "uploaded" || a.size > limit) throw fail("missing or oversized release asset");
    const bytes = await gh.downloadAsset(pkg.repo, a.id);
    if (bytes.length !== a.size || a.digest !== "sha256:" + createHash("sha256").update(bytes).digest("hex")) throw fail("release asset digest mismatch");
    return bytes;
  }
  const { content, length, signature } = extractFeed((await asset(s.feed, 1 << 20)).toString());
  if (length !== content.length || !valid(s.public_key, content, signature)) throw fail("the current key did not sign the feed");
  const xml = content.toString();
  const version = versionOf(r.tag_name);
  const name = dmgName(pkg, version);
  const url = "https://github.com/" + pkg.repo + "/releases/download/" + r.tag_name + "/" + name;
  const items = [...xml.matchAll(/<enclosure url="([^"]+)" length="(\d+)" type="application\/octet-stream" sparkle:edSignature="([^"]+)"\/>/g)];
  if (items.length !== 1 || items[0]![1] !== url ||
      !xml.includes("<sparkle:bundleIdentifier>" + pkg.bundle_id + "</sparkle:bundleIdentifier>") ||
      !xml.includes("<sparkle:shortVersionString>" + version + "</sparkle:shortVersionString>")) throw fail("the signed feed does not match the published app");
  const dmg = await asset(name, 2 ** 31 - 1);
  if (dmg.length !== Number(items[0]![2]) || !valid(s.next_public_key, dmg, items[0]![3]!)) throw fail("the next key did not sign the published DMG");
}

async function rotate(store: Store, name: string, file: string, label?: string) {
  const gh = await userGitHub();
  const { login } = await gh.json<{ login: string }>("GET", "/user");
  const hub = checkHub(await currentRepo(), login);
  const root = process.cwd();
  const head = await checkedMain(gh, hub, login, true);
  const text = await readHubFile(gh, hub, config, head);
  const flow = await readHubFile(gh, hub, FLOW, head);
  const unchanged = () => mustRead(config, config) === text && mustRead(FLOW, FLOW) === flow;
  if (!text || !flow || !unchanged()) throw fail("start with hub files matching main");
  const pkg = app(text, login, name);
  const signing = pkg.sparkle!;
  const secret = (key: string) => "SPARKLE_KEY_" + key.toUpperCase();
  const exists = (key: string) => or404(gh.json("GET", "/repos/" + hub + "/environments/tapster/secrets/" + secret(key)));
  await lockedEnvironment(gh, hub);
  if (!await exists(signing.key)) throw fail("missing current signing key");
  const key = label ? newSparkleKey() : undefined;
  const plan = rotatePlan(text, flow, login, name, label && key ? { label, publicKey: key.publicKey } : undefined);
  if (label && key) {
    const ref = signingRef(label);
    backupPath(file);
    if (await exists(label) || await store.exists(ref)) throw fail("this label already has a key");
    await store.save(ref, key.seed);
    const saved = await backup(store, file, key.seed);
    console.log("Verified backup. Save the code separately from " + saved.label + ".");
    await lockedEnvironment(gh, hub);
    if (await checkedMain(gh, hub, login, true) !== head || !unchanged() || await exists(label)) throw fail("the hub changed before upload");
    await setEnvSecret(hub, secret(label), saved.seed);
  } else {
    if (!signing.next_key || !await exists(signing.next_key)) throw fail("missing next signing key");
    if ((await recover(store, file)).publicKey !== signing.next_public_key) throw fail("the backup belongs to another key");
    const targets = isApp(pkg) ? [pkg] : toolImages(pkg).map(i => imageApp(pkg, i.platform));
    for (const target of targets) await verifyTransition(gh, { ...target, sparkle: target.sparkle! });
  }
  if (!unchanged() || await checkedMain(gh, hub, login, true) !== head) throw fail("hub changed during rotation");
  await writeInside(root, config, plan.text);
  await writeInside(root, FLOW, plan.flow);
  console.log(label ? "Review and merge the hub changes. Ship next_public_key as SUPublicEDKey, then run finish." : "Backup and both release signatures verified. Review and merge the hub changes. The old secret remains available.");
}

export async function sparkle(args: string[]) {
  const usage = () => new TapsterError("invalid arguments", sparkleHelp);
  const mode = args[0];
  const stdin = args.at(-1) === "--recovery-stdin";
  if (stdin && (process.stdin.isTTY || !["verify", "restore"].includes(mode ?? ""))) throw usage();
  const [, first, second, third, ...extra] = stdin ? args.slice(0, -1) : args;
  if (!mode || !first || extra.length) throw usage();
  if (mode === "info" && !second) {
    console.log(recoveryLabel(first));
    return;
  }
  const store = requireStore("Sparkle signing keys");
  if (mode === "backup" && second && !third) {
    const seed = await store.read(signingRef(first));
    if (!seed) throw fail("could not read that signing account");
    const result = await backup(store, second, seed);
    console.log("Verified backup. Keep a separate copy of the recovery code in " + result.label + ".");
  } else if ((mode === "restore" && second && !third) || (mode === "verify" && !second)) {
    let code: string | undefined;
    if (stdin) {
      let input = "";
      for await (const chunk of process.stdin) {
        input += chunk;
        if (input.length > 128) throw usage();
      }
      code = input.trim();
    }
    if (stdin && !code) throw usage();
    if (mode === "restore") await restore(store, first, second!, code);
    else await recover(store, first, code);
    console.log(mode === "restore" ? "Restored to a new signing account." : "Backup decrypted and signing test passed.");
  } else if (mode === "rotate" && NAME.test(first) && second && third) await rotate(store, first, third, second);
  else if (mode === "finish" && NAME.test(first) && second && !third) await rotate(store, first, second);
  else throw usage();
}
