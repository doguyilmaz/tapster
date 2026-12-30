import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CERT_LABEL, certificateLabels, certificateNames } from "../certificates";
import { type HubConfig, isApp, parseHub } from "../config";
import { GitHubError, TapsterError } from "../errors";
import { GitHub } from "../github";
import { readHubFile } from "../hubcommit";
import { checkedMain, lockedEnvironment, writeMain } from "../web/api/access";
import { decodeSparkleKey } from "../sparkle-key";
import { appJwt } from "../token";
import { TAPSTER } from "../version";
import { run } from "../run";
import { appFromManifest, openUrl } from "./appflow";
import { appInstallation, appManifest, storeApp } from "./hubapp";
import { type Certificate, type LabelNotary, checkKeyId, checkP8, inspectP12, labelNotary, labelNotaryRemoved, notaryKey, saveCertificate, saveNotary, verifyNotary } from "./apple";
import { doorbellRepos, rotateDoorbell, setupDoorbell } from "./doorbell";
import { currentRepo, deleteEnvSecret, hubEnv, setEnvSecret, setEnvVariable, userGitHub } from "./gh";
import { localStore, newSparkleKey, requireStore, sparkleAccount, sparkleRef } from "./keystore";
import { findGpg, finishLinuxRotation, linuxKeyAllowed, makeLinuxKey } from "./linuxkey";
import { cleanPath, readInput } from "./paths";
import { waitFor } from "./poll";
import { cronFor, everyFromFlow } from "./schedule";
import { FLOW, type HubLabels, PIN, type Schedule, hubFiles, hubLabels, patchCertificateEnv, patchSparkleEnv, pinState, sparkleLabels, sparklePin, workflowFiles } from "./hubfiles";
import { ask, askYes } from "./prompt";

export function initSteps(have: { vars: string[]; secrets: string[] }, mac: boolean): string[] {
  const v = new Set(have.vars);
  const s = new Set(have.secrets);
  const steps: string[] = [];
  if (!(v.has("TAPSTER_APP_ID") && v.has("TAPSTER_APP_SLUG"))) steps.push("app");
  else if (!s.has("TAPSTER_APP_PRIVATE_KEY")) steps.push("app-key");
  if (mac && !(v.has("TAPSTER_TEAM_ID") && s.has("MACOS_SIGN_P12") && s.has("MACOS_SIGN_PASSWORD"))) steps.push("certificate");
  if (mac && !["MACOS_NOTARY_KEY", "MACOS_NOTARY_KEY_ID", "MACOS_NOTARY_ISSUER_ID"].every((n) => s.has(n))) steps.push("notary");
  steps.push("files");
  return steps;
}

export const confirmed = (answer: string) => answer.trim().toLowerCase() === "yes";

export function doneSteps(steps: string[], mac: boolean): string[] {
  return ["app", "certificate", "notary"].filter((x) => !steps.includes(x) && (x === "app" ? !steps.includes("app-key") : mac));
}

export function privateHubError<T>(e: T, isPrivate: boolean): T | TapsterError {
  if (!(e instanceof GitHubError) || !isPrivate || ![403, 404, 422].includes(e.status)) return e;
  return new TapsterError(
    "GitHub refused environments on this private hub",
    "Environments and their secrets need a public hub or GitHub Pro. Make the hub public or upgrade at https://github.com/settings/billing, then run tapster init again.",
  );
}

export function keyPins(config: HubConfig, label: string, publicKey: string): string[] {
  const users: string[] = [];
  for (const p of config.packages) {
    const pinned = p.sparkle?.key === label ? p.sparkle.public_key : p.sparkle?.next_key === label ? p.sparkle.next_public_key : undefined;
    if (pinned === undefined) continue;
    if (pinned !== publicKey) throw new TapsterError(`${p.name} pins ${pinned} for ${label}, but this key's public half is ${publicKey}`, "Pick the keychain account of the key the app ships with or fix tapster.yml.");
    users.push(p.name);
  }
  return users;
}

export function certificateUsers(config: HubConfig, label: string): string[] {
  const users = config.packages.filter((p) => p.certificate === label).map((p) => p.name);
  if (users.length === 0) throw new TapsterError(`no package in tapster.yml signs with the certificate ${label}`, `Add certificate: ${label} to the packages that should use it first.`);
  return users;
}

async function checkInstallation(appId: string, pem: string, owner: string, hub: string, slug: string): Promise<void> {
  console.log("Waiting up to 10 minutes until the App is installed; tapster continues by itself once you choose Install.");
  const found = await waitFor(async () => {
    const state = await appInstallation(appId, pem, owner, hub).catch(() => null);
    return state?.id ? state : null;
  });
  if (found === null) {
    console.log(`The App is not installed yet. Install it at https://github.com/apps/${slug}/installations/new; tapster add links there for each project too.`);
    return;
  }
  if (found.onHub) console.log(`The App is installed on ${hub}. Remove ${hub} from it at https://github.com/settings/installations/${found.id}; the hub refuses to run until you do.`);
}

async function createApp(owner: string, hub: string): Promise<void> {
  console.log("GitHub creates a private App for your hub; it lets the hub publish your projects' releases. Confirm it on the page that opens.");
  const created = await appFromManifest((redirect) => appManifest(owner, hub, redirect), {
    what: "your tapster App",
    title: "Create your tapster App",
    lead: `GitHub asks you to confirm a private App on your account. ${hub} uses it to publish the releases of the projects you install it on.`,
    key: `GitHub hands the App's private key to tapster in your terminal, once. tapster stores it as a secret of the tapster environment in ${hub}. It goes nowhere else and no one else receives it.`,
    done: "Your tapster App is created",
    next: [
      `tapster stores the App's ID and key in ${hub} and opens the App's install page in a new tab.`,
      `There, choose "Only select repositories" and pick the projects tapster should publish. Never pick ${hub}: it holds your signing keys.`,
      'Click "Install". tapster notices within seconds and continues.',
    ],
    again: "tapster init",
  }, owner);
  await storeApp(hub, created);
  console.log("Stored the App and its key in the hub. Now install it: choose \"Only select repositories\" and pick the projects tapster should publish.");
  console.log(`Never pick ${hub}: the App can write to every repository it is installed on. The hub holds your signing keys. tapster add can also install it on a project later.`);
  openUrl(`https://github.com/apps/${created.slug}/installations/new`);
  await checkInstallation(String(created.id), created.pem, owner, hub, created.slug);
}

export function appKeyFingerprint(pem: string): string {
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new TapsterError("that file is not a private key", "Use the .pem file GitHub downloaded when you generated the key.");
  }
  if (key.asymmetricKeyType !== "rsa") throw new TapsterError("that file is not a GitHub App key", "Use the .pem file GitHub downloaded when you generated the key.");
  const der = createPublicKey(key).export({ type: "spki", format: "der" });
  return `SHA256:${createHash("sha256").update(der).digest("base64")}`;
}

async function rotateAppKey(gh: GitHub, hub: string): Promise<void> {
  const vars = await gh.json<{ variables: { name: string; value: string }[] }>("GET", `/repos/${hub}/environments/tapster/variables`);
  const appId = vars.variables.find((v) => v.name === "TAPSTER_APP_ID")?.value;
  const slug = vars.variables.find((v) => v.name === "TAPSTER_APP_SLUG")?.value;
  if (!appId || !slug) throw new TapsterError("the hub has no App yet", "Run tapster init first.");
  console.log(`Open the App's settings, scroll to "Private keys" and click "Generate a private key":`);
  openUrl(`https://github.com/settings/apps/${slug}`);
  const path = cleanPath(await ask("Path of the downloaded .pem file (drag it here): "));
  const pem = (await readInput(path, "the .pem file")).toString("utf8");
  const fingerprint = appKeyFingerprint(pem);
  await new GitHub(appJwt(appId, pem)).json("GET", "/app").catch(() => {
    throw new TapsterError("that key does not belong to the hub's App", `Generate the key on https://github.com/settings/apps/${slug}.`);
  });
  await setEnvSecret(hub, "TAPSTER_APP_PRIVATE_KEY", pem);
  console.log(`Stored the new key (${fingerprint}).`);
  await checkInstallation(appId, pem, hub.split("/")[0]!, hub, slug);
  console.log(`Now delete every other key on that page so the old one stops working. Then delete ${path}.`);
}

// The prompts and Apple's check of a notary key; tests replace them.
export type StoreIO = { ask: typeof ask; verify: typeof verifyNotary };
const PROMPTS: StoreIO = { ask, verify: verifyNotary };

// label null stores the hub's own certificate. beforeSave runs once the .p12 is checked and before anything is stored.
async function storeCertificate(hub: string, label: string | null = null, io = PROMPTS, beforeSave: (cert: Certificate) => Promise<void> = async () => {}): Promise<Certificate> {
  console.log(`Apple certificate${label === null ? "" : ` ${label}`}: a Developer ID Application certificate exported as .p12. In Keychain Access, open My Certificates,`);
  console.log("right-click \"Developer ID Application: ...\", choose Export and save it as .p12 with a password. Create one at");
  console.log("https://developer.apple.com/account/resources/certificates if you have none. It stays in your hub's secrets only.");
  const path = cleanPath(await io.ask(".p12 file (drag it here): "));
  const data = await readInput(path, "the .p12 file");
  const password = await io.ask(".p12 password: ", true);
  const cert = await inspectP12(data, password);
  await beforeSave(cert);
  await saveCertificate(hub, data, password, cert, label);
  console.log(`Certificate${label === null ? "" : ` ${label}`} stored for team ${cert.team}. It expires on ${cert.expires}; the hub warns 30 days before.`);
  return cert;
}

// label null stores the hub's notarization key; a label stores the key of that certificate's team.
async function storeNotary(hub: string, label: string | null = null, io = PROMPTS): Promise<void> {
  console.log(`Notarization key${label === null ? "" : ` for the certificate ${label}`}: an App Store Connect API key. In App Store Connect open Users and Access, Integrations,`);
  console.log("App Store Connect API, Team Keys; create a key with Developer access and download AuthKey_<id>.p8 (Apple offers");
  console.log("the download once). The Key ID is in the list and the Issuer ID above it. It stays in your hub's secrets only.");
  const path = cleanPath(await io.ask(".p8 file (drag it here): "));
  const p8 = await readInput(path, "the .p8 file");
  checkP8(p8);
  const keyId = checkKeyId(await io.ask("Key ID: "));
  const key = notaryKey(p8, keyId, await io.ask("Issuer ID: "));
  console.log((await io.verify(key)) ? "Apple accepted the key." : "Not on macOS, so the key is checked at the first release instead.");
  await saveNotary(hub, key, label);
  console.log(`Notarization key${label === null ? "" : ` for the certificate ${label}`} stored. You may delete ${path} once you keep a backup.`);
}

export const HUB_RULESET = {
  name: "tapster main",
  target: "branch",
  enforcement: "active",
  bypass_actors: [] as { actor_id: number; actor_type: string; bypass_mode: string }[],
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] as string[] } },
  rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
};

export async function protectHub(gh: GitHub, hub: string, isPrivate: boolean): Promise<void> {
  try {
    await gh.json("PUT", `/repos/${hub}/environments/tapster`, { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
  } catch (e) {
    throw privateHubError(e, isPrivate);
  }
  const policies = await gh.json<{ branch_policies: { id: number; name: string }[] }>("GET", `/repos/${hub}/environments/tapster/deployment-branch-policies`);
  for (const p of policies.branch_policies.filter((x) => x.name !== "main")) {
    await gh.json("DELETE", `/repos/${hub}/environments/tapster/deployment-branch-policies/${p.id}`);
  }
  if (!policies.branch_policies.some((p) => p.name === "main")) {
    await gh.json("POST", `/repos/${hub}/environments/tapster/deployment-branch-policies`, { name: "main", type: "branch" });
  }
  await gh.json("PUT", `/repos/${hub}/actions/permissions/workflow`, { default_workflow_permissions: "read", can_approve_pull_request_reviews: false });
  await gh.json("PUT", `/repos/${hub}/actions/permissions`, { enabled: true, allowed_actions: "selected", sha_pinning_required: true });
  await gh.json("PUT", `/repos/${hub}/actions/permissions/selected-actions`, { github_owned_allowed: true, verified_allowed: false, patterns_allowed: ["doguyilmaz/tapster@*"] });
  const existing = (await gh.json<{ id: number; name: string }[]>("GET", `/repos/${hub}/rulesets`)).find((r) => r.name === HUB_RULESET.name);
  if (existing) await gh.json("PUT", `/repos/${hub}/rulesets/${existing.id}`, HUB_RULESET);
  else await gh.json("POST", `/repos/${hub}/rulesets`, HUB_RULESET);
}

function hubConfig(dir: string, hub: string): HubConfig {
  const path = join(dir, "tapster.yml");
  if (!existsSync(path)) throw new TapsterError("tapster.yml is missing", "Run tapster init in the hub first.");
  const { config, invalid } = parseHub(readFileSync(path, "utf8"), hub.split("/")[0]!);
  for (const i of invalid) console.log(`note: ${i.name} in tapster.yml is invalid and left out: ${i.reason}`);
  return config;
}

async function writeWorkflow(gh: GitHub, dir: string, labels: HubLabels, flag: string | null, schedule: Schedule): Promise<void> {
  const flow = await workflowFiles(gh, async (path) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : null), labels, flag, schedule);
  await mkdir(join(dir, ".github/workflows"), { recursive: true });
  for (const f of flow.files) await writeFile(join(dir, f.path), f.content);
  console.log(`wrote ${flow.files.map((f) => f.path).join(" and ")} from the template, ${flow.change}; hand edits are replaced`);
  for (const n of flow.notes) console.log(n);
}

// The hub's tapster.yml on main: a hub clone may be on another branch or behind.
async function mainConfig(gh: GitHub, hub: string): Promise<HubConfig> {
  const text = await readHubFile(gh, hub, "tapster.yml", "main");
  if (text === null) throw new TapsterError(`${hub} has no tapster.yml on main`, "Run tapster init in the hub first.");
  return parseHub(text, hub.split("/")[0]!).config;
}

// Stores a Sparkle key in the hub and passes it to the sparkle step of the workflow on main, whether or not an entry
// uses it yet, so storing the key and merging the entry may happen in either order.
export async function storeSparkleSecret(gh: GitHub, hub: string, label: string, seed: string): Promise<"committed" | "unchanged"> {
  const owner = hub.split("/")[0]!;
  await lockedEnvironment(gh, hub);
  await checkedMain(gh, hub, owner);
  await setEnvSecret(hub, `SPARKLE_KEY_${label.toUpperCase()}`, seed);
  return writeMain(gh, hub, owner, async (_, read) => {
    const [flow, text] = await Promise.all([read(FLOW), read("tapster.yml")]);
    if (flow === null) throw new TapsterError(`${FLOW} is missing on main`, "Run tapster init --workflow in the hub first.");
    const passed = [...flow.matchAll(/SPARKLE_KEY_([A-Z0-9]+): /g)].map((m) => m[1]!.toLowerCase());
    const next = patchSparkleEnv(flow, [...new Set([...passed, ...(text === null ? [] : sparkleLabels(parseHub(text, owner).config)), label])]);
    return { message: `Pass the Sparkle key ${label} to the hub workflow`, files: next === flow ? [] : [{ path: FLOW, content: next }] };
  });
}

async function storeSparkle(gh: GitHub, hub: string, label: string, seed: string): Promise<void> {
  const passed = await storeSparkleSecret(gh, hub, label, seed);
  console.log(`Stored SPARKLE_KEY_${label.toUpperCase()} in the hub${passed === "committed" ? ` and passed it to the sparkle step of ${FLOW} on main` : ""}.`);
}

const checkLabel = (label: string) => {
  if (!/^[a-z0-9]+$/.test(label)) throw new TapsterError(`${label} is not a valid label`, "Use lowercase letters and digits, as in sparkle.key.");
};

// Stores the keychain's Sparkle key of account under label and returns its public key. Without an account, it is the
// one whose key tapster.yml pins for the label.
export async function storeSparkleKey(gh: GitHub, hub: string, label: string, named: string | null): Promise<string> {
  checkLabel(label);
  const config = await mainConfig(gh, hub);
  const pin = sparklePin(config, label);
  const store = localStore();
  const account = named ?? (pin ? await sparkleAccount(store, label, pin) : (await store?.exists(sparkleRef(label))) ? label : null) ?? "ed25519";
  console.log("macOS asks whether tapster may read the Sparkle key from your keychain; choose Allow.");
  const read = await run("security", ["find-generic-password", "-s", "https://sparkle-project.org", "-a", account, "-w"], { allowFail: true });
  if (read.code !== 0) throw new TapsterError(`the login keychain gave no Sparkle key for the account ${account}`, "Choose Allow when macOS asks. If the key has another account, pass it with --account.");
  const text = read.stdout.trim();
  const key = decodeSparkleKey(text);
  const users = keyPins(config, label, key.publicKey);
  console.log(users.length ? `The key ${key.publicKey} signs updates for ${users.join(", ")}.` : `No entry in ${hub}'s tapster.yml uses ${label} yet. Its public key, ${key.publicKey}, goes in the app's entry as sparkle.public_key.`);
  console.log("Keep a separate copy. Losing the key can interrupt automatic updates.");
  console.log(`To make an encrypted backup, run tapster sparkle backup ${account} <file> in another terminal.`);
  const backup = await ask("Do you keep an offline backup of this key? Type yes to store it in the hub: ");
  if (!confirmed(backup)) throw new TapsterError("no offline backup confirmed", "Use tapster sparkle backup to create an encrypted copy and save the recovery code separately.");
  await storeSparkle(gh, hub, label, text);
  return key.publicKey;
}

// Offers to store the key an app was just added with, when this computer's keychain holds it.
export async function offerSparkleKey(gh: GitHub, hub: string, gap: SparkleGap, io = { store: localStore(), askYes, save: storeSparkleKey }): Promise<void> {
  const account = gap.publicKey ? await sparkleAccount(io.store, gap.label, gap.publicKey) : null;
  if (!account) return;
  if (!(await io.askYes(`\nYour keychain holds the Sparkle key ${gap.label}. Store it in the hub now? [Y/n] `))) return;
  try {
    await io.save(gh, hub, gap.label, account);
  } catch (e) {
    if (!(e instanceof TapsterError)) throw e;
    console.log(`The Sparkle key was not stored: ${e.reason}. ${e.fix}`);
  }
}

// Creates a Sparkle key in the keychain and stores it in the hub once the user keeps an offline copy.
export async function createSparkleKey(gh: GitHub, hub: string, label: string): Promise<SparkleKeyFor> {
  checkLabel(label);
  const config = await mainConfig(gh, hub);
  const users = config.packages.filter((p) => p.sparkle?.key === label || p.sparkle?.next_key === label);
  if (users.length) {
    throw new TapsterError(`${users.map((p) => p.name).join(", ")} already sign with the Sparkle key ${label}`, "A new key needs a new label. To change an app's key, follow Rotate a Sparkle key in the tapster docs (Mac apps with Sparkle).");
  }
  const store = requireStore("the Sparkle key");
  const ref = sparkleRef(label);
  if (await store.exists(ref)) {
    throw new TapsterError(`your keychain already has a Sparkle key for the account ${label}`, `Store that one with tapster init --sparkle ${label} --account ${label} or pick another label.`);
  }
  const key = newSparkleKey();
  await store.save({ ...ref, comment: `Public key (SUPublicEDKey value) for this key is: ${key.publicKey}` }, key.seed);
  console.log(`Saved a new Sparkle key in your ${store.kind === "keychain" ? "login keychain" : "keyring"} under the account ${label}. Sparkle's own tools find it there. macOS asks you before any app reads it.`);
  console.log(`Its public key is ${key.publicKey}. Put it in the app as SUPublicEDKey and in tapster.yml as sparkle.public_key.`);
  console.log(`In another terminal run tapster sparkle backup ${label} <file>. Save the encrypted file offline and the recovery code separately.`);
  if (!confirmed(await ask("Type yes once you keep an offline copy, to store the key in the hub: "))) {
    console.log(`Not stored in the hub yet. Once you keep a copy, run tapster init --sparkle ${label} --account ${label}.`);
    return { publicKey: key.publicKey, stored: false };
  }
  await storeSparkle(gh, hub, label, key.seed);
  return { publicKey: key.publicKey, stored: true };
}

// A Sparkle key an entry names that the hub does not hold. publicKey is null while the entry has a placeholder.
export type SparkleGap = { label: string; publicKey: string | null };

export type SparkleKeyFor = { publicKey: string; stored: boolean };

// The Sparkle key label: the keychain's when it has one, otherwise a new one.
export async function sparkleKeyFor(gh: GitHub, hub: string, label: string): Promise<SparkleKeyFor> {
  const store = requireStore("the Sparkle key");
  if (await store.exists(sparkleRef(label))) return { publicKey: await storeSparkleKey(gh, hub, label, label), stored: true };
  return createSparkleKey(gh, hub, label);
}

// Stores the certificate of the packages with certificate: <label> (or with notaryOnly only its team's notary key)
// and passes the label's secrets to the sign steps of the clone's workflow.
export async function storeCertificateFor(gh: GitHub, dir: string, hub: string, label: string, notaryOnly: boolean, io = PROMPTS): Promise<void> {
  const config = hubConfig(dir, hub);
  const users = certificateUsers(config, label);
  const path = join(dir, FLOW);
  if (!existsSync(path)) throw new TapsterError(`${FLOW} is missing`, "Run tapster init --workflow first.");
  const before = readFileSync(path, "utf8");
  const after = patchCertificateEnv(before, certificateLabels(config));
  console.log(`The certificate ${label} signs ${users.join(", ")}.`);
  const vars = await hubEnv(gh, hub, "variables");
  const secrets = (await hubEnv(gh, hub, "secrets")).map((s) => s.name);
  const n = certificateNames(label);
  const hubNames = certificateNames(null);
  if (notaryOnly) {
    const team = vars.find((v) => v.name === n.team)?.value;
    if (team) console.log(`tapster notarizes it with an App Store Connect key of team ${team}, the team of the certificate ${label}.`);
    await storeNotary(hub, label, io);
  } else {
    // The label's keys that cannot serve the new certificate go before the certificate is stored. Were one to survive a
    // failed delete, a second run would find the new team stored and take the old team's key for the new team's.
    const judged = { plan: "hub" as LabelNotary };
    const cert = await storeCertificate(hub, label, io, async (c) => {
      judged.plan = labelNotary(label, c.team, vars, secrets);
      const gone = labelNotaryRemoved(label, judged.plan, secrets);
      for (const s of gone) await deleteEnvSecret(hub, s);
      if (!gone.length) return;
      console.log(
        judged.plan === "stale"
          ? `Removed the notarization key stored for ${label}: it would win over the hub's key and may belong to another team.`
          : `Removed the notarization key stored for ${label}: it may belong to another team than the new certificate's team ${c.team}.`,
      );
    });
    const plan = judged.plan;
    if (plan === "kept") {
      if (vars.find((v) => v.name === n.team)?.value === cert.team) console.log(`The notarization key stored for ${label} belongs to team ${cert.team} too, so it stays.`);
      else console.log(`The notarization key stored for ${label} stays, since the hub has no notarization key of its own. It should belong to team ${cert.team}.`);
    } else if (plan === "needed") {
      const hubTeam = vars.find((v) => v.name === hubNames.team)?.value;
      const other = hubTeam && hubTeam !== cert.team ? `, not to the hub's team ${hubTeam}` : "";
      console.log(`The certificate ${label} belongs to team ${cert.team}${other}. tapster notarizes it with an App Store Connect key of team ${cert.team}.`);
      await storeNotary(hub, label, io);
    } else {
      console.log(`The hub's notarization key notarizes it too, since both belong to team ${cert.team}.`);
      if (![hubNames.notaryKey, hubNames.notaryKeyId, hubNames.notaryIssuer].every((s) => secrets.includes(s))) console.log("The hub has no notarization key yet; store it with tapster init --rotate notary.");
    }
  }
  // An Action from before certificate labels refuses the entries that name one, so the workflow's pin has to move too.
  if (pinState(before, TAPSTER, null) === "older") {
    console.log(`The hub workflow runs tapster ${PIN.exec(before)![2]}, older than this tapster v${TAPSTER.version}. An older tapster may refuse entries with certificate:, so run tapster init --workflow too.`);
  }
  if (after === before) {
    console.log(`${FLOW} already passes the certificate ${label}.`);
    return;
  }
  await writeFile(path, after);
  console.log(`updated the sign steps in ${FLOW}`);
  console.log("Review and commit the workflow change, then push.");
}

async function setupLinux(gh: GitHub, dir: string, hub: string, rotate: boolean): Promise<void> {
  const config = hubConfig(dir, hub);
  const secrets = (await hubEnv(gh, hub, "secrets")).map((x) => x.name);
  linuxKeyAllowed(secrets, rotate);
  const store = requireStore("the Linux signing key");
  const gpg = await findGpg();
  if (!gpg) throw new TapsterError("gpg is not installed", "Install it with brew install gnupg, then run this again.");
  if (rotate && store.kind === "keychain") console.log("macOS asks whether tapster may read the previous key from your keychain; choose Allow.");
  const made = await makeLinuxKey(gh, hub, { gpg, store, rotate });
  console.log("GitHub Pages serves the hub from GitHub Actions.");
  console.log(`Stored the Linux key (fingerprint ${made.fingerprint}) in the hub and in your ${store.kind === "keychain" ? "login keychain" : "keyring"} as "tapster-linux-key".`);
  if (made.previous === "kept") console.log("The previous key keeps signing next to the new one, so apt and dnf users can fetch the new key. Once they have, run tapster init --rotate linux --finish.");
  if (made.previous === "missing") console.log("The previous key is not in your keychain, so apt and dnf users must fetch the new key before they can update.");
  if (!config.packages.some((p) => !isApp(p) && p.linux)) console.log("No package sets linux: true yet; add it to the CLI packages that should ship to apt and dnf.");
}

async function finishRotation(gh: GitHub, hub: string): Promise<void> {
  if (await finishLinuxRotation(gh, hub, localStore())) console.log("The previous Linux key no longer signs; apt and dnf trust only the new one from the next run.");
  else console.log("No Linux key rotation is running, so there is nothing to finish.");
}

async function writeFiles(gh: GitHub, dir: string, hub: string, flag: string | null, schedule: Schedule): Promise<void> {
  const local = async (path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : null);
  const plan = await hubFiles(gh, hub, local, flag, schedule);
  for (const f of plan.files) {
    await mkdir(join(dir, f.path, ".."), { recursive: true });
    await writeFile(join(dir, f.path), f.content);
    console.log(f.path === FLOW ? `wrote ${FLOW} from the template, ${plan.change}; hand edits in it are replaced` : `wrote ${f.path}`);
  }
  for (const n of plan.notes) console.log(n);
}

async function hubState(gh: GitHub, hub: string): Promise<{ vars: string[]; secrets: string[]; private: boolean }> {
  const names = async (kind: "variables" | "secrets") => {
    try {
      const res = await gh.json<Record<string, { name: string }[]>>("GET", `/repos/${hub}/environments/tapster/${kind}?per_page=100`);
      return (res[kind] ?? []).map((x) => x.name);
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return [];
      throw e;
    }
  };
  return { vars: await names("variables"), secrets: await names("secrets"), private: (await gh.getRepo(hub)).private };
}

function takeOption(argv: string[], name: string): { value: string | null; rest: string[] } {
  const at = argv.indexOf(name);
  if (at < 0) return { value: null, rest: argv };
  return { value: argv[at + 1] ?? "", rest: argv.filter((_, i) => i !== at && i !== at + 1) };
}

export type InitAction =
  | { kind: "setup" }
  | { kind: "rotate"; what: "app" | "certificate" | "notary" | "doorbell" | "linux" | "linux-finish" }
  | { kind: "doorbell" }
  | { kind: "linux" }
  | { kind: "sparkle"; label: string; account: string | null }
  | { kind: "sparkle-new"; label: string }
  | { kind: "certificate"; label: string; notaryOnly: boolean }
  | { kind: "workflow" };

const INIT_USAGE = "Run tapster init --help for the options.";

export function certificateLabel(label: string): string {
  if (label === "id") throw new TapsterError("the label id is reserved", "MACOS_NOTARY_KEY_ID already names the hub's key, so pick another label for certificate in tapster.yml.");
  if (!CERT_LABEL.test(label)) throw new TapsterError(`${label} is not a valid label`, "Use up to 40 lowercase letters and digits, as in certificate in tapster.yml.");
  return label;
}

export function initAction(args: string[]): InitAction {
  const [a, b, c, d] = args;
  if (args.length === 0) return { kind: "setup" };
  if (a === "--rotate" && args.length === 2 && ["app", "certificate", "notary", "doorbell", "linux"].includes(b ?? "")) return { kind: "rotate", what: b as "app" };
  if (a === "--rotate" && b === "linux" && c === "--finish" && args.length === 3) return { kind: "rotate", what: "linux-finish" };
  if (a === "--doorbell" && args.length === 1) return { kind: "doorbell" };
  if (a === "--linux" && args.length === 1) return { kind: "linux" };
  if (a === "--workflow" && args.length === 1) return { kind: "workflow" };
  if (a === "--sparkle" && b && !b.startsWith("-")) {
    if (args.length === 2) return { kind: "sparkle", label: b, account: null };
    if (c === "--new" && args.length === 3) return { kind: "sparkle-new", label: b };
    if (c === "--account" && d && args.length === 4) return { kind: "sparkle", label: b, account: d };
  }
  if (a === "--certificate") {
    if (!b || b.startsWith("-")) throw new TapsterError("--certificate needs a label", "Name the label the packages use, as in tapster init --certificate acme.");
    if (args.length === 2) return { kind: "certificate", label: certificateLabel(b), notaryOnly: false };
    if (c === "--notary" && args.length === 3) return { kind: "certificate", label: certificateLabel(b), notaryOnly: true };
  }
  throw new TapsterError(`unknown option ${args.join(" ")}`, INIT_USAGE);
}

function flowEvery(dir: string): number {
  const flow = join(dir, FLOW);
  return (existsSync(flow) && everyFromFlow(readFileSync(flow, "utf8"))) || 10;
}

export async function init(argv: string[]): Promise<void> {
  const pinned = takeOption(argv, "--tapster");
  const timed = takeOption(pinned.rest, "--every");
  const flag = pinned.value;
  const every = timed.value === null ? null : Number(timed.value);
  const action = initAction(timed.rest);
  if (every !== null) cronFor(every);
  if ((flag !== null || every !== null) && action.kind !== "setup" && action.kind !== "workflow") {
    throw new TapsterError("--tapster and --every go only with tapster init or init --workflow", "Those are the commands that write the workflow.");
  }
  const dir = process.cwd();
  const hub = await currentRepo(dir);
  const gh = await userGitHub();
  if (action.kind === "rotate") {
    if (action.what === "app") return rotateAppKey(gh, hub);
    if (action.what === "certificate") {
      await storeCertificate(hub);
      return;
    }
    if (action.what === "notary") return storeNotary(hub);
    if (action.what === "doorbell") return rotateDoorbell(gh, hub, flowEvery(dir));
    if (action.what === "linux-finish") return finishRotation(gh, hub);
    return setupLinux(gh, dir, hub, true);
  }
  if (action.kind === "doorbell") {
    hubConfig(dir, hub);
    return setupDoorbell(gh, hub, doorbellRepos(readFileSync(join(dir, "tapster.yml"), "utf8"), hub.split("/")[0]!), flowEvery(dir));
  }
  if (action.kind === "linux") return setupLinux(gh, dir, hub, false);
  if (action.kind === "sparkle-new") return void (await createSparkleKey(gh, hub, action.label));
  if (action.kind === "sparkle") return void (await storeSparkleKey(gh, hub, action.label, action.account));
  if (action.kind === "certificate") return storeCertificateFor(gh, dir, hub, action.label, action.notaryOnly);
  if (action.kind === "workflow") return writeWorkflow(gh, dir, hubLabels(hubConfig(dir, hub)), flag, { every, isPrivate: (await gh.getRepo(hub)).private });
  const have = await hubState(gh, hub);
  await protectHub(gh, hub, have.private);
  const hasApple = have.vars.includes("TAPSTER_TEAM_ID") || have.secrets.includes("MACOS_NOTARY_KEY");
  const mac = hasApple || (await askYes("Will this hub sign software for macOS (Mac apps or CLI tools with macOS builds)? [Y/n] "));
  const steps = initSteps(have, mac);
  const done = doneSteps(steps, mac);
  if (done.length) console.log(`Already done: ${done.join(", ")}. To redo one, run tapster init --rotate <name>.`);
  for (const step of steps) {
    if (step === "app") await createApp(hub.split("/")[0]!, hub);
    if (step === "app-key") await rotateAppKey(gh, hub);
    if (step === "certificate") await storeCertificate(hub);
    if (step === "notary") await storeNotary(hub);
    if (step === "files") await writeFiles(gh, dir, hub, flag, { every, isPrivate: have.private });
  }
  if (!mac) console.log("Skipped the Apple credentials. Add them later with tapster init --rotate certificate and tapster init --rotate notary.");
  console.log("\nDone. Review and commit the new files, push, then run tapster add in each project.");
}
