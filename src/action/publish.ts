import * as core from "@actions/core";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { appAsset, dmgName } from "../appcheck";
import { readTarGz, writeTarGz } from "../archive";
import { type ChecksumLine, parseChecksums, sha256, writeChecksums } from "../checksums";
import { readTree } from "../extract";
import { type AppPackage, type PackageConfig, invalidSibling, invalidSiblingDetail, isApp, parseHub, siblings, versionOf } from "../config";
import { completeNotes } from "../directcommits";
import { TapsterError } from "../errors";
import { GitHub } from "../github";
import { commitToHub, readHubFile, releaseMessage } from "../hubcommit";
import { readSecret, requireVar } from "../mask";
import { type Outgoing, assertFinal, assertPublished, makeLatest, resumeSwap, sameAssets, stageAndSwap, waitDownloadable } from "../publish";
import { failure, info, record, warn } from "../report";
import { STATE_PATH, type State, type StateEntry, emptyState, latestPublished, parseState, recordedChecksums, recordedEntry, retagged, serializeState, upsert } from "../state";
import { type InstallationToken, installationToken } from "../token";
import { type DarwinArchive, type Fetched, loadManifest, workdir } from "../workdir";
import type { Context } from "./context";
import { feedPaths, imagePaths } from "./package";
import { journal } from "./pending";
import { packageFiles } from "./render";

export function appOutputs(pkg: AppPackage, tag: string, checksums: ChecksumLine[], dmg: Buffer, feed: Buffer | null): { files: Outgoing[]; remove: string[] } {
  const version = versionOf(tag);
  const files: Outgoing[] = [{ name: dmgName(pkg, version), data: dmg }, ...(feed ? [{ name: pkg.sparkle!.feed, data: feed }] : [])];
  const carried = checksums.filter((l) => Object.hasOwn(pkg.carry, l.name));
  const sums = writeChecksums([...files.map((f) => ({ sha256: sha256(f.data), name: f.name })), ...carried]);
  return { files: [...files, { name: "checksums.txt", data: Buffer.from(sums) }], remove: [appAsset(pkg, version)] };
}

function recordedApp(state: State, pkg: string, releaseId: number): StateEntry["app"] {
  const app = state.packages[pkg]?.find((e) => e.releaseId === releaseId)?.app;
  if (!app) throw new TapsterError("the state has no app facts for this release", "Delete the draft and release again.");
  return app;
}

export async function repackTool(original: Buffer, a: DarwinArchive, mtime: number): Promise<Buffer> {
  const entries = readTarGz(original).filter((e) => a.app === undefined || e.name.split("/")[0] !== a.app);
  for (const e of entries) if (a.binaries.includes(e.name)) e.data = await readFile(join(a.dir, e.name));
  if (a.app) await readTree(join(a.dir, a.app), a.app, entries);
  return writeTarGz(entries, mtime);
}

export async function toolOutputs(item: Pick<Fetched, "archives" | "checksums">, dir: string, mtime: number, images: { name: string; path: string }[] = []): Promise<{ files: Outgoing[]; sums: Buffer }> {
  const lines = item.checksums.map((l) => ({ ...l }));
  const files: Outgoing[] = [];
  for (const a of item.archives) {
    const data = await repackTool(await readFile(join(dir, "assets", a.asset)), a, mtime);
    files.push({ name: a.asset, data });
    lines.find((l) => l.name === a.asset)!.sha256 = sha256(data);
  }
  for (const { name, path } of images) {
    const data = await readFile(path);
    files.push({ name, data });
    lines.push({ name, sha256: sha256(data) });
  }
  return { files, sums: Buffer.from(writeChecksums(lines)) };
}

export const attestLines =(files: Outgoing[]) => writeChecksums(files.map((f) => ({ sha256: sha256(f.data), name: f.name })));

export function attestDecision(signed: boolean, hubPrivate: boolean): { attest: boolean; note: string | null } {
  if (!signed) return { attest: false, note: null };
  if (hubPrivate) return { attest: false, note: "the hub is a private repository, where GitHub offers no attestations; the published files are not attested" };
  return { attest: true, note: null };
}

// The checksums.txt of a release that several packages share: each package's lines as it would write them alone, the rest unchanged.
export function sharedChecksums(lines: ChecksumLine[], files: Outgoing[], remove: string[]): Buffer {
  const kept = lines.filter((l) => !remove.includes(l.name) && !files.some((f) => f.name === l.name));
  return Buffer.from(writeChecksums([...kept, ...files.map((f) => ({ sha256: sha256(f.data), name: f.name }))]));
}

export type Work = { item: Fetched; pkg: PackageConfig };

// Publishes one release with the finished work of every package that shares it, in one swap; returns the signed files.
export async function publishRelease(gh: GitHub, hubGh: GitHub, hub: string, group: Work[], pem: string): Promise<Outgoing[]> {
  const { item: first, pkg: lead } = group[0]!;
  const { repo } = lead;
  const { tag, releaseId } = first;
  const release = await gh.getRelease(repo, releaseId);
  const apps = new Map<string, StateEntry["app"]>();
  const signed: Outgoing[] = [];
  let expected: string | undefined;
  const entry = (name: string, status: StateEntry["status"]): StateEntry => {
    const app = apps.get(name);
    return { tag, releaseId, checksums: expected!, status, ...(app ? { app } : {}) };
  };
  if (group.some((w) => w.item.resume !== first.resume)) {
    throw new TapsterError("the packages of this release disagree on whether tapster began publishing it", "Delete the draft and release again.");
  }
  if (group.some((w) => w.item.tag !== release.tag_name)) {
    const checked = [...new Set(group.map((w) => w.item.tag))].join(", ");
    throw new TapsterError(`the packages of this release were checked for ${checked}, but the draft is tagged ${release.tag_name}`, "Nothing was changed; the next run checks the draft again.");
  }
  const pending = journal(hubGh, hub, repo, releaseId, pem);
  let checkpoint = await pending.read();
  if (!release.draft && !(first.resume && checkpoint)) {
    throw new TapsterError("the release is no longer a draft", "Check who published it before retrying.");
  }
  if (checkpoint) {
    for (const entries of Object.values(checkpoint.state.packages)) {
      const moved = retagged(entries[0], tag);
      if (moved) throw moved;
    }
  }
  if (first.resume) {
    // A run started by an older action may still have its recovery record on main.
    const state = checkpoint?.state ?? parseState(await readHubFile(hubGh, hub, STATE_PATH, "main"));
    for (const { pkg } of group) {
      const moved = retagged(recordedEntry(state, pkg.name, releaseId), release.tag_name);
      if (moved) throw moved;
    }
    // A package added to the repository while the release was half-published has no record; the one its siblings recorded holds for all.
    const recorded = new Set(group.flatMap(({ pkg }) => recordedChecksums(state, pkg.name, releaseId) ?? []));
    expected = recorded.size === 1 ? [...recorded][0] : undefined;
    for (const { pkg } of group) if (isApp(pkg) || pkg.sparkle) apps.set(pkg.name, recordedApp(state, pkg.name, releaseId));
    if (!release.draft && !expected) throw new TapsterError("missing recorded checksums", "Check the pending release.");
    if (release.draft) await resumeSwap(gh, repo, release, expected, group.flatMap(({ pkg }) => (isApp(pkg) ? [appAsset(pkg, versionOf(tag))] : [])));
  } else {
    if (group.some((w) => !sameAssets(first.before, w.item.before))) {
      throw new TapsterError("the draft changed while tapster worked on it", "The project is still uploading or edited the draft; the next run starts over.");
    }
    const files: Outgoing[] = [];
    const remove: string[] = [];
    let sums: Buffer | undefined;
    for (const { item, pkg } of group) {
      if (isApp(pkg)) {
        const work = item.app!;
        const out = appOutputs(pkg, tag, item.checksums, await readFile(work.dmg!), work.feed ? await readFile(work.feed) : null);
        files.push(...out.files.filter((f) => f.name !== "checksums.txt"));
        remove.push(...out.remove);
        sums = out.files.find((f) => f.name === "checksums.txt")!.data;
        const { macos, build, version } = work.facts;
        apps.set(pkg.name, { macos, identifiers: work.identifiers, ...(build === version ? {} : { build }) });
      } else {
        const mtime = Math.floor(Date.parse(release.created_at) / 1000);
        if (pkg.sparkle) {
          const facts = item.archives[0]?.facts;
          if (!facts || item.status !== "sparkled") throw new TapsterError("missing signed feeds", "Run the Sparkle step before publishing.");
          apps.set(pkg.name, { macos: facts.macos, identifiers: [], ...(facts.build === facts.version ? {} : { build: facts.build }) });
        }
        const out = await toolOutputs(item, join(workdir(), pkg.name, tag), mtime, [...imagePaths(pkg, item), ...feedPaths(pkg, item)]);
        files.push(...out.files);
        sums = out.sums;
      }
    }
    if (group.length > 1) sums = sharedChecksums(first.checksums, files, remove);
    signed.push(...files);
    expected = sha256(sums!);
    const state = group.reduce((s, { pkg }) => upsert(s, pkg.name, entry(pkg.name, "publishing")), emptyState());
    checkpoint = await pending.save(state, checkpoint);
    await stageAndSwap(gh, repo, releaseId, [...files, { name: "checksums.txt", data: sums! }], first.before, remove);
  }
  if (release.draft) {
    await assertFinal(gh, repo, releaseId, expected!);
    const body = await completeNotes(gh, repo, tag, release.body).catch(() => {
      warn(`${repo} ${tag}: could not add commits without a pull request to the release notes`);
      return null;
    });
    await gh.updateRelease(repo, releaseId, tag, { draft: false, make_latest: makeLatest(tag, await gh.listReleases(repo)), ...(body ? { body } : {}) });
  }
  const project = await gh.getRepo(repo);
  if (project.private) warn(`${group.map((w) => w.pkg.name).join(", ")}: ${repo} is private, so its files cannot be downloaded by Homebrew users`);
  else await waitDownloadable((await gh.getRelease(repo, releaseId)).assets.map((a) => a.browser_download_url));
  const published = await gh.getRelease(repo, releaseId);
  if (published.draft || published.tag_name !== tag) throw new TapsterError("the release changed during publication", "Check its tag and draft status.");
  const sums = await assertPublished(gh, repo, published, expected!);
  const lines = parseChecksums(sums.toString("utf8"));
  const message = releaseMessage(group.map(({ pkg }) => ({ name: pkg.name, repo, tag })));
  await commitToHub(hubGh, hub, message, async (read) => {
    const before = await read(STATE_PATH);
    const state = group.reduce((s, { pkg }) => upsert(s, pkg.name, entry(pkg.name, "published")), parseState(before));
    const content = serializeState(state);
    if (content === before) return [];
    const changes = [{ path: STATE_PATH, content }];
    if (!project.private) {
      const config = await read("tapster.yml");
      const current = config && parseHub(config, hub.split("/")[0]!);
      const packages = current && current.config.packages.filter((p) => p.repo.toLowerCase() === repo.toLowerCase());
      if (!current || !packages || invalidSibling(lead, current.invalid) || packages.length !== group.length ||
          group.some(({ pkg }) => !packages.some((p) => isDeepStrictEqual(p, pkg)))) {
        throw new TapsterError("the project configuration changed during publication", "The next run checks the new configuration before writing package files.");
      }
      for (const { pkg } of group) {
        const latest = latestPublished(state, pkg.name);
        if (latest?.releaseId === releaseId) changes.push(...packageFiles(pkg, latest, lines, project));
      }
    }
    return changes;
  });
  if (checkpoint) await pending.clear(checkpoint.sha).catch(() => warn(`Could not remove tapster-pending/${releaseId} after publication.`));
  return signed;
}

export type PublishDeps = { token?: (repo: string) => Promise<InstallationToken>; github?: (token: string) => GitHub };

export async function publishMode(ctx: Context, deps: PublishDeps = {}): Promise<void> {
  const appId = requireVar("TAPSTER_APP_ID");
  const pem = readSecret("TAPSTER_APP_PRIVATE_KEY");
  const github = deps.github ?? ((token: string) => new GitHub(token));
  const token = deps.token ?? ((repo: string) => installationToken(appId, pem, repo, { contents: "write" }));
  const hubGh = github(readSecret("GITHUB_TOKEN"));
  const attested: Outgoing[] = [];
  const releases = new Map<string, Work[]>();
  for (const item of (await loadManifest()).items) {
    const pkg = ctx.config.packages.find((p) => p.name === item.package);
    if (!pkg || item.status !== (isApp(pkg) || pkg.sparkle ? "sparkled" : pkg.app?.disk_images ? "sealed" : "signed")) continue;
    const key = `${pkg.repo.toLowerCase()} ${item.releaseId}`;
    releases.set(key, [...(releases.get(key) ?? []), { item, pkg }]);
  }
  for (const group of releases.values()) {
    const broken = invalidSibling(group[0]!.pkg, ctx.invalid);
    if (broken) {
      for (const { item, pkg } of group) record({ item: `${item.package} ${item.tag}`, result: "waiting", detail: invalidSiblingDetail(pkg, broken, item.tag) });
      continue;
    }
    const missing = siblings(group[0]!.pkg, ctx.config.packages).filter((s) => !group.some((w) => w.pkg.name === s.name));
    if (missing.length) {
      const detail = `the release is shared with ${missing.map((s) => s.name).join(", ")}, which did not finish; it stays a draft`;
      for (const { item } of group) record({ item: `${item.package} ${item.tag}`, result: "waiting", detail });
      continue;
    }
    let tok: InstallationToken | undefined;
    try {
      tok = await token(group[0]!.pkg.repo);
      attested.push(...(await publishRelease(github(tok.token), hubGh, ctx.hub, group, pem)));
      for (const { item } of group) record({ item: `${item.package} ${item.tag}`, result: "published", detail: "" });
    } catch (e) {
      for (const { item } of group) failure(`${item.package} ${item.tag}`, e);
    } finally {
      await tok?.revoke();
    }
  }
  const signedAny = attested.length > 0;
  const decision = attestDecision(signedAny, signedAny && (await hubGh.getRepo(ctx.hub)).private);
  if (decision.note) info(`hub: ${decision.note}`);
  core.setOutput("attest", String(decision.attest));
  core.setOutput("attest-checksums", decision.attest ? attestLines(attested).trimEnd() : "");
}
