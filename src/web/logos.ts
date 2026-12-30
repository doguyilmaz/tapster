import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { removeTemp } from "../cli/temp";
import { cacheDir, checkoutRoot } from "../fetch";
import type { GitHub } from "../github";

type File = { path: string; sha: string; size: number };

const MIME: Record<string, string> = { png: "image/png", svg: "image/svg+xml", webp: "image/webp" };
const MAX = 1 << 20;
const TRIES = 4;
const DAY = 86_400_000;

const SKIP = /(?:^|\/)(?:node_modules|vendor|third_party|pods|dist|build|out|tests?|__tests__|fixtures?|snapshots?|examples?|templates?|[^/]+\.icon)\//i;
const VARIANT = /(?:^|[-_ ])(?:dark|light|mono|monochrome|tinted|white|black|gr[ae]y|outline|small|banner|wordmark|horizontal|social|og|template|menu ?bar|tray|status|notification|splash|foreground|background|maskable|old|draft|beta)(?=$|[-_ \d])/i;

// How likely a file is the project's own square logo; 0 for a file that is something else.
export function logoScore(path: string, project: string): number {
  const file = path.split("/").at(-1)!;
  const [, stem, ext] = /^(.+)\.(png|svg|webp)$/i.exec(file) ?? [];
  if (!stem || !ext || SKIP.test(path)) return 0;
  const size = Number(/(?:^|[-_ x])(\d{2,4})(?:x\d+)?(?:@\dx)?$/.exec(stem)?.[1] ?? 0) || null;
  const name = stem.toLowerCase().replace(/@\dx$/, "").replace(/[-_ ]?\d+(?:x\d+)?$/, "");
  const own = project.toLowerCase();
  const base =
    /\.appiconset\//i.test(path) ? 90
    : ["icon", "app-icon", "appicon", "app_icon", `${own}-icon`, `icon-${own}`].includes(name) ? 88
    : name === "apple-touch-icon" ? 86
    : name === "logo" || name === `${own}-logo` || name === `logo-${own}` ? 76
    : name === own ? 72
    : name === "favicon" ? 60
    : /^(?:app-?)?icon[-_ ]/.test(name) ? 66
    : /^logo[-_ ]/.test(name) || /[-_ ](?:icon|logo)$/.test(name) ? 58
    : name === "ic_launcher" ? 50
    : 0;
  if (!base) return 0;
  const depth = path.split("/").length - 1;
  return base - depth * 2 - (VARIANT.test(stem) ? 35 : 0) - (size && size < 64 ? 25 : 0) + (size && size >= 128 && size <= 512 ? 2 : 0);
}

export const logoCandidates = (files: File[], project: string): File[] =>
  files.filter((f) => f.size > 100 && f.size <= MAX)
    .map((f) => ({ f, score: logoScore(f.path, project) }))
    .filter((x) => x.score >= 35)
    .sort((a, b) => b.score - a.score || a.f.size - b.f.size)
    .slice(0, TRIES).map((x) => x.f);

const square = (w: number, h: number) => w > 0 && h > 0 && w / h > 0.8 && w / h < 1.25;

// The data URI of a square image whose bytes are what its name says. The page shows it only in an <img>, where a
// script inside an SVG never runs.
export function logoUri(path: string, data: Buffer): string | null {
  const ext = path.split(".").at(-1)!.toLowerCase();
  const ok =
    ext === "png" ? data.length > 24 && data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(16) >= 32 && square(data.readUInt32BE(16), data.readUInt32BE(20))
    : ext === "webp" ? data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP"
    : ext === "svg" ? squareSvg(data.toString("utf8"))
    : false;
  return ok ? `data:${MIME[ext]};base64,${data.toString("base64")}` : null;
}

function squareSvg(text: string): boolean {
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return false;
  const box = /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
  if (box) return square(Number(box[1]), Number(box[2]));
  const [w, h] = ["width", "height"].map((k) => Number(new RegExp(`\\b${k}\\s*=\\s*["']([\\d.]+)`, "i").exec(tag)?.[1] ?? 0));
  return square(w!, h!);
}

async function find(gh: GitHub, repo: string, known: Kept | undefined): Promise<Kept> {
  const tree = await gh.json<{ tree?: { path: string; type: string; sha: string; size?: number }[] }>("GET", `/repos/${repo}/git/trees/HEAD?recursive=1`);
  const files = (tree.tree ?? []).filter((t) => t.type === "blob").map((t) => ({ path: t.path, sha: t.sha, size: t.size ?? 0 }));
  for (const f of logoCandidates(files, repo.split("/")[1]!)) {
    if (known?.sha === f.sha && known.uri) return { ...known, at: Date.now() };
    const blob = await gh.json<{ content?: string }>("GET", `/repos/${repo}/git/blobs/${f.sha}`);
    const uri = logoUri(f.path, Buffer.from(blob.content ?? "", "base64"));
    if (uri) return { at: Date.now(), sha: f.sha, uri };
  }
  return { at: Date.now(), sha: null, uri: null };
}

const kept = z.object({ at: z.number(), sha: z.string().nullable(), uri: z.string().startsWith("data:image/").nullable() });
type Kept = z.infer<typeof kept>;
const saved = z.object({ v: z.literal(1), repos: z.record(z.string(), kept) });
const cacheFile = (home: string) => join(checkoutRoot(home), "logos.json");

function load(home: string): Record<string, Kept> {
  try {
    return saved.parse(JSON.parse(readFileSync(cacheFile(home), "utf8"))).repos;
  } catch {
    return {};
  }
}

function save(home: string, repos: Record<string, Kept>): void {
  const dir = cacheDir(home);
  try {
    const next = join(dir, "logos.json");
    writeFileSync(next, JSON.stringify({ v: 1, repos }), { mode: 0o600 });
    renameSync(next, cacheFile(home));
  } catch {
    // Without a saved copy the next look asks GitHub again.
  } finally {
    removeTemp(dir);
  }
}

// Each repository's logo, read from GitHub at most once a day. A repository GitHub does not show keeps its last logo.
export async function logos(gh: GitHub, repos: string[], home: string): Promise<Record<string, string | null>> {
  const known = load(home);
  const next = { ...known };
  let changed = false;
  await Promise.all(repos.map(async (repo) => {
    const key = repo.toLowerCase();
    if (known[key] && Date.now() - known[key].at < DAY) return;
    const found = await find(gh, repo, known[key]).catch(() => null);
    if (found) {
      next[key] = found;
      changed = true;
    }
  }));
  if (changed) save(home, next);
  return Object.fromEntries(repos.map((r) => [r.toLowerCase(), next[r.toLowerCase()]?.uri ?? null]));
}
