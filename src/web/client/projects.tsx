import { post } from "./api";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { LocalProject, Problem as ProblemView, ProjectStatus } from "../contract";
import { addingProject, clones, go, hub, hubName, lastChecked, loadClones, loadStatuses, problemOf, saveRoots, savedRoots, session, statusError, statuses, tilde } from "./state";
import { type SheetTarget, ProjectSheet } from "./sheet";
import { KIND, StatusRows } from "./status";
import { projectNext, projectUpdates } from "../status";
import { Badge, Busy, Icon, Problem, Spinner } from "./ui";

function Row({ p, onOpen }: { p: LocalProject; onOpen: (p: LocalProject) => void }) {
  return (
    <div class="item">
      <button type="button" class="link" onClick={() => onOpen(p)} disabled={!p.kind}>
        <span class="name">{p.adds ? `${p.repo} · ${p.adds}` : p.repo}</span>
        <span class="path">
          {tilde(p.path)}
          {p.others.length ? ` and ${p.others.length} more ${p.others.length === 1 ? "clone" : "clones"}` : ""}
        </span>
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

export const clonePaths = (list: LocalProject[]) => new Map(list.map((p) => [p.repo.toLowerCase(), p]));

export function targetOf(s: ProjectStatus, local: Map<string, LocalProject>, settings = false): SheetTarget {
  const c = local.get(s.repo.toLowerCase());
  return { repo: s.repo, name: s.name, path: c?.path ?? null, others: c?.others ?? [], details: c?.details, listed: true, settings };
}

const filters = ["All", "Needs attention", "In progress", "Up to date"];

function byStatus(listed: ProjectStatus[]) {
  const groups: ProjectStatus[][] = [[], [], []];
  for (const s of listed) {
    const step = projectNext(s);
    const updates = projectUpdates(s);
    const attention = s.unreadable || s.release.unavailable || s.release.unverified || s.release.failure || s.release.draft?.note || updates.some((u) => u.id === "config");
    const rank = attention || step?.state === "attention" || s.app.reaches === false || !s.protection.ok && !s.protection.off
      ? 0 : s.paused || step || updates.length ? 1 : 2;
    groups[rank]!.push(s);
  }
  return [groups.flat(), ...groups];
}

function Directory({ list, local, open }: { list: ProjectStatus[]; local: Map<string, LocalProject>; open: (target: SheetTarget) => void }) {
  const [filter, setFilter] = useState(0);
  const [query, setQuery] = useState("");
  const groups = useMemo(() => byStatus(list), [list]);
  const paths = useMemo(() => new Map([...local].map(([key, p]) => [key, p.path])), [local]);
  const term = query.trim().toLowerCase();
  const matches = groups[filter]!.filter((s) => !term || s.repo.toLowerCase().includes(term) || s.name.toLowerCase().includes(term));
  return (
    <section id="in-hub" aria-label="Projects in the hub" class="directory">
      <div class="tools">
        <div class="filters" role="group" aria-label="Filter by status">
          {filters.map((label, i) => (
            <button type="button" key={label} aria-pressed={filter === i} onClick={() => setFilter(i)}>
              {label} <span>{groups[i]!.length}</span>
            </button>
          ))}
        </div>
        <label class="search">
          <Icon name="search" />
          <input type="search" aria-label="Find a project" placeholder="Find a project" value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
        </label>
      </div>
      <span class="sr" role="status">{matches.length} of {list.length} packages shown</span>
      {matches.length ? (
        <div inert={!!statusError.value}>
          <StatusRows list={matches} paths={paths} onOpen={(s) => open(targetOf(s, local))} onSettings={(s) => open(targetOf(s, local, true))} />
        </div>
      ) : (
        <div class="empty">
          <Icon name="search" />
          <strong>No matching projects</strong>
          <button class="btn secondary small" onClick={() => { setFilter(0); setQuery(""); }}>Clear filters</button>
        </div>
      )}
    </section>
  );
}

export function Projects() {
  const h = hub.value;
  const name = hubName.value;
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [roots, setRoots] = useState<string[]>(savedRoots());
  const [folder, setFolder] = useState("");
  const [picking, setPicking] = useState(false);
  const adding = addingProject.value;
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<SheetTarget | null>(null);
  const [scanning, setScanning] = useState(false);
  const run = async (extra = roots, force = true) => {
    if (!name) return;
    setScanning(true);
    setProblem(null);
    try {
      const [folders] = await Promise.allSettled([loadClones(extra), loadStatuses(force)]);
      if (folders.status === "rejected") setProblem(problemOf(folders.reason));
    } finally {
      setScanning(false);
    }
  };
  useEffect(() => {
    if (!name) return;
    const recent = lastChecked.value && Date.now() - lastChecked.value < 15_000 && !statusError.value;
    if (!recent) void run(roots, false);
    else if (clones.value?.hub !== name) void loadClones(roots).catch((e) => setProblem(problemOf(e)));
  }, [name]);
  useEffect(() => {
    if (statusError.value) setOpen(null);
  }, [statusError.value]);
  if (!h) return <p class="row" role="status"><Spinner /> Reading the hub from GitHub</p>;
  const browse = async () => {
    setPicking(true);
    setProblem(null);
    try {
      const result = await post<{ path: string | null }>("/api/projects/folder");
      if (result.path) setFolder(result.path);
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setPicking(false);
    }
  };
  const addFolder = (e: Event) => {
    e.preventDefault();
    const path = folder.trim().replace(/^['"]|['"]$/g, "");
    if (!path || scanning) return;
    const next = [path, ...roots.filter((r) => r !== path)].slice(0, 10);
    setRoots(next);
    saveRoots(next);
    setFolder("");
    void run(next);
  };
  const scan = clones.value?.hub === h.name ? clones.value.scan : null;
  const listed = statuses.value?.hub === h.name ? statuses.value.list : null;
  const showAdd = adding || listed?.length === 0;
  const projects = scan?.projects ?? [];
  const local = clonePaths(projects);
  const known = new Set((listed ?? []).map((s) => s.repo.toLowerCase()));
  // A clone with an app the hub does not list yet stays offered, though its repository is in the hub.
  const inHub = (p: LocalProject) => !p.adds && (known.has(p.repo.toLowerCase()) || p.inHub || p.proposed !== null);
  const ready = projects.filter((p) => p.kind && !inHub(p));
  const other = projects.filter((p) => !p.kind && !inHub(p));
  const openLocal = (p: LocalProject) => setOpen({ repo: p.repo, ...(p.adds ? { name: p.adds } : {}), path: p.path, others: p.others, details: p.details, listed: inHub(p) });
  return (
    <div class="stack workspace">
      <div class="spread">
        <div class="stack tight">
          <h1 class="title">{showAdd ? "Add project" : "Projects"}</h1>
          <p class="muted small" role="status">
            {showAdd ? "Choose a local clone to connect to this hub." : scanning || !listed && !statusError.value
              ? "Checking GitHub…" : statusError.value ? "Could not refresh projects" : lastChecked.value
                ? `Last checked at ${new Date(lastChecked.value).toLocaleTimeString()}` : "Showing saved projects"}
          </p>
        </div>
        <div class="row actions">
          <button type="button" class="btn secondary" onClick={() => void run()} disabled={scanning}>
            <Icon name="refresh" spin={scanning} />Refresh
          </button>
          {!!listed?.length && <button type="button" class={`btn ${adding ? "secondary" : "primary"}`} onClick={() => go(adding ? "/projects" : "/projects?add", adding)}>
            <Icon name={adding ? "x" : "plus"} />{adding ? "Close folders" : "Add project"}
          </button>}
        </div>
      </div>
      {showAdd && <form class="row folders" onSubmit={addFolder}>
        <label class="sr" for="folder">
          A folder to look in
        </label>
        <input id="folder" class="input mono" placeholder="Full folder path" value={folder} onInput={(e) => setFolder((e.currentTarget as HTMLInputElement).value)} spellcheck={false} autoComplete="off" />
        {session.value?.platform === "darwin" && <Busy type="button" class="btn secondary" busy={picking} onClick={browse}>Choose folder</Busy>}
        <button class="btn secondary" type="submit" disabled={scanning || !folder.trim()}>
          <Icon name="folder" />
          Scan folder
        </button>
      </form>}
      <Problem problem={problem ?? statusError.value} />
      {scanning && !scan && showAdd && (
        <p class="row muted" role="status">
          <Spinner /> Looking through your folders
        </p>
      )}
      {listed && statusError.value && <p role="status">Showing the last available projects. Refresh before making changes.</p>}
      {showAdd && !listed && !statusError.value && <p class="row muted" role="status"><Spinner /> Checking hub entries</p>}
      {!showAdd && !listed && !statusError.value && h.packages.length > 0 && (
        <div class="card list pending" aria-busy="true">
          {h.packages.map((p) => <div class="item" key={p.name}>
            <span class="name">{p.repo}{p.name !== p.repo.split("/")[1] && ` · ${p.name}`}</span>
            <span class="muted small">Checking release</span>
          </div>)}
        </div>
      )}
      {!showAdd && listed && <Directory list={listed} local={local} open={setOpen} />}
      {showAdd && scan && !statusError.value && listed && (
        <>
          <section class="stack tight" aria-labelledby="ready">
            <h2 id="ready" class="section-title">
              Ready to add ({ready.length})
            </h2>
            {ready.length ? (
              <div class="card list">
                {ready.map((p) => (
                  <Row key={p.path} p={p} onOpen={openLocal} />
                ))}
              </div>
            ) : (
              <p class="muted">
                {projects.length ? "Every supported clone here is in the hub already." : "No clone of your repositories turned up."} If a project lives elsewhere, add its folder above.
              </p>
            )}
          </section>
          {other.length > 0 && (
            <section class="stack tight">
              <button type="button" class="btn quiet" onClick={() => setAll(!all)} aria-expanded={all} style="justify-self: start; max-width: 100%; white-space: normal; text-align: left">
                <Icon name={all ? "down" : "right"} />
                {other.length} other {other.length === 1 ? "clone" : "clones"} tapster cannot publish yet
              </button>
              {all && (
                <div class="card list">
                  {other.map((p) => (
                    <Row key={p.path} p={p} onOpen={openLocal} />
                  ))}
                </div>
              )}
            </section>
          )}
          <p class="faint small">
            Looked in {scan.roots.map(tilde).join(", ")}
            {scan.truncated ? "; it stopped early because there were many folders" : ""}. {scan.others ? `${scan.others} ${scan.others === 1 ? "clone belongs" : "clones belong"} to other owners and ${scan.others === 1 ? "is" : "are"} not listed.` : ""}
          </p>
        </>
      )}
      {open && !statusError.value && (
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
