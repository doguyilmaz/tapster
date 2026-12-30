import { computed, signal } from "@preact/signals";
import type { AutoRunView, Problem as ProblemView, ProjectStatus } from "../contract";
import { type Item, dailyWord, itemOf, nextDaily, published } from "../day";
import { BUMPS, bumps, pendingAuto } from "../status";
import { get, post } from "./api";
import { confirm } from "./confirm";
import { hubName, problemOf, say, statusCached, statuses, statusOf } from "./state";

export const target = (s: ProjectStatus) => `hub=${encodeURIComponent(hubName.value ?? "")}&repo=${encodeURIComponent(s.repo)}&name=${encodeURIComponent(s.name)}`;

export const clock = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
export const now = signal(new Date());
setInterval(() => (now.value = new Date()), 30_000);

type AutoRun = { hub: string; tag: string; busy: boolean; run: AutoRunView | null; problem: ProblemView | null };

// What this page started in a repository's automatic workflow, by lowercase repository name.
export const autoRuns = signal<Record<string, AutoRun>>({});
const keyOf = (s: ProjectStatus) => s.repo.toLowerCase();
export const autoRunOf = (s: ProjectStatus): AutoRun | null => {
  const run = autoRuns.value[keyOf(s)];
  return run?.hub === hubName.value ? run : null;
};
const setRun = (s: ProjectStatus, run: AutoRun | null) => {
  const { [keyOf(s)]: _, ...rest } = autoRuns.value;
  autoRuns.value = run ? { ...rest, [keyOf(s)]: run } : rest;
};
export const running = (r: AutoRun | null) => Boolean(r?.busy || (r?.run && r.run.status !== "completed"));

async function watch(s: ProjectStatus, at: AutoRun & { run: AutoRunView }): Promise<void> {
  let run = at.run;
  let failed = 0;
  while (run.status !== "completed") {
    await new Promise((r) => setTimeout(r, 5000));
    if (autoRunOf(s)?.run?.id !== run.id) return;
    try {
      run = await get<AutoRunView>(`/api/projects/auto-run?${target(s)}&run=${run.id}`);
      failed = 0;
    } catch (e) {
      if (++failed < 4) continue;
      return setRun(s, { ...at, run: null, problem: problemOf(e) });
    }
    if (run.status !== "completed") setRun(s, { ...at, run });
  }
  const before = s.release.highest;
  const fresh = await statusOf(s.repo, s.name).catch(() => null);
  setRun(s, fresh && fresh.release.highest !== before ? null : { ...at, run });
}

// Starts the project's automatic workflow now with the version it found, unless the owner picked a higher one.
export async function startAuto(s: ProjectStatus, tag: string): Promise<void> {
  const pending = pendingAuto(s);
  const head = s.release.head;
  const hub = hubName.value;
  if (!pending || !head || !hub) return;
  if (!(await confirm(`Release ${tag} of ${s.repo}?`, <p>tapster starts the project's tapster auto workflow on {s.defaultBranch}, which ends at {head.sha.slice(0, 7)}. The workflow checks the version again and tags it, then the hub signs and publishes it.{pending.approve ? " This approves the breaking change." : ""}</p>, `Release ${tag}`))) return;
  const versions = bumps(s.release.highest);
  const bump = tag === pending.tag && !pending.approve ? undefined : BUMPS.slice(BUMPS.indexOf(pending.kind)).find((kind) => versions[kind] === tag);
  const at: AutoRun = { hub, tag, busy: true, run: null, problem: null };
  setRun(s, at);
  try {
    const run = await post<AutoRunView>("/api/projects/auto-release", { hub, repo: s.repo, sha: head.sha, bump });
    const started = { ...at, busy: false, run };
    setRun(s, started);
    void watch(s, started);
  } catch (e) {
    const problem = problemOf(e);
    setRun(s, { ...at, busy: false, problem });
    say("error", problem.reason);
    void statusOf(s.repo, s.name).catch(() => undefined);
  }
}

// Every project of the hub as the views sort it. A workflow this page started counts as on the way before GitHub shows its tag.
export const list = computed<Item[] | null>(() => {
  const shown = statuses.value;
  if (!shown || shown.hub !== hubName.value) return null;
  return shown.list.map((s) => {
    const item = itemOf(s);
    const run = autoRunOf(s);
    return running(run) && item.lane !== "live" ? { ...item, lane: "live" as const, tag: run!.tag, approve: false } : item;
  });
});
export const lane = (name: Item["lane"]): Item[] => list.value?.filter((i) => i.lane === name) ?? [];
export const history = computed(() => published(statuses.value?.list ?? []));

const plural = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

// One short line on where a project is.
export function says(i: Item): string {
  const r = i.s.release;
  const run = autoRunOf(i.s);
  if (i.lane === "live") {
    if (running(run)) return run?.run?.status === "waiting" ? "Waits for an approval on GitHub" : "Checking and tagging";
    if (i.summary.focus !== "release") return i.summary.title;
    if (!r.draft) return "Building";
    return r.draft.waiting?.length ? "Waiting for files" : "Signing and publishing";
  }
  if (i.approve) return "Waiting for your approval";
  if (i.lane === "daily") return `Goes out ${dailyWord(now.value) === "tomorrow" ? "tomorrow " : ""}at ${clock(nextDaily(now.value))}`;
  if (i.lane === "calm") return r.changes ? "Nothing new for users" : "Every commit is published";
  if (i.lane === "ready" && pendingAuto(i.s)) return "Goes out with the next push";
  if (i.lane === "ready" && r.changes && i.summary.focus === "release") return plural(r.changes.commits, "new commit");
  return i.summary.title;
}

export const version = (tag: string) => tag.replace(/^v(?=\d)/, "");

// The projects on their way, read again while someone can see the page.
export async function refreshLive(): Promise<void> {
  if (document.hidden || statusCached.value) return;
  const repos = [...new Map(lane("live").map((i) => [i.s.repo, i.s])).values()].slice(0, 4);
  await Promise.all(repos.map((s) => statusOf(s.repo, undefined, true).catch(() => undefined)));
}
