import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AppFacts, appPlatform, dmgName } from "../appcheck";
import { renderAppcast, signFeed } from "../appcast";
import { type AppPackage, imageApp, isApp, versionOf } from "../config";
import { TapsterError } from "../errors";
import { readSecret } from "../mask";
import { failure, info } from "../report";
import { type SparkleKey, decodeSparkleKey, sparkleSecret } from "../sparkle-key";
import { loadManifest, saveManifest } from "../workdir";
import type { Context } from "./context";
import { feedItems, feedPaths } from "./package";

const ENV = /^SPARKLE_KEY_([A-Z0-9]+)$/;

export function readSparkleKeys(): Map<string, SparkleKey> {
  const keys = new Map<string, SparkleKey>();
  for (const name of Object.keys(process.env).sort()) {
    const label = ENV.exec(name)?.[1];
    if (!label) continue;
    if (!process.env[name]) {
      delete process.env[name];
      continue;
    }
    const text = readSecret(name);
    try {
      keys.set(label.toLowerCase(), decodeSparkleKey(text));
    } catch (e) {
      if (!(e instanceof TapsterError)) throw e;
      throw new TapsterError(`${name}: ${e.reason}`, e.fix);
    }
  }
  return keys;
}

function keyFor(keys: Map<string, SparkleKey>, label: string, publicKey: string): SparkleKey {
  const key = keys.get(label);
  if (!key) throw new TapsterError(`${sparkleSecret(label)} is not set`, `Store it with tapster init --sparkle ${label}.`);
  if (key.publicKey !== publicKey) {
    throw new TapsterError(`the Sparkle key ${label} does not belong to this app; installed copies would reject the update`, "Check sparkle.public_key in tapster.yml and the stored secret.");
  }
  return key;
}

export type FeedInput = { pkg: AppPackage; tag: string; facts: AppFacts; dmg: Buffer; created: Date; keys: Map<string, SparkleKey> };

export function sparkleFeed({ pkg, tag, facts, dmg, created, keys }: FeedInput): string {
  const s = pkg.sparkle!;
  const feedKey = keyFor(keys, s.key, s.public_key);
  const dmgKey = facts.publicKey === s.public_key ? feedKey : keyFor(keys, s.next_key!, s.next_public_key!);
  const version = versionOf(tag);
  const feed = renderAppcast({
    title: pkg.app.replace(/\.app$/, ""),
    bundleIdentifier: pkg.bundle_id,
    version: facts.build,
    shortVersion: facts.version,
    minimumSystemVersion: facts.minimumSystemVersion,
    arm64Only: appPlatform(pkg) === "darwin-arm64",
    url: `https://github.com/${pkg.repo}/releases/download/${tag}/${dmgName(pkg, version)}`,
    length: dmg.length,
    edSignature: dmgKey.sign(dmg).toString("base64"),
    pubDate: created,
  });
  return signFeed(feed, (data) => feedKey.sign(data));
}

export async function sparkleMode(ctx: Context): Promise<void> {
  const manifest = await loadManifest();
  const todo = feedItems(ctx, manifest.items, "sealed", "sparkled");
  const unsigned = todo.filter(({ item, pkg }) => {
    if (pkg.sparkle) return true;
    item.status = "sparkled";
    return false;
  });
  if (unsigned.length > 0) {
    let keys: Map<string, SparkleKey>;
    try {
      keys = readSparkleKeys();
    } catch (e) {
      for (const { item } of unsigned) {
        item.status = "failed";
        failure(`${item.package} ${item.tag}`, e);
      }
      await saveManifest(manifest);
      return;
    }
    for (const { item, pkg } of unsigned) {
      try {
        if (!isApp(pkg)) {
          const feeds = feedPaths(pkg, item);
          if (feeds.length !== 2 || !item.created) throw new TapsterError("missing update feeds", "Check the app archives.");
          for (const output of feeds) {
            const facts = item.archives.find(a => a.platform === output.platform)?.facts;
            if (!facts) throw new TapsterError("missing checked app", "Check the platform mapping.");
            const feed = sparkleFeed({ pkg: imageApp(pkg, output.platform), tag: item.tag, facts, dmg: await readFile(output.imagePath), created: new Date(item.created), keys });
            await writeFile(output.path, feed, { mode: 0o600 });
          }
          item.status = "sparkled";
          info(`${item.package} ${item.tag}: signed both disk images and feeds`);
          continue;
        }
        const app = item.app!;
        const feed = sparkleFeed({ pkg, tag: item.tag, facts: app.facts, dmg: await readFile(app.dmg!), created: new Date(app.created), keys });
        app.feed = join(app.dmg!, "..", pkg.sparkle!.feed);
        await writeFile(app.feed, feed, { mode: 0o600 });
        item.status = "sparkled";
        info(`${item.package} ${item.tag}: signed the DMG and ${pkg.sparkle!.feed}`);
      } catch (e) {
        item.status = "failed";
        failure(`${item.package} ${item.tag}`, e);
      }
    }
  }
  await saveManifest(manifest);
}
