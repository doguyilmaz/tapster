import { post } from "./api";
import { useEffect, useState } from "preact/hooks";
import type { LocalProject, Problem as ProblemView, ProjectStatus } from "../contract";
import { addingProject, clones, go, hub, hubName, lastChecked, loadClones, loadStatuses, problemOf, saveRoots, savedRoots, selectedPackage, session, statusError, statuses, tilde } from "./state";
import { type SheetTarget, ProjectSheet } from "./sheet";
import { KIND } from "./status";
import { Directory } from "./directory";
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
  const target = adding ? listed?.find((s) => s.name === selectedPackage.value) : null;
  const found = target && local.get(target.repo.toLowerCase());
  const closeFolders = () => go(target ? `/projects?package=${encodeURIComponent(target.name)}` : "/projects", true);
  const known = new Set((listed ?? []).map((s) => s.repo.toLowerCase()));
  // A clone with an app the hub does not list yet stays offered, though its repository is in the hub.
  const inHub = (p: LocalProject) => !p.adds && (known.has(p.repo.toLowerCase()) || p.inHub || p.proposed !== null);
  const ready = projects.filter((p) => p.kind && !inHub(p));
  const other = projects.filter((p) => !p.kind && !inHub(p));
  const openLocal = (p: LocalProject) => setOpen({ repo: p.repo, ...(p.adds ? { name: p.adds } : {}), path: p.path, others: p.others, details: p.details, listed: inHub(p) });
  return (
    <div class={showAdd ? "stack workspace add" : listed ? "project-page" : "stack workspace"}>
      {(showAdd || !listed) && <div class="spread">
        <div class="stack tight">
          <h1 class="title">{target ? `Locate ${target.name}` : showAdd ? listed?.length === 0 ? "Add your first project" : "Add project" : "Projects"}</h1>
          <p class="muted" role="status">{target ? `Choose the folder containing ${target.repo} to edit its release settings.` : showAdd ? "Choose a local clone to connect to this hub." : statusError.value ? "Could not refresh projects" : "Checking GitHub…"}</p>
        </div>
        <div class="row actions">
          <button type="button" class="btn secondary" onClick={() => void run()} disabled={scanning}>
            <Icon name="refresh" spin={scanning} />Refresh
          </button>
          {!!listed?.length && <button type="button" class="btn secondary" onClick={closeFolders}>
            <Icon name="x" />Close folders
          </button>}
        </div>
      </div>}
      {showAdd && <div class="folder-find">
        <label for="folder">{target ? "Local folder" : "Scan another folder"}</label>
        <form class="row folders" onSubmit={addFolder}>
          <input id="folder" class="input mono" placeholder="Full folder path" value={folder} onInput={(e) => setFolder((e.currentTarget as HTMLInputElement).value)} spellcheck={false} autoComplete="off" />
          {session.value?.platform === "darwin" && <Busy type="button" class="btn secondary" busy={picking} onClick={browse}>Choose folder</Busy>}
          <button class="btn secondary" type="submit" disabled={scanning || !folder.trim()}>
            <Icon name="folder" />
            Scan folder
          </button>
        </form>
      </div>}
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
      {!showAdd && listed && <Directory
        list={listed}
        paths={new Map([...local].map(([k, p]) => [k, p.path]))}
        onOpen={(s, focus) => setOpen({ ...targetOf(s, local, focus === "settings"), focus: focus === "settings" ? undefined : focus })}
        refreshing={scanning}
        refresh={() => void run()}
      />}
      {showAdd && scan && !statusError.value && listed && (
        <>
          {target ? <div class="card folder-match spread" role="status">
            <div class="stack tight">
              <strong>{found ? "Clone found" : scanning ? "Looking for a clone…" : "No matching clone found"}</strong>
              <span class="muted small">{found ? tilde(found.path) : `Looking for a Git remote pointing to ${target.repo}.`}</span>
            </div>
            {found && <button class="btn" type="button" onClick={closeFolders}>Return to project <Icon name="arrow" /></button>}
          </div> : <>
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
          </>}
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
