import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { FollowView, Problem as ProblemView, ProjectStatus, ReachView } from "../contract";
import { type ProjectStep, followSteps } from "../status";
import { capFirst } from "../steps";
import { get, post } from "./api";
import { confirm } from "./confirm";
import { target } from "./release";
import { hubName, problemOf, say, statusOf } from "./state";
import { Busy, Icon, Mark, Note, Out, Problem, Spinner, ofProject } from "./ui";

export const KIND: Record<string, string> = { go: "Go with GoReleaser", bun: "Bun", app: "Mac app" };

export const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

// A repository that publishes several packages shows each by its package name too.
export const projectTitle = (s: Pick<ProjectStatus, "repo" | "name" | "shares">) => (s.shares?.length ? `${s.repo} · ${s.name}` : s.repo);

export const sentence = (parts: string[]) => {
  const text = parts.join("; ");
  return `${capFirst(text)}.`;
};

export function reachLine(s: ProjectStatus): string {
  const a = s.app;
  if (a.how === "key") return a.reaches ? `The App reaches ${s.repo}; tapster checked with the App's key.` : `The App does not reach ${s.repo} yet; tapster checked with the App's key.`;
  if (a.how === "run") return a.reaches ? `The hub's check on ${when(a.at ?? "")} reached ${s.repo}.` : `The hub's check on ${when(a.at ?? "")} could not reach ${s.repo}: ${a.reason}.`;
  if (a.how === "release") return `The hub has published a release of ${s.name}, so its App reached ${s.repo} then.`;
  return sentence([a.reason ?? "the hub has not checked it yet"]);
}

export function AppStep({ s }: { s: ProjectStatus }) {
  const [armed, setArmed] = useState(false);
  const [asked, setAsked] = useState<number | null>(null);
  const [live, setLive] = useState<{ running: boolean; run: string | null } | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const ask = async () => {
    setProblem(null);
    setArmed(false);
    try {
      if (s.app.how === "key") {
        await statusOf(s.repo, s.name);
        return;
      }
      const r = await post<{ started: boolean; run: string | null; at: string }>("/api/projects/check", { hub: hubName.value });
      setLive({ running: true, run: r.run });
      setAsked(Date.parse(r.at));
    } catch (e) {
      setProblem(problemOf(e));
    }
  };
  useEffect(() => {
    if (!armed) return;
    const back = () => {
      if (document.hidden) return;
      setArmed(false);
      void ask();
    };
    document.addEventListener("visibilitychange", back);
    addEventListener("focus", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      removeEventListener("focus", back);
    };
  }, [armed]);
  const watching = asked === null && s.app.running;
  useEffect(() => {
    if (asked === null && !watching) return;
    const from = asked ?? 0;
    let timer = 0;
    let wait = 6000;
    let again = false;
    const until = Date.now() + 20 * 60_000;
    const tick = async () => {
      if (!document.hidden) {
        try {
          const v = await get<ReachView>(`/api/projects/reach?${target(s)}`);
          setLive({ running: v.running, run: v.run });
          if (!v.running && (asked === null || (v.since && Date.parse(v.since) >= from - 15_000))) {
            const next = await statusOf(s.repo, s.name);
            setLive(null);
            if (asked !== null || !next?.app.running) {
              setAsked(null);
              return;
            }
          }
          if (!v.running && !again && asked !== null) {
            again = true;
            await post("/api/projects/check", { hub: hubName.value });
          }
          wait = 6000;
        } catch {
          wait = Math.min(wait * 2, 30000);
        }
      }
      if (Date.now() < until) timer = window.setTimeout(tick, wait);
      else {
        setAsked(null);
        setLive(null);
      }
    };
    timer = window.setTimeout(tick, 3000);
    return () => clearTimeout(timer);
  }, [asked, watching, s.repo]);
  const running = asked !== null || s.app.running;
  const run = live?.run ?? (s.app.running ? s.app.run : null);
  return (
    <>
      <span class="muted">{reachLine(s)}</span>
      {s.app.reaches === false && <span class="muted">The hub cannot publish {s.repo} until its App reaches it.</span>}
      {running && (
        <p class="row muted small" role="status">
          <Spinner label="Checking" /> The hub checks its App now. This updates by itself when its run ends.
          {run && (
            <a href={run} target="_blank" rel="noopener noreferrer">
              Open the run
            </a>
          )}
        </p>
      )}
      {armed && !running && (
        <p class="muted small" role="status">
          Once you have clicked Install on GitHub, come back to this page: tapster then asks the hub to check.
        </p>
      )}
      <Problem problem={problem} />
      {s.app.reaches !== true && s.app.installUrl && (
        <span class="muted small">
          GitHub preselects {s.repo}. Keep "Only select repositories". With "All repositories" the App would also reach {hubName.value}, which holds your keys. The hub then refuses to run.
        </span>
      )}
      {s.app.reaches !== true && (
        <div class="row">
          {s.app.installUrl ? (
            <Out href={s.app.installUrl} class={s.app.reaches === false ? "btn primary small" : "btn secondary small"} onClick={() => setArmed(true)}>
              Install the App on {s.name}
            </Out>
          ) : (
            <span class="muted small">Create the hub's GitHub App in Settings first.</span>
          )}
          <Busy busy={false} type="button" class="btn secondary small" onClick={() => void ask()} disabled={running}>
            <Icon name="refresh" />
            Check again
          </Busy>
        </div>
      )}
    </>
  );
}

export function EntryStep({ s }: { s: ProjectStatus }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const p = s.entry.proposal;
  const merge = async () => {
    if (!p) return;
    if (!(await confirm(`Merge the hub entry of ${s.name}?`, <p>tapster merges the change to the entry of {s.name} into the hub's main. The hub publishes from main on its next run.</p>, "Merge"))) return;
    setBusy(true);
    setProblem(null);
    try {
      await post("/api/projects/merge", { hub: hubName.value, name: s.name, repo: s.repo, entry: p.entry, sha: p.head });
      say("ok", `Merged the hub entry of ${s.name}.`);
      await statusOf(s.repo, s.name);
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <span class="muted">Waiting in a pull request on {hubName.value}. Merge it to let the hub publish {s.name}.</span>
      {p ? (
        <>
          <pre class="block" tabIndex={0} aria-label={`The entry for ${s.name}`}>
            {p.entry}
          </pre>
          <span class="muted small">
            The pull request ends at commit <code>{p.head.slice(0, 7)}</code> and only adds this entry to tapster.yml. tapster checks that again and merges it with your GitHub sign-in.
          </span>
        </>
      ) : (
        s.entry.blocked && <span class="muted small">tapster cannot merge it from here: {s.entry.blocked}</span>
      )}
      <Problem problem={problem} />
      <div class="row">
        {p && (
          <Busy busy={busy} holds={ofProject(s, (p) => p.entry)} class="btn primary small" onClick={merge}>
            {!busy && <Icon name="pr" />}
            Merge the hub entry
          </Busy>
        )}
        <Out href={s.entry.pr!} class={p ? "btn secondary small" : "btn primary small"}>
          {p ? "Review on GitHub" : "Review and merge on GitHub"}
        </Out>
      </div>
    </>
  );
}

export function Follow({ s, tag }: { s: ProjectStatus; tag: string }) {
  const [view, setView] = useState<FollowView | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [pending, setPending] = useState(false);
  const [retry, setRetry] = useState(0);
  const retried = useRef<{ run?: number; at: number } | null>(null);
  const [checking, setChecking] = useState(true);
  const hubAtStart = hubName.value;
  const draftId = s.release.draft?.tag === tag ? s.release.draft.id : undefined;
  useEffect(() => {
    let timer = 0;
    const abort = new AbortController();
    let cancelled = false;
    let count = 0;
    const tick = async () => {
      if (cancelled || hubName.value !== hubAtStart) return;
      if (!document.hidden) {
        try {
          const v = await get<FollowView>(`/api/projects/follow?${target(s)}&tag=${encodeURIComponent(tag)}${draftId ? `&draftId=${draftId}` : ""}`, abort.signal);
          if (cancelled) return;
          setView(v);
          setProblem(null);
          const failed = v.run?.status === "completed" && v.run.conclusion !== "success" && !v.published;
          const sent = retried.current;
          const waiting = sent && (!v.failure || v.failure.run === sent.run) && (v.hubRun || Date.now() - sent.at < 60_000);
          if (v.published || v.unverified || (!waiting && (v.failure || v.draft?.note || failed)) || ++count >= 60) {
            retried.current = null;
            setChecking(false);
            await statusOf(s.repo, s.name);
            return;
          }
        } catch (e) {
          if (!cancelled) { setProblem(problemOf(e)); setChecking(false); }
          return;
        }
      }
      if (!cancelled) timer = window.setTimeout(tick, 5000);
    };
    setChecking(true);
    void tick();
    return () => { cancelled = true; abort.abort(); clearTimeout(timer); };
  }, [tag, draftId, s.repo, s.name, hubAtStart, retry]);
  const publish = async () => {
    if (!view?.draftId || !(await confirm(`Recheck ${tag}?`, <p>Run the hub for {s.name} and any packages sharing this draft. No new tag is created.</p>, "Recheck draft"))) return;
    setPending(true);
    try {
      const result = await post<{ started: boolean }>("/api/projects/retry", { hub: hubAtStart, repo: s.repo, name: s.name, tag, draftId: view.draftId });
      say("info", result.started ? "Requested a hub check." : "A hub check is already pending. Check its result before retrying.");
      retried.current = { run: view.failure?.run, at: Date.now() };
      setRetry((n) => n + 1);
    } catch (e) { setProblem(problemOf(e)); }
    finally { setPending(false); }
  };
  const run = view?.run ?? null;
  const ran = run?.status === "completed";
  const runOk = ran && run.conclusion === "success";
  const draftOpen = Boolean(view?.draft || view?.published);
  const hubRun = view?.hubRun;
  const failure = view ? view.failure : s.release.failure;
  const hubBusy = !!hubRun;
  const publishing = view?.published ? "Published" : view?.unverified ? "GitHub could not verify this draft’s result." : retried.current && checking ? "Rechecking this draft…" : failure ? `${failure.step}: ${failure.reason}`
    : view?.draft?.note ? "Review the draft before retrying"
    : hubBusy ? "The hub is busy. This package’s result is still unverified."
    : !checking ? "No confirmed result for this tag" : "Waiting for the hub to publish this tag";
  const states = followSteps({
    run: !run ? "none" : !ran ? "running" : runOk ? "ok" : "failed",
    draft: view?.draft?.note ? "note" : view?.draft ? "open" : "none",
    published: Boolean(view?.published),
    hubBusy,
  });
  const item = (state: ProjectStep["state"], text: ComponentChildren, link?: { href: string; label: string }) => (
    <li>
      <Mark state={state} />
      <span class="row" style="gap: 0.5rem">
        <span>{text}</span>
        {link && (
          <a href={link.href} target="_blank" rel="noopener noreferrer" class="small">
            {link.label}
          </a>
        )}
      </span>
    </li>
  );
  return (
    <div class="stack tight">
      <p>
        <strong>Tagged {tag}</strong> <span class="muted">on {s.defaultBranch}.</span>
      </p>
      <ol class="checks tracking" aria-live="polite">
        {item(states[0]!, !run ? "Waiting for a workflow run" : !ran ? "Workflow in progress" : runOk ? "The release workflow finished" : `The release workflow ended: ${run.conclusion ?? "unknown"}`, run ? { href: run.url, label: "Open the run" } : undefined)}
        {item(states[1]!, view?.draft?.note ? view.draft.note : draftOpen ? "The workflow opened the draft" : "Waiting for a draft", view?.draft ? { href: view.draft.url, label: "Open the draft" } : undefined)}
        {item(failure ? "attention" : states[2]!, publishing, failure ? { href: failure.url, label: "Open failed job" } : view?.published ? { href: view.published.url, label: "Open the release" } : hubBusy && hubRun ? { href: hubRun.url, label: "Open the hub's run" } : view ? { href: view.hub, label: "Hub runs" } : undefined)}
      </ol>
      <Problem problem={problem} />
      <div class="row">
        {!checking && !view?.published && <button class="btn secondary small" onClick={() => setRetry((n) => n + 1)}>Check again</button>}
        {view?.multiple && <Note tone="warn">The hub checks all drafts for this repository. Resolve the other drafts on GitHub before retrying.</Note>}
        {view?.draft && !view.multiple && !view.unverified && !s.paused && !s.release.draft?.waiting?.length && <Busy class="btn secondary small" busy={pending} disabled={hubBusy || !!retried.current && checking} onClick={publish}>Recheck existing draft</Busy>}
      </div>
    </div>
  );
}
