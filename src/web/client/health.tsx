import { useEffect, useRef, useState } from "preact/hooks";
import type { HealthView, Problem as ProblemView } from "../contract";
import { get, post } from "./api";
import { go, hub, loadHub, problemOf, say } from "./state";
import { Badge, Busy, Icon, Note, Out, Problem, Spinner } from "./ui";
import { checkDestination, checkTitle } from "../diagnostics";
import { capFirst } from "../steps";

const when = (iso: string) => {
  const d = new Date(iso);
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h ago`;
  return d.toLocaleDateString();
};

const PROTECTION = new Set(["the tapster environment exists", "only main may open the tapster environment", "main cannot be deleted or force-pushed, by anyone", "the hub runs only GitHub's and tapster's actions, pinned by commit", "the default workflow token is read-only"]);
const WORKFLOW = new Set(["the hub workflow exists", "the hub workflow is tapster's template", "the hub workflow runs only on schedule and manual dispatch", "tapster.yml is valid"]);

function FixButton({ name, fix, hub: hubName, onFixed }: { name: string; fix: string; hub: string; onFixed: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  if (PROTECTION.has(name)) {
    return (
      <span class="stack tight">
        <span class="row">
          <Busy
            busy={busy}
            holds={(v) => v.protect}
            class="btn secondary small"
            onClick={async () => {
              setBusy(true);
              setProblem(null);
              try {
                await post("/api/hub/protect", { hub: hubName });
                await loadHub();
                onFixed();
              } catch (e) {
                setProblem(problemOf(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <Icon name="shield" />
            Restore the protection
          </Busy>
        </span>
        <Problem problem={problem} />
      </span>
    );
  }
  const to = WORKFLOW.has(name) && !(name === "tapster.yml is valid" && fix !== "Run tapster init.")
    ? "/setup?step=files" : checkDestination({ name, fix, ok: false }, hub.value?.packages ?? []);
  if (!to) return null;
  return (
    <button type="button" class="text-link" onClick={() => go(to)}>
      {to.startsWith("/projects") ? "Review project" : "Fix it in Setup"} <Icon name="arrow" />
    </button>
  );
}

const RESULT: Record<string, { tone?: "ok" | "warn" | "error"; text: string }> = {
  success: { tone: "ok", text: "Done" },
  failure: { tone: "error", text: "Failed" },
  cancelled: { text: "Cancelled" },
  skipped: { text: "Skipped" },
};

export function Health() {
  const h = hub.value;
  const [view, setView] = useState<HealthView | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const timer = useRef<number>();
  const load = async () => {
    if (!h) return;
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setLoading(true);
    setProblem(null);
    try {
      const result = await get<HealthView>(`/api/hub/health?hub=${encodeURIComponent(h.name)}`, request.signal);
      if (!request.signal.aborted) setView(result);
    } catch (e) {
      if (!request.signal.aborted) setProblem(problemOf(e));
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    return () => {
      pending.current?.abort();
      clearTimeout(timer.current);
    };
  }, [h?.name]);
  if (!h) return null;
  const bad = view?.checks.filter((c) => !c.ok) ?? [];
  const good = view?.checks.filter((c) => c.ok) ?? [];
  const check = (c: HealthView["checks"][number], index: number) => (
    <div class="item check-row" key={`${c.name}:${index}`}>
      <span class={c.ok ? "ok" : "bad"}>
        <Icon name={c.ok ? "check" : "alert"} label={c.ok ? "ok" : "needs a fix"} />
      </span>
      <div class="diagnosis">
        <strong>{checkTitle(c)}</strong>
        {!c.ok && <>
          <div class="remedies">
            <FixButton name={c.name} fix={c.fix} hub={h.name} onFixed={() => void load()} />
            <details class="remedy" open={!checkDestination(c, h.packages) && !PROTECTION.has(c.name) && !WORKFLOW.has(c.name)}>
              <summary>Details</summary>
              {c.name.endsWith(" holds no release secrets") && <p>Keep the old secrets until the hub publishes a release for this repository.</p>}
              <p>{c.fix}</p>
            </details>
          </div>
        </>}
        {c.note && <span class="faint small">{capFirst(c.note)}.</span>}
      </div>
    </div>
  );
  const runNow = async () => {
    setStarting(true);
    try {
      const r = await post<{ started: boolean }>("/api/hub/run", { hub: h.name });
      say("ok", r.started ? "The hub run started. It shows up below in a few seconds." : "A hub run is already queued or running. It shows up below.");
      clearTimeout(timer.current);
      if (!pending.current?.signal.aborted) timer.current = window.setTimeout(() => void load(), 4000);
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setStarting(false);
    }
  };
  return (
    <div class="stack workspace health">
      <div class="spread">
        <div class="stack tight">
          <h1 class="title">Hub health</h1>
          <p class="muted small" role="status">
            {loading ? "Checking the hub on GitHub…" : problem ? "Could not finish the checks" : view && `${good.length} of ${view.checks.length} checks passed on main`}
          </p>
        </div>
        <div class="row actions">
          <button type="button" class="btn secondary" onClick={() => void load()} disabled={loading}>
            <Icon name="refresh" spin={loading} />
            Check again
          </button>
        </div>
      </div>
      <Problem problem={problem} />
      {h.issue && (
        <Note tone="warn" title={`The hub opened issue #${h.issue.number}: tapster: the hub needs attention`}>
          <span>Updated {when(h.issue.updated)}. It closes itself once everything is fine.</span>
          <details>
            <summary class="small">Show what it says</summary>
            <pre class="block" style="white-space: pre-wrap; margin-top: 0.5rem">{h.issue.body.replace(/<!--[\s\S]*?-->/g, "").trim()}</pre>
          </details>
          <Out href={h.issue.url} class="btn secondary small">Open the issue</Out>
        </Note>
      )}
      {loading && !view && (
        <p class="row muted" role="status">
          <Spinner /> Running the checks
        </p>
      )}
      {view && <div class="health-grid">
        <section class="stack" aria-labelledby="checks">
          <div class="check-strip" aria-hidden="true">
            {view.checks.map((item, i) => <span key={i} class={item.ok ? "passed" : "failed"} />)}
          </div>
          <h2 class="section-title" id="checks">{bad.length ? `Needs attention (${bad.length})` : "Checks on main"}</h2>
          {!!bad.length && <div class="card list">{bad.map(check)}</div>}
          {!!good.length && <details class="card" open={!bad.length}>
            <summary>Passed checks ({good.length})</summary>
            <div class="list">{good.map(check)}</div>
          </details>}
          {view.note && <p class="muted small">{capFirst(view.note.replace(/^note: /, ""))}.</p>}
        </section>
        <section class="stack run-history">
          <div class="spread">
            <h2 class="section-title">Recent hub runs</h2>
            {h.files.workflow !== "missing" && <Busy busy={starting} class="btn secondary small" onClick={runNow}>
              <Icon name="play" />Run the hub now
            </Busy>}
          </div>
          {h.files.workflow !== "missing" && !!h.files.every && <p class="muted small">Scheduled every {h.files.every} minutes{h.extras.doorbell.on && " and when a project opens a draft"}.</p>}
          {view.runs.length ? (
            <div class="card list">
              {view.runs.map((r) => {
                const result = r.status === "completed" ? (RESULT[r.conclusion ?? ""] ?? { text: r.conclusion ?? "Done" }) : { tone: "warn" as const, text: r.status === "queued" ? "Queued" : "Running" };
                return (
                  <div class="item" key={r.id}>
                    <span class="stack tight" style="gap: 0.1rem">
                      <span>{r.event === "schedule" ? "On schedule" : r.event === "workflow_dispatch" ? "Manual or doorbell" : r.event.replaceAll("_", " ")}</span>
                      <span class="faint small">{when(r.created)}</span>
                    </span>
                    <span class="row">
                      <Badge tone={result.tone}>{result.text}</Badge>
                      <Out href={r.url} class="btn quiet small">
                        Log
                      </Out>
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <p class="muted small">{h.files.workflow === "missing" ? "No runs yet. Write the hub workflow to main in Setup." : "No runs returned. Check the workflow on GitHub or start a run here."}</p>
          )}
        </section>
      </div>}
    </div>
  );
}
