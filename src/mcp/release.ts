import { analyzeClones } from "../auto/local";
import { AUTO_FILE, autoMode } from "../cli/auto";
import { currentRepo, hubEnv } from "../cli/gh";
import { sparkleLabels } from "../cli/hubfiles";
import { tagCommit, tagRefs } from "../cli/hubpr";
import { parseHub, waitingSiblings } from "../config";
import { noteIn } from "../draftnote";
import type { GitHub } from "../github";
import { readHubFile } from "../hubcommit";
import type { BumpKind } from "../release";
import { lastFailure } from "./hubrun";
import { compareSemver, parseTag, TAG } from "../semver";
import { sparkleSecret } from "../sparkle-key";
import { headOf } from "../web/api/status";
import { defaultRoots, scanClones } from "../web/scan";

type Bump = BumpKind | "auto";
type Local = { home: string; cwd: string };
const hash = /^[0-9a-f]{40,64}$/;

// Use GitHub's objects even when the local clone is on an unrelated branch.
// Never fetch from a clone's remote, read working files or accept arbitrary paths.
async function inspect(local: Local, repo: string, sha: string, highest: string | null, base: string | null, bump: Bump) {
  const here = await currentRepo(local.cwd).catch(() => "");
  const clones = here.toLowerCase() === repo.toLowerCase() ? [local.cwd]
    : scanClones(defaultRoots(local.home, local.cwd)).found.filter((f) => f.repo.toLowerCase() === repo.toLowerCase()).map((f) => f.path);
  return analyzeClones(clones, sha, highest, base, bump);
}

export async function releasePreview(gh: GitHub, hub: string, repo: string, local: Local, bump?: Bump) {
  const text = await readHubFile(gh, hub, "tapster.yml", "main");
  const parsed = text ? parseHub(text, hub.split("/")[0]!) : null;
  const all = parsed?.config.packages ?? [];
  const match = (p: { repo: string | null }) => p.repo?.toLowerCase() === repo.toLowerCase();
  const pkgs = all.filter(match);
  const blockers = (parsed?.invalid.filter(match) ?? []).map(({ reason, fix }) => ({ reason, fix }));
  if (pkgs.some((p) => p.paused)) blockers.push({ reason: "Publishing is paused.", fix: "Resume the repository in Projects." });
  if (!pkgs.length && !blockers.length) blockers.push({ reason: "Project missing from this hub.", fix: "Propose the entry through tapster setup or tapster add." });
  if (pkgs.some((p) => p.sparkle)) {
    const secrets = await hubEnv(gh, hub, "secrets").catch(() => null);
    for (const label of secrets ? sparkleLabels({ packages: pkgs }) : []) {
      if (!secrets!.some((s) => s.name === sparkleSecret(label))) blockers.push({ reason: `The hub does not hold the Sparkle key ${label}.`, fix: `The user runs tapster init --sparkle ${label} in a clone of the hub and allows the keychain read or stores it in tapster setup under Optional extras.` });
    }
  }
  if (!bump) {
    const last = await lastFailure(gh, hub).catch(() => null);
    for (const f of last?.failures ?? []) {
      if (f.stopsEveryProject) blockers.push({ reason: `The latest hub run (${last!.started}) stopped before publishing any project: ${f.reason}.`, fix: f.fix! });
    }
  }
  const branch = (await gh.getRepo(repo)).default_branch;
  const tip = await headOf(gh, repo, branch);
  const sha = tip && hash.test(tip.sha) ? tip.sha : null;
  if (!sha) blockers.push({ reason: "Cannot verify the branch tip.", fix: "Check repository access." });
  if (tip?.skip) blockers.push({ reason: `The branch tip contains ${tip.skip}.`, fix: "Wait for a commit that allows workflows." });
  const workflow = sha ? await readHubFile(gh, repo, AUTO_FILE, sha) : null;
  const mode = autoMode(workflow) ?? (workflow === null ? "missing" : "unrecognized");
  const drafts = (await gh.listReleases(repo)).filter((r) => r.draft && TAG.test(r.tag_name));
  for (const draft of drafts) {
    const tag = draft.tag_name;
    const waiting = new Set(pkgs.flatMap((p) => waitingSiblings(p, all, tag.slice(1), draft.assets.map((a) => a.name))));
    const note = noteIn(draft.body);
    blockers.push({
      reason: `${tag} has a pending draft.${note ? " " + note : ""}`,
      fix: waiting.size ? `Check the build for missing packages: ${[...waiting].join(", ")}.` : "Inspect release_status and hub_runs before making another tag.",
    });
  }
  const automatic = mode === "daily" || mode === "push";
  const result = { hub, repo, branch, sha, mode: sha ? mode : "unknown", packages: pkgs.map((p) => p.name), blockers,
    ...(!automatic && sha ? { automationNote: "No active Tapster tagging workflow recognized. Check the project workflow before expecting a tag." } : {}),
  };
  if (!bump || blockers.length || !sha) return { ...result, tag: null };
  const tags = (await tagRefs(gh, repo)).filter((r) => TAG.test(r.name));
  const top = tags.sort((a, b) => compareSemver(parseTag(b.name)!, parseTag(a.name)!))[0];
  const highest = top?.name ?? null;
  const base = top ? await tagCommit(gh, repo, top) : null;
  if (top && (!base || !hash.test(base) || parseTag(top.name)!.pre !== null)) {
    return { ...result, highest, tag: null, unavailable: "The highest tag must resolve to a stable release commit." };
  }
  const analysis = await inspect(local, repo, sha, highest, base, bump);
  if ("unavailable" in analysis) return { ...result, highest, tag: null, ...analysis };
  const { decision, commits, paths } = analysis;
  return { ...result, highest, bump, commits, paths, ...decision };
}
