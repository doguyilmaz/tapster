import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { dmgName } from "../appcheck";
import { type PackageConfig, assetName, imageFeedName, isApp, toolImages, versionOf } from "../config";
import { buildDmg } from "../dmg";
import { failure, info } from "../report";
import { type Fetched, loadManifest, saveManifest, workdir } from "../workdir";
import type { Context } from "./context";

function pending<T extends PackageConfig>(
  ctx: Context, items: Fetched[], from: Fetched["status"], to: Fetched["status"], select: (pkg: PackageConfig) => T | null,
) {
  const todo: { item: Fetched; pkg: T }[] = [];
  for (const item of items) {
    if (item.status !== from) continue;
    const entry = ctx.config.packages.find((p) => p.name === item.package);
    const pkg = entry && select(entry);
    if (!pkg) continue;
    if (item.resume) item.status = to;
    else todo.push({ item, pkg });
  }
  return todo;
}

export function feedItems(ctx: Context, items: Fetched[], from: Fetched["status"], to: Fetched["status"]) {
  return pending(ctx, items, from, to, (pkg) => isApp(pkg) || pkg.sparkle ? pkg : null);
}

export function imageItems(ctx: Context, items: Fetched[], from: Fetched["status"], to: Fetched["status"]) {
  return pending(ctx, items, from, to, (pkg) => isApp(pkg) || pkg.app?.disk_images ? pkg : null);
}

export function feedPaths(pkg: PackageConfig, item: Fetched) {
  if (!pkg.sparkle) return [];
  return imagePaths(pkg, item).map(({ name, platform, path }) => ({
    platform, name: imageFeedName(name), path: imageFeedName(path), imagePath: path,
  }));
}

export function imagePaths(pkg: PackageConfig, item: Fetched) {
  const out = join(workdir(), pkg.name, item.tag, "out");
  return toolImages(pkg).map(({ name, platform }) => ({ name, platform, path: join(out, name) }));
}

export async function packageMode(ctx: Context, build = buildDmg): Promise<void> {
  const manifest = await loadManifest();
  for (const { item, pkg } of imageItems(ctx, manifest.items, "signed", "packaged")) {
    try {
      const out = join(workdir(), pkg.name, item.tag, "out");
      await mkdir(out, { recursive: true, mode: 0o700 });
      if (!isApp(pkg)) {
        for (const image of imagePaths(pkg, item)) {
          const archive = item.archives.find((a) => a.platform === image.platform);
          if (!archive?.app || archive.app !== pkg.app?.name || archive.asset !== assetName(pkg, image.platform, versionOf(item.tag))) {
            throw new Error(`missing signed app for ${image.platform}`);
          }
          await build(join(archive.dir, archive.app), image.path, { volume: archive.app.slice(0, -4).slice(0, 27), volumeIcon: null, layout: null });
          info(`${item.package} ${item.tag}: built ${image.name}`);
        }
        item.status = "packaged";
        continue;
      }
      const dmg = join(out, dmgName(pkg, versionOf(item.tag)));
      await build(item.app!.dir, dmg, { volume: pkg.dmg.volume, volumeIcon: pkg.dmg.volume_icon ?? null, layout: pkg.dmg.layout ?? null });
      item.app!.dmg = dmg;
      item.status = "packaged";
      info(`${item.package} ${item.tag}: built ${dmgName(pkg, versionOf(item.tag))}`);
    } catch (e) {
      item.status = "failed";
      failure(`${item.package} ${item.tag}`, e);
    }
  }
  await saveManifest(manifest);
}
