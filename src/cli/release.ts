import { parseArgs } from "node:util";
import { TapsterError } from "../errors";
import type { GitHub } from "../github";
import { readStatus, startAuto, tagRelease } from "../web/api/status";
import type { ProjectStatus } from "../web/contract";
import { type Deps, newSession } from "../web/server";
import { BUMPS, awaitingDraft, bumps, canRelease, pendingAuto } from "../web/status";
import { groups, projectSummary } from "../web/summary";
import { findHub } from "./findhub";
import { currentRepo } from "./gh";

type Bump = (typeof BUMPS)[number];
export type ReleaseDeps = Deps & { say(line: string): void; confirm: ((question: string) => Promise<boolean>) | null };

export function parsed<const T extends NonNullable<Parameters<typeof parseArgs>[0]>["options"]>(command: string, args: string[], options: T, positionals = 0) {
  try {
    const r = parseArgs({ args, options, allowPositionals: positionals > 0 });
    if (r.positionals.length > positionals) throw new Error();
    return r;
  } catch {
    throw new TapsterError(`unknown option ${args.join(" ")}`, `Run tapster ${command} --help for its options.`);
  }
}

const breaking = (s: ProjectStatus) => Boolean(s.release.estimate) && s.release.suggest?.kind === "major";
const approval = (tag: string) => new TapsterError(`${tag} needs your approval`, "A commit marks a breaking change. Run tapster release major to approve it.");

// What tapster release does for a project: start its automatic workflow or tag the latest commit.
export function releasePlan(s: ProjectStatus, asked: Bump | null): { tag: string; why: string; auto: { bump?: Bump } | null } {
  const summary = projectSummary(s);
  const pending = pendingAuto(s);
  const next = bumps(s.release.highest);
  if (pending) {
    if (pending.approve && asked !== "major") throw approval(pending.tag);
    if (asked && BUMPS.indexOf(asked) < BUMPS.indexOf(pending.kind)) throw new TapsterError(`tapster auto releases ${pending.tag} at least`, `The commits ask for a ${pending.kind} version. Leave out ${asked} or pick a bigger one.`);
    const kind = asked ?? pending.kind;
    return { tag: next[kind], why: pending.approve ? "This approves the breaking change." : s.release.suggest?.reason ?? "", auto: kind === pending.kind && !pending.approve ? {} : { bump: kind } };
  }
  const gate = canRelease(s);
  if (!gate.ok) throw new TapsterError(s.release.atHead ? `nothing new to release since ${s.release.atHead}` : `${s.name} cannot be released now: ${summary.title}`, s.release.autoTag ? summary.detail : gate.why ?? summary.detail);
  const building = awaitingDraft(s.release);
  if (building && !asked) throw new TapsterError(`${building} is tagged and has no draft yet`, "Run tapster status to follow it. If its build never started, name the next version: tapster release patch, minor or major.");
  if (breaking(s) && !asked) throw approval(next.major);
  const kind = asked ?? s.release.suggest?.kind ?? (s.release.highest ? null : "patch");
  if (!kind) throw new TapsterError("tapster has no version to suggest", `${s.release.decision ?? "Choose the size of the change yourself."} Run tapster release patch, minor or major.`);
  return { tag: next[kind], why: asked ? "" : s.release.suggest?.reason ?? "", auto: null };
}

export const releaseHelp = `tapster release: release this project's latest commit

  tapster release [patch|minor|major] [--repo owner/name] [--hub owner/repo] [--yes]
    patch, minor, major  choose the size of the change; without it, tapster suggests one from the commits
    --repo               the project, if you are not in its clone
    --hub                the hub that publishes it, if you have more than one
    --yes                release without asking

  It checks what the setup page checks. An automatic project starts its tapster auto workflow, which tags the version.
  For any other project it tags the latest commit of the default branch. The hub then signs and publishes the release.`;

export async function release(args: string[], deps: ReleaseDeps): Promise<void> {
  const { values, positionals } = parsed("release", args, { repo: { type: "string" }, hub: { type: "string" }, yes: { type: "boolean", short: "y" } }, 1);
  const asked = positionals[0] ?? null;
  if (asked !== null && !BUMPS.includes(asked as Bump)) throw new TapsterError(`${asked} is not a version choice`, "Pick patch, minor or major.");
  const repo = values.repo ?? (await currentRepo(deps.cwd));
  const { gh, hub, login } = await findHub(await deps.github(), deps.cwd, values.hub ?? null);
  const { projects } = await readStatus(newSession(deps, 0), gh, hub, login, repo);
  const s = projects.find((p) => p.entry.state !== "merged") ?? projects[0]!;
  if (s.entry.state !== "merged") throw new TapsterError(`${s.repo} is not in ${hub} yet`, s.entry.pr ? "Merge its hub entry first." : "Run tapster add in its clone first.");
  const plan = releasePlan(s, asked as Bump | null);
  const head = s.release.head!;
  deps.say(`${s.repo} ${s.release.highest ?? "has no version yet"} -> ${plan.tag}`);
  deps.say(`${s.defaultBranch} ends at ${head.sha.slice(0, 7)}, ${head.subject}`);
  if (plan.why) deps.say(plan.why);
  if (s.app.reaches === false) deps.say("The hub cannot publish it until its App reaches the project.");
  if (!values.yes && !deps.confirm) throw new TapsterError("nobody can answer the question here, so nothing was released", "Pass --yes to release without asking.");
  if (!values.yes && !(await deps.confirm!(`Release ${plan.tag}? [Y/n] `))) return deps.say("Nothing was released.");
  if (plan.auto) {
    const run = await startAuto(gh, hub, { repo: s.repo, sha: head.sha, ...plan.auto });
    deps.say(`Started tapster auto, which checks the version again and tags it: ${run.url}`);
  } else {
    await tagRelease(gh, hub, { repo: s.repo, tag: plan.tag, sha: head.sha });
    deps.say(`Tagged ${plan.tag}. The project builds it, then the hub publishes it: https://github.com/${s.repo}/releases`);
  }
  deps.say("Run tapster status to see where it is.");
}

export const statusHelp = `tapster status: show every project and its next version

  tapster status [--repo owner/name] [--hub owner/repo] [--json]
    --repo   only this project
    --hub    the hub to read, if you have more than one
    --json   print the same as JSON for a script`;

const nextVersion = (s: ProjectStatus): { tag: string; how: "automatic" | "approval" | "suggested" } | null => {
  const pending = pendingAuto(s);
  if (pending) return { tag: pending.tag, how: pending.approve ? "approval" : "automatic" };
  if (!canRelease(s).ok || !s.release.suggest || awaitingDraft(s.release)) return null;
  return { tag: bumps(s.release.highest)[s.release.suggest.kind], how: breaking(s) ? "approval" : "suggested" };
};

export async function statusCommand(args: string[], deps: ReleaseDeps): Promise<void> {
  const { values } = parsed("status", args, { repo: { type: "string" }, hub: { type: "string" }, json: { type: "boolean" } });
  const { gh, hub, login } = await findHub(await deps.github(), deps.cwd, values.hub ?? null);
  const { projects } = await readStatus(newSession(deps, 0), gh, hub, login, values.repo ?? null);
  const rows = projects.map((s) => ({ s, summary: projectSummary(s), next: nextVersion(s) }));
  if (values.json) {
    return deps.say(JSON.stringify({ hub, projects: rows.map(({ s, summary, next }) => ({ name: s.name, repo: s.repo, state: summary.group, title: summary.title, detail: summary.detail, latest: s.release.latest?.tag ?? null, next })) }, null, 2));
  }
  if (!rows.length) return deps.say(`${hub} has no projects yet. Run tapster add in a project's clone.`);
  const wide = (pick: (r: (typeof rows)[number]) => string) => Math.max(...rows.map((r) => pick(r).length));
  const version = (r: (typeof rows)[number]) => `${r.s.release.latest?.tag ?? "none"}${r.next ? ` -> ${r.next.tag}` : ""}`;
  const [name, tag] = [wide((r) => r.s.name), wide(version)];
  for (const [group, label] of Object.entries(groups)) {
    const mine = rows.filter((r) => r.summary.group === group);
    if (!mine.length) continue;
    deps.say(label);
    for (const r of mine) {
      deps.say(`  ${r.s.name.padEnd(name)}  ${version(r).padEnd(tag)}  ${r.summary.title}`);
      if (group === "attention") deps.say(`  ${" ".repeat(name + tag + 4)}${r.summary.detail}`);
    }
  }
}
