import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AutoRunView, FollowView, Problem as ProblemView, ProjectStatus, ReachView } from "../contract";
import { BUMPS, type ProjectStep, type ProjectStepId, awaitingDraft, bumps, canRelease, followSteps, pendingAuto, projectSteps, projectUpdates, releaseMode, releasableParent, tagCommand, tagProblem } from "../status";
import { get, post } from "./api";
import { confirm } from "./confirm";
import { hub, hubName, problemOf, say, statusOf } from "./state";
import { Badge, Busy, Cmd, Icon, Note, Out, Problem, Spinner, ofProject } from "./ui";
import { capFirst } from "../steps";
import { Manage } from "./manage";
import { Configuration } from "./config";

export const KIND: Record<string, string> = { go: "Go with GoReleaser", bun: "Bun", app: "Mac app" };

const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

const q = (s: ProjectStatus) => `hub=${encodeURIComponent(hubName.value ?? "")}&repo=${encodeURIComponent(s.repo)}&name=${encodeURIComponent(s.name)}`;

// A repository that publishes several packages shows each by its package name too.
export const projectTitle = (s: Pick<ProjectStatus, "repo" | "name" | "shares">) => (s.shares?.length ? `${s.repo} · ${s.name}` : s.repo);

export function ReleaseModeBadge({ s }: { s: ProjectStatus }) {
  const mode = releaseMode(s);
  return mode ? <Badge title={mode.detail}>{mode.label}</Badge> : null;
}

function UpdateBadges({ s }: { s: ProjectStatus }) {
  return <>{projectUpdates(s).map((update) => <Badge key={update.id} tone={update.tone} title={update.detail}>{update.label}</Badge>)}</>;
}

const MARK: Record<ProjectStep["state"], { icon: "check" | "alert" | "circle" | "loader"; cls: string; label: string }> = {
  done: { icon: "check", cls: "ok", label: "Done" },
  open: { icon: "circle", cls: "no", label: "To do" },
  wait: { icon: "loader", cls: "no", label: "Waiting" },
  attention: { icon: "alert", cls: "bad", label: "Needs you" },
};

export function Mark({ state }: { state: ProjectStep["state"] }) {
  const m = MARK[state];
  return <span class={m.cls}>{state === "wait" ? <Spinner label={m.label} /> : <Icon name={m.icon} label={m.label} />}</span>;
}

const sentence = (parts: string[]) => {
  const text = parts.join("; ");
  return `${capFirst(text)}.`;
};

function Step({ id, state, title, children }: { id: ProjectStepId; state: ProjectStep["state"]; title: string; children: ComponentChildren }) {
  return (
    <li data-step={id}>
      <Mark state={state} />
      <span class="stack tight" style="gap: 0.3rem; flex: 1; min-width: 0">
        <strong>{title}</strong>
        {children}
      </span>
    </li>
  );
}

export function reachLine(s: ProjectStatus): string {
  const a = s.app;
  if (a.how === "key") return a.reaches ? `The App reaches ${s.repo}; tapster checked with the App's key.` : `The App does not reach ${s.repo} yet; tapster checked with the App's key.`;
  if (a.how === "run") return a.reaches ? `The hub's check on ${when(a.at ?? "")} reached ${s.repo}.` : `The hub's check on ${when(a.at ?? "")} could not reach ${s.repo}: ${a.reason}.`;
  if (a.how === "release") return `The hub has published a release of ${s.name}, so its App reached ${s.repo} then.`;
  return sentence([a.reason ?? "the hub has not checked it yet"]);
}

function AppStep({ s, onStatus }: { s: ProjectStatus; onStatus: (s: ProjectStatus) => void }) {
  const [armed, setArmed] = useState(false);
  const [asked, setAsked] = useState<number | null>(null);
  const [live, setLive] = useState<{ running: boolean; run: string | null } | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const ask = async () => {
    setProblem(null);
    setArmed(false);
    try {
      if (s.app.how === "key") {
        const next = await statusOf(s.repo, s.name);
        if (next) onStatus(next);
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
          const v = await get<ReachView>(`/api/projects/reach?${q(s)}`);
          setLive({ running: v.running, run: v.run });
          if (!v.running && (asked === null || (v.since && Date.parse(v.since) >= from - 15_000))) {
            const next = await statusOf(s.repo, s.name);
            if (next) onStatus(next);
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
            <span class="muted small">Create the hub's GitHub App in Setup first.</span>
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

function EntryStep({ s, onStatus }: { s: ProjectStatus; onStatus: (s: ProjectStatus) => void }) {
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
      const next = await statusOf(s.repo, s.name);
      if (next) onStatus(next);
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

function Follow({ s, tag, onStatus }: { s: ProjectStatus; tag: string; onStatus: (s: ProjectStatus) => void }) {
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
          const v = await get<FollowView>(`/api/projects/follow?${q(s)}&tag=${encodeURIComponent(tag)}${draftId ? `&draftId=${draftId}` : ""}`, abort.signal);
          if (cancelled) return;
          setView(v);
          setProblem(null);
          const failed = v.run?.status === "completed" && v.run.conclusion !== "success" && !v.published;
          const sent = retried.current;
          const waiting = sent && (!v.failure || v.failure.run === sent.run) && (v.hubRun || Date.now() - sent.at < 60_000);
          if (v.published || v.unverified || (!waiting && (v.failure || v.draft?.note || failed)) || ++count >= 60) {
            retried.current = null;
            setChecking(false);
            const next = await statusOf(s.repo, s.name);
            if (!cancelled && next) onStatus(next);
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

// A refusal means the page is behind GitHub, so the next click must see what GitHub has now.
const reread = (s: ProjectStatus, onStatus: (s: ProjectStatus) => void) => void statusOf(s.repo, s.name).then((fresh) => fresh && onStatus(fresh), () => undefined);

const BUMP_LABEL = { patch: "Patch", minor: "Minor", major: "Major" };

function Bumps({ kinds, highest, picked, onPick }: { kinds: readonly (typeof BUMPS)[number][]; highest: string | null; picked: string; onPick: (tag: string) => void }) {
  const next = bumps(highest);
  return (
    <div class="bumps" role="group" aria-label="Pick the next version">
      {kinds.map((kind) => (
        <button type="button" class="choice" key={kind} aria-pressed={picked === next[kind]} onClick={() => onPick(next[kind])}>
          {BUMP_LABEL[kind]} <span class="mono">{next[kind]}</span>
        </button>
      ))}
    </div>
  );
}

function AutoRelease({ s, pending, onStatus }: { s: ProjectStatus; pending: NonNullable<ReturnType<typeof pendingAuto>>; onStatus: (s: ProjectStatus) => void }) {
  const [picked, setPicked] = useState(pending.tag);
  useEffect(() => setPicked(pending.tag), [pending.tag]);
  // The workflow never goes below the bump it finds, so the page offers only that one and higher.
  const kinds = BUMPS.slice(BUMPS.indexOf(pending.kind));
  const versions = bumps(s.release.highest);
  const tag = kinds.some((kind) => versions[kind] === picked) ? picked : pending.tag;
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<AutoRunView | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const hubAtStart = hubName.value;
  const head = s.release.head!;
  const live = run !== null && run.status !== "completed";
  useEffect(() => {
    if (!run || !live) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const next = await get<AutoRunView>(`/api/projects/auto-run?${q(s)}&run=${run.id}`);
        const fresh = next.status === "completed" ? await statusOf(s.repo, s.name) : null;
        if (cancelled || hubName.value !== hubAtStart) return;
        setRun(next);
        if (fresh) onStatus(fresh);
      } catch (e) {
        if (cancelled) return;
        setProblem(problemOf(e));
        setRun(null);
      }
    }, 5000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [run]);
  const start = async () => {
    if (!(await confirm(`Release ${tag} of ${s.repo}?`, <p>tapster starts the project's tapster auto workflow on {s.defaultBranch}, which ends at {head.sha.slice(0, 7)}. The workflow checks the version again and tags it, then the hub signs and publishes it.{pending.approve ? " This approves the breaking change." : ""}</p>, `Release ${tag}`))) return;
    setBusy(true);
    setProblem(null);
    try {
      const bump = tag === pending.tag && !pending.approve ? undefined : kinds.find((kind) => versions[kind] === tag);
      setRun(await post<AutoRunView>("/api/projects/auto-release", { hub: hubName.value, repo: s.repo, sha: head.sha, bump }));
    } catch (e) {
      setProblem(problemOf(e));
      reread(s, onStatus);
    } finally {
      setBusy(false);
    }
  };
  const state = !run ? "" : run.status === "waiting" ? "tapster auto waits for an approval on GitHub." : live ? `tapster auto is checking ${s.defaultBranch}.` : run.conclusion === "success" ? "tapster auto finished without a new tag." : "tapster auto did not finish.";
  return (
    <div class="release stack tight">
      <p>
        <strong>{pending.approve ? `${pending.tag} needs your approval.` : `${pending.tag} is waiting.`}</strong>{" "}
        <span class="muted">{pending.approve ? "A commit marks a breaking change." : <>{s.release.auto === "daily" ? "The next daily check at 03:23 UTC releases it." : "The next push that matches the path filters releases it."} You can also release it now.</>}</span>
      </p>
      {!live && kinds.length > 1 && <Bumps kinds={kinds} highest={s.release.highest} picked={tag} onPick={setPicked} />}
      {s.entry.state !== "merged" && <Note tone="info">The hub publishes it once you merge the hub entry.</Note>}
      {s.app.reaches === false && <Note tone="warn">The hub cannot publish this release until its App reaches the project.</Note>}
      <Problem problem={problem} />
      <div class="row" aria-live="polite">
        {!live && (
          <Busy busy={busy} holds={ofProject(s, (p) => p.release)} class="btn primary" onClick={start}>
            <Icon name="play" />
            Release {tag} now
          </Busy>
        )}
        {run && (
          <>
            {live && <Spinner label="Running" />}
            <span>{state}</span>
            <Out href={run.url}>Open the run</Out>
          </>
        )}
      </div>
    </div>
  );
}

function ReleaseBox({ s, onStatus, tracking }: { tracking: boolean; s: ProjectStatus; onStatus: (s: ProjectStatus) => void }) {
  const decision = s.release.suggest ? null : s.release.decision;
  const preferred = s.release.suggest ? bumps(s.release.highest)[s.release.suggest.kind] : decision ? "" : s.release.next;
  const [version, setVersion] = useState(preferred);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [started, setStarted] = useState<string | null>(null);
  useEffect(() => setVersion(preferred), [preferred]);
  const { draft, atHead, latest } = s.release;
  const inFlight = draft?.tag ?? started ?? (tracking ? awaitingDraft(s.release) : null) ?? (latest?.tag !== atHead ? atHead : null);
  if (s.release.unavailable) return <Note tone="warn">GitHub did not return a complete release list. Refresh before creating a tag.</Note>;
  if (s.paused) return <p class="muted">Publishing is paused for this repository.</p>;
  if (inFlight) return <Follow key={`${inFlight}:${s.release.draft?.id}`} s={s} tag={inFlight} onStatus={onStatus} />;
  const pending = pendingAuto(s);
  if (pending) return <AutoRelease key={s.repo} s={s} pending={pending} onStatus={onStatus} />;
  const gate = canRelease(s);
  const parent = s.release.head?.skip ? releasableParent(s.release.head) : null;
  const before = parent ? tagCommand(s.repo, s.release.next, { sha: parent.sha }) : null;
  if (!gate.ok) {
    return (
      <>
        <p class="muted">{gate.why}</p>
        {before && <Cmd text={before} />}
      </>
    );
  }
  const head = s.release.head!;
  const tag = version.trim();
  const next = bumps(s.release.highest);
  const bad = !tag && decision ? null : tagProblem(tag, s.release.highest);
  const id = `version-${s.name}`;
  const release = async () => {
    if (!(await confirm(`Tag ${tag} on ${s.repo}?`, <p>tapster creates the tag {tag} at {head.sha.slice(0, 7)}. The project's release workflow builds it, then the hub signs and publishes it.</p>, `Tag ${tag}`))) return;
    setBusy(true);
    setProblem(null);
    try {
      await post("/api/projects/release", { hub: hubName.value, repo: s.repo, tag, sha: head.sha });
      setStarted(tag);
      void statusOf(s.repo, s.name).then((fresh) => fresh && onStatus(fresh), () => undefined);
      say("ok", `Tagged ${tag} on ${s.repo}.`);
    } catch (e) {
      setProblem(problemOf(e));
      reread(s, onStatus);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="release stack tight">
      <p class="muted small">tapster tags this commit on GitHub with your sign-in, never the clone on this computer. The tag starts the release workflow.</p>
      <dl class="facts">
        <dt>Commit</dt>
        <dd>
          <a href={head.url} target="_blank" rel="noopener noreferrer" class="mono">
            {head.sha.slice(0, 7)}
          </a>{" "}
          {head.subject}
        </dd>
        <dt>Date</dt>
        <dd>{when(head.date)}</dd>
        <dt>Branch</dt>
        <dd class="mono">{s.defaultBranch}</dd>
      </dl>
      <div class="field">
        <label for={id}>Version</label>
        <Bumps kinds={BUMPS} highest={s.release.highest} picked={tag} onPick={setVersion} />
        <input id={id} class="input mono" value={version} onInput={(e) => setVersion((e.currentTarget as HTMLInputElement).value)} spellcheck={false} autoComplete="off" aria-invalid={bad ? "true" : undefined} aria-describedby={`${id}-hint`} />
        <span class={bad ? "hint bad" : "hint"} id={`${id}-hint`}>
          {!tag && decision ? decision : bad ? `${bad}.` : !s.release.highest ? "GitHub has no version tag for this project yet." : `${tag === next.major ? "The next major" : tag === next.minor ? "The next minor" : tag === next.patch ? "The next patch" : "A version"} after ${s.release.highest}, the highest tag on GitHub.`}
          {!bad && s.release.suggest && tag === preferred && ` ${s.release.estimate ? "Estimated from commit messages because" : "Suggested because"} ${s.release.suggest.reason}.`}
        </span>
      </div>
      {s.entry.state !== "merged" && <Note tone="info">The hub publishes it once you merge the hub entry.</Note>}
      <p class="muted small">
        {reachLine(s)}
        {s.app.reaches === false ? " The hub cannot publish this release until its App reaches the project." : ""}
      </p>
      <Problem problem={problem} />
      <div class="row">
        <Busy busy={busy} holds={ofProject(s, (p) => p.release)} class="btn primary" onClick={release} disabled={!tag || Boolean(bad)}>
          <Icon name="play" />
          Release {tag || "a version"}
        </Busy>
      </div>
      {!bad && (
        <details class="more">
          <summary>Or tag it from a terminal</summary>
          <Cmd text={tagCommand(s.repo, tag, { sha: head.sha }) ?? ""} />
        </details>
      )}
    </div>
  );
}

export function StatusCard({ s, onStatus, fix, onSettings, only }: { only?: ProjectStepId; s: ProjectStatus; onStatus: (s: ProjectStatus) => void; fix: (id: ProjectStepId) => ComponentChildren; onSettings?: () => void }) {
  const [busy, setBusy] = useState(false);
  const steps = projectSteps(s);
  const show = (id: ProjectStepId) => !only || only === id;
  const state = (id: ProjectStepId) => steps.find((x) => x.id === id)?.state ?? "done";
  const r = s.release;
  const refresh = async () => {
    setBusy(true);
    try {
      const next = await statusOf(s.repo, s.name);
      if (next) onStatus(next);
    } catch (e) {
      say("error", problemOf(e).reason);
    } finally {
      setBusy(false);
    }
  };
  const remove = s.secrets.names.map((n) => `gh secret delete ${n} --repo ${s.repo}`);
  return (
    <section class="stack tight" aria-labelledby={`status-${s.name}`}>
      <div class="spread">
        <h3 id={`status-${s.name}`} class="section-title">
          {!only ? `Where ${s.name} stands` : only !== "release" ? "Project check" : r.draft || awaitingDraft(r) ? "Release tracking" : "Release details"}
        </h3>
        <div class="row">
          {onSettings && <button type="button" class="btn secondary small" onClick={onSettings}>Release settings</button>}
          <Busy busy={busy} class="btn quiet small" onClick={refresh}>
            {!busy && <Icon name="refresh" />}
            Refresh
          </Busy>
        </div>
      </div>
      {!only && !s.unreadable && (
        <div class="row" aria-live="polite">
          <ReleaseModeBadge s={s} />
          <UpdateBadges s={s} />
          {s.release.changes && <span class="muted small">{s.release.changes.commits.toLocaleString()} new {s.release.changes.commits === 1 ? "commit" : "commits"} since {s.release.changes.since}.</span>}
        </div>
      )}
      {show("release") && r.failure && <><div data-step="failure"><Note tone="error" title={r.failure.step}>{r.failure.reason} <Out href={r.failure.url}>Failed job</Out></Note></div><Configuration s={s} onStatus={onStatus} /></>}
      {s.unreadable ? (
        <Note tone="error" title={`GitHub did not show ${s.repo}`}>
          <span>{s.unreadable} If the repository was renamed or deleted, change or remove its entry in the hub's tapster.yml.</span>
        </Note>
      ) : (
      <ol class="checks status">
        {show("setup") && <Step id="setup" state={state("setup")} title="Release workflow">
          {s.setup.ok ? (
            <>
              <span class="muted">On {s.defaultBranch}, the release workflow opens drafts, attests the archives and leaves signing to the hub.</span>
              {s.setup.triggers.length > 0 && (
                <Note tone="warn" title="A merge can start a release">
                  <span>
                    The release workflow also starts on {s.setup.triggers.join(" and ")}. Merge such a change only once the hub entry is merged and the hub's App reaches {s.repo}. Otherwise the hub refuses the draft and you release again.
                  </span>
                </Note>
              )}
            </>
          ) : (
            <>
              <span class="muted">{sentence(s.setup.problems)}</span>
              {fix("setup")}
            </>
          )}
        </Step>}
        {show("protect") && <Step id="protect" state={state("protect")} title="Protection">
          {s.protection.off ? (
            <span class="muted">The hub entry sets protection: off, so a stolen App key could tag code the hub would sign.</span>
          ) : s.protection.ok ? (
            <span class="muted">{s.protection.dependabot ? "The hub allows writers on dependabot/** branches." : "Rules cover all branches."} {s.release.autoTag ? "Deploy keys can push tags." : "Tag protection is active."}</span>
          ) : (
            <>
              <span class="muted">Not protected by tapster's rulesets. {sentence(s.protection.problems)}</span>
              {fix("protect")}
            </>
          )}
        </Step>}
        {show("entry") && <Step id="entry" state={state("entry")} title="Hub entry">
          {s.entry.state === "merged" ? (
            <span class="muted">In {hubName.value}'s tapster.yml.</span>
          ) : s.entry.state === "proposed" ? (
            <EntryStep s={s} onStatus={onStatus} />
          ) : (
            <>
              <span class="muted">Not in the hub yet.</span>
              {fix("entry")}
            </>
          )}
        </Step>}
        {show("app") && <Step id="app" state={state("app")} title="The hub's App">
          <AppStep s={s} onStatus={onStatus} />
        </Step>}
        {show("release") && <Step id="release" state={state("release")} title="Releases">
          {s.paused || r.unavailable ? null : r.draft ? (
            r.failure ? <Note tone="error" title={`${r.draft.tag} needs attention`}>Review the failed step and Configuration above.</Note> : r.draft.note ? (
              <Note tone="error" title={`The hub will not publish the draft ${r.draft.tag}`}>
                <span>{r.draft.note}</span>
                {(s.config?.update || s.config?.pending) && <span>Configuration below has an update for the hub entry.</span>}
                <a href={r.draft.url} target="_blank" rel="noopener noreferrer">
                  Open the draft
                </a>
              </Note>
            ) : (
              <span class="muted">
                {r.draft.waiting?.length
                  ? `${r.draft.tag} waits as a draft for the files of ${r.draft.waiting.join(" and ")}: the packages of ${s.repo} share its releases, so the hub publishes the draft once it carries all of them.`
                  : `${r.draft.tag} is still a draft. Check its status below.`}{" "}
                <a href={r.draft.url} target="_blank" rel="noopener noreferrer">
                  Open the draft
                </a>
              </span>
            )
          ) : r.latest ? (
            <span class="muted">
              The latest release is{" "}
              <a href={r.latest.url} target="_blank" rel="noopener noreferrer">
                {r.latest.tag}
              </a>
              {r.latest.byHub ? ", published by the hub." : ". No matching publication was found in the hub."}
            </span>
          ) : (
            <span class="muted">No release yet.</span>
          )}
          {r.failedBuild && !r.atHead && <Note tone="warn" title={`The build of ${r.failedBuild.tag} failed`}>It opened no draft, so the hub had nothing to publish. The next version replaces it. <Out href={r.failedBuild.url}>Open the run</Out></Note>}
          {s.shares?.length ? <span class="muted">{s.repo} also publishes {s.shares.join(" and ")}. They share its releases: one tag releases all of them and every release carries the files of each.</span> : null}
          <ReleaseBox s={s} onStatus={onStatus} tracking={only === "release"} />
        </Step>}
        {show("secrets") && s.secrets.names.length > 0 && s.secrets.published && (
          <Step id="secrets" state="open" title="Old release secrets">
            <span class="muted">The hub has published a release of {s.name}, so these secrets are no longer needed. tapster shows their names only.</span>
            {remove.map((c) => (
              <Cmd key={c} text={c} />
            ))}
          </Step>
        )}
      </ol>
      )}
      {(!only || (only === "release" && r.draft?.note)) && !s.unreadable && !r.failure && <Configuration s={s} onStatus={onStatus} />}
      {!only && s.entry.state === "merged" && <Manage key={s.name} s={s} />}
      {!only && s.secrets.names.length > 0 && !s.secrets.published && (
        <Note tone="info" title="Old release secrets">
          <span>
            {s.repo} still holds {s.secrets.names.join(", ")}. Delete them once the hub has published a release of {s.name}; this card then shows the commands.
          </span>
        </Note>
      )}
    </section>
  );
}
