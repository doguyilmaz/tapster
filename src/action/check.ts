import * as core from "@actions/core";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { missingAttestations } from "../attest";
import { certificateLabels, certificateNames } from "../certificates";
import { parseChecksums } from "../checksums";
import { type HubConfig, type InvalidPackage, type PackageConfig, compareSemver, invalidSibling, invalidSiblingDetail, isApp, macosCode, parseTag, sharedNameError, siblingNames, siblings, versionOf } from "../config";
import { type Asset, GitHub, type Release } from "../github";
import { readSecret, requireVar } from "../mask";
import { type Note, type WorkItem, firstReleases, holdShared, planPackage } from "../plan";
import { clearNotes, noteOutcome, waitingSince } from "../draftnote";
import { concern, failure, reached, record, warn } from "../report";
import { protectionProblems } from "../rulesets";
import { GitHubError, TapsterError } from "../errors";
import { sparkleHeld, sparkleSecret } from "../sparkle-key";
import { STATE_PATH, type State, parseState, recordedChecksums, recordedEntry, retagged, upsert } from "../state";
import { type InstallationToken, installationRepos, installationToken } from "../token";
import type { Context } from "./context";
import { journal, pendingIds } from "./pending";
import { renderNeeded } from "./render";
import { foreignWrites } from "../foreign";
import { hubChanges } from "../hubcode";
import { pooled } from "../pool";

export function linuxNeeded(config: HubConfig, items: WorkItem[], asked: boolean): boolean {
  const linux = new Set(config.packages.filter((p) => !isApp(p) && p.linux).map((p) => p.name));
  return linux.size > 0 && (asked || items.some((i) => linux.has(i.package)));
}

// An item whose Sparkle key the hub lacks stops here, before a macOS runner signs and notarizes an app whose feed nobody
// can sign. The workflow says whether a key it passes is stored. A label it does not pass was never stored: storing one
// adds it. A missing next_key only warns, since most builds do not need it yet.
export function sparkleGate(items: WorkItem[], packages: PackageConfig[], flow: string, env: Record<string, string | undefined> = {}): { items: WorkItem[]; failed: { name: string; error: TapsterError }[]; warnings: { name: string; error: TapsterError }[] } {
  const lacks = (label: string) => env[sparkleHeld(label)] === "false" || (/\bmode: sparkle\b/.test(flow) && !new RegExp(`\\b${sparkleSecret(label)}["']?\\s*:`).test(flow));
  const fix = (label: string) => `Store it under Optional extras in tapster setup or run tapster init --sparkle ${label} in a clone of the hub.`;
  const missing = new Map<string, TapsterError>();
  const next: { name: string; error: TapsterError }[] = [];
  for (const { name, sparkle: s } of packages) {
    if (!s) continue;
    if (lacks(s.key)) missing.set(name, new TapsterError(`the hub does not hold the Sparkle key ${s.key}, so it cannot publish ${name}`, fix(s.key)));
    if (s.next_key && lacks(s.next_key)) next.push({ name, error: new TapsterError(`the hub does not hold the next Sparkle key ${s.next_key}, so it cannot publish a ${name} that ships with it`, fix(s.next_key)) });
  }
  const held = new Set(items.filter((i) => !i.resume && missing.has(i.package)).map((i) => i.package));
  const named = [...missing].map(([name, error]) => ({ name, error }));
  return { items: items.filter((i) => i.resume || !missing.has(i.package)), failed: named.filter((m) => held.has(m.name)), warnings: [...named.filter((m) => !held.has(m.name)), ...next] };
}

export function feedWarning(latest: Release | null, state: State, pkg: PackageConfig): { reason: string; fix: string } | null {
  if (!latest || !pkg.sparkle) return null;
  if (state.packages[pkg.name]?.some((e) => e.releaseId === latest.id && e.status === "published")) return null;
  return {
    reason: `the latest release ${latest.tag_name} did not come from the hub; installed copies read its ${isApp(pkg) ? pkg.sparkle.feed : "update feeds"}`,
    fix: `Check who published ${latest.tag_name} in ${pkg.repo}.`,
  };
}


export const needsMacos = (work: WorkItem[], packages: PackageConfig[]) =>
  work.some((i) => !i.resume && packages.some((p) => p.name === i.package && macosCode(p)));

export type AppleVars = { team: string; expires: string };
type Warning = { reason: string; fix: string };

const endOf = (expires: string) => (expires ? Date.parse(`${expires}T00:00:00Z`) : Number.NaN);
const expiresSoon = (vars: AppleVars, now: number) => {
  const end = endOf(vars.expires);
  return Boolean(vars.team) && end >= now && end - now < 30 * 86_400_000;
};

function gateError(pkg: PackageConfig, vars: AppleVars, now: number): TapsterError | null {
  const label = pkg.certificate;
  if (label === undefined) {
    if (!vars.team) return new TapsterError(`${pkg.name} ships macOS code, but this hub has no Apple credentials`, "Run tapster init --rotate certificate and tapster init --rotate notary in the hub clone.");
    if (endOf(vars.expires) < now) return new TapsterError(`the Developer ID certificate expired on ${vars.expires}`, "Create a new Developer ID Application certificate, then run tapster init --rotate certificate.");
    return null;
  }
  if (!vars.team) {
    return new TapsterError(
      `${pkg.name} signs with the certificate ${label}, which this hub has not stored`,
      `Run tapster init --certificate ${label} in the hub clone or store it in tapster setup (Optional extras), which also passes it to the workflow.`,
    );
  }
  if (endOf(vars.expires) < now) return new TapsterError(`the Developer ID certificate ${label} expired on ${vars.expires}`, `Create a new Developer ID Application certificate, then run tapster init --certificate ${label}.`);
  return null;
}

// Each macOS item waits for the certificate its package names: the hub's (apple) or a labeled one (certificates).
export function appleGate(
  items: WorkItem[],
  packages: PackageConfig[],
  apple: AppleVars,
  now: number,
  certificates: Record<string, AppleVars> = {},
): { items: WorkItem[]; failed: { name: string; error: TapsterError }[]; warnings: Warning[]; macos: boolean } {
  const varsOf = (pkg: PackageConfig) => (pkg.certificate === undefined ? apple : (certificates[pkg.certificate] ?? { team: "", expires: "" }));
  const out: WorkItem[] = [];
  const failed: { name: string; error: TapsterError }[] = [];
  for (const item of items) {
    const pkg = packages.find((p) => p.name === item.package);
    if (!pkg || item.resume || !macosCode(pkg)) {
      out.push(item);
      continue;
    }
    const error = gateError(pkg, varsOf(pkg), now);
    if (error) failed.push({ name: pkg.name, error });
    else out.push(item);
  }
  const warnings: Warning[] = [];
  if (expiresSoon(apple, now)) warnings.push({ reason: `the Developer ID certificate expires on ${apple.expires}`, fix: "Create a new Developer ID Application certificate, then run tapster init --rotate certificate." });
  for (const label of certificateLabels({ packages })) {
    const vars = certificates[label];
    if (vars && expiresSoon(vars, now)) {
      warnings.push({ reason: `the Developer ID certificate ${label} expires on ${vars.expires}`, fix: `Create a new Developer ID Application certificate, then run tapster init --certificate ${label}.` });
    }
  }
  return { items: out, failed, warnings, macos: needsMacos(out, packages) };
}

const DRAFT_FIX = "The hub wrote this on the draft too; fix the draft or delete it.";

export function reportNote(name: string, tag: string, out: { result: "waiting" | "failed" | "known"; reason: string }): void {
  if (out.result === "failed") return failure(name, new TapsterError(`${tag}: ${out.reason}`, DRAFT_FIX));
  if (out.result === "known") concern(name, `${tag}: ${out.reason}`, DRAFT_FIX);
  record({ item: name, result: out.result === "known" ? "skipped" : "waiting", detail: `${tag}: ${out.reason}${out.result === "known" ? " (reported on the draft)" : ""}` });
}

export function reportInvalid(invalid: InvalidPackage[], only: string): void {
  for (const i of invalid) if (!only || i.name === only) failure(i.name, new TapsterError(i.reason, i.fix));
}

export async function protectionGate(gh: GitHub, pkg: Pick<PackageConfig, "name" | "repo" | "protection">, branch: string): Promise<void> {
  if (pkg.protection === "off") {
    warn(`${pkg.name}: protection is off, so a stolen App key could tag code in ${pkg.repo} that the hub would sign`);
    return;
  }
  const problems = await protectionProblems(gh, pkg.repo, branch, "app", pkg.protection === "dependabot");
  if (problems.length === 0) return;
  throw new TapsterError(
    `${pkg.repo} is not protected against a stolen App key: ${problems.join("; ")}`,
    `Run tapster add in a clone of ${pkg.repo}. If GitHub cannot enforce rulesets there, make it public, use a paid plan or set protection: off for ${pkg.name} in tapster.yml to accept the risk.`,
  );
}

export function installationProblems(repos: string[] | null, hub: string, listed: string[]): { fatal: string | null; extra: string[] } {
  if (repos === null) return { fatal: "the App is not installed on any of your repositories", extra: [] };
  const known = new Set(listed.map((r) => r.toLowerCase()));
  if (repos.some((r) => r.toLowerCase() === hub.toLowerCase())) return { fatal: "the App is installed on the hub", extra: [] };
  return { fatal: null, extra: repos.filter((r) => !known.has(r.toLowerCase())) };
}

async function hubGate(ctx: Context, appId: string, pem: string): Promise<void> {
  const writes = await foreignWrites(new GitHub(readSecret("GITHUB_TOKEN")), ctx.hub, ctx.owner);
  if (writes.length) {
    throw new TapsterError(
      `the hub changed in ways only you may change it: ${writes.join("; ")}`,
      "Review the commits on main since your last push, revert what you did not make and push; a push from you marks main as reviewed. If you did not expect them, rotate the App key with tapster init --rotate app.",
    );
  }
  const listed = [...ctx.config.packages.map((p) => p.repo), ...ctx.invalid.flatMap((i) => (i.repo ? [i.repo] : []))];
  const inst = installationProblems(await installationRepos(appId, pem, ctx.owner), ctx.hub, listed);
  if (inst.fatal) throw new TapsterError(inst.fatal, "The App must be installed on the projects only, never on the hub: https://github.com/settings/installations");
  if (inst.extra.length) warn(`the App can also write to ${inst.extra.join(", ")}, which tapster.yml does not list; remove them at https://github.com/settings/installations`);
}

export async function writeNote(gh: GitHub, repo: string, release: Release, body: string): Promise<void> {
  if (body === (release.body ?? "")) return;
  await gh.json("PATCH", `/repos/${repo}/releases/${release.id}`, { body, tag_name: release.tag_name });
}

async function tagExists(gh: GitHub, repo: string, tag: string): Promise<boolean> {
  try {
    await gh.json("GET", `/repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`);
    return true;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return false;
    throw e;
  }
}

async function latestRelease(gh: GitHub, repo: string): Promise<Release | null> {
  try {
    return await gh.json<Release>("GET", `/repos/${repo}/releases/latest`);
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

export async function tapsterUpdate(gh: GitHub, running: { version: string; sha: string | null }): Promise<{ reason: string; fix: string } | null> {
  const current = running.sha ? parseTag(`v${running.version}`) : null;
  if (!current) return null;
  const latest = await gh.json<{ tag_name: string }>("GET", "/repos/doguyilmaz/tapster/releases/latest").catch(() => null);
  const next = latest ? parseTag(latest.tag_name) : null;
  if (!next || compareSemver(next, current) <= 0) return null;
  // A release that leaves the hub's own code alone asks nothing of the owner.
  if ((await hubChanges(gh, running.sha!, latest!.tag_name))?.length === 0) return null;
  return {
    reason: `tapster ${latest!.tag_name} is out; this hub runs v${running.version}`,
    fix: "Update the hub workflow with bunx @doguyilmaz/tapster setup (Hub files) or with tapster init --workflow in a clone of the hub.",
  };
}

export function hubPin(flow: string): { version: string; sha: string } | null {
  const pin = /doguyilmaz\/tapster@([0-9a-f]{40}) # v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\s*$/m.exec(flow);
  return pin ? { version: pin[2]!, sha: pin[1]! } : null;
}

// Which planned drafts of a package go to work. The rest wait for an invalid entry of the same repository or get a note.
// attest lists the files that have no attestation yet; it is null where attestations are not checked.
export async function judgeItems(
  pkg: PackageConfig,
  ctx: Pick<Context, "config" | "invalid">,
  planned: WorkItem[],
  releases: Release[],
  state: State,
  attest: ((assets: Asset[]) => Promise<string[]>) | null,
): Promise<{ items: WorkItem[]; notes: Note[] }> {
  const items: WorkItem[] = [];
  const notes: Note[] = [];
  const broken = invalidSibling(pkg, ctx.invalid);
  for (const item of planned) {
    if (broken) {
      record({ item: pkg.name, result: "waiting", detail: invalidSiblingDetail(pkg, broken, item.tag) });
      continue;
    }
    const release = releases.find((r) => r.id === item.releaseId)!;
    const moved = item.resume ? retagged(recordedEntry(state, pkg.name, item.releaseId), release.tag_name) : null;
    if (moved) {
      notes.push({ tag: item.tag, releaseId: item.releaseId, kind: "invalid", reason: `${moved.reason}; delete the draft and release again`, since: waitingSince(release) });
      continue;
    }
    const twice = sharedNameError(pkg, ctx.config.packages, versionOf(item.tag));
    if (twice) {
      notes.push({ tag: item.tag, releaseId: item.releaseId, kind: "invalid", reason: twice.reason, since: waitingSince(release) });
      continue;
    }
    const others = siblingNames(pkg, ctx.config.packages, versionOf(item.tag));
    const missing = attest && !item.resume ? await attest(release.assets.filter((a) => !others.has(a.name) && !(isApp(pkg) && Object.hasOwn(pkg.carry, a.name)))) : [];
    if (missing.length) {
      notes.push({ tag: item.tag, releaseId: item.releaseId, kind: "waiting", reason: `no attestation yet for ${missing.join(", ")}`, since: waitingSince(release) });
      continue;
    }
    items.push(item);
  }
  return { items, notes };
}

// A stopped run can leave either a draft mid-swap or a published release awaiting its hub commit.
export async function pendingWork(
  hubGh: GitHub, hub: string, pem: string, main: State, pending: Set<number>, pkg: PackageConfig, releases: Release[],
) {
  let state = main;
  const recover: WorkItem[] = [];
  for (const r of releases) {
    if (!pending.has(r.id) || main.packages[pkg.name]?.some((e) => e.releaseId === r.id && e.status === "published")) continue;
    const saved = await journal(hubGh, hub, pkg.repo, r.id, pem).read();
    if (!saved) continue;
    const entry = recordedEntry(saved.state, pkg.name, r.id);
    if (!entry) continue;
    const moved = retagged(entry, r.tag_name);
    if (moved) throw moved;
    state = upsert(state, pkg.name, entry);
    if (!r.draft) recover.push({ package: pkg.name, tag: entry.tag, releaseId: r.id, resume: true });
  }
  return { state, recover };
}

export async function check(ctx: Context, token: string): Promise<void> {
  const appId = requireVar("TAPSTER_APP_ID");
  const pem = readSecret("TAPSTER_APP_PRIVATE_KEY");
  const flow = await readFile(join(ctx.workspace, ".github/workflows/tapster.yml"), "utf8").catch(() => "");
  const pin = hubPin(flow);
  const update = token && pin ? await tapsterUpdate(new GitHub(token), pin) : null;
  if (update) concern("tapster", update.reason, update.fix);
  const only = core.getInput("package");
  const found = new Map<string, WorkItem[]>();
  const privateRepos = new Set<string>();
  const main = parseState(await readFile(join(ctx.workspace, STATE_PATH), "utf8").catch(() => null));
  await hubGate(ctx, appId, pem);
  const hubGh = new GitHub(token);
  const pending = await pendingIds(hubGh, ctx.hub);
  reportInvalid(ctx.invalid, only);
  const paused = (pkg: PackageConfig) => Boolean(pkg.paused) || siblings(pkg, ctx.config.packages).some((p) => p.paused);
  const inspect = async (pkg: PackageConfig) => {
    if (paused(pkg)) return core.info(`${pkg.name}: publishing is paused for ${pkg.repo}`);
    const label = siblings(pkg, ctx.config.packages).length ? pkg.name : undefined;
    if (only && pkg.name !== only && !siblings(pkg, ctx.config.packages).some((s) => s.name === only)) return;
    let tok: InstallationToken | undefined;
    try {
      tok = await installationToken(appId, pem, pkg.repo, { contents: "write", attestations: "read" });
      reached(pkg.name, true);
      const gh = new GitHub(tok.token);
      const repo = await gh.getRepo(pkg.repo);
      await protectionGate(gh, pkg, repo.default_branch);
      const releases = await gh.listReleases(pkg.repo);
      const { state, recover } = await pendingWork(hubGh, ctx.hub, pem, main, pending, pkg, releases);
      const plan = await planPackage(pkg, releases, {
        checksumsOf: async (r) => {
          const asset = r.assets.find((a) => a.name === "checksums.txt");
          return asset ? parseChecksums((await gh.downloadAsset(pkg.repo, asset.id)).toString("utf8")) : null;
        },
        recorded: (releaseId) => recordedChecksums(state, pkg.name, releaseId),
        owner: ctx.owner,
        tagExists: (tag) => tagExists(gh, pkg.repo, tag),
      });
      if (repo.private) privateRepos.add(pkg.name);
      const attest = pkg.attestation === "auto" && !repo.private ? (assets: Asset[]) => missingAttestations(pkg.repo, assets, tok!.token) : null;
      const judged = await judgeItems(pkg, ctx, [...recover, ...plan.items], releases, state, attest);
      const notes: Note[] = [...plan.notes, ...judged.notes];
      for (const item of judged.items) {
        found.set(pkg.name, [...(found.get(pkg.name) ?? []), item]);
        const release = releases.find((r) => r.id === item.releaseId)!;
        if (!item.resume) await writeNote(gh, pkg.repo, release, clearNotes(release.body, siblings(pkg, ctx.config.packages).map((p) => p.name)));
      }
      for (const n of notes) {
        const release = releases.find((r) => r.id === n.releaseId);
        const out = noteOutcome(n, release?.body, Date.now(), label);
        if (release?.draft && out.body !== null) await writeNote(gh, pkg.repo, release, out.body);
        reportNote(pkg.name, n.tag, out);
      }
      const feed = pkg.sparkle ? feedWarning(await latestRelease(gh, pkg.repo), state, pkg) : null;
      if (feed) concern(pkg.name, feed.reason, feed.fix);
    } catch (e) {
      if (!tok) reached(pkg.name, false);
      failure(pkg.name, e);
    } finally {
      await tok?.revoke();
    }
  };
  // Packages of one repository edit the same release notes, so they take turns.
  const repos = Map.groupBy(ctx.config.packages, (p) => p.repo.toLowerCase());
  await pooled([...repos.values()], 8, async (packages) => {
    for (const pkg of packages) await inspect(pkg);
  });
  const items = ctx.config.packages.flatMap((p) => found.get(p.name) ?? []);
  const varsOf = (label: string | null): AppleVars => {
    const n = certificateNames(label);
    return { team: process.env[n.team] ?? "", expires: process.env[n.expires] ?? "" };
  };
  const certificates = Object.fromEntries(certificateLabels(ctx.config).map((l) => [l, varsOf(l)]));
  const gate = appleGate(items, ctx.config.packages, varsOf(null), Date.now(), certificates);
  for (const f of gate.failed) failure(f.name, f.error);
  for (const w of gate.warnings) concern("hub", w.reason, w.fix);
  const keys = sparkleGate(gate.items, ctx.config.packages, flow, process.env);
  for (const f of keys.failed) failure(f.name, f.error);
  for (const w of keys.warnings) {
    const pkg = ctx.config.packages.find((p) => p.name === w.name)!;
    if (!paused(pkg) && (!only || only === w.name)) concern(w.name, w.error.reason, w.error.fix);
  }
  const shared = holdShared(keys.items, ctx.config.packages);
  for (const h of shared.held) record({ item: h.item.package, result: "waiting", detail: `${h.item.tag}: the release is shared with ${h.missing.join(", ")}, which is not ready yet` });
  const work = firstReleases(shared.items, ctx.config.packages, 50);
  if (shared.items.length > work.length) record({ item: "hub", result: "waiting", detail: `${shared.items.length - work.length} more drafts wait for the next run` });
  core.setOutput("work", JSON.stringify(work));
  core.setOutput("macos", String(needsMacos(work, ctx.config.packages)));
  core.setOutput("render", String(work.length > 0 || (await renderNeeded(ctx, privateRepos))));
  core.setOutput("linux", String(linuxNeeded(ctx.config, work, core.getInput("linux") === "true")));
}
