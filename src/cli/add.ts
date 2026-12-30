import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { basename, join } from "node:path";
import { isMap, isSeq, parse, parseDocument, type Scalar, YAMLMap } from "yaml";
import { appFromProjectYml, bundleIdOf, feedName, helpersOf, literal } from "../appsource";
import { type EntrySources, deriveUpdate, draftApp } from "../entryupdate";
import { readHubFile } from "../hubcommit";
import { entryText, entryWithCertificate } from "../hubentry";
import { CERT_LABEL } from "../certificates";
import { changeText } from "../web/steps";
import { openPull } from "../web/api/entry";
import { BUNDLE_ID, NAME, appName } from "../config";
import { GitHubError, TapsterError } from "../errors";
import { changedPaths, checkRevision } from "../web/git";
import { readGit } from "../clone";
import { run, runPath } from "../run";
import type { GitHub } from "../github";
import { parsePlist } from "../plist";
import { PROJECT_FILE, readProjectApp } from "../project-app";
import { descProblems } from "../render";
import { createProtection } from "../rulesets";
import { sparkleSecret } from "../sparkle-key";
import { ringStep } from "./doorbell";
import pinsJson from "../../templates/pins.json";
import appTemplate from "../../templates/project/app-release.yml" with { type: "text" };
import bunTemplate from "../../templates/project/bun-release.yml" with { type: "text" };
import { currentRepo, hubEnv, setEnvSecret, setRepoVariable, userGitHub } from "./gh";
import { removeTemp, tempDir } from "./temp";
import { highestTag, nextTag, releasableParent, tagCommand } from "../web/status";
import { headOf, releaseTriggers, withParentTag } from "../web/api/status";
import { type HubEntry, YAML_OUT, appInstallUrl, autoTagSteps, goreleaserCask, hasHomebrew, keepStyle, binName, bunEntry, descriptionNote, entryExtras, goEntry, hubEntries, hubFacts, hubName, installSentence, proposeEntry, proposeUpdate, releaseEntry, releaseSecrets, repoTags, tagRefs, withoutMac } from "./hubpr";
import { ask, askYes } from "./prompt";
import { type SparkleGap, offerSparkleKey, sparkleKeyFor } from "./init";
import { mustRead, readRegular, readSmall, writeInside } from "./paths";
import { AUTO_FILE, autoMode, autoSource, autoWorkflow, checkAutoReleaseWorkflow, type AutoMode, type AutoSource } from "./auto";

type Pins = typeof pinsJson;

export function adaptGoreleaser(text: string): { text: string; notes: string[] } {
  const doc = parseDocument(text);
  const notes: string[] = [];
  doc.setIn(["release", "draft"], true);
  notes.push("release.draft: true; the tapster hub publishes after signing");
  doc.setIn(["checksum", "name_template"], "checksums.txt");
  notes.push("checksum.name_template: checksums.txt; the hub reads this name");
  for (const key of ["notarize", "homebrew_casks", "brews", "scoops"]) {
    if (doc.has(key)) {
      doc.delete(key);
      notes.push(`removed ${key}; the hub does this now`);
    }
  }
  return { text: keepStyle(text, doc.toString(YAML_OUT)), notes };
}

const jobMap = (job: { value: unknown }) => job.value as YAMLMap;
const RING_NAME = "Ring the tapster hub";
const MOVES = /git\/refs\/heads\/|git push\b[^\n]*refs\/heads\//;

function branchMoves(jobs: YAMLMap): string[] {
  const found: string[] = [];
  for (const job of jobs.items) {
    const steps = jobMap(job).get("steps");
    if (!isSeq(steps)) continue;
    for (const st of steps.items) {
      const run = isMap(st) ? String(st.get("run") ?? "") : "";
      if (MOVES.test(run)) found.push(String((st as YAMLMap).get("name") ?? run.trim().split("\n")[0]));
    }
  }
  return found.map((s) => `the step "${s}" moves a branch, which the branch rules now refuse to the workflow's token; see "A branch that follows releases" in the GoReleaser guide`);
}

export function adaptReleaseWorkflow(text: string, attestSha: string, attestTag: string): { text: string; notes: string[] } {
  const doc = parseDocument(text);
  const notes: string[] = [];
  const jobs = doc.get("jobs");
  if (!isMap(jobs)) throw new TapsterError("the release workflow has no jobs", "Add the GoReleaser job first.");
  notes.push(...branchMoves(jobs));
  const triggers = releaseTriggers(text);
  if (triggers.length) notes.push(`the release workflow also starts on ${triggers.join(" and ")}, so merging such a change starts a release; merge those only once the hub entry is merged and the App reaches the project`);
  for (const job of jobs.items) {
    const steps = (job.value as YAMLMap).get("steps");
    if (!isSeq(steps)) continue;
    const index = steps.items.findIndex((s) => isMap(s) && String(s.get("uses") ?? "").startsWith("goreleaser/goreleaser-action"));
    if (index === -1) continue;
    const step = steps.items[index] as YAMLMap;
    const env = step.get("env");
    if (isMap(env)) {
      for (const item of [...env.items]) {
        const key = String((item.key as { value?: unknown }).value ?? item.key);
        if (/^(MACOS_|HOMEBREW_TAP_)/.test(key)) {
          env.delete(key);
          notes.push(`removed ${key} from the GoReleaser step`);
        }
      }
    }
    const already = steps.items.some((st) => isMap(st) && String(st.get("uses") ?? "").startsWith("actions/attest-build-provenance@"));
    const map = jobMap(job);
    const own = map.get("permissions");
    const top = doc.get("permissions");
    const base = own ?? top;
    if (base !== "write-all") {
      const merged: Record<string, string> = isMap(base) ? (base.toJSON() as Record<string, string>) : {};
      map.set("permissions", doc.createNode({ ...merged, contents: "write", "id-token": "write", attestations: "write" }));
    }
    if (already) notes.push("the attestation step is already there; permissions checked");
    else {
      const attest = doc.createNode({ name: "Attest the archives for tapster", uses: `actions/attest-build-provenance@${attestSha}`, if: "${{ !github.event.repository.private }}", with: { "subject-checksums": "dist/checksums.txt" } });
      (attest.get("uses", true) as Scalar).comment = ` ${attestTag}`;
      steps.items.splice(index + 1, 0, attest as never);
      notes.push(`added the attestation step (actions/attest-build-provenance ${attestTag}) and its permissions`);
    }
    if (!steps.items.some((st) => isMap(st) && st.get("name") === RING_NAME)) {
      steps.items.push(doc.createNode((parse(ringStep(0)) as unknown[])[0]) as never);
      notes.push("added the step that rings the hub's doorbell after the draft is open");
    }
    return { text: keepStyle(text, doc.toString(YAML_OUT)), notes };
  }
  throw new TapsterError("no GoReleaser step found in the release workflow", "tapster add edits the job that runs goreleaser/goreleaser-action.");
}


export function addRingStep(text: string): string | null {
  let doc;
  try {
    doc = parseDocument(text);
  } catch {
    return null;
  }
  const jobs = doc.get("jobs");
  if (!isMap(jobs)) return null;
  for (const job of jobs.items) {
    const steps = jobMap(job).get("steps");
    if (!isSeq(steps)) continue;
    const drafts = steps.items.some((st) => isMap(st) && /gh release create[^\n]*--draft/.test(String(st.get("run") ?? "")));
    if (!drafts) continue;
    if (steps.items.some((st) => isMap(st) && st.get("name") === RING_NAME)) return text;
    steps.items.push(doc.createNode((parse(ringStep(0)) as unknown[])[0]) as never);
    return keepStyle(text, doc.toString(YAML_OUT));
  }
  return null;
}

export const localPlists = (dir: string): Buffer[] => infoPlists(dir).flatMap((path) => readRegular(path) ?? []);

export const bundleIdIn = (dir: string, app: string): string | null => bundleIdOf(localPlists(dir), app);

export function bunWorkflow(name: string, entry: string, pins: Pins, mac = true): string {
  const template = mac ? bunTemplate : bunTemplate.replaceAll("darwin-arm64 darwin-x64 ", "");
  return template
    .replaceAll("__CHECKOUT_SHA__", pins["actions/checkout"].sha)
    .replaceAll("__CHECKOUT_TAG__", pins["actions/checkout"].tag)
    .replaceAll("__SETUP_BUN_SHA__", pins["oven-sh/setup-bun"].sha)
    .replaceAll("__SETUP_BUN_TAG__", pins["oven-sh/setup-bun"].tag)
    .replaceAll("__UPLOAD_SHA__", pins["actions/upload-artifact"].sha)
    .replaceAll("__UPLOAD_TAG__", pins["actions/upload-artifact"].tag)
    .replaceAll("__DOWNLOAD_SHA__", pins["actions/download-artifact"].sha)
    .replaceAll("__DOWNLOAD_TAG__", pins["actions/download-artifact"].tag)
    .replaceAll("__ATTEST_SHA__", pins["actions/attest-build-provenance"].sha)
    .replaceAll("__ATTEST_TAG__", pins["actions/attest-build-provenance"].tag)
    .replaceAll("__NAME__", name)
    .replaceAll("__ENTRY__", entry)
    .replace("__RING__\n", `${ringStep(6)}\n`);
}

// guessed: read from a build manifest that names neither the bundle id nor the feed. keyStored: its Sparkle key is in the hub.
export type FoundApp = { name: string; bundleId: string | null; feed: string | null; publicKey: string | null; universal: boolean; build: string | null; appPath: string | null; bun?: string; guessed?: boolean; keyStored?: boolean };

// Completes what the clone does not say about an app, such as by asking the user.
export type Fill = (app: FoundApp, name: string) => Promise<FoundApp>;
const asFound: Fill = async (app) => app;

export const sparkleLabel = (name: string) => name.replace(/[^a-z0-9]/g, "");

export const SKIP = new Set([".git", ".build", "build", "dist", "DerivedData", "node_modules", "Pods", "Carthage"]);

function infoPlists(dir: string, depth = 0): string[] {
  if (depth > 5) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isSymbolicLink() || SKIP.has(e.name) || e.name.endsWith(".app") || e.name.endsWith(".xcodeproj")) continue;
    if (e.isDirectory()) out.push(...infoPlists(join(dir, e.name), depth + 1));
    else if (e.name === "Info.plist") out.push(join(dir, e.name));
  }
  return out;
}

function makeTarget(dir: string): { build: string | null; appPath: string | null } {
  const make = readSmall(join(dir, "Makefile")) ?? "";
  return { build: /^app:/m.test(make) ? "make app" : null, appPath: /^APP\s*:?=\s*([^\s].*?\.app)\s*$/m.exec(make)?.[1] ?? null };
}

export function findApp(dir: string): FoundApp | null {
  const top = readdirSync(dir);
  if (top.includes(PROJECT_FILE)) {
    const custom = readProjectApp(dir);
    return {
      name: basename(custom.path, ".app"), bundleId: custom.bundle_id, feed: null, publicKey: null,
      universal: custom.architecture === "universal", build: custom.build, appPath: custom.path, bun: custom.bun,
    };
  }
  if (!top.some((f) => f === "project.yml" || f === "Package.swift" || f.endsWith(".xcodeproj"))) return null;
  const make = makeTarget(dir);
  const yml = readSmall(join(dir, "project.yml"));
  const fromYml = yml === null ? null : appFromProjectYml(yml);
  if (fromYml) return { ...fromYml, ...make };
  const xcodeproj = top.find((f) => f.endsWith(".xcodeproj"));
  for (const path of infoPlists(dir)) {
    let info: Record<string, unknown>;
    try {
      const bytes = readRegular(path);
      if (!bytes) continue;
      info = parsePlist(bytes) as Record<string, unknown>;
    } catch {
      continue;
    }
    const feed = feedName(info.SUFeedURL);
    if (!feed) continue;
    const pbx = (xcodeproj && readSmall(join(dir, xcodeproj, "project.pbxproj"), 16 << 20)) || "";
    const fromPbx = /PRODUCT_BUNDLE_IDENTIFIER = "?([A-Za-z0-9.-]+)"?;/.exec(pbx)?.[1] ?? null;
    return {
      name: literal(info.CFBundleName) ?? (xcodeproj ? basename(xcodeproj, ".xcodeproj") : basename(dir)),
      bundleId: literal(info.CFBundleIdentifier) ?? fromPbx,
      feed,
      publicKey: literal(info.SUPublicEDKey),
      universal: /ARCHS = [^;]*x86_64/.test(pbx),
      ...make,
    };
  }
  return null;
}

// A SwiftPM package that builds an executable updating with Sparkle. Its Info.plist is written at build time, so the
// bundle id and the feed are not in the clone.
function swiftApp(dir: string): FoundApp | null {
  const manifest = readSmall(join(dir, "Package.swift"));
  if (!manifest || !/sparkle-project\/Sparkle/.test(manifest)) return null;
  const product = /\.executable\(\s*name:\s*"([A-Za-z0-9 ._-]+)"/.exec(manifest)?.[1];
  return product ? { name: product, bundleId: null, feed: "appcast.xml", publicKey: null, universal: false, build: null, appPath: null, guessed: true } : null;
}

export type AppAt = FoundApp & { at: string };

// The apps of a clone, at its top and in folders up to three levels down; a folder that holds an app is not searched further.
export function findApps(dir: string): AppAt[] {
  const top = findApp(dir);
  const out: AppAt[] = top ? [{ ...top, at: "" }] : [];
  const walk = (rel: string, depth: number) => {
    let list;
    try {
      list = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name) || e.name.endsWith(".app") || e.name.endsWith(".xcodeproj")) continue;
      const at = rel ? `${rel}/${e.name}` : e.name;
      const found = findApp(join(dir, at)) ?? swiftApp(join(dir, at));
      if (found) out.push({ ...found, at });
      else if (depth < 3) walk(at, depth + 1);
    }
  };
  if (!top) walk("", 1);
  return out;
}

const appFile = (a: FoundApp) => (a.appPath ? basename(a.appPath, ".app") : a.name);
// How an app's files on a release begin: its name, with what a release file name cannot hold as dashes.
const fileStem = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, "-");
export const appStem = (a: FoundApp) => fileStem(appFile(a));
const plain = (s: string) => s.toLowerCase().replace(/\.app$/, "").replace(/[^a-z0-9]/g, "");

// Whether a hub entry ships this app: the same bundle id, or for an app entry the same app, feed or package name.
export function describes(e: HubEntry, a: FoundApp): boolean {
  const id = a.bundleId?.toLowerCase();
  if (id && e.app?.bundleIds.some((b) => b.toLowerCase() === id)) return true;
  if (e.kind !== "app") return false;
  const name = plain(appFile(a));
  return plain(e.name) === name || (e.app?.name != null && plain(e.app.name) === name) || (!a.guessed && e.app?.feed != null && e.app.feed === a.feed);
}

const slug = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function freeName(a: FoundApp, repo: string, entries: HubEntry[]): string {
  const base = projectName(repo);
  const own = slug(appFile(a));
  const name = [own, `${base}-${own}`, `${base}-app`].find((n) => NAME.test(n) && !entries.some((e) => e.name === n));
  if (!name) throw new TapsterError(`tapster found no free package name for ${appFile(a)}.app`, `Add its entry to the hub's tapster.yml by hand under a name no other package uses.`);
  return name;
}

// A package the hub does not list yet in a repository whose releases other packages already publish.
export type Sibling = { app: AppAt; workflow: string; others: string[] };
export type AddTarget = { name: string; existing: HubEntry | undefined; sibling: Sibling | null };

// Which package add works on. In a repository the hub lists, an app no entry ships becomes a new package beside the
// listed ones; app entries that match no app found are taken to be the apps found first, so a renamed app stays itself.
export const addTarget = (dir: string, repo: string, entries: HubEntry[]): AddTarget => targetAmong(() => findApps(dir), repo, entries);

export function targetAmong(apps: () => AppAt[], repo: string, entries: HubEntry[]): AddTarget {
  const name = projectName(repo);
  const same = (e: HubEntry) => e.repo.toLowerCase() === repo.toLowerCase();
  const listed = { name, existing: entries.find((e) => e.name === name || same(e)), sibling: null };
  const mine = entries.filter(same);
  if (mine.length === 0) return listed;
  const found = apps();
  const loose = mine.filter((e) => e.kind === "app" && !found.some((a) => describes(e, a))).length;
  const app = found.filter((a) => !mine.some((e) => describes(e, a)))[loose];
  if (!app) return listed;
  return { name: freeName(app, repo, entries), existing: undefined, sibling: { app, workflow: mine[0]!.workflow, others: mine.map((e) => e.name) } };
}

export function appEntry(name: string, repo: string, found: FoundApp): string {
  const app = { ...found, name: appFile(found) };
  const files = appStem(found);
  const lines = [
    `  - name: ${name}`,
    `    repo: ${repo}`,
    "    kind: app",
    `    app: ${app.name}.app`,
    `    bundle_id: ${app.bundleId && BUNDLE_ID.test(app.bundleId) ? app.bundleId : "<bundle id>"}`,
    "    assets:",
    `      ${app.universal ? "darwin-universal" : "darwin-arm64"}: "${files}-{version}.app.tar.gz"`,
    "    dmg:",
    `      name: "${files}-{version}.dmg"`,
  ];
  if (app.feed) lines.push(
    "    sparkle:",
    `      key: ${sparkleLabel(name)}`,
    ...(app.feed === "appcast.xml" ? [] : [`      feed: ${app.feed}`]),
    `      public_key: "${app.publicKey ?? "<SUPublicEDKey>"}"`,
  );
  return lines.join("\n");
}

const APP_RUNNER = "macos-26";
export type AppBuild = { build: string; appPath: string; runner: string; carry: string[]; bun?: string };

export function appWorkflow(b: AppBuild, pins: Pins): string {
  if (/[\r\n]/.test(b.build)) throw new TapsterError("the build command must be one line", "Wrap several steps in a make target or a script.");
  if (!/^[A-Za-z0-9 ._\/-]+\.app$/.test(b.appPath)) throw new TapsterError(`${b.appPath} is not a path to an .app`, "Pass the path the build writes the app to.");
  if (!/^macos-[0-9a-z.-]+$/.test(b.runner)) throw new TapsterError(`${b.runner} is not a macOS runner`, `Use a runner like ${APP_RUNNER}.`);
  if (b.bun !== undefined && !/^\d+\.\d+\.\d+$/.test(b.bun)) throw new TapsterError("the Bun version must be pinned", "Use a MAJOR.MINOR.PATCH version.");
  const bun = b.bun ? [
    `      - uses: oven-sh/setup-bun@${pins["oven-sh/setup-bun"].sha} # ${pins["oven-sh/setup-bun"].tag}`,
    `        with: { bun-version: "${b.bun}" }`,
  ] : [];
  const carry = b.carry.map((c) => {
    const [from, to] = c.split(":");
    if (!from || !to || !/^[A-Za-z0-9._\/-]+$/.test(from) || !/^[A-Za-z0-9._-]+$/.test(to)) throw new TapsterError(`${c} is not <path>:<asset name>`, "Name each carried file as path:name.");
    return `          cp "${from}" "dist/${to}"`;
  });
  return appTemplate
    .replaceAll("__CHECKOUT_SHA__", pins["actions/checkout"].sha)
    .replaceAll("__CHECKOUT_TAG__", pins["actions/checkout"].tag)
    .replaceAll("__UPLOAD_SHA__", pins["actions/upload-artifact"].sha)
    .replaceAll("__UPLOAD_TAG__", pins["actions/upload-artifact"].tag)
    .replaceAll("__DOWNLOAD_SHA__", pins["actions/download-artifact"].sha)
    .replaceAll("__DOWNLOAD_TAG__", pins["actions/download-artifact"].tag)
    .replaceAll("__ATTEST_SHA__", pins["actions/attest-build-provenance"].sha)
    .replaceAll("__ATTEST_TAG__", pins["actions/attest-build-provenance"].tag)
    .replaceAll("__RUNNER__", b.runner)
    .replaceAll("__APP_PATH__", b.appPath)
    .replaceAll("__APP_NAME__", fileStem(basename(b.appPath, ".app")))
    .replace("__CARRY__\n", carry.map((l) => `${l}\n`).join(""))
    .replace("__RING__\n", `${ringStep(6)}\n`)
    .replace("__BUN_SETUP__\n", bun.map((l) => `${l}\n`).join(""))
    .replace("__BUILD__", () => b.build);
}

export async function protectProject(gh: GitHub, repo: string, deployKeys = false, dependabot?: boolean): Promise<string> {
  const branch = (await gh.getRepo(repo)).default_branch;
  const done = await createProtection(gh, repo, branch, deployKeys, dependabot);
  if (done.status !== "unavailable" && (done.dependabot || done.deployKeys)) return `- ${repo} has active rulesets.${done.dependabot ? " Writers can change dependabot/** branches." : ""}${done.deployKeys ? " Deploy keys can push tags." : ""}`;
  if (done.status === "exists") return `- ${repo} is already protected: only an admin can create, move or delete its branches and tags.`;
  if (done.status === "created") {
    return `- protected ${repo}: only you can create, move or delete branches and tags; workflows and Apps, the hub's included, cannot. Release tags come from you; GitHub then notes "Bypassed rule violations", which is your admin right at work.`;
  }
  return `- GitHub does not enforce rulesets on ${repo} (private repositories need a paid plan for them). A stolen App key could tag code the hub would sign. Make it public or use a paid plan. To accept the risk, set protection: off for this package in the hub's tapster.yml; until then the hub refuses it.`;
}

// update: what add does with an update of an entry the hub already has. The terminal proposes it; the setup page shows
// it and leaves the click to the person.
export type AddOptions = { hub: string | null; force: boolean; workflow: string; autoTag: boolean; auto: AutoMode | null; certificate?: string; dependabot: boolean; strict?: boolean; update: "propose" | "show" };

export function addOptions(args: string[]): AddOptions {
  const opts: AddOptions = { hub: null, force: false, workflow: "release.yml", autoTag: false, auto: null, dependabot: false, update: "propose" };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--force") opts.force = true;
    else if (a === "--auto-tag") opts.autoTag = true;
    else if (a === "--auto") {
      const mode = args[i + 1];
      if (mode && !mode.startsWith("--") && !["daily", "push", "off"].includes(mode)) throw new TapsterError(`unknown automatic release mode ${mode}`, "Use --auto, --auto daily, --auto push or --auto off.");
      opts.auto = mode === "push" || mode === "off" ? mode : "daily";
      if (mode === "daily" || mode === "push" || mode === "off") i++;
    }
    else if (a === "--strict") opts.strict = true;
    else if (a === "--allow-dependabot") opts.dependabot = true;
    else if (a === "--certificate") {
      const label = args[++i];
      if (!label || !CERT_LABEL.test(label) || label === "id") throw new TapsterError("that is not a certificate label", "Use 1–40 lowercase letters or digits, other than id.");
      opts.certificate = label;
    }
    else if (a === "--hub" && args[i + 1]) opts.hub = hubName(args[++i]!);
    else if (a === "--workflow" && args[i + 1] && /^[A-Za-z0-9._-]+\.ya?ml$/.test(args[i + 1]!)) opts.workflow = args[++i]!;
    else throw new TapsterError(`unknown option ${a}`, "Run tapster add --help for the options.");
  }
  if (opts.strict && opts.dependabot) throw new TapsterError("Conflicting branch policies", "Choose either --strict or --allow-dependabot.");
  if (opts.auto && opts.auto !== "off") opts.autoTag = true;
  if (opts.auto && opts.workflow === "tapster-auto.yml") throw new TapsterError("the release and automatic tagging workflows need different files", "Keep tapster-auto.yml for automatic tagging and name the build workflow with --workflow.");
  return opts;
}

export type Write = (rel: string, content: string) => Promise<void>;

async function writeTemplate(dir: string, file: string, text: string, force: boolean, write: Write): Promise<string> {
  const flow = join(dir, ".github/workflows", file);
  if (existsSync(flow) && !force) {
    const ringed = addRingStep(mustRead(flow, `.github/workflows/${file}`));
    if (ringed === null) throw new TapsterError(`.github/workflows/${file} already exists`, "Move it aside and run tapster add again. To replace it, run tapster add --force.");
    await write(`.github/workflows/${file}`, ringed);
    return `- kept .github/workflows/${file}; it rings the hub after opening the draft`;
  }
  await write(`.github/workflows/${file}`, text);
  return `- wrote .github/workflows/${file} (build, attest, draft, ring the hub)`;
}

const quietGit = (dir: string, args: string[], maxOutput: number) => readGit(dir, args, { timeoutMs: 10_000, maxOutput }).catch(() => null);

// rev-list and cat-file never run the clone's filters, textconv, hooks or fsmonitor; log -S/-G, diff and status can.
export async function homebrewFromHistory(dir: string): Promise<string | null> {
  const files = [".goreleaser.yaml", ".goreleaser.yml"];
  const revs = await quietGit(dir, ["rev-list", "--max-count=50", "HEAD", "--", ...files], 1 << 16);
  for (const sha of revs?.code === 0 ? revs.stdout.split("\n").filter((l) => /^[0-9a-f]{40,64}$/.test(l)) : []) {
    for (const f of files) {
      const blob = await quietGit(dir, ["cat-file", "blob", `${sha}:${f}`], 1 << 20);
      if (blob?.code === 0 && hasHomebrew(blob.stdout)) return blob.stdout;
    }
  }
  return null;
}

type Prepared = { kind: "go" | "bun" | "app"; entry: string | null; reason: string | null; notes: string[]; goreleaser: string | null; original?: string | null; bin?: string | null; files: string[]; appDir?: string; flow?: string };

// What the release workflow of a repository must add so its releases carry one more app.
export function shareSteps(flow: string, app: string, stem: string): string {
  return [
    `- add ${app}.app to the job in ${flow} that opens the draft:`,
    `  1. build ${app}.app on a macOS runner, signed ad hoc (codesign --force --sign -); the hub signs it again with your certificate`,
    `  2. pack it with the app at the top of the archive as ${stem}-<version>.app.tar.gz, the version without the v:`,
    `     tar -C <folder of the app> --no-mac-metadata --no-xattrs -czf "${stem}-\${TAG#v}.app.tar.gz" "${app}.app"`,
    "  3. add its line to checksums.txt beside the other files (sha256sum), before the attestation step",
    "  4. attest it: actions/attest-build-provenance with subject-checksums: checksums.txt covers it once its line is there",
    "  5. attach it to the same draft as the other files, and ring the hub's doorbell once, after every file is attached",
  ].join("\n");
}

function appNotes(name: string, app: FoundApp): string[] {
  const notes = [
    "- set CFBundleShortVersionString to the tag without v and CFBundleVersion to the same version or an increasing positive integer",
  ];
  if (!app.feed) return notes;
  notes.unshift("- set SURequireSignedFeed and SUVerifyUpdateBeforeExtraction to true");
  if (app.keyStored) notes.push(`- the hub holds the Sparkle key ${sparkleLabel(name)}; put its public key in the app as SUPublicEDKey`);
  else if (app.publicKey) notes.push(`- keep the existing Sparkle signing key so installed copies accept updates. Use tapster init --sparkle ${sparkleLabel(name)} for Keychain or tapster migrate-sparkle --help for an existing GitHub Actions secret`);
  else notes.push(`- store the Sparkle key in the hub with tapster init --sparkle ${sparkleLabel(name)} (add --new to create one)`);
  return notes;
}

// A new package of a repository the hub lists already rides on the releases the repository's workflow makes; tapster
// writes no workflow over that one and says what it must add instead.
async function prepareSibling(dir: string, repo: string, name: string, s: Sibling, mac: boolean, opts: AddOptions, write: Write, fill: Fill): Promise<Prepared> {
  if (!mac) throw new TapsterError("the hub has no Apple credentials, which a Mac app needs", "Run tapster init --rotate certificate and tapster init --rotate notary in the hub clone, then tapster add again.");
  const app = { ...(await fill(s.app, name)), at: s.app.at };
  const file = appFile(app);
  const stem = appStem(app);
  const flow = `.github/workflows/${s.workflow}`;
  const others = s.others.join(" and ");
  const notes = [
    `- ${name} is a new package of ${repo}, beside ${others}${app.at ? `; tapster found ${file}.app in ${app.at}` : ""}. The packages share the repository's releases: every release must carry the files of all of them, and the hub holds a draft until it does`,
  ];
  const files: string[] = [];
  if (existsSync(join(dir, flow))) notes.push(`- kept ${flow}, which makes the releases of ${others}; tapster does not rewrite it`, shareSteps(flow, file, stem));
  else {
    const build = app.build ? (app.at ? `cd "${app.at}" && ${app.build}` : app.build) : `echo "Set the build command in ${flow}" && exit 1`;
    const appPath = `${app.at ? `${app.at}/` : ""}${app.appPath ?? `build/${file}.app`}`;
    notes.push(await writeTemplate(dir, s.workflow, appWorkflow({ build, appPath, runner: APP_RUNNER, carry: [], bun: app.bun }, pinsJson), opts.force, write));
    notes.push(`  It builds only ${file}.app; add the files of ${others} to it, since every release carries them too`);
    if (!app.build) notes.push("- set the build command in that file; the build must sign the app ad hoc");
    files.push(flow);
  }
  if (app.guessed && (!app.bundleId || !app.publicKey)) notes.push(`- ${app.at}/Package.swift names neither the bundle id nor the Sparkle feed; fill in bundle_id, public_key and, unless the app reads appcast.xml, sparkle.feed in the entry`);
  notes.push(...appNotes(name, app));
  const entry = `${appEntry(name, repo, app)}${s.workflow === "release.yml" ? "" : `\n    workflow: ${s.workflow}`}`;
  return { kind: "app", entry, reason: null, notes, goreleaser: null, files, appDir: join(dir, app.at), flow };
}

export async function autoFor(gh: GitHub, hub: string, opts: AddOptions, branch: string, pin: string | null = null): Promise<{ branch: string; from: AutoSource } | undefined> {
  if (!opts.auto) return undefined;
  return { branch, from: opts.auto === "off" ? { hub } : await autoSource(gh, hub, pin) };
}

export async function prepare(dir: string, repo: string, name: string, opts: AddOptions, mac = true, write: Write = (rel, content) => writeInside(dir, rel, content), auto?: { branch: string; from: AutoSource }, sibling: Sibling | null = null, fill: Fill = asFound): Promise<Prepared> {
  const writes = new Map<string, string>();
  const record: Write = async (rel, content) => void writes.set(rel, content);
  const prepared = sibling ? await prepareSibling(dir, repo, name, sibling, mac || Boolean(opts.certificate), opts, record, fill) : await prepareRelease(dir, repo, name, opts, mac || Boolean(opts.certificate), record, fill);
  if (opts.auto) {
    if (!auto) throw new TapsterError("the default branch is needed for automatic releases", "Read the repository's default branch from GitHub first.");
    const release = writes.get(`.github/workflows/${opts.workflow}`) ?? writes.get(".github/workflows/release.yml") ?? (sibling ? readSmall(join(dir, ".github/workflows", sibling.workflow)) : null);
    if (!release) throw new TapsterError("the release workflow could not be read", "Set up the release workflow first.");
    if (opts.auto !== "off") checkAutoReleaseWorkflow(release);
    const existing = readSmall(join(dir, AUTO_FILE));
    if (existsSync(join(dir, AUTO_FILE)) && !autoMode(existing)) throw new TapsterError(`${AUTO_FILE} already exists and is not tapster's`, "Move it aside before enabling automatic releases.");
    writes.set(AUTO_FILE, autoWorkflow(opts.auto, auto.branch, auto.from, existing));
    prepared.files.push(AUTO_FILE);
    prepared.notes.push(opts.auto === "off" ? `- disabled automatic releases in ${AUTO_FILE}; commit and push this file to apply it. The existing tag key and rulesets are kept.` : `- wrote ${AUTO_FILE}; ${opts.auto === "daily" ? "checks daily at 03:23 UTC" : `checks pushes to ${auto.branch} that match the workflow's path filters`} and can also be run manually. Only code changes or explicit Release trailers produce a version.`);
  }
  for (const [rel, content] of writes) await write(rel, content);
  return prepared;
}

async function prepareRelease(dir: string, repo: string, name: string, opts: AddOptions, mac: boolean, write: Write, fill: Fill): Promise<Prepared> {
  const found = findApp(dir);
  if (found && !mac) throw new TapsterError("the hub has no Apple credentials, which a Mac app needs", "Run tapster init --rotate certificate and tapster init --rotate notary in the hub clone, then tapster add again.");
  if (found) {
    const app = await fill(found, name);
    const build = app.build ?? `echo "Set the build command in .github/workflows/release.yml" && exit 1`;
    const appPath = app.appPath ?? `build/${app.name}.app`;
    const notes = [await writeTemplate(dir, "release.yml", appWorkflow({ build, appPath, runner: APP_RUNNER, carry: [], bun: app.bun }, pinsJson), opts.force, write)];
    if (!app.build || !app.appPath) notes.push("- set the build command and the app path in that file; the build must sign the app ad hoc");
    notes.push(...appNotes(name, app));
    return { kind: "app", entry: appEntry(name, repo, app), reason: null, notes, goreleaser: null, files: [".github/workflows/release.yml"] };
  }
  const goreleaser = [".goreleaser.yaml", ".goreleaser.yml"].find((f) => existsSync(join(dir, f)));
  if (goreleaser && existsSync(join(dir, "go.mod"))) {
    const original = mustRead(join(dir, goreleaser), goreleaser);
    const g = adaptGoreleaser(original);
    await write(goreleaser, g.text);
    const flowPath = join(dir, ".github/workflows", opts.workflow);
    if (!existsSync(flowPath)) throw new TapsterError(`no .github/workflows/${opts.workflow} found`, "Name the workflow that runs GoReleaser with --workflow.");
    const w = adaptReleaseWorkflow(mustRead(flowPath, `.github/workflows/${opts.workflow}`), pinsJson["actions/attest-build-provenance"].sha, pinsJson["actions/attest-build-provenance"].tag);
    await write(`.github/workflows/${opts.workflow}`, w.text);
    const homebrew = hasHomebrew(original) ? original : await homebrewFromHistory(dir);
    return { kind: "go", entry: null, reason: null, notes: [...g.notes, ...w.notes].map((n) => `- ${n}`), goreleaser: g.text, original: homebrew ?? original, files: [goreleaser, `.github/workflows/${opts.workflow}`] };
  }
  if (existsSync(join(dir, "package.json")) && (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb")))) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(mustRead(join(dir, "package.json"), "package.json"));
    } catch (e) {
      if (e instanceof TapsterError) throw e;
      throw new TapsterError("package.json is not valid JSON", "Fix package.json, then try again.");
    }
    const found = binName(manifest as Parameters<typeof binName>[0], name);
    if (!found) throw new TapsterError("package.json has no bin entry", "Add the CLI entry file to bin in package.json.");
    const note = await writeTemplate(dir, "release.yml", bunWorkflow(found.bin, found.entry, pinsJson, mac), opts.force, write);
    const own = note.startsWith("- kept");
    return { kind: "bun", entry: own ? null : bunEntry(name, repo, found.bin), reason: null, notes: [note], goreleaser: null, bin: own ? found.bin : null, files: [".github/workflows/release.yml"] };
  }
  throw new TapsterError("this project is not a GoReleaser-based Go CLI, a Bun CLI or an app with a Sparkle feed", "tapster add supports those three.");
}

async function resolveHub(dir: string, flag: string | null): Promise<{ hub: string; remember: () => Promise<void> }> {
  const saved = (await readGit(dir, ["config", "--get", "tapster.hub"])).stdout.trim();
  const hub = flag ?? (saved ? hubName(saved) : hubName(await ask("Which hub publishes this project (owner/repo)? ")));
  return { hub, remember: async () => void (hub !== saved && (await run("git", ["-C", dir, "config", "tapster.hub", hub]))) };
}

export async function setupAutoTag(gh: GitHub, repo: string, branch: string): Promise<string> {
  const keys = await gh.json<{ title: string; read_only: boolean }[]>("GET", `/repos/${repo}/keys`);
  let environment: { deployment_branch_policy?: { protected_branches: boolean; custom_branch_policies: boolean } | null } | null;
  try {
    environment = await gh.json("GET", `/repos/${repo}/environments/release`);
  } catch (e) {
    if (!(e instanceof GitHubError) || e.status !== 404) throw e;
    environment = null;
  }
  if (environment && (environment.deployment_branch_policy?.protected_branches !== false || environment.deployment_branch_policy?.custom_branch_policies !== true)) {
    throw new TapsterError('the "release" environment does not restrict access to the default branch', `Set its deployment branches to selected branches with only ${branch}, then run this again. Existing environment approvals are kept.`);
  }
  try {
    if (!environment) await gh.json("PUT", `/repos/${repo}/environments/release`, { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
  } catch (e) {
    if (e instanceof GitHubError && [403, 404, 422].includes(e.status)) {
      throw new TapsterError(`GitHub refused environments on ${repo}`, "Automatic tags keep their key in an environment, which private repositories get with GitHub Pro. Make the project public or upgrade.");
    }
    throw e;
  }
  const policies = await gh.json<{ branch_policies: { name: string; type?: string }[]; total_count?: number }>("GET", `/repos/${repo}/environments/release/deployment-branch-policies?per_page=100`);
  if ((policies.total_count ?? policies.branch_policies.length) > policies.branch_policies.length || policies.branch_policies.some((p) => p.name !== branch || (p.type !== undefined && p.type !== "branch"))) {
    throw new TapsterError('the "release" environment permits other branches or tags', `Remove its extra deployment policies so only the branch ${branch} can read TAPSTER_TAG_KEY, then run this again.`);
  }
  if (!policies.branch_policies.some((p) => p.name === branch)) {
    await gh.json("POST", `/repos/${repo}/environments/release/deployment-branch-policies`, { name: branch, type: "branch" });
  }
  if (keys.some((k) => k.title === "tapster tags" && k.read_only)) throw new TapsterError('the deploy key "tapster tags" is read-only', "Delete that deploy key and run this again to create a tag key.");
  if (keys.some((k) => k.title === "tapster tags")) {
    const secrets = await gh.json<{ secrets: { name: string }[] }>("GET", `/repos/${repo}/environments/release/secrets?per_page=100`);
    if (!secrets.secrets.some((s) => s.name === "TAPSTER_TAG_KEY")) throw new TapsterError('the existing tag key has no TAPSTER_TAG_KEY environment secret', 'Delete the deploy key "tapster tags" and run this again to replace both halves.');
    return '- the tag key already exists; its environment allows only the default branch. To replace it, delete the deploy key "tapster tags" and run this again';
  }
  const dir = tempDir("tapster-tag-");
  try {
    await runPath("/usr/bin/ssh-keygen", "ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `tapster tags for ${repo}`, "-f", join(dir, "key")]);
    await setEnvSecret(repo, "TAPSTER_TAG_KEY", readFileSync(join(dir, "key"), "utf8"), "release");
    await gh.json("POST", `/repos/${repo}/keys`, { title: "tapster tags", key: readFileSync(join(dir, "key.pub"), "utf8").trim(), read_only: false });
  } finally {
    removeTemp(dir);
  }
  const others = keys.filter((k) => !k.read_only).map((k) => k.title);
  return [
    `- automatic tags: a deploy key for ${repo} lives in its "release" environment, which only ${branch} may use. The rulesets let deploy keys tag.`,
    ...(others.length ? [`  Every deploy key with write access can now tag too: ${others.join(", ")}. Remove the ones you do not need in the repository settings.`] : []),
    "  Push tags from your release workflow like this:",
    autoTagSteps(pinsJson["actions/checkout"]),
  ].join("\n");
}

async function hubDoorbell(gh: GitHub, hub: string): Promise<string | null> {
  try {
    return (await gh.json<{ value: string }>("GET", `/repos/${hub}/environments/tapster/variables/TAPSTER_DOORBELL`)).value;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

async function latestDraftOrRelease(gh: GitHub, repo: string): Promise<{ assets: string[]; version: string } | null> {
  const all = (await gh.listReleases(repo)).filter((r) => /^v\d/.test(r.tag_name)).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const r = all[0];
  return r ? { assets: r.assets.map((a) => a.name), version: r.tag_name.slice(1) } : null;
}

// The committed file, as the release workflow's checkout sees it; cat-file runs none of the clone's filters.
async function committedFile(dir: string, rel: string): Promise<Buffer | null> {
  if (!/^[A-Za-z0-9._\/-]+$/.test(rel) || rel.split("/").includes("..") || rel.startsWith("-")) return null;
  const blob = await readGit(dir, ["cat-file", "blob", `HEAD:${rel}`], { timeoutMs: 10_000, maxOutput: 16 << 20 }).catch(() => null);
  return blob?.code === 0 ? blob.bytes : null;
}

function localSources(gh: GitHub, dir: string, repo: string, prepared: Prepared, writes: Map<string, string>, apple: boolean, opts: AddOptions): EntrySources {
  const flow = prepared.flow ?? `.github/workflows/${prepared.kind === "go" ? opts.workflow : "release.yml"}`;
  const text = writes.get(flow) ?? readSmall(join(dir, flow));
  const appDir = prepared.appDir ?? dir;
  return {
    kind: prepared.kind,
    apple,
    currentGoReleaser: prepared.goreleaser,
    homebrewSource: async () => prepared.original ?? null,
    plists: async () => localPlists(dir),
    app: async () => {
      const found = findApp(appDir);
      const yml = readSmall(join(appDir, "project.yml"));
      return found ? { feed: found.feed, helpers: yml === null ? [] : helpersOf(yml) } : null;
    },
    workflow: text === null ? null : { name: flow, text },
    file: (path) => committedFile(dir, path),
    draft: async (assets, commands, purpose) => draftApp(gh, repo, assets, await gh.listReleases(repo).catch(() => []), commands, undefined, purpose),
  };
}

const byHand = (m: string) => `- write this in the hub entry by hand: ${m.replace(/\n/g, "\n  ")}`;

// The owner reviews additions and any changes from an app draft before merging.
async function updateExisting(gh: GitHub, hub: string, name: string, sources: EntrySources, opts: AddOptions, say: (line: string) => void): Promise<void> {
  const pull = await openPull(gh, hub, "update", name).catch(() => null);
  if (pull) return say(`- an update of the hub entry for ${name} waits in ${pull.html_url}; merge it to apply it`);
  const text = await readHubFile(gh, hub, "tapster.yml", "main");
  const entry = text === null ? null : entryText(text, name);
  const found = entry === null ? null : await deriveUpdate(entry, sources);
  if (!found?.entry) say(`- ${hub} already has the entry for ${name}; tapster leaves it as it is`);
  else {
    say(`- ${hub} has a proposed update for ${name}. tapster read it from ${found.from.join("; ")}. The change to tapster.yml:\n${changeText(entry!, found.entry).replace(/^/gm, "  ")}`);
    if (found.identityChange) say(`  ${found.identityChange}`);
    if (opts.update === "show") say("  Propose it under Configuration below.");
    else {
      try {
        say(`- proposed the update in ${(await proposeUpdate(gh, hub, name, found.entry, entry!)).url}; merge it on GitHub or under Projects in tapster setup`);
      } catch (e) {
        if (!(e instanceof TapsterError)) throw e;
        say(`- the update was not proposed: ${e.reason}. ${e.fix}`);
      }
    }
  }
  for (const m of found?.manual ?? []) say(byHand(m));
}

// The Sparkle key the project's entry names, when the hub does not hold it.
async function sparkleGap(gh: GitHub, hub: string, name: string, proposed: string | null, waits: boolean): Promise<SparkleGap | null> {
  const listed = proposed ?? (await readHubFile(gh, hub, "tapster.yml", waits ? `tapster-add-${name}` : "main").then((t) => (t === null ? null : entryText(t, name)), () => null));
  const s = listed === null ? undefined : (parse(listed) as { sparkle?: { key?: string; public_key?: string } }[] | null)?.[0]?.sparkle;
  if (!s?.key) return null;
  const secrets = await hubEnv(gh, hub, "secrets").catch(() => null);
  if (!secrets || secrets.some((x) => x.name === sparkleSecret(s.key!))) return null;
  return { label: s.key, publicKey: /^[A-Za-z0-9+/]{43}=$/.test(s.public_key ?? "") ? s.public_key! : null };
}

// How the prepared files reach the project: into the clone in dir unless the caller has another way.
type Save = (writes: Map<string, string>) => Promise<void>;

async function saveInside(dir: string, writes: Map<string, string>): Promise<void> {
  for (const [path, text] of writes) await writeInside(dir, path, text);
}

export type Added = { pr: string | null; head: string | null; entry: string | null; installUrl: string; files: string[]; kind: Prepared["kind"]; sparkle: SparkleGap | null };

export async function addProject(gh: GitHub, dir: string, repo: string, hub: string, facts: { slug: string; apple: boolean }, opts: AddOptions, say: (line: string) => void, fill: Fill = asFound, save: Save = (writes) => saveInside(dir, writes), pin: string | null = null): Promise<Added> {
  const { slug } = facts;
  const entries = await hubEntries(gh, hub);
  const { name, existing, sibling } = addTarget(dir, repo, entries);
  const policies = entries.filter((p) => p.repo.toLowerCase() === repo.toLowerCase() && p.state === "merged").map((p) => p.protection);
  if (opts.dependabot && policies.some((p) => p !== "dependabot")) {
    throw new TapsterError("The merged hub policy does not allow the Dependabot exception", "Review and merge the Dependabot policy for every package of this repository in Projects first. No rules were changed.");
  }
  const preserve = policies.length > 0 && policies.every((p) => p === "dependabot") && !opts.strict && !opts.dependabot;
  const branchPolicy = preserve ? undefined : opts.dependabot;
  if (existing && opts.certificate) throw new TapsterError(`${name} already has a hub entry`, "Change its signing certificate under Configuration in tapster setup, or edit its hub entry. Release settings do not change an existing entry's certificate.");
  const apple = facts.apple || Boolean(opts.certificate || existing?.certificate);
  const project = await gh.getRepo(repo);
  const writes = new Map<string, string>();
  const prepared = await prepare(dir, repo, name, opts, apple, async (path, text) => { writes.set(path, text); }, await autoFor(gh, hub, opts, project.default_branch, pin), sibling, existing ? asFound : fill);
  await save(writes);
  for (const n of prepared.notes) say(n);
  if (opts.autoTag) say(await setupAutoTag(gh, repo, project.default_branch));
  say(await protectProject(gh, repo, opts.autoTag, branchPolicy));
  if (branchPolicy === false && [".github/dependabot.yml", ".github/dependabot.yaml"].some((f) => existsSync(join(dir, f)))) {
    say("- Dependabot cannot open pull requests here now: GitHub does not let personal repositories exempt it from the rules.");
    say("  To keep it, run tapster add --allow-dependabot. Branches named dependabot/... then stay open to anything with write access, the hub's App included, so a stolen App key could run your workflows on its own code there.");
  }
  let { entry, reason } = prepared;
  const sources = localSources(gh, dir, repo, prepared, writes, apple, opts);
  if (existing) {
    entry = null;
    if (existing.pr) say(`- the hub entry for ${existing.name} waits in ${existing.pr}; merge it to start publishing`);
    else await updateExisting(gh, hub, existing.name, sources, opts, say);
    if (!existing.description) {
      const desc = descriptionNote(project.description, name, true);
      if (desc.line) say(desc.line);
    }
  } else if (prepared.kind === "go") ({ entry, reason } = goEntry(name, repo, prepared.goreleaser, await latestDraftOrRelease(gh, repo)));
  else if (prepared.kind === "bun" && prepared.bin) ({ entry, reason } = releaseEntry(name, repo, "bun", [prepared.bin], await latestDraftOrRelease(gh, repo)));
  if (entry && !apple) {
    entry = withoutMac(entry);
    if (entry) say("- the hub has no Apple credentials, so the entry leaves out the macOS builds");
    else reason = "the hub has no Apple credentials and the project builds only for macOS; run tapster init --rotate certificate and tapster init --rotate notary in the hub, then tapster add again";
    if (prepared.kind === "go" || prepared.bin) say(`  Remove the macOS builds from ${prepared.kind === "go" ? "the GoReleaser builds (goos: darwin)" : ".github/workflows/release.yml"} too: the hub refuses macOS code it cannot sign.`);
  }
  let pr = existing?.pr ?? null;
  let head: string | null = null;
  if (entry) {
    entry = entryExtras(entry, { kind: prepared.kind, workflow: opts.workflow, dependabot: opts.dependabot || preserve });
    const cask = goreleaserCask(prepared.original ?? null, { mac: apple, bundleId: (app) => bundleIdIn(dir, app), commands: ((parse(entry) as { binaries?: string[] }[])[0]?.binaries ?? []).map((b) => b.split("/").pop()!) });
    if (cask.lines.length) entry = `${entry}\n${cask.lines.join("\n")}`;
    const own = cask.description && descProblems(cask.description, name).length === 0 ? cask.description : null;
    if (own) {
      entry = `${entry}\n    description: ${JSON.stringify(own)}`;
      cask.carried.unshift("description");
    } else {
      const desc = descriptionNote(project.description, name);
      if (desc.line) say(desc.line);
      if (desc.add) entry = `${entry}\n${desc.add}`;
    }
    if (cask.carried.length) say(`- carried the ${cask.carried.join(", ")} of GoReleaser's Homebrew section into the hub entry`);
    for (const n of cask.notes) say(`- ${n}`);
    if (prepared.kind === "app") {
      const more = await deriveUpdate(entry.replace(/^ {2}/gm, ""), sources);
      if (more.entry) entry = more.entry.replace(/^(?=.)/gm, "  ");
      for (const m of more.manual) say(byHand(m));
    }
    if (opts.certificate) {
      entry = entryWithCertificate(entry.replace(/^ {2}/gm, ""), opts.certificate).replace(/^(?=.)/gm, "  ");
      say(`- certificate ${opts.certificate} signs this project's macOS code; after merging the hub entry, store its .p12 under Optional extras in tapster setup (or tapster init --certificate ${opts.certificate}) before publishing`);
    }
    try {
      ({ url: pr, head } = await proposeEntry(gh, hub, name, repo, entry));
      say(`- proposed the hub entry in ${pr}; merge it to start publishing`);
    } catch (e) {
      if (!(e instanceof TapsterError)) throw e;
      say(`- the hub entry was not proposed: ${e.reason}. ${e.fix}\n  The entry for ${hub}'s tapster.yml:\n${entry}`);
      if (opts.dependabot && e.reason.includes("is already in")) say("  Its existing entry needs protection: dependabot, or the hub refuses the project.");
    }
  } else if (!existing) say(`- no hub entry yet: ${reason}`);
  const sparkle = await sparkleGap(gh, hub, name, entry, Boolean(existing?.pr));
  if (sparkle) say(`- the hub does not hold the Sparkle key ${sparkle.label} yet and cannot publish ${name} without it. Store it under Optional extras in tapster setup or run tapster init --sparkle ${sparkle.label} in a clone of the hub`);
  const bell = await hubDoorbell(gh, hub);
  if (bell) {
    await setRepoVariable(repo, "TAPSTER_DOORBELL", bell);
    say("- the release workflow rings the hub's doorbell, so the hub publishes right after the draft opens");
  }
  const secrets = await gh.json<{ secrets: { name: string }[] }>("GET", `/repos/${repo}/actions/secrets?per_page=100`).then((r) => releaseSecrets(r.secrets.map((x) => x.name)), () => []);
  if (secrets.length) say(`- ${repo} still holds release secrets that the hub replaces: ${secrets.join(", ")}. Delete them once the hub has published a release: gh secret delete <name> --repo ${repo}`);
  const installUrl = await appInstallUrl(gh, slug, repo);
  say(installSentence(repo, installUrl));
  return { pr, head, entry, installUrl, files: prepared.files, kind: prepared.kind, sparkle };
}

export const projectName = (repo: string) => repo.split("/")[1]!.toLowerCase().replace(/[^a-z0-9-]/g, "-");

export async function add(args: string[]): Promise<void> {
  const opts = addOptions(args);
  const dir = process.cwd();
  const repo = await currentRepo(dir);
  const gh = await userGitHub();
  const { hub, remember } = await resolveHub(dir, opts.hub);
  const facts = await hubFacts(gh, hub);
  const live = await checkRevision(gh, dir, repo);
  const dirty = await changedPaths(dir, [`.github/workflows/${opts.workflow}`, AUTO_FILE, ".goreleaser.yaml", ".goreleaser.yml", PROJECT_FILE]);
  if (dirty.length) throw new TapsterError(`Local changes in ${dirty.join(", ")}`, "Commit or stash them before running tapster add.");
  await remember();
  const added = await addProject(gh, dir, repo, hub, facts, opts, (line) => console.log(line), process.stdin.isTTY ? askApp(gh, hub) : asFound, async (writes) => {
    if (await currentRepo(dir) !== repo) throw new TapsterError("The clone changed", "Run tapster add again.");
    await checkRevision(gh, dir, repo, live.revision);
    const changed = await changedPaths(dir, [...writes.keys()]);
    if (changed.length) throw new TapsterError("The project files changed", "Review the clone, then run tapster add again.");
    await saveInside(dir, writes);
  });
  if (added.sparkle && process.stdin.isTTY) await offerSparkleKey(gh, hub, added.sparkle);
  const hint = await releaseHint(gh, repo).catch(() => "Once they are on the default branch, release from tapster setup, under Projects.");
  console.log(`\nReview the changes with git diff, then commit and push them.\n${hint}`);
}

// Asks for what a script-built app's clone does not say, and offers to make the app's Sparkle key.
function askApp(gh: GitHub, hub: string): Fill {
  return async (found, name) => {
    let app = found;
    if (app.guessed) {
      for (;;) {
        const file = (await ask(`File name of the app [${appFile(app)}.app]: `)).replace(/\.app$/, "");
        if (!file) break;
        if (appName(`${file}.app`)) {
          app = { ...app, name: file, appPath: null };
          break;
        }
        console.log(`${file}.app is not a valid app name: letters, digits, spaces, dots, dashes and underscores only.`);
      }
      for (;;) {
        const id = await ask("Its bundle id (CFBundleIdentifier), empty to fill it in later: ");
        if (!id || BUNDLE_ID.test(id)) {
          if (id) app = { ...app, bundleId: id };
          break;
        }
        console.log(`${id} is not a bundle id, such as com.example.app.`);
      }
      app = { ...app, universal: await askYes("Does it build for both Apple silicon and Intel? [y/N] ", false) };
    }
    if (app.feed && !app.publicKey && (await askYes(`${name} has no Sparkle key yet. Make one now? [Y/n] `))) {
      const key = await sparkleKeyFor(gh, hub, sparkleLabel(name));
      app = { ...app, publicKey: key.publicKey, keyStored: key.stored };
    }
    return app;
  };
}

export async function releaseHint(gh: GitHub, repo: string): Promise<string> {
  const keys = await gh.json<{ title: string }[]>("GET", `/repos/${repo}/keys`).catch(() => []);
  const auto = autoMode(await readHubFile(gh, repo, AUTO_FILE, "HEAD").catch(() => null));
  if (auto === "daily" || auto === "push") return `Automatic releases ${auto === "daily" ? "check daily at 03:23 UTC" : "check pushes to the default branch subject to path filters"}. Run bunx @doguyilmaz/tapster release here to check sooner.`;
  if (auto !== "off" && keys.some((k) => k.title === "tapster tags")) return "A tag key is configured. Check for a custom tagging workflow before enabling tapster auto.";
  const branch = (await gh.getRepo(repo)).default_branch;
  const cmd = "bunx @doguyilmaz/tapster release";
  const tip = await headOf(gh, repo, branch);
  if (tip?.skip) {
    const known = await withParentTag(gh, repo, tip, await tagRefs(gh, repo).catch(() => null));
    const parent = known && releasableParent(known);
    const before = parent ? `\nOr tag the commit before it, which has no skip marker:\n  ${tagCommand(repo, nextTag(highestTag(await repoTags(gh, repo))), { sha: parent.sha })}` : "";
    return `The latest commit of ${branch} says ${tip.skip}, so GitHub may not start the release workflow for a tag on it. Push a commit without it, then release it from this folder:\n  ${cmd}${before}`;
  }
  return `Once they are on ${branch} and the hub entry is merged, release it from this folder:\n  ${cmd}`;
}
