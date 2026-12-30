import * as core from "@actions/core";
import { isDeepStrictEqual } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type AppFacts, type ReadPlist, appFacts, carryCheck, checkArchiveRoot, checkToolApp, systemPlist } from "../appcheck";
import { isMachO, readTarGz, resolveSymlinks } from "../archive";
import { verifyAttestation } from "../attest";
import { macCodeIn } from "../maccode";
import { parseChecksums, sha256 } from "../checksums";
import { type AppPackage, type CliPackage, type Owner, type PackageConfig, type Platform, type ToolApp, assetName, isApp, reservedOwners, sharedNameError, siblingNames, imageApp, toolImages, toolOutputsFor, versionOf } from "../config";
import { TapsterError } from "../errors";
import { type Asset, GitHub, type Release } from "../github";
import { type WorkItem, draftOrigin } from "../plan";
import { writeTree } from "../extract";
import { readSecret, requireVar } from "../mask";
import { pooled } from "../pool";
import { failure, warn } from "../report";
import { STATE_PATH, type State, checkBuildOrder, parseState } from "../state";
import { type InstallationToken, attestationToken, installationToken } from "../token";
import { type DarwinArchive, type Fetched, type Manifest, saveManifest, workdir } from "../workdir";
import { type Context, parseWork } from "./context";

async function unpackApp(ctx: Context, pkg: AppPackage, tag: string, archive: Buffer, dir: string, created: string, readPlist: ReadPlist): Promise<Fetched["app"]> {
  const entries = readTarGz(archive);
  checkArchiveRoot(entries, pkg);
  await writeTree(entries, join(dir, "app"));
  const appDir = join(dir, "app", pkg.app);
  const facts = await appFacts(appDir, pkg, ctx.config.packages, tag, readPlist, reservedOwners(ctx.invalid));
  return { dir: appDir, facts, created, identifiers: [], dmg: null, feed: null };
}

export async function unpackTool(pkg: CliPackage, all: PackageConfig[], name: string, archive: Buffer, binDir: string, readPlist: ReadPlist = systemPlist, reserved: Owner[] = [], platform?: Platform, version?: string): Promise<{ binaries: string[]; app?: string; facts?: AppFacts }> {
  const app = pkg.app;
  const entries = readTarGz(archive);
  const inApp = (n: string) => app !== undefined && n.split("/")[0] === app.name;
  if (app) {
    const twin = entries.map((e) => e.name.split("/")[0]!).find((top) => top !== app.name && top.toLowerCase() === app.name.toLowerCase());
    if (twin) throw new TapsterError(`${name} holds both ${app.name} and ${twin}, which macOS treats as one folder`, "Pack the app once, under the name in tapster.yml.");
    for (const [link, target] of resolveSymlinks(entries)) {
      if (inApp(link) && !target.toLowerCase().startsWith(`${app.name.toLowerCase()}/`)) {
        throw new TapsterError(`${name} has a symlink ${link} that leaves ${app.name}`, "Keep the app's symlinks inside the app.");
      }
    }
  }
  const image = toolImages(pkg).find((i) => i.platform === platform);
  if (app?.disk_images && !image) throw new TapsterError(`missing architecture for ${name}`, "Check the macOS asset mapping.");
  const found: string[] = [];
  for (const e of entries) {
    if (e.type !== "file") continue;
    // A thin, little-endian Mach-O 64 header identifies the actual CPU, independent of the filename.
    if (image && isMachO(e.data) && (e.data.length < 32 || e.data.readUInt32LE(0) !== 0xfeedfacf || e.data.readUInt32LE(4) !== image.cpu)) {
      throw new TapsterError(`${e.name} in ${name} is not a thin ${image.platform} executable`, "Build every bundled executable for the selected architecture.");
    }
    if (inApp(e.name)) continue;
    const listed = pkg.binaries.includes(e.name);
    const macho = isMachO(e.data);
    if (macho && !listed) throw new TapsterError(`${name} holds ${e.name}, a Mach-O file not listed in binaries`, "List every macOS executable in binaries.");
    if (listed && !macho) throw new TapsterError(`${e.name} in ${name} is not a Mach-O binary`, "binaries must name the macOS executables in the archive.");
    if (!listed) continue;
    const out = join(binDir, e.name);
    await mkdir(dirname(out), { recursive: true, mode: 0o700 });
    await writeFile(out, e.data, { mode: 0o755 });
    found.push(e.name);
  }
  const missing = pkg.binaries.filter((b) => !found.includes(b));
  if (missing.length) throw new TapsterError(`${name} does not contain ${missing.join(", ")}`, "Check binaries in tapster.yml.");
  if (!app) return { binaries: found };
  const own = entries.filter((e) => inApp(e.name));
  if (!own.some((e) => e.name.startsWith(`${app.name}/`))) throw new TapsterError(`${name} does not contain ${app.name}`, "Pack the app at the top of the archive or remove app from tapster.yml.");
  await writeTree(own, binDir);
  if (pkg.sparkle) {
    if (!platform || !version) throw new TapsterError("missing update target", "Check the release version and platform.");
    const facts = await appFacts(join(binDir, app.name), imageApp(pkg, platform), all, `v${version}`, readPlist, reserved);
    return { binaries: found, app: app.name, facts };
  }
  await checkToolApp(join(binDir, app.name), app, all, readPlist, reserved);
  return { binaries: found, app: app.name };
}

function checkLinuxArchive(pkg: CliPackage, app: ToolApp, name: string, archive: Buffer): void {
  const entries = readTarGz(archive);
  const held = entries.map((e) => e.name.split("/")[0]!).find((top) => top.toLowerCase() === app.name.toLowerCase());
  if (held) throw new TapsterError(`${name} holds ${held}, but a Linux archive holds the bare binaries`, "Pack the app only into the macOS archives.");
  const missing = pkg.binaries.filter((b) => !entries.some((e) => e.type === "file" && e.name === b));
  if (missing.length) throw new TapsterError(`${name} does not contain ${missing.join(", ")}`, "Check binaries in tapster.yml.");
}

export async function unpackArchives(pkg: CliPackage, all: PackageConfig[], version: string, dir: string, readPlist: ReadPlist = systemPlist, reserved: Owner[] = []): Promise<DarwinArchive[]> {
  const archives: DarwinArchive[] = [];
  for (const platform of Object.keys(pkg.assets) as Platform[]) {
    const name = assetName(pkg, platform, version)!;
    if (platform.startsWith("linux") && pkg.app) checkLinuxArchive(pkg, pkg.app, name, await readFile(join(dir, "assets", name)));
    if (!platform.startsWith("darwin")) continue;
    const binDir = join(dir, "bin", name);
    const unpacked = await unpackTool(pkg, all, name, await readFile(join(dir, "assets", name)), binDir, readPlist, reserved, platform, version);
    archives.push({ asset: name, platform, dir: binDir, ...unpacked });
  }
  if (pkg.sparkle && (archives.length !== 2 || !archives[0]?.facts || !isDeepStrictEqual(archives[0].facts, archives[1]?.facts))) {
    throw new TapsterError("the two app builds disagree", "Use the same version, build, minimum macOS and update key for both architectures.");
  }
  return archives;
}

export function assertFetchable(release: Release, item: WorkItem, owner: string): void {
  if ((!release.draft && !item.resume) || release.tag_name !== item.tag) {
    throw new TapsterError("the release is no longer the draft that was checked", "The next run checks again.");
  }
  const foreign = item.resume ? null : draftOrigin(release, owner);
  if (foreign) throw new TapsterError(foreign, "Delete the draft and release again from the project's workflow.");
}

// The release files a package checks: all but those another package of the same repository reads or writes, which that package checks.
export function ownAssets<T extends { name: string }>(assets: T[], pkg: PackageConfig, all: PackageConfig[], version: string): T[] {
  const twice = sharedNameError(pkg, all, version);
  if (twice) throw twice;
  const others = siblingNames(pkg, all, version);
  return assets.filter((a) => !others.has(a.name));
}

// Unpacks the checked files of a package in dir and checks the code they hold; the bundle ids of invalid entries stay reserved.
export async function unpackFetched(ctx: Context, pkg: PackageConfig, tag: string, dir: string, created: string, readPlist: ReadPlist = systemPlist): Promise<Pick<Fetched, "app" | "archives">> {
  const version = versionOf(tag);
  if (isApp(pkg)) {
    const name = assetName(pkg, Object.keys(pkg.assets)[0] as Platform, version)!;
    return { app: await unpackApp(ctx, pkg, tag, await readFile(join(dir, "assets", name)), dir, created, readPlist), archives: [] };
  }
  return { archives: await unpackArchives(pkg, ctx.config.packages, version, dir, readPlist, reservedOwners(ctx.invalid)) };
}

export async function fetchMode(ctx: Context): Promise<void> {
  const appId = requireVar("TAPSTER_APP_ID");
  const pem = readSecret("TAPSTER_APP_PRIVATE_KEY");
  const manifest: Manifest = { items: [] };
  let state: State | undefined;
  for (const item of parseWork(core.getInput("work"))) {
    const pkg = ctx.config.packages.find((p) => p.name === item.package);
    if (!pkg) {
      failure(item.package, new TapsterError("the package is not in tapster.yml", "The config changed since the check; the next run checks again."));
      continue;
    }
    let tok: InstallationToken | undefined;
    let attTok: InstallationToken | undefined;
    try {
      tok = await installationToken(appId, pem, pkg.repo, { contents: "write" });
      const gh = new GitHub(tok.token);
      const release = await gh.getRelease(pkg.repo, item.releaseId);
      assertFetchable(release, item, ctx.owner);
      const fetched: Fetched = { ...item, before: release.assets, checksums: [], archives: [], status: "fetched" };
      if (!item.resume) {
        const repo = await gh.getRepo(pkg.repo);
        const dir = join(workdir(), pkg.name, item.tag);
        await mkdir(join(dir, "assets"), { recursive: true, mode: 0o700 });
        const sums = release.assets.find((a) => a.name === "checksums.txt");
        if (!sums) throw new TapsterError("checksums.txt disappeared from the draft", "The next run checks again.");
        fetched.checksums = parseChecksums((await gh.downloadAsset(pkg.repo, sums.id)).toString("utf8"));
        const version = versionOf(item.tag);
        const own = ownAssets(release.assets, pkg, ctx.config.packages, version);
        const collision = toolOutputsFor(pkg).find((i) => own.some((a) => a.name === i));
        if (collision) throw new TapsterError(`${collision} is reserved for the signed disk image or feed`, "Upload only the source archives.");
        if (isApp(pkg)) carryCheck(own, fetched.checksums, pkg, version);
        const carried = (name: string) => isApp(pkg) && Object.hasOwn(pkg.carry, name);
        const signedHere = new Set((Object.keys(pkg.assets) as Platform[]).filter((p) => p.startsWith("darwin")).map((p) => assetName(pkg, p, version)!));
        const attested = pkg.attestation === "off" ? null : (attTok = await attestationToken(appId, pem, pkg.repo)).token;
        const take = async (a: Asset) => {
          const data = await gh.downloadAsset(pkg.repo, a.id);
          const line = fetched.checksums.find((l) => l.name === a.name);
          if (!line || sha256(data) !== line.sha256 || (a.digest !== null && a.digest !== `sha256:${line.sha256}`)) {
            throw new TapsterError(`${a.name} does not match checksums.txt`, "Rebuild the release; the files changed after the checksums were written.");
          }
          const unsigned = signedHere.has(a.name) ? null : macCodeIn(a.name, data);
          if (unsigned) throw new TapsterError(unsigned, "Map every macOS archive in tapster.yml so tapster signs it or stop attaching the file.");
          const file = join(dir, "assets", a.name);
          await writeFile(file, data, { mode: 0o600 });
          if (attested && !carried(a.name) && (await verifyAttestation(file, pkg, item.tag, repo.private, attested)) === "skipped") {
            warn(`${pkg.name} ${item.tag}: ${a.name} has no attestation; ${pkg.repo} is private, so this is allowed`);
          }
        };
        // The first file goes alone: gh downloads and stores its trust roots during that check and the others only read them.
        const files = own.filter((a) => a.name !== "checksums.txt").sort((a, b) => Number(carried(a.name)) - Number(carried(b.name)));
        await pooled(files.slice(0, 1), 1, take);
        await pooled(files.slice(1), 4, take);
        Object.assign(fetched, await unpackFetched(ctx, pkg, item.tag, dir, release.created_at));
        const build = fetched.app?.facts.build ?? fetched.archives[0]?.facts?.build;
        if (pkg.sparkle && build) {
          fetched.created = release.created_at;
          state ??= parseState(await readFile(join(ctx.workspace, STATE_PATH), "utf8").catch((e) => {
            if (e.code === "ENOENT") return null;
            throw e;
          }));
          for (const old of state.packages[pkg.name] ?? []) {
            if (old.app) checkBuildOrder(item.tag, build, old.tag, old.app.build);
          }
          for (const other of manifest.items) {
            const previous = other.app?.facts.build ?? other.archives[0]?.facts?.build;
            if (other.package === pkg.name && previous) checkBuildOrder(item.tag, build, other.tag, previous);
          }
        }
      }
      manifest.items.push(fetched);
    } catch (e) {
      failure(`${item.package} ${item.tag}`, e, item.releaseId);
    } finally {
      await tok?.revoke();
      await attTok?.revoke();
    }
  }
  await saveManifest(manifest);
}
