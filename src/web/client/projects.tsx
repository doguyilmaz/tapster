import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import type { OwnProject, Problem as ProblemView, ProjectStatus } from "../contract";
import { addingProject, go, hub, hubName, lastChecked, loadOwned, loadStatuses, owned, problemOf, selectedPackage, statusError, statuses } from "./state";
import { type SheetTarget, ProjectSheet } from "./sheet";
import { KIND } from "./status";
import { Directory } from "./directory";
import { Badge, Icon, Problem, Spinner } from "./ui";

function Row({ p, onOpen }: { p: OwnProject; onOpen: (p: OwnProject) => void }) {
  return (
    <div class="item">
      <button type="button" class="link" onClick={() => onOpen(p)} disabled={!p.kind}>
        <span class="name">{p.adds ? `${p.repo} · ${p.adds}` : p.repo}</span>
      </button>
      <span class="row">
        {p.adds ? <Badge title={`The hub lists ${p.repo} already; this adds ${p.adds} beside it`}>New package</Badge> : p.kind ? <Badge>{KIND[p.kind]}</Badge> : <span class="muted small">{p.why}</span>}
        {p.kind && (
          <button type="button" class="btn secondary small" onClick={() => onOpen(p)} aria-label={`Add ${p.repo}`}>
            Add
            <Icon name="arrow" />
          </button>
        )}
      </span>
    </div>
  );
}

export const targetOf = (s: ProjectStatus, settings = false): SheetTarget => ({ repo: s.repo, name: s.name, listed: true, settings });

export function Projects() {
  const h = hub.value;
  const name = hubName.value;
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const adding = addingProject.value;
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<SheetTarget | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const run = async (force: boolean, own: boolean) => {
    if (!name) return;
    setRefreshing(true);
    setProblem(null);
    try {
      const [list] = await Promise.allSettled([own ? loadOwned() : undefined, loadStatuses(force)]);
      if (list.status === "rejected") setProblem(problemOf(list.reason));
    } finally {
      setRefreshing(false);
    }
  };
  useLayoutEffect(() => {
    if (!name) return;
    const recent = lastChecked.value && Date.now() - lastChecked.value < 15_000 && !statusError.value;
    if (!recent) void run(false, false);
  }, [name]);
  // A tab left open falls behind GitHub, so coming back to it reads the list again.
  useEffect(() => {
    const back = () => {
      if (!document.hidden && lastChecked.value && Date.now() - lastChecked.value > 60_000) void loadStatuses(false, true);
    };
    document.addEventListener("visibilitychange", back);
    addEventListener("focus", back);
    return () => { document.removeEventListener("visibilitychange", back); removeEventListener("focus", back); };
  }, [name]);
  // Read ahead of a click on Add project, then again only when that list is older than a minute.
  useEffect(() => {
    const list = owned.value;
    if (!name || (list?.hub === name && (!adding || Date.now() - list.at < 60_000))) return;
    setProblem(null);
    void loadOwned().catch((e) => setProblem(problemOf(e)));
  }, [name, adding]);
  useEffect(() => {
    if (statusError.value) setOpen(null);
  }, [statusError.value]);
  if (!h && adding) return <p class="row" role="status"><Spinner /> Reading the hub from GitHub</p>;
  const view = owned.value?.hub === name ? owned.value.view : null;
  const listed = statuses.value?.hub === name ? statuses.value.list : null;
  const showAdd = adding || listed?.length === 0;
  const showDirectory = !showAdd && (listed !== null || !statusError.value);
  const projects = view?.projects ?? [];
  const known = new Set((listed ?? []).map((s) => s.repo.toLowerCase()));
  // A repository with an app the hub does not list yet stays offered, though it is in the hub.
  const inHub = (p: OwnProject) => !p.adds && (known.has(p.repo.toLowerCase()) || p.inHub || p.proposed !== null);
  const ready = projects.filter((p) => p.kind && !inHub(p));
  const other = projects.filter((p) => !p.kind && !inHub(p));
  const openOwn = (p: OwnProject) => setOpen({ repo: p.repo, ...(p.adds ? { name: p.adds } : {}), listed: inHub(p) });
  return (
    <div class={showAdd ? "stack workspace add" : showDirectory ? "project-page" : "stack workspace"}>
      {!showDirectory && <div class="spread">
        <div class="stack tight">
          <h1 class="title">{showAdd ? listed?.length === 0 ? "Add your first project" : "Add project" : "Projects"}</h1>
          <p class="muted" role="status">{showAdd ? "Choose one of your repositories to connect to this hub." : statusError.value ? "Could not refresh projects" : "Checking GitHub…"}</p>
        </div>
        <div class="row actions">
          <button type="button" class="btn secondary" onClick={() => void run(true, showAdd)} disabled={refreshing}>
            <Icon name="refresh" spin={refreshing} />Refresh
          </button>
          {!!listed?.length && <button type="button" class="btn secondary" onClick={() => go("/projects", true)}>
            <Icon name="x" />Close
          </button>}
        </div>
      </div>}
      <Problem problem={(showAdd ? problem : null) ?? statusError.value} />
      {!view && showAdd && !problem && (
        <p class="row muted" role="status">
          <Spinner /> Reading your repositories from GitHub
        </p>
      )}
      {listed && statusError.value && <p role="status">Showing the last available projects. Refresh before making changes.</p>}
      {showAdd && !listed && !statusError.value && <p class="row muted" role="status"><Spinner /> Checking hub entries</p>}
      {showDirectory && <Directory
        list={listed}
        packages={h?.packages ?? []}
        onOpen={(s, focus) => setOpen({ ...targetOf(s, focus === "settings"), focus: focus === "settings" ? undefined : focus })}
        refreshing={refreshing}
        refresh={() => void run(true, false)}
      />}
      {showAdd && view && !statusError.value && listed && (
        <>
            {view.unread > 0 && <p role="status">GitHub did not show {view.unread} {view.unread === 1 ? "repository" : "repositories"}. Refresh to try again.</p>}
            <section class="stack tight" aria-labelledby="ready">
              <h2 id="ready" class="section-title">
                Ready to add ({ready.length})
              </h2>
              {ready.length ? (
                <div class="card list">
                  {ready.map((p) => (
                    <Row key={p.repo} p={p} onOpen={openOwn} />
                  ))}
                </div>
              ) : view.unread === 0 && (
                <p class="muted">
                  {projects.length ? "Every repository tapster can publish is in the hub already." : "You have no repositories of your own on GitHub yet."}
                </p>
              )}
            </section>
            {other.length > 0 && (
              <section class="stack tight">
                <button type="button" class="btn quiet" onClick={() => setAll(!all)} aria-expanded={all} style="justify-self: start; max-width: 100%; white-space: normal; text-align: left">
                  <Icon name={all ? "down" : "right"} />
                  {other.length} other {other.length === 1 ? "repository" : "repositories"} tapster cannot publish yet
                </button>
                {all && (
                  <div class="card list">
                    {other.map((p) => (
                      <Row key={p.repo} p={p} onOpen={openOwn} />
                    ))}
                  </div>
                )}
              </section>
            )}
          <p class="faint small">
            Forks and archived repositories are not listed.{view.truncated ? " Only the 1,000 repositories you pushed to last are." : ""}
          </p>
        </>
      )}
      {open && h && !statusError.value && (
        <ProjectSheet
          key={`${h.name}:${open.repo}:${open.name}`}
          target={open}
          hubName={h.name}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}
