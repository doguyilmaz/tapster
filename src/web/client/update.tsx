import { useEffect, useState } from "preact/hooks";
import { signal } from "@preact/signals";
import type { FilesView, HubView, Problem as ProblemView, TapsterView } from "../contract";
import { ApiError, FOREIGN, get, hello, post } from "./api";
import { confirm } from "./confirm";
import { hub, hubCached, hubError, hubName, loadHub, loadStatuses, problemOf, say, session, statusCached, statuses } from "./state";
import { Mark } from "./status";
import { Busy, Cmd, DiffBlock, Note, Out, Problem, Spinner, useAction } from "./ui";

const CHECK_EVERY = 60_000;
const tapster = signal<TapsterView | null>(null);
const restarting = signal<{ version: string; lost: ProblemView | null } | null>(null);

async function loadTapster(): Promise<void> {
  try {
    const current = await hello();
    if (current.state !== "ok") return;
    if (session.value && current.version !== session.value.version) return location.reload();
    tapster.value = await get<TapsterView>("/api/tapster");
  } catch {
    return;
  }
}

let timer = 0;
export function watchTapster(): void {
  void loadTapster();
  clearInterval(timer);
  timer = window.setInterval(loadTapster, CHECK_EVERY);
}

// The service exits after a checked update and launchd or systemd starts the new one. The page waits for it without
// sending its token and reloads where it is only once the new process proves it holds this page's pairing.
async function waitFor(version: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const h = await hello();
    if (h.state === "ok" && h.version === version) return location.reload();
    if (h.state === "foreign") return void (restarting.value = { version, lost: FOREIGN });
    if (h.state === "unpaired") return void (restarting.value = { version, lost: { reason: `tapster ${version} runs but no longer knows this page`, fix: "Run tapster setup in a terminal for a fresh link." } });
  }
  restarting.value = { version, lost: { reason: `tapster ${version} did not come back`, fix: "Run tapster service status in a terminal. tapster service logs shows why it stopped." } };
}

const REVIEW = "tapster.reviewHub";
function reviewAfterRestart(value?: string | null): string | null {
  try {
    if (value === null) sessionStorage.removeItem(REVIEW);
    else if (value) sessionStorage.setItem(REVIEW, value);
    return sessionStorage.getItem(REVIEW);
  } catch { return null; }
}

function TapsterBanner({ t, h }: { t: TapsterView & { latest: string }; h: HubView | null }) {
  const [busy, problem, run] = useAction();
  const pinned = h?.files.pinned;
  const name = pinned && h && hubVersion(h) !== t.latest ? h.name : null;
  const [impact, setImpact] = useState<HubView["files"]["update"]>();
  useEffect(() => {
    if (!name) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ hub: name, version: t.latest });
    void get<Pick<HubView["files"], "update">>(`/api/hub/update-impact?${query}`, controller.signal)
      .then(({ update }) => { if (!controller.signal.aborted) setImpact(update); })
      .catch(() => { if (!controller.signal.aborted) setImpact(null); });
    return () => controller.abort();
  }, [name, pinned, t.latest]);
  const reviewable = name && impact !== "optional" && impact !== undefined;
  const update = async (review: boolean) => {
    const ok = await confirm(
      `Update the CLI and panel to ${t.latest}?`,
      <>
        <p>Tapster runs <code>{t.command}</code>, verifies the installed version and restarts this panel on the same page.</p>
        {review && h
          ? <p>After restart, tapster shows the workflow change for <code>{h.name}</code> and commits it to <code>main</code> once you approve it.</p>
          : <p>Your GitHub workflow stays unchanged.</p>}
        <p class="muted small">If verification fails, {t.running} keeps running.</p>
      </>,
      "Update CLI and panel",
    );
    if (!ok) return;
    void run(async () => {
      reviewAfterRestart(review && h ? `${h.name}@${t.latest}` : null);
      try { await post("/api/tapster/update", { version: t.latest }); }
      catch (e) { reviewAfterRestart(null); throw e; }
      restarting.value = { version: t.latest, lost: null };
      void waitFor(t.latest);
    });
  };
  return (
    <div class="banner">
      <Note tone="info" title={`tapster ${t.latest} is available`}>
        <span>CLI and panel {t.running} → {t.latest}
          {h && pinned && ` · GitHub workflow ${hubVersion(h)}`}
          {name && (impact === undefined ? " · Checking release code…"
            : impact === "optional" ? " · Release code unchanged. No workflow update needed."
            : impact === "needed" ? " · Release code changes. Review separately after restart."
            : " · Could not compare release code. Check again after restart.")}
        </span>
        {t.update === "here" ? (
          <div class="row">
            {reviewable && <Busy busy={busy} class="btn primary small" onClick={() => update(true)}>Update and review hub</Busy>}
            <Busy busy={busy} class={`btn ${reviewable ? "secondary" : "primary"} small`} onClick={() => update(false)}>Update this {session.value?.platform === "darwin" ? "Mac" : "computer"} only</Busy>
            <Out class="btn secondary small" href={`https://github.com/doguyilmaz/tapster/releases/tag/v${t.latest}`}>
              What changed
            </Out>
          </div>
        ) : (
          <>
            <span>Update it in a terminal, then start tapster setup again:</span>
            {t.command && <Cmd text={t.command} />}
          </>
        )}
        <Problem problem={problem} />
      </Note>
    </div>
  );
}

function InstalledBanner({ t }: { t: TapsterView & { installed: string } }) {
  const [busy, problem, run] = useAction();
  const restart = () => run(async () => {
    await post("/api/tapster/restart", { version: t.installed });
    restarting.value = { version: t.installed, lost: null };
    void waitFor(t.installed);
  });
  return <div class="banner"><Note tone="warn" title={`CLI ${t.installed} installed · Panel ${t.running} still running`}>
    <span>Restart the panel to use the installed version. This keeps your pairing and leaves GitHub unchanged.</span>
    <div class="row"><Busy busy={busy} class="btn primary small" onClick={restart}>Restart panel with {t.installed}</Busy></div>
    <Problem problem={problem} />
  </Note></div>;
}

function Restarting({ r }: { r: { version: string; lost: ProblemView | null } }) {
  if (r.lost)
    return (
      <div class="banner">
        <Problem problem={r.lost} />
      </div>
    );
  return (
    <div class="banner" role="status">
      <Note tone="info" title={`Updating tapster to ${r.version}`}>
        <span class="row">
          <Spinner label="" /> Waiting for the verified panel to restart. GitHub stays unchanged.
        </span>
      </Note>
    </div>
  );
}

const hubVersion = (h: HubView) => h.files.pinned?.split(" ")[0]?.replace(/^v/, "") ?? "an older version";

type UpdateStep = { label: string; hub?: true; state: "open" | "wait" | "done" | "attention"; problem: ProblemView | null; run(): Promise<unknown> };
const updating = signal<{ hub: string; steps: UpdateStep[] } | null>(null);

// The hub's projects whose tapster-auto.yml is behind, as far as this page has read them.
function outdated(name: string): string[] {
  const list = !statusCached.value && statuses.value?.hub === name ? statuses.value.list : [];
  return [...new Set(list.filter((s) => s.release.autoOutdated && !s.unreadable).map((s) => s.repo))];
}

// One approval covers the hub's workflow and the projects that need their short tapster-auto.yml. The hub goes first,
// since the projects call its workflow; one project that fails does not stop the others.
function Updates({ h }: { h: HubView }) {
  const [busy, problem, run] = useAction();
  const running = session.value?.version ?? "this version";
  const older = h.files.workflow === "older";
  const hubToo = (repos: string[]) => older && (h.files.update !== "optional" || !repos.length);
  const repos = outdated(h.name);
  const needed = repos.length > 0 || h.files.update === "needed";
  const projects = (n: number) => `${n} ${n === 1 ? "project" : "projects"}`;
  const apply = async (steps: UpdateStep[]) => {
    const show = () => (updating.value = { hub: h.name, steps: steps.map((s) => ({ ...s })) });
    for (const step of steps) {
      Object.assign(step, { state: "wait", problem: null });
      show();
      try {
        await step.run();
        step.state = "done";
      } catch (e) {
        Object.assign(step, { state: "attention", problem: problemOf(e) });
        if (step.hub) break;
      }
      show();
    }
    show();
    await Promise.all([loadHub(), loadStatuses(true, true)]);
    if (steps.every((s) => s.state === "done")) {
      updating.value = null;
      say("ok", steps.length === 1 ? `${steps[0]!.label}: done.` : `${steps.length} updates done.`);
    }
  };
  const update = () =>
    run(async () => {
      if (statusCached.value || statuses.value?.hub !== h.name) await loadStatuses(false, true);
      const repos = outdated(h.name);
      const steps: UpdateStep[] = [];
      const body = { hub: h.name, every: h.files.every, remove: [], readme: false };
      let changes: FilesView["files"] = [];
      if (hubToo(repos)) {
        const view = await post<FilesView>("/api/hub/files/preview", body);
        if (view.foreign.length) throw new ApiError({ reason: "main changed in ways only you may change it", fix: "Open Hub files in Setup to see the commits. tapster writes nothing to main until you review them." }, 0);
        changes = view.files.filter((f) => f.change !== "same");
        if (changes.length) steps.push({ label: `Hub workflow ${running}`, hub: true, state: "open", problem: null, run: () => post("/api/hub/files", { ...body, approval: view.approval }) });
      }
      for (const repo of repos) steps.push({ label: repo, state: "open", problem: null, run: () => post("/api/projects/workflow", { hub: h.name, repo }) });
      if (hubName.value !== h.name) return;
      if (!steps.length) {
        updating.value = null;
        return void (await loadHub());
      }
      const ok = await confirm(
        steps.length === 1 ? "Apply this update?" : `Apply these ${steps.length} updates?`,
        <>
          {changes.length > 0 && <>
            <p>Commit {changes.length === 1 ? "one file" : `${changes.length} files`} to <code>main</code> of <code>{h.name}</code>:</p>
            <ul class="log">
              {changes.map((f) => (
                <li key={f.path}>
                  <details>
                    <summary><code>{f.path}</code></summary>
                    <DiffBlock before={f.before ?? ""} after={f.change === "remove" ? "" : f.content} />
                  </details>
                </li>
              ))}
            </ul>
          </>}
          {repos.length > 0 && <>
            <p>Replace <code>tapster-auto.yml</code> in {projects(repos.length)} through a pull request that tapster merges:</p>
            <ul class="log">{repos.map((r) => <li key={r}><code>{r}</code></li>)}</ul>
            <p class="muted small">Release mode, schedule and path filters stay as they are. Other hand edits are replaced. This change alone releases nothing.</p>
          </>}
        </>,
        steps.length === 1 ? "Update" : "Update all",
      );
      if (ok && hubName.value === h.name) await apply(steps);
    });
  const hubNeeded = h.files.update === "needed";
  useEffect(() => {
    if (reviewAfterRestart() !== `${h.name}@${running}`) return;
    reviewAfterRestart(null);
    say("ok", `CLI and panel ${running} verified. GitHub is unchanged.`);
    if (hubNeeded) void update();
  }, [h.name, running, hubNeeded]);
  const live = updating.value?.hub === h.name ? updating.value.steps : null;
  if (live) {
    const stopped = live.some((s) => s.state === "attention") && !live.some((s) => s.state === "wait");
    return (
      <section class="banner stack tight" aria-label="Updates">
        <ol class="checks" aria-live="polite">
          {live.map((s) => (
            <li key={s.label}>
              <Mark state={s.state} />
              <span class="stack tight" style="gap: 0.3rem; flex: 1; min-width: 0">
                <span>{s.label}</span>
                <Problem problem={s.problem} />
              </span>
            </li>
          ))}
        </ol>
        {stopped && <div class="row">
          <Busy busy={busy} class="btn secondary small" onClick={() => void update()}>Try again</Busy>
          <button type="button" class="btn quiet small" onClick={() => (updating.value = null)}>Dismiss</button>
        </div>}
      </section>
    );
  }
  const parts = [
    ...(older ? [`GitHub workflow ${hubVersion(h) === running ? "files" : `${hubVersion(h)} → ${running}`}${h.files.update === "optional" ? " (optional)" : ""}`] : []),
    ...(repos.length ? [`Automatic releases in ${projects(repos.length)}`] : []),
  ];
  return (
    <div class="row banner updates">
      <span class={needed ? "" : "muted small"}>{needed && <strong>Updates ready </strong>}<span class="muted small">{parts.join(" · ")}</span></span>
      <Busy busy={busy} holds={(v) => v.files} class={`btn ${needed ? "primary" : "quiet"} small`} onClick={() => void update()}>
        {repos.length + Number(hubToo(repos)) > 1 ? "Update all" : "Update"}
      </Busy>
      <Problem problem={problem} />
    </div>
  );
}

export function Banners() {
  const t = tapster.value;
  const h = hubCached.value || hubError.value ? null : hub.value;
  const running = session.value?.version;
  useEffect(() => {
    if (!h || !running || h.files.workflow === "older" || reviewAfterRestart() !== `${h.name}@${running}`) return;
    reviewAfterRestart(null);
    say("ok", `CLI and panel ${running} verified. GitHub is unchanged.`);
  }, [h, running]);
  if (restarting.value) return <Restarting r={restarting.value} />;
  if (t?.installed) return <InstalledBanner t={{ ...t, installed: t.installed }} />;
  if (t?.latest) return <TapsterBanner key={`${h?.name}@${h?.files.pinned}@${t.latest}`} t={{ ...t, latest: t.latest }} h={h} />;
  if (!t || !h) return null;
  return h.files.workflow === "older" || outdated(h.name).length || updating.value?.hub === h.name ? <Updates key={h.name} h={h} /> : null;
}
