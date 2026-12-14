import { z } from "zod";
import { NAME, TAG, compareSemver, integerBuild, parseTag, versionOf } from "./config";
import { TapsterError } from "./errors";

export const STATE_PATH = ".tapster/state.json";
const KEEP = 20;

const entry = z
  .object({
    tag: z.string().regex(TAG),
    releaseId: z.number().int().positive(),
    checksums: z.string().regex(/^[0-9a-f]{64}$/),
    status: z.enum(["publishing", "published"]),
    app: z.object({
      macos: z.string().regex(/^[a-z_]+$/),
      identifiers: z.array(z.string().regex(/^[A-Za-z0-9.-]+$/)),
      build: z.string().refine(integerBuild).optional(),
    }).strict().optional(),
  })
  .strict();
const schema = z.object({ version: z.literal(1), packages: z.record(z.string().regex(NAME), z.array(entry)) }).strict();

export type StateEntry = z.infer<typeof entry>;
export type State = z.infer<typeof schema>;

export const emptyState = (): State => ({ version: 1, packages: {} });

const damaged = () => new TapsterError(".tapster/state.json is damaged", "Restore it from the hub's git history.");

export function parseState(text: string | null): State {
  if (text === null) return emptyState();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw damaged();
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw damaged();
  return r.data;
}

const byNewest = (a: StateEntry, b: StateEntry) => compareSemver(parseTag(b.tag)!, parseTag(a.tag)!);

export function upsert(s: State, pkg: string, e: StateEntry): State {
  const list = (s.packages[pkg] ?? []).filter((x) => x.releaseId !== e.releaseId && x.tag !== e.tag);
  const all = [...list, e].sort(byNewest);
  const kept = new Set(all.filter((x) => x.status === "published").slice(0, KEEP));
  return { ...s, packages: { ...s.packages, [pkg]: all.filter((x) => x.status === "publishing" || kept.has(x)) } };
}

export function latestPublished(s: State, pkg: string): StateEntry | undefined {
  return (s.packages[pkg] ?? []).filter((e) => e.status === "published" && parseTag(e.tag)!.pre === null).sort(byNewest)[0];
}

const buildVersion = (build: string) => parseTag(integerBuild(build) ? `v${build}.0.0` : `v${build}`)!;

export function checkBuildOrder(tag: string, build: string, otherTag: string, otherBuild = versionOf(otherTag)): void {
  const order = compareSemver(parseTag(tag)!, parseTag(otherTag)!);
  if (Math.sign(order) !== Math.sign(compareSemver(buildVersion(build), buildVersion(otherBuild)))) {
    throw new TapsterError(`CFBundleVersion ${build} for ${tag} conflicts with build ${otherBuild} for ${otherTag}`, "Use a higher build number for each newer version so Sparkle can offer the update.");
  }
}

export function serializeState(s: State): string {
  const packages = Object.fromEntries(Object.keys(s.packages).sort().map((k) => [k, [...s.packages[k]!].sort(byNewest)]));
  return `${JSON.stringify({ version: 1, packages }, null, 2)}\n`;
}

export function recordedChecksums(s: State, pkg: string, releaseId: number): string | undefined {
  return recordedEntry(s, pkg, releaseId)?.checksums;
}

export const recordedEntry = (s: State, pkg: string, releaseId: number): StateEntry | undefined =>
  s.packages[pkg]?.find((e) => e.releaseId === releaseId && e.status === "publishing");

// tapster resumes a draft only for the tag it began publishing it for, so files built for one tag never go out under another.
export function retagged(entry: StateEntry | undefined, tag: string): TapsterError | null {
  if (!entry || entry.tag === tag) return null;
  return new TapsterError(`the draft was retagged from ${entry.tag} to ${tag} after tapster began publishing it`, "Delete the draft and release again; tapster does not publish files built for another tag.");
}
