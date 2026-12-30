import type { GitHub } from "./github";

// Code that runs in the hub: the bundled actions, their metadata and the hub's workflow template.
const HUB_CODE = /^(dist\/|action\.yml$|auto\/|templates\/hub\/)/;
export const hubCodeFiles = (files: string[]) => files.filter((f) => HUB_CODE.test(f));

// The hub code that differs between two tapster revisions, or null when GitHub does not tell.
export async function hubChanges(gh: GitHub, from: string, to: string): Promise<string[] | null> {
  try {
    const cmp = await gh.json<{ status: string; files?: { filename: string }[] }>("GET", `/repos/doguyilmaz/tapster/compare/${from}...${to}`);
    if (cmp.status !== "ahead" || !Array.isArray(cmp.files)) return null;
    const files = cmp.files.map((f) => f.filename);
    return files.length >= 300 ? ["dist/index.js", "dist/auto-release.js"] : hubCodeFiles(files);
  } catch {
    return null;
  }
}
