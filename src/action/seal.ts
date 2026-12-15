import { isApp } from "../config";
import { sealDmg } from "../dmg";
import { failure, info } from "../report";
import { loadManifest, saveManifest } from "../workdir";
import { type OpenKeychain, withApple } from "./apple";
import type { Context } from "./context";
import { imageItems, imagePaths } from "./package";

export type SealDeps = { open?: OpenKeychain; seal?: typeof sealDmg };

export async function sealMode(ctx: Context, deps: SealDeps = {}): Promise<void> {
  const manifest = await loadManifest();
  const todo = imageItems(ctx, manifest.items, "packaged", "sealed");
  const seal = deps.seal ?? sealDmg;
  const failed = ({ item }: (typeof todo)[number], e: unknown) => {
    item.status = "failed";
    failure(`${item.package} ${item.tag}`, e);
  };
  await withApple(
    todo,
    ({ pkg }) => pkg.certificate ?? null,
    failed,
    async ({ kc, notary }, t) => {
      const paths = isApp(t.pkg) ? [t.item.app!.dmg!] : imagePaths(t.pkg, t.item).map((i) => i.path);
      for (const path of paths) await seal(kc, path, notary);
      t.item.status = "sealed";
      info(`${t.item.package} ${t.item.tag}: disk images signed, notarized and stapled`);
    },
    deps.open,
  );
  await saveManifest(manifest);
}
