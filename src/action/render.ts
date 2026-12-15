import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type ChecksumLine, parseChecksums, sha256 } from "../checksums";
import { dmgName } from "../appcheck";
import { isMachO, readTarGz } from "../archive";
import { type AppPackage, type CliPackage, type PackageConfig, type Platform, isApp, parseTag, toolImages, versionOf } from "../config";
import { GitHubError, TapsterError } from "../errors";
import { GitHub, type Release } from "../github";
import { commitToHub, releaseMessage } from "../hubcommit";
import { holdsExactly } from "../publish";
import { readSecret } from "../mask";
import { type AppRenderInput, type Download, caskPath, descProblems, downloadUrl, hasCask, renderAppCask, renderCask, renderScoop, scoopPath } from "../render";
import { failure, record } from "../report";
import { run } from "../run";
import { STATE_PATH, type State, type StateEntry, latestPublished, parseState, serializeState, upsert } from "../state";
import type { Context } from "./context";

const readIfExists = (path: string) => readFile(path, "utf8").catch(() => null);

async function readable(gh: GitHub, repo: string, id: number): Promise<Release | null> {
  try {
    return await gh.getRelease(repo, id);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

export function buildDownloads(pkg: CliPackage, tag: string, lines: ChecksumLine[]): Download[] {
  const version = versionOf(tag);
  return (Object.entries(pkg.assets) as [Platform, string][]).map(([platform, template]) => {
    const name = template.replaceAll("{version}", version);
    const line = lines.find((l) => l.name === name);
    if (!line) throw new TapsterError(`${name} is not in the published checksums.txt`, "Check assets in tapster.yml.");
    return { platform, url: downloadUrl(pkg.repo, tag, name), sha256: line.sha256 };
  });
}

export function appCaskInput(pkg: AppPackage, entry: StateEntry, lines: ChecksumLine[], text: { description: string; homepage: string }): AppRenderInput {
  if (!entry.app) throw new TapsterError(`${entry.tag} has no app facts in the state`, "Publish the next release with this tapster version.");
  const version = versionOf(entry.tag);
  const line = lines.find((l) => l.name === dmgName(pkg, version));
  if (!line) throw new TapsterError(`${dmgName(pkg, version)} is not in the published checksums.txt`, "Check dmg.name in tapster.yml.");
  return { pkg, version, sha256: line.sha256, macos: entry.app.macos, ...text };
}

export function packageFiles(pkg: PackageConfig, latest: StateEntry, lines: ChecksumLine[], repo: { description: string | null; html_url: string }) {
  const text = { description: pkg.description ?? repo.description ?? pkg.name, homepage: pkg.homepage ?? repo.html_url };
  const problems = descProblems(text.description, pkg.name);
  if (problems.length) throw new TapsterError(`Homebrew rejects the description of ${pkg.repo} because ${problems.join(" and ")}`, "Set description in tapster.yml.");
  if (isApp(pkg)) return [{ path: caskPath(pkg.name), content: renderAppCask(appCaskInput(pkg, latest, lines, text)) }];
  const input = { pkg, version: versionOf(latest.tag), downloads: buildDownloads(pkg, latest.tag, lines), ...text, license: pkg.license ?? null };
  const cask = renderCask(input);
  const scoop = renderScoop(input);
  return [...(cask ? [{ path: caskPath(pkg.name), content: cask }] : []), ...(scoop ? [{ path: scoopPath(pkg.name), content: scoop }] : [])];
}

export async function headIsStale(ws: string): Promise<boolean> {
  const out = await run("git", ["-C", ws, "log", "-1", "--format=%ct"]).catch(() => ({ stdout: "0" }));
  const last = Number(out.stdout.trim());
  return last > 0 && Date.now() / 1000 - last > 30 * 86400;
}

export async function renderNeeded(ctx: Context, skip: Set<string> = new Set()): Promise<boolean> {
  if (await headIsStale(ctx.workspace)) return true;
  const state = parseState(await readIfExists(join(ctx.workspace, STATE_PATH)));
  if (Object.entries(state.packages).some(([name, list]) => !skip.has(name) && list.some((e) => e.status === "publishing"))) return true;
  for (const pkg of ctx.config.packages) {
    if (skip.has(pkg.name)) continue;
    const latest = latestPublished(state, pkg.name);
    if (!latest) continue;
    if (!hasCask(pkg)) {
      if (isApp(pkg) || !pkg.scoop) continue;
      const scoop = await readIfExists(join(ctx.workspace, scoopPath(pkg.name)));
      if (!scoop?.includes(`"version": ${JSON.stringify(versionOf(latest.tag))}`)) return true;
      continue;
    }
    const cask = await readIfExists(join(ctx.workspace, caskPath(pkg.name)));
    if (!cask?.includes(`  version "${versionOf(latest.tag)}"\n`)) return true;
  }
  return false;
}

// A release a run left publishing counts as published only if it holds exactly the files tapster recorded.
export async function recoverPublishing(gh: GitHub, packages: PackageConfig[], state: State): Promise<State> {
  let next = state;
  for (const [name, entries] of Object.entries(state.packages)) {
    const pkg = packages.find((p) => p.name === name);
    if (!pkg) continue;
    for (const e of entries.filter((x) => x.status === "publishing")) {
      try {
        const r = await readable(gh, pkg.repo, e.releaseId);
        if (!r || r.draft) continue;
        const sums = r.assets.find((a) => a.name === "checksums.txt");
        const data = sums ? await gh.downloadAsset(pkg.repo, sums.id) : null;
        if (data && sha256(data) === e.checksums && holdsExactly(r, data)) next = upsert(next, name, { ...e, status: "published" });
        else record({ item: `${name} ${e.tag}`, result: "skipped", detail: "published, but its files differ from what tapster recorded; not rendered" });
      } catch (err) {
        failure(`${name} ${e.tag}`, err);
      }
    }
  }
  return next;
}

// A configuration PR can land before its draft is signed. Check changed links
// against the published archives before rewriting a working cask for that tag.
export async function publishedLinksAvailable(
  gh: Pick<GitHub, "downloadAsset">, pkg: CliPackage, release: Release, lines: ChecksumLine[], current: string | null,
): Promise<boolean> {
  const app = pkg.app;
  const version = versionOf(release.tag_name);
  if (!app?.binaries.length || !current?.includes(`  version "${version}"\n`)) return true;
  const links = new Set(current.split("\n").map((line) => line.trim()));
  const added = app.binaries.filter((path) => !links.has(`binary "#{appdir}/${app.name}/${path}"`));
  if (!added.length) return true;
  for (const [platform, template] of Object.entries(pkg.assets)) {
    if (!platform.startsWith("darwin")) continue;
    const name = template.replaceAll("{version}", version);
    const asset = release.assets.find((a) => a.name === name);
    const checksum = lines.find((line) => line.name === name);
    if (!asset || !checksum) return false;
    const data = await gh.downloadAsset(pkg.repo, asset.id);
    if (sha256(data) !== checksum.sha256) throw new TapsterError(`${name} differs from its published checksum`, "Check the published archive.");
    const entries = readTarGz(data);
    if (!added.every((path) => entries.some((e) => e.name === `${app.name}/${path}` && e.type === "file" && (e.mode & 0o111) !== 0 && isMachO(e.data)))) return false;
  }
  return true;
}

// While a split is pending, keep only an existing cask pinned to the verified universal release.
export function awaitingSplit(pkg: PackageConfig, tag: string, lines: ChecksumLine[], cask: string | null): boolean {
  if (isApp(pkg) || !pkg.app?.disk_images || !cask) return false;
  const version = versionOf(tag);
  if (toolImages(pkg).some(({ platform }) => lines.some((l) => l.name === pkg.assets[platform]?.replaceAll("{version}", version)))) return false;
  const old = pkg.assets["darwin-arm64"]!.replace(/_arm64\.tar\.gz$/, "_universal.tar.gz");
  const line = lines.find((l) => l.name === old.replaceAll("{version}", version));
  return !!line && cask.includes(`  version "${version}"\n`) && cask.includes(`sha256 "${line.sha256}"`) &&
    cask.includes(`url "${downloadUrl(pkg.repo, "v#{version}", old.replaceAll("{version}", "#{version}"))}"`);
}

export async function renderMode(ctx: Context): Promise<void> {
  const gh = new GitHub(readSecret("GITHUB_TOKEN"));
  const ws = ctx.workspace;
  const stateBefore = await readIfExists(join(ws, STATE_PATH));
  const state = await recoverPublishing(gh, ctx.config.packages, parseState(stateBefore));
  const changes: { path: string; content: string }[] = [];
  for (const pkg of ctx.config.packages) {
    const latest = latestPublished(state, pkg.name);
    if (!latest || parseTag(latest.tag) === null) continue;
    try {
      const r = await readable(gh, pkg.repo, latest.releaseId);
      if (!r) {
        record({ item: pkg.name, result: "skipped", detail: `the hub cannot read ${pkg.repo}; casks need public projects` });
        continue;
      }
      const sums = r.assets.find((a) => a.name === "checksums.txt");
      if (!sums) throw new TapsterError(`${latest.tag} has no checksums.txt`, "Check the release.");
      const data = await gh.downloadAsset(pkg.repo, sums.id);
      if (sha256(data) !== latest.checksums) throw new TapsterError(`${latest.tag}: checksums.txt changed after tapster published it`, "tapster renders only what it published; check the release.");
      const repo = await gh.getRepo(pkg.repo);
      const lines = parseChecksums(data.toString("utf8"));
      if (toolImages(pkg).length && awaitingSplit(pkg, latest.tag, lines, await readIfExists(join(ws, caskPath(pkg.name))))) {
        record({ item: pkg.name, result: "skipped", detail: `Keeping the verified universal cask for ${latest.tag} until both Mac archives ship.` });
        continue;
      }
      for (const file of packageFiles(pkg, latest, lines, repo)) {
        const current = await readIfExists(join(ws, file.path));
        if (file.content === current) continue;
        if (!isApp(pkg) && file.path === caskPath(pkg.name) && !(await publishedLinksAvailable(gh, pkg, r, lines, current))) {
          record({ item: pkg.name, result: "skipped", detail: `Keeping the current cask until a release contains the new app command paths. ${latest.tag} lacks them.` });
        } else changes.push(file);
      }
    } catch (e) {
      failure(pkg.name, e);
    }
  }
  const stateText = serializeState(state);
  const stateChanged = stateText !== (stateBefore ?? serializeState(parseState(null)));
  const heartbeat = changes.length === 0 && !stateChanged && (await headIsStale(ws));
  if (changes.length === 0 && !stateChanged && !heartbeat) return;
  const all = [
    ...changes,
    ...(stateChanged ? [{ path: STATE_PATH, content: stateText }] : []),
    ...(heartbeat ? [{ path: ".tapster/heartbeat", content: `${new Date().toISOString().slice(0, 10)}\n` }] : []),
  ];
  const paths = new Set(changes.map((c) => c.path));
  const message = changes.length
    ? releaseMessage(ctx.config.packages
        .filter(({ name }) => paths.has(caskPath(name)) || paths.has(scoopPath(name)))
        .map(({ name, repo }) => ({ name, repo, tag: latestPublished(state, name)!.tag })))
    : heartbeat
      ? "maintenance: keep the tapster schedule active"
      : "published: recover release state";
  await commitToHub(gh, ctx.hub, message, async () => all);
  for (const c of changes) record({ item: c.path, result: "rendered", detail: "" });
}
