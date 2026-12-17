import { parse } from "yaml";
import { type Helper, bundleIdOf, plistDict } from "./appsource";
import { type TarEntry, isMachO, readTarGz } from "./archive";
import { sha256 } from "./checksums";
import { goreleaserCask, unlinkedNote } from "./cli/hubpr";
import { APP_MAX, BUNDLE_ID, TAG, appName, compareSemver, parseTag } from "./config";
import { noteIn } from "./draftnote";
import { GitHubError, TapsterError } from "./errors";
import type { GitHub, Release } from "./github";
import { asYaml, merged, missing, withAdditions, withAppMigration, withSplitImages } from "./hubentry";
import { defaultIdentifier } from "./identity";

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => typeof v === "object" && v !== null && !Array.isArray(v);

export type ToolApp = { name: string; bundle_id: string; binaries?: string[] };
export type DraftApp = { asset: string; tag: string; app: ToolApp | null; manual: string[] };

type DraftPurpose = "discover" | "migrate";
export type EntrySources = {
  kind: "go" | "bun" | "app";
  apple: boolean;
  currentGoReleaser: string | null;
  homebrewSource(): Promise<string | null>;
  plists(): Promise<Buffer[]>;
  app(): Promise<{ feed: string | null; helpers: Helper[] } | null>;
  workflow: { name: string; text: string } | null;
  file(path: string): Promise<Buffer | null>;
  draft(assets: Record<string, string>, commands: string[], purpose: DraftPurpose): Promise<DraftApp | null>;
};

// The complete entry for review, or null when there is no proposal.
export type EntryUpdate = { entry: string | null; from: string[]; manual: string[]; identityChange?: string };

const FORBIDDEN = ["SUFeedURL", "SUPublicEDKey", "SUPublicDSAKey", "SUPublicDSAKeyFile", "NSUpdateSecurityPolicy"];
const CARRY = /^\s*cp "([A-Za-z0-9._\/-]+)" "dist\/([A-Za-z0-9._-]+)"\s*$/gm;

const listApps = (tops: string[]) => `${tops.slice(0, 3).map((t) => (t.length > APP_MAX ? `${t.slice(0, APP_MAX)}...` : t)).join(", ")}${tops.length > 3 ? ` and ${tops.length - 3} more` : ""}`;

// Reads the one top-level app of a macOS archive the way the hub would: its Info.plist names it, nothing else. Only an
// executable named like one of the package's commands is linked.
export function appInArchive(entries: TarEntry[], asset: string, commands: string[]): { app: ToolApp | null; manual: string[] } {
  const tops = [...new Set(entries.filter((e) => e.name.includes("/")).map((e) => e.name.split("/")[0]!))].filter((t) => t.toLowerCase().endsWith(".app"));
  if (tops.length === 0) return { app: null, manual: [] };
  const name = tops[0]!;
  if (tops.length > 1 || !appName(name)) return { app: null, manual: [`app: ${asset} holds ${listApps(tops)}. The hub signs one app with a plain name; describe it under app by hand.`] };
  const info = entries.find((e) => e.type === "file" && e.name === `${name}/Contents/Info.plist`);
  const dict = info ? plistDict(info.data) : null;
  const id = typeof dict?.CFBundleIdentifier === "string" ? dict.CFBundleIdentifier : null;
  if (!dict || !id || !BUNDLE_ID.test(id)) return { app: null, manual: [`app: ${asset} holds ${name}, but its Info.plist names no bundle id the hub accepts. Write app with the name ${name} and its CFBundleIdentifier by hand.`] };
  const exe = typeof dict.CFBundleExecutable === "string" && /^[A-Za-z0-9._-]+$/.test(dict.CFBundleExecutable) ? dict.CFBundleExecutable : null;
  const manual = FORBIDDEN.filter((k) => k in dict).map((k) => `${name} sets ${k} in its Info.plist, which the hub refuses for a tool's app. Remove it from the app.`);
  const executable = (path: string) => entries.some((e) => e.type === "file" && e.name === `${name}/${path}` && (e.mode & 0o111) !== 0 && isMachO(e.data));
  const binaries: string[] = [];
  if (exe && executable(`Contents/MacOS/${exe}`)) {
    for (const command of new Set(commands)) {
      if (!/^[A-Za-z0-9._-]+$/.test(command) || command === "." || command === "..") continue;
      const helper = `Contents/Helpers/${command}`;
      if (command === exe && executable(helper)) {
        manual.push(`app.binaries: ${name} has two executables named ${command}. Choose the command path in the entry.`);
      } else if (command === exe) binaries.push(`Contents/MacOS/${exe}`);
      else if (executable(helper)) binaries.push(helper);
    }
    if (!binaries.length && !commands.includes(exe)) manual.push(unlinkedNote(name, `Contents/MacOS/${exe}`));
  }
  return { app: { name, bundle_id: id, ...(binaries.length ? { binaries } : {}) }, manual };
}

// Only move commands already linked by the owner. An unrelated helper or a
// custom command path must never become a new command on PATH.
function migrateApp(entry: string, current: Plain, app: ToolApp): string | null {
  if (current.name !== app.name || !Array.isArray(current.binaries) || !current.binaries.length) return null;
  const paths: string[] = [];
  for (const old of current.binaries) {
    if (typeof old !== "string" || !/^Contents\/(MacOS|Helpers)\/[A-Za-z0-9._-]+$/.test(old)) return null;
    const command = old.split("/").pop();
    const match = app.binaries?.find((path) => path.split("/").pop() === command);
    if (!match) return null;
    paths.push(match);
  }
  return withAppMigration(entry, app.bundle_id, paths);
}

const MAX_ARCHIVE = 128 << 20;

// Only inspect the newest matching release. A changed bundle ID fails during fetch,
// after check clears the draft note. For an existing app use the uploaded asset's digest instead.
export async function draftApp(
  gh: GitHub, repo: string, assets: Record<string, string>, releases: Release[], commands: string[],
  memo?: Map<string, unknown>, purpose: DraftPurpose = "discover",
): Promise<DraftApp | null> {
  const templates = Object.entries(assets).flatMap(([platform, template]) => platform.startsWith("darwin") ? [template] : []);
  const holdsApp = (r: Release) => r.assets.some((asset) => templates.some((t) => asset.name === t.replaceAll("{version}", r.tag_name.slice(1))));
  const draft = releases
    .filter((r) => TAG.test(r.tag_name) && holdsApp(r))
    .sort((a, b) => compareSemver(parseTag(b.tag_name)!, parseTag(a.tag_name)!))[0];
  if (!draft?.draft || (purpose === "discover" && noteIn(draft.body) === null)) return null;
  const version = draft.tag_name.slice(1);
  const names = templates.map((template) => template.replaceAll("{version}", version));
  const asset = draft.assets.find((a) => names.includes(a.name));
  if (!asset) return null;
  if (purpose === "migrate" && (asset.state !== "uploaded" || !/^sha256:[0-9a-f]{64}$/.test(asset.digest ?? ""))) return null;
  const base = { asset: asset.name, tag: draft.tag_name };
  if (asset.size > MAX_ARCHIVE) return { ...base, app: null, manual: [`app: ${asset.name} is larger than tapster reads here. If it holds an app, describe it under app by hand.`] };
  const key = asset.digest ? `draft:${repo}:${draft.tag_name}:${asset.name}:${asset.digest}:${commands.join(",")}` : null;
  if (key && memo?.has(key)) return memo.get(key) as DraftApp | null;
  let found: DraftApp | null;
  try {
    const data = await gh.downloadAsset(repo, asset.id);
    found = data.length > MAX_ARCHIVE || (asset.digest && asset.digest !== `sha256:${sha256(data)}`) ? null : { ...base, ...appInArchive(readTarGz(data, { entryBytes: MAX_ARCHIVE, totalBytes: 2 * MAX_ARCHIVE }), asset.name, commands) };
  } catch (e) {
    if (e instanceof GitHubError) return null;
    if (!(e instanceof TapsterError)) throw e;
    found = null;
  }
  if (key) memo?.set(key, found);
  return found;
}

function splitProject(text: string, current: Plain): string | null {
  if (!isPlain(current.app) || current.app.disk_images !== undefined || typeof current.repo !== "string") return null;
  let cfg: unknown;
  try { cfg = parse(text); } catch { return null; }
  if (!isPlain(cfg) || cfg.universal_binaries !== undefined || !Array.isArray(cfg.builds) || cfg.builds.length !== 1 ||
      !Array.isArray(cfg.archives) || cfg.archives.length !== 1) return null;
  const [build] = cfg.builds;
  const [archive] = cfg.archives;
  if (!isPlain(build) || build.ignore || !Array.isArray(build.goos) || !build.goos.includes("darwin") ||
      !Array.isArray(build.goarch) || !build.goarch.includes("arm64") || !build.goarch.includes("amd64")) return null;
  if (!isPlain(archive) || archive.format_overrides || archive.format || archive.formats ||
      archive.name_template !== "{{ .ProjectName }}_{{ .Version }}_{{ .Os }}_{{ .Arch }}" || !Array.isArray(archive.files)) return null;
  const app = current.app.name;
  if (!archive.files.some((f) => isPlain(f) && f.dst === app && typeof f.src === "string" && f.src.endsWith(`/{{ .Arch }}/${app}`))) return null;
  const project = cfg.project_name ?? current.repo.split("/")[1];
  return typeof project === "string" && /^[a-z0-9-]+$/.test(project) ? project : null;
}

export async function deriveUpdate(entry: string, s: EntrySources): Promise<EntryUpdate> {
  const current = ((parse(entry) as unknown[] | null)?.[0] ?? {}) as Plain;
  let proposed: Plain = {};
  const from: string[] = [];
  const manual: string[] = [];
  const have = () => merged(current, proposed) as Plain;
  const take = (fields: Plain, source: string): Plain | null => {
    const m = missing(have(), fields);
    if (!isPlain(m)) return null;
    proposed = merged(proposed, m) as Plain;
    from.push(source);
    return m;
  };
  const assets = isPlain(current.assets) ? (current.assets as Record<string, string>) : {};
  const tool = s.kind !== "app";
  const wantsApp = tool && s.apple && current.app === undefined;
  const commands = tool && Array.isArray(current.binaries) ? current.binaries.map((b) => String(b).split("/").pop()!) : [];
  const macAssets = Object.keys(assets).filter((p) => p.startsWith("darwin"));
  if (tool && s.apple && macAssets.length) {
    const d = await s.draft(assets, commands, wantsApp ? "discover" : "migrate");
    if (d?.app) {
      const source = `${d.app.name} in ${d.asset}, the macOS archive of the draft ${d.tag}`;
      if (wantsApp) take({ app: d.app }, source);
      else if (isPlain(current.app) && d.manual.length === 0 && d.app.binaries?.length) {
        const next = macAssets.length === 1 ? migrateApp(entry, current.app, d.app) : null;
        if (next && next !== entry) {
          const update: EntryUpdate = { entry: next, from: [source], manual: [] };
          if (current.app.bundle_id !== d.app.bundle_id) {
            update.identityChange = `The bundle ID changes from ${current.app.bundle_id} to ${d.app.bundle_id}. Verify the new identity before merging. macOS may ask for permissions again.`;
          }
          return update;
        }
        if (!next && current.app.bundle_id !== d.app.bundle_id) {
          manual.push(`app: verify the bundle id and command paths in every macOS archive of ${d.tag} before updating ${d.app.name}.`);
        }
      }
    }
    if (d) manual.push(...d.manual);
  }
  if (tool && s.apple && isPlain(current.app) && current.app.disk_images === true && current.sparkle === undefined) {
    const pin = (await s.file("packaging/SparklePublicKey"))?.toString().trim();
    const key = String(current.name).replace(/[^a-z0-9]/g, "");
    if (pin && key && key.length <= 40 && /^[A-Za-z0-9+/]{43}=$/.test(pin) && Buffer.from(pin, "base64").toString("base64") === pin) {
      take({ sparkle: { key, public_key: pin } }, "packaging/SparklePublicKey (signed updates for both Mac architectures)");
      manual.push(`Verify the public key and store the matching Sparkle key as ${key} before merging.`);
    }
  }
  // Historical Homebrew fields can describe a discontinued archive layout.
  if (s.kind === "go" && s.apple && s.currentGoReleaser && macAssets.length === 1 && macAssets[0] === "darwin-universal") {
    const project = splitProject(s.currentGoReleaser, current);
    const next = project && withSplitImages(entry, project);
    if (next) return { entry: next, from: ["GoReleaser packages the app separately for Apple silicon and Intel. Replace the universal archive and build both signed disk images."], manual };
  }
  const goreleaser = s.kind === "go" ? await s.homebrewSource() : null;
  if (goreleaser) {
    const named = new Set<string>();
    goreleaserCask(goreleaser, {
      mac: s.apple,
      bundleId: (app) => {
        named.add(app);
        return null;
      },
    });
    const plists = named.size && wantsApp && !have().app ? await s.plists() : [];
    const cask = goreleaserCask(goreleaser, { mac: s.apple, bundleId: (app) => bundleIdOf(plists, app), commands });
    const fields = (cask.lines.length ? parse(cask.lines.map((l) => l.slice(4)).join("\n")) : {}) as Plain;
    const app = fields.app as Plain | undefined;
    if (app && !BUNDLE_ID.test(String(app.bundle_id))) {
      delete fields.app;
      if (wantsApp && !have().app) manual.push(`app: GoReleaser's Homebrew section installs ${String(app.name)}, but no Info.plist in the project names its bundle id. Write app with that name and its CFBundleIdentifier by hand.`);
    }
    take(Object.fromEntries(Object.entries(fields).filter(([k]) => ["homepage", "license", "completions", "app", "cask"].includes(k))), "GoReleaser's Homebrew section");
    const owned = isPlain(current.app) && current.app.binaries !== undefined;
    if (app && !owned) manual.push(...cask.unlinked.map((b) => unlinkedNote(String(app.name), b)));
  }
  if (s.kind === "app") {
    const app = await s.app();
    if (app?.feed && current.sparkle === undefined) manual.push(`sparkle: the app reads its updates from ${app.feed}, but the entry has no sparkle section. Write key (the label of the Sparkle key stored in the hub) and public_key (the app's SUPublicEDKey) by hand.`);
    else if (app?.feed && app.feed !== "appcast.xml") take({ sparkle: { feed: app.feed } }, "the app's SUFeedURL");
    const id = typeof current.bundle_id === "string" ? current.bundle_id : "";
    const code: Plain = {};
    for (const h of app?.helpers ?? []) {
      if (!h.identifier || h.identifier === defaultIdentifier(id, h.path)) continue;
      if (h.identifier.startsWith(`${id}.`)) code[h.path] = { identifier: h.identifier };
      else manual.push(`code: the project names ${h.path} ${h.identifier}, outside ${id}. The hub signs nested code only inside the app's bundle id.`);
    }
    const added = Object.keys(code).length ? take({ code }, "the helpers project.yml copies into the app") : null;
    for (const path of Object.keys((added?.code as Plain | undefined) ?? {})) {
      const h = app!.helpers.find((x) => x.path === path)!;
      manual.push(`code.${path}.entitlements: tapster does not read entitlements. If the helper needs any, write them by hand${h.entitlements ? `; the project keeps them in ${h.entitlements}` : ""}.`);
    }
    const feed = String((have().sparkle as Plain | undefined)?.feed ?? "appcast.xml");
    for (const [, src, dest] of s.workflow?.text.matchAll(CARRY) ?? []) {
      if (isPlain(current.carry) && Object.hasOwn(current.carry, dest!)) continue;
      if (dest === feed || dest === "checksums.txt" || src!.split("/").includes("..")) {
        manual.push(`carry: ${s.workflow!.name} attaches ${src} as ${dest}, a name the hub writes itself. Rename it in the workflow.`);
        continue;
      }
      const data = await s.file(src!);
      if (data) take({ carry: { [dest!]: `sha256:${sha256(data)}` } }, `${src}, which ${s.workflow!.name} attaches as ${dest}`);
      else manual.push(`carry: ${s.workflow!.name} attaches ${src} as ${dest}, which tapster cannot read. Pin its sha256 under carry by hand.`);
    }
  }
  const add = missing(current, proposed);
  manual.splice(0, manual.length, ...new Set(manual));
  if (!isPlain(add)) return { entry: null, from: [], manual };
  const next = withAdditions(entry, add);
  if (next === null) return { entry: null, from: [], manual: [...manual, `tapster cannot add these lines to the entry's text, so add them by hand:\n${asYaml(add)}`] };
  return { entry: next, from, manual };
}
