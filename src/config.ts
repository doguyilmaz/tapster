import { parse } from "yaml";
import { z } from "zod";
import { CERT_LABEL } from "./certificates";
import { TapsterError } from "./errors";
import { descProblems } from "./render";

export { TAG, compareSemver, parseTag, type Semver } from "./semver";

export const PLATFORMS = ["darwin-universal", "darwin-arm64", "darwin-amd64", "linux-arm64", "linux-amd64", "windows-amd64", "windows-arm64"] as const;
export type Platform = (typeof PLATFORMS)[number];
export const NAME = /^[a-z0-9][a-z0-9-]*$/;
export const MAINTAINER = /^[A-Za-z0-9 .'-]+ <[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}>$/;
export const ENTITLEMENTS = [
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory",
  "com.apple.security.cs.disable-executable-page-protection",
  "com.apple.security.cs.allow-dyld-environment-variables",
  "com.apple.security.cs.disable-library-validation",
] as const;

// A zap path under ~/ with no .. segment: brew zap deletes it, so it must not climb out of the home folder.
export const trashPath = (p: string) => /^~\/[A-Za-z0-9 ._\/-]+$/.test(p) && !p.split("/").includes("..");

const relPath = z
  .string()
  .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
  .refine((p) => !p.split("/").includes(".."), "must stay inside the archive");
const label = z.string().regex(/^[A-Za-z0-9.-]+$/);

const caskFields = {
  postflight: z
    .object({ binary: z.string().regex(/^[A-Za-z0-9._-]+$/), args: z
        .array(z.string().regex(/^[A-Za-z0-9._:=@%+,\/-]{1,90}$/))
        .max(10)
        .refine((a) => a.reduce((n, x) => n + x.length + 4, 0) <= 90, "must fit on one line of the cask (90 characters)")
        .default([]) })
    .strict()
    .optional(),
  uninstall: z.object({ launchctl: z.array(label).optional(), quit: z.array(label).optional() }).strict().optional(),
  zap: z.object({ trash: z.array(z.string().refine(trashPath, "must stay inside your home folder")) }).strict().optional(),
  caveats: z.string().min(1).max(2000).optional(),
};
const common = {
  name: z.string().regex(NAME),
  repo: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/),
  workflow: z.string().regex(/^[A-Za-z0-9._-]+\.ya?ml$/).default("release.yml"),
  assets: z.partialRecord(z.enum(PLATFORMS), z.string().regex(/^[A-Za-z0-9._{}-]+$/)),
  description: z.string().min(1).max(200).optional(),
  homepage: z.url().optional(),
  license: z.string().regex(/^[A-Za-z0-9.+-]+$/).optional(),
  attestation: z.enum(["auto", "off"]).default("auto"),
  paused: z.boolean().optional(),
  protection: z.enum(["on", "off", "dependabot"]).default("on"),
  certificate: z
    .string()
    .regex(CERT_LABEL, "must be 1 to 40 lowercase letters or digits")
    .refine((l) => l !== "id", "id is reserved; pick another label")
    .optional(),
};

const APP = /^[A-Za-z0-9 ._-]+\.app$/;
export const APP_MAX = 64;
export const appName = (name: string) => APP.test(name) && name.length <= APP_MAX;
const app = z.string().regex(APP).max(APP_MAX);
export const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export const integerBuild = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));

const signing = z.object({
  key: z.string().regex(/^[a-z0-9]+$/),
  public_key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
  next_key: z.string().regex(/^[a-z0-9]+$/).optional(),
  next_public_key: z.string().regex(/^[A-Za-z0-9+/]{43}=$/).optional(),
}).strict();

const cliPkg = z
  .object({
    ...common,
    kind: z.enum(["go", "bun"]),
    sparkle: signing.optional(),
    binaries: z.array(relPath).min(1),
    app: z
      .object({ name: app, disk_images: z.boolean().optional(), bundle_id: z.string().regex(BUNDLE_ID), binaries: z.array(relPath).default([]), entitlements: z.array(z.enum(ENTITLEMENTS)).default([]) })
      .strict()
      .optional(),
    completions: z.object({ bash: relPath.optional(), zsh: relPath.optional(), fish: relPath.optional() }).strict().optional(),
    scoop: z.boolean().default(false),
    entitlements: z.array(z.enum(ENTITLEMENTS)).default([]),
    cask: z.object(caskFields).strict().default({}),
    linux: z.boolean().default(false),
  })
  .strict();

const coord = z.number().int().min(0).max(5000);
const entitlementValue = z.union([z.boolean(), z.string().regex(/^[A-Za-z0-9._*{}-]+$/), z.array(z.string().regex(/^[A-Za-z0-9._*{}-]+$/))]);

const appPkg = z
  .object({
    ...common,
    kind: z.literal("app"),
    app,
    bundle_id: z.string().regex(BUNDLE_ID),
    carry: z.record(z.string().regex(/^[A-Za-z0-9._-]+$/), z.string().regex(/^sha256:[0-9a-f]{64}$/)).default({}),
    dmg: z
      .object({
        name: z.string().regex(/^[A-Za-z0-9._{}-]+\.dmg$/),
        volume: z.string().regex(/^[A-Za-z0-9 ._-]{1,27}$/).optional(),
        volume_icon: relPath.optional(),
        layout: z.object({ window: z.tuple([coord, coord, coord, coord]), icon_size: coord, app: z.tuple([coord, coord]), applications: z.tuple([coord, coord]) }).strict().optional(),
      })
      .strict(),
    sparkle: signing.extend({ feed: z.string().regex(/^[A-Za-z0-9._-]+\.xml$/).default("appcast.xml") }).optional(),
    code: z
      .record(relPath, z.object({ identifier: z.string().regex(BUNDLE_ID).optional(), entitlements: z.record(z.string().regex(/^[A-Za-z0-9.-]+$/), entitlementValue).optional() }).strict())
      .default({}),
    cask: z.object({ ...caskFields, binaries: z.array(relPath).optional(), auto_updates: z.boolean().optional() }).strict().default({}),
  })
  .strict();

const pkg = z.preprocess(
  (v) => (v && typeof v === "object" && !Array.isArray(v) && !("kind" in v) ? { ...v, kind: "go" } : v),
  z.discriminatedUnion("kind", [cliPkg, appPkg]),
);

const hub = z
  .object({
    version: z.literal(1),
    tap: z.string().regex(/^[A-Za-z0-9-]+\/[a-z0-9-]+$/),
    linux: z
      .object({
        maintainer: z.string().regex(MAINTAINER),
        url: z.url({ protocol: /^https$/ }).regex(/^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._-]+)*$/).optional(),
      })
      .strict()
      .optional(),
    packages: z.array(pkg),
  })
  .strict();

export type CliPackage = z.infer<typeof cliPkg>;
export type ToolApp = NonNullable<CliPackage["app"]>;
export type AppPackage = z.infer<typeof appPkg> & { dmg: { volume: string } };
export type PackageConfig = CliPackage | AppPackage;
export const isApp = (p: PackageConfig): p is AppPackage => p.kind === "app";
export const linked = (p: PackageConfig) => (isApp(p) ? (p.cask.binaries ?? []) : [...p.binaries, ...(p.app?.binaries ?? [])]).map((b) => b.split("/").pop()!);
export const macosCode = (p: PackageConfig) => isApp(p) || Object.keys(p.assets).some((k) => k.startsWith("darwin"));
export type HubConfig = Omit<z.infer<typeof hub>, "packages"> & { packages: PackageConfig[] };

export function toolImages(pkg: PackageConfig) {
  if (isApp(pkg) || !pkg.app?.disk_images) return [];
  return [
    { platform: "darwin-arm64", name: `${pkg.name}-macos-arm64.dmg`, cpu: 0x0100000c },
    { platform: "darwin-amd64", name: `${pkg.name}-macos-x86_64.dmg`, cpu: 0x01000007 },
  ] as const;
}

export const imageFeedName = (name: string) => name.replace(/\.dmg$/, ".xml");

export function toolOutputsFor(pkg: PackageConfig): string[] {
  return toolImages(pkg).flatMap(({ name }) => pkg.sparkle ? [name, imageFeedName(name)] : [name]);
}

// Apply the same bundle, signature and feed checks to each architecture as to a standalone app.
export function imageApp(pkg: CliPackage, platform: Platform): AppPackage {
  const image = toolImages(pkg).find(i => i.platform === platform);
  if (!image || !pkg.app || !pkg.sparkle) throw new TapsterError("missing app update configuration", "Check the platform and signing key.");
  return {
    ...pkg, kind: "app", app: pkg.app.name, bundle_id: pkg.app.bundle_id, assets: { [platform]: pkg.assets[platform]! },
    dmg: { name: image.name, volume: pkg.app.name.slice(0, -4).slice(0, 27) },
    sparkle: { ...pkg.sparkle, feed: imageFeedName(image.name) },
    cask: { ...pkg.cask, binaries: pkg.app.binaries }, code: {}, carry: {},
  };
}

// Packages of one repository share its releases; on a release each package reads and writes only these files besides checksums.txt.
export function releaseNames(p: PackageConfig, version: string): string[] {
  const names = Object.values(p.assets).map((n) => n.replaceAll("{version}", version));
  if (!isApp(p)) return [...names, ...toolOutputsFor(p)];
  return [...names, p.dmg.name.replaceAll("{version}", version), ...(p.sparkle ? [p.sparkle.feed] : []), ...Object.keys(p.carry)];
}
export const siblings = (p: PackageConfig, all: PackageConfig[]) => all.filter((q) => q.name !== p.name && q.repo.toLowerCase() === p.repo.toLowerCase());
export const siblingNames = (p: PackageConfig, all: PackageConfig[], version: string) => new Set(siblings(p, all).flatMap((q) => releaseNames(q, version)));
// The packages of p's repository whose archives a draft of version lacks while it holds all of p's: the hub keeps such a
// shared draft until they are there.
export function waitingSiblings(p: PackageConfig, all: PackageConfig[], version: string, files: string[]): string[] {
  const has = (q: PackageConfig) => Object.values(q.assets).every((n) => files.includes(n.replaceAll("{version}", version)));
  return has(p) ? siblings(p, all).filter((q) => !has(q)).map((q) => q.name) : [];
}
// A file of this version's release that `p` and another package of its repository both name; each would leave its check to the other.
export function sharedName(p: PackageConfig, all: PackageConfig[], version: string): { name: string; other: string } | undefined {
  const mine = releaseNames(p, version);
  for (const q of siblings(p, all)) {
    const name = releaseNames(q, version).find((n) => mine.includes(n));
    if (name) return { name, other: q.name };
  }
  return undefined;
}
export const sharedNameError = (p: PackageConfig, all: PackageConfig[], version: string): TapsterError | null => {
  const s = sharedName(p, all, version);
  return s ? new TapsterError(`${p.name} and ${s.other} share ${p.repo} and both name ${s.name} on its release ${version}`, "Give each package of one repository its own release files.") : null;
};

export type InvalidPackage = { name: string; repo: string | null; reason: string; fix: string; bundleIds?: string[] };
// An entry tapster.yml lists for p's repository but could not read: it may share p's releases, so they wait until it is fixed.
export const invalidSibling = (p: PackageConfig, invalid: InvalidPackage[]) => invalid.find((i) => i.repo?.toLowerCase() === p.repo.toLowerCase());
export const invalidSiblingDetail = (p: PackageConfig, i: InvalidPackage, tag: string) =>
  `${tag}: ${p.repo} is also listed by ${i.name}, which is invalid, so its releases wait until that entry is fixed`;

const issueText = (issues: z.core.$ZodIssue[]) => issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");

function checkPackage(p: PackageConfig, top: Omit<HubConfig, "packages">, hubOwner: string): void {
  if (p.sparkle && (p.sparkle.next_key === undefined) !== (p.sparkle.next_public_key === undefined)) {
    throw new TapsterError(`${p.name}: a rotation needs both sparkle.next_key and next_public_key`, "Set both or neither.");
  }
  if (!isApp(p) && p.sparkle && !p.app?.disk_images) {
    throw new TapsterError(`${p.name}: sparkle needs app.disk_images`, "Enable separate signed disk images first.");
  }
  if (isApp(p)) checkApp(p);
  else if (p.app) checkToolApp(p, p.app);
  if (p.certificate !== undefined && !macosCode(p)) {
    throw new TapsterError(`${p.name}: certificate picks the certificate for macOS code, but ${p.name} ships none`, "Map a darwin-* asset or remove certificate.");
  }
  const post = p.cask.postflight;
  if (post && !linked(p).includes(post.binary)) {
    throw new TapsterError(`${p.name}: cask.postflight runs ${post.binary}, which the cask does not link`, `Name one of the commands the cask links: ${linked(p).join(", ") || "none yet"}.`);
  }
  const linuxNames = !isApp(p) && p.app && Object.keys(p.assets).some((k) => k.startsWith("linux")) ? p.binaries.map((b) => b.split("/").pop()!) : null;
  if (post && linuxNames && !linuxNames.includes(post.binary)) {
    throw new TapsterError(`${p.name}: cask.postflight runs ${post.binary}, which the cask does not link on Linux`, `Name one of binaries, which the cask links on macOS and Linux: ${linuxNames.join(", ")}.`);
  }
  if (p.repo.split("/")[0]!.toLowerCase() !== hubOwner.toLowerCase()) {
    throw new TapsterError(`${p.name}: ${p.repo} is not owned by ${hubOwner}`, "tapster publishes only repositories of the hub's owner.");
  }
  const problems = p.description === undefined ? [] : descProblems(p.description, p.name);
  if (problems.length) throw new TapsterError(`${p.name}: Homebrew rejects the description because ${problems.join(" and ")}`, "Rewrite description in tapster.yml.");
  const entries = Object.entries(p.assets);
  if (entries.length === 0) throw new TapsterError(`${p.name}: assets is empty`, "Map at least one platform to an asset name.");
  for (const [platform, name] of entries) {
    if (name.replaceAll("{version}", "").includes("{") || name.replaceAll("{version}", "").includes("}")) {
      throw new TapsterError(`${p.name}: ${name} uses a placeholder other than {version}`, "Only {version} is replaced in asset names.");
    }
    if (platform.startsWith("darwin") && !name.endsWith(".tar.gz")) {
      throw new TapsterError(`${p.name}: the ${platform} asset must be a .tar.gz`, "Pack macOS builds as tar.gz; tapster reads them itself.");
    }
  }
  if (isApp(p) && /[{}]/.test(p.dmg.name.replaceAll("{version}", ""))) {
    throw new TapsterError(`${p.name}: ${p.dmg.name} uses a placeholder other than {version}`, "Only {version} is replaced in dmg.name.");
  }
  if (!isApp(p) && p.scoop && !Object.keys(p.assets).some((k) => k.startsWith("windows-"))) {
    throw new TapsterError(`${p.name}: scoop needs a Windows asset`, "Map windows-amd64 or windows-arm64. Otherwise remove scoop: true.");
  }
  if (isApp(p) || !p.linux) return;
  if (!Object.keys(p.assets).some((k) => k.startsWith("linux-"))) throw new TapsterError(`${p.name}: linux needs a Linux asset`, "Map linux-amd64 or linux-arm64. Otherwise remove linux: true.");
  if (!top.linux) throw new TapsterError(`${p.name} ships Linux packages, but tapster.yml names no linux.maintainer`, 'Add linux: { maintainer: "Name <address>" } at the top of tapster.yml.');
}

function conflicts(pkgs: [number, PackageConfig][]): Map<number, TapsterError> {
  const found = new Map<number, TapsterError>();
  const mark = (i: number, e: TapsterError) => found.has(i) || found.set(i, e);
  for (const [i, p] of pkgs) {
    const twins = pkgs.filter(([j, q]) => j !== i && q.name === p.name);
    if (twins.length) mark(i, new TapsterError(`package ${p.name} is listed twice`, "Keep one entry per package."));
    for (const [j, q] of pkgs) {
      if (j === i || q.name === p.name || q.repo.toLowerCase() !== p.repo.toLowerCase()) continue;
      const shared = releaseNames(p, "1.0.0").find((n) => releaseNames(q, "1.0.0").includes(n));
      if (shared) mark(i, new TapsterError(`${p.name} and ${q.name} share ${p.repo} and both name ${shared} on its releases`, "Give each package of one repository its own release files."));
    }
  }
  const binaries = pkgs.flatMap(([i, p]) => linked(p).map((id) => ({ i, p, id })));
  for (const a of binaries) {
    for (const b of binaries) {
      if (a.i === b.i || a.id !== b.id || a.p.name === b.p.name) continue;
      mark(a.i, new TapsterError(`${a.p.name} and ${b.p.name} both ship a binary named ${a.id}`, "Signed tools are identified by name, so each name may belong to one package."));
    }
  }
  const bundles = pkgs.flatMap(([i, p]) => bundleOwners([p]).map((o) => ({ i, ...o })));
  for (const a of bundles) {
    for (const b of bundles) {
      if (a.i !== b.i && a.id.toLowerCase() === b.id.toLowerCase()) mark(a.i, new TapsterError(`${a.name} and ${b.name} have the same bundle id`, "Each app needs its own bundle id."));
    }
    for (const bin of binaries) {
      const id = bin.id.toLowerCase();
      if (id !== a.id.toLowerCase() && !id.startsWith(`${a.id.toLowerCase()}.`)) continue;
      const e = new TapsterError(`the binary ${bin.id} would carry ${a.name}'s identity`, "Rename the binary.");
      mark(a.i, e);
      mark(bin.i, e);
    }
  }
  for (const [i, p] of pkgs) {
    if (!isApp(p)) continue;
    for (const [path, c] of Object.entries(p.code)) {
      const other = c.identifier && claimant(c.identifier, p.bundle_id, bundles);
      if (other) mark(i, foreignIdentifier(p.name, path, c.identifier!, other));
    }
  }
  return found;
}

export type Owner = { name: string; id: string };
export const bundleOwners = (all: PackageConfig[]): Owner[] =>
  all.flatMap((p) => (isApp(p) ? [{ name: p.name, id: p.bundle_id }] : p.app ? [{ name: p.name, id: p.app.bundle_id }] : []));
// An invalid entry still holds the bundle ids it names, so no other package signs code under them while it is broken.
export const reservedOwners = (invalid: InvalidPackage[]): Owner[] => invalid.flatMap((i) => (i.bundleIds ?? []).map((id) => ({ name: i.name, id })));
export const hubOwners = (all: PackageConfig[], invalid: InvalidPackage[]): Owner[] => [...bundleOwners(all), ...reservedOwners(invalid)];
const bundleIdsAt = (v: unknown): string[] => {
  if (!v || typeof v !== "object") return [];
  const { bundle_id, app } = v as { bundle_id?: unknown; app?: unknown };
  const nested = app && typeof app === "object" ? (app as { bundle_id?: unknown }).bundle_id : undefined;
  return [bundle_id, nested].filter((id): id is string => typeof id === "string" && BUNDLE_ID.test(id));
};
const inside = (id: string, ns: string) => {
  const a = id.toLowerCase();
  const b = ns.toLowerCase();
  return a === b || a.startsWith(`${b}.`);
};
// The other package whose bundle id `id` takes: code of the package `own` must not carry that identity. Another package's exact id is
// always taken; an ancestor's namespace is free only where it is also `own`'s namespace.
export const claimant = (id: string, own: string, owners: Owner[]): Owner | undefined =>
  owners.find((o) => o.id.toLowerCase() !== own.toLowerCase() && inside(id, o.id) && (id.toLowerCase() === o.id.toLowerCase() || !(inside(own, o.id) && inside(id, own))));
export const foreignIdentifier = (name: string, path: string, id: string, other: Owner) =>
  new TapsterError(`${name}: ${path} would be signed as ${id}, inside the bundle id ${other.id} of ${other.name}`, `Use an identifier outside ${other.id}.`);

export function parseHub(text: string, hubOwner: string): { config: HubConfig; invalid: InvalidPackage[] } {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    const line = (e as { linePos?: { line: number }[] }).linePos?.[0]?.line;
    throw new TapsterError(`tapster.yml is not valid YAML${line ? ` at line ${line}` : ""}`, "Fix the YAML syntax there.");
  }
  const top = hub.extend({ packages: z.array(z.unknown()) }).safeParse(raw);
  if (!top.success) throw new TapsterError(`tapster.yml is invalid: ${issueText(top.error.issues)}`, "Fix the listed fields.");
  const { packages, ...rest } = top.data;
  const failed = new Map<number, InvalidPackage>();
  const repoAt = (v: unknown) => {
    const r = v && typeof v === "object" && "repo" in v ? (v as { repo: unknown }).repo : undefined;
    return typeof r === "string" ? r : null;
  };
  const nameAt = (v: unknown, i: number) => {
    const n = v && typeof v === "object" && "name" in v ? (v as { name: unknown }).name : undefined;
    return typeof n === "string" && NAME.test(n) ? n : `packages[${i}]`;
  };
  const ok: [number, PackageConfig][] = [];
  for (const [i, v] of packages.entries()) {
    const r = pkg.safeParse(v);
    if (!r.success) {
      failed.set(i, { name: nameAt(v, i), repo: repoAt(v), reason: `${nameAt(v, i)} is invalid: ${issueText(r.error.issues)}`, fix: "Fix the listed fields in tapster.yml." });
      continue;
    }
    const p = r.data as PackageConfig;
    try {
      checkPackage(p, rest, hubOwner);
      ok.push([i, p]);
    } catch (e) {
      if (!(e instanceof TapsterError)) throw e;
      failed.set(i, { name: p.name, repo: p.repo, reason: e.reason, fix: e.fix });
    }
  }
  for (const [i, e] of conflicts(ok)) {
    const p = ok.find(([j]) => j === i)![1];
    failed.set(i, { name: p.name, repo: p.repo, reason: e.reason, fix: e.fix });
  }
  return {
    config: { ...rest, packages: ok.filter(([i]) => !failed.has(i)).map(([, p]) => p) },
    invalid: [...failed.entries()].sort(([a], [b]) => a - b).map(([i, v]) => {
      const ids = bundleIdsAt(packages[i]);
      return ids.length ? { ...v, bundleIds: ids } : v;
    }),
  };
}

export function parseConfig(text: string, hubOwner: string): HubConfig {
  const { config, invalid } = parseHub(text, hubOwner);
  if (invalid.length) throw new TapsterError(invalid.map((i) => i.reason).join("; "), invalid[0]!.fix);
  return config;
}

function checkToolApp(p: CliPackage, app: ToolApp): void {
  const platforms = Object.keys(p.assets);
  if (app.disk_images) {
    const names = releaseNames(p, "1.0.0");
    if (p.assets["darwin-universal"] || toolImages(p).some((i) => !p.assets[i.platform]?.endsWith(".tar.gz")) || new Set(names).size !== names.length) {
      throw new TapsterError(`${p.name}: disk_images needs separate darwin-arm64 and darwin-amd64 archives`, "Map two distinct .tar.gz files and remove darwin-universal.");
    }
  }
  if (!platforms.some((k) => k.startsWith("darwin"))) throw new TapsterError(`${p.name}: app needs a macOS archive that holds ${app.name}`, "Map a darwin-* asset or remove app.");
  for (const [platform, asset] of Object.entries(p.assets)) {
    if (!platform.startsWith("linux")) continue;
    if (asset.toLowerCase().includes(app.name.toLowerCase())) throw new TapsterError(`${p.name}: the ${platform} asset names ${app.name}, but a Linux archive holds the bare binaries`, "Pack the app only into the macOS archives.");
    if (!asset.endsWith(".tar.gz")) throw new TapsterError(`${p.name}: the ${platform} asset must be a .tar.gz`, "Pack Linux builds as tar.gz; tapster checks that they hold no app.");
  }
  const inside = p.binaries.find((b) => b === app.name || b.startsWith(`${app.name}/`));
  if (inside) throw new TapsterError(`${p.name}: ${inside} is inside ${app.name}`, "Remove it from binaries: the hub signs the app as a whole. List commands to link under app.binaries.");
}

function checkApp(p: AppPackage): void {
  const darwin = Object.keys(p.assets).filter((k) => k.startsWith("darwin"));
  if (darwin.length !== 1 || Object.keys(p.assets).length !== 1) {
    throw new TapsterError(`${p.name}: an app needs exactly one darwin asset and nothing else`, "Map one of darwin-arm64, darwin-amd64 or darwin-universal to the app archive.");
  }
  p.dmg.volume ??= p.app.replace(/\.app$/, "").slice(0, 27);
  for (const [path, c] of Object.entries(p.code)) {
    if (c.identifier && !c.identifier.startsWith(`${p.bundle_id}.`)) {
      throw new TapsterError(`${p.name}: the identifier for ${path} is outside ${p.bundle_id}`, `Use an identifier that starts with ${p.bundle_id}.`);
    }
  }
}

export const versionOf = (tag: string) => tag.slice(1);

export function linuxUrl(config: HubConfig, hub: string): string {
  const [owner, repo] = hub.split("/") as [string, string];
  return config.linux?.url ?? `https://${owner.toLowerCase()}.github.io/${repo}`;
}

export function assetName(p: PackageConfig, platform: Platform, version: string): string | undefined {
  return p.assets[platform]?.replaceAll("{version}", version);
}
