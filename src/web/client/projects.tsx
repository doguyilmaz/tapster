import { post } from "./api";
import { useEffect, useState } from "preact/hooks";
import type { LocalProject, Problem as ProblemView, ProjectStatus } from "../contract";
import { clones, hub, lastChecked, loadClones, loadStatuses, problemOf, saveRoots, savedRoots, session, statusError, statuses, tilde } from "./state";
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

export function Projects() {
  const h = hub.value;
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [roots, setRoots] = useState<string[]>(savedRoots());
  const [folder, setFolder] = useState("");
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<SheetTarget | null>(null);
  const [scanning, setScanning] = useState(false);
  const run = async (extra = roots) => {
    if (!h) return;
    setScanning(true);
    setProblem(null);
    try {
      const [folders] = await Promise.allSettled([loadClones(extra), loadStatuses()]);
      if (folders.status === "rejected") setProblem(problemOf(folders.reason));
    } finally {
      setScanning(false);
    }
  };
  useEffect(() => {
    if (!h) return;
    const recent = lastChecked.value && Date.now() - lastChecked.value < 15_000 && !statusError.value;
    if (!recent || clones.value?.hub !== h.name) void run();
  }, [h?.name]);
  if (!h) return null;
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
  const groups = ["Needs attention", "In progress", "Up to date"].map((title) => ({ title, items: [] as ProjectStatus[] }));
  for (const s of listed ?? []) {
    const step = projectNext(s);
    const attention = s.unreadable || s.release.unavailable || s.release.unverified || s.release.failure || s.release.draft?.note || projectUpdates(s).some((u) => u.id === "config");
    const rank = attention || step?.state === "attention" || s.app.reaches === false || !s.protection.ok && !s.protection.off
      ? 0 : s.paused || step || projectUpdates(s).length ? 1 : 2;
    groups[rank]!.items.push(s);
  }
  const projects = scan?.projects ?? [];
  const local = clonePaths(projects);
  const known = new Set((listed ?? []).map((s) => s.repo.toLowerCase()));
  // A clone with an app the hub does not list yet stays offered, though its repository is in the hub.
  const inHub = (p: LocalProject) => !p.adds && (known.has(p.repo.toLowerCase()) || p.inHub || p.proposed !== null);
  const ready = projects.filter((p) => p.kind && !inHub(p));
  const other = projects.filter((p) => !p.kind && !inHub(p));
  const openLocal = (p: LocalProject) => setOpen({ repo: p.repo, ...(p.adds ? { name: p.adds } : {}), path: p.path, others: p.others, details: p.details, listed: inHub(p) });
  return (
    <div class="stack" style="gap: 1.5rem">
      <div class="spread">
        <div class="stack tight">
          <h1 class="title">Projects</h1>
          <p class="muted small">{listed ? `${listed.length} packages in ${h.name}` : statusError.value ? "Could not refresh projects" : "Checking GitHub…"}{lastChecked.value && ` · Last checked ${new Date(lastChecked.value).toLocaleTimeString()}`}{scanning && listed ? " · Refreshing…" : ""}</p>
        </div>
        <div class="row">
        {!!listed?.length && <button type="button" class="btn primary" aria-expanded={adding} onClick={() => setAdding(!adding)}>{adding ? "Close folders" : "Add project"}</button>}
        <button type="button" class="btn secondary" onClick={() => void run()} disabled={scanning}>
          <Icon name="refresh" spin={scanning} />
          Refresh
        </button></div>
      </div>
      {showAdd && <form class="row" onSubmit={addFolder}>
        <label class="sr" for="folder">
          A folder to look in
        </label>
        <input id="folder" class="input mono" placeholder="A folder, such as /Users/you/Documents/code" value={folder} onInput={(e) => setFolder((e.currentTarget as HTMLInputElement).value)} spellcheck={false} autoComplete="off" />
        {session.value?.platform === "darwin" && <Busy type="button" class="btn secondary" busy={picking} onClick={browse}>Choose folder</Busy>}
        <button class="btn secondary" type="submit" disabled={scanning || !folder.trim()}>
          <Icon name="folder" />
          Look there too
        </button>
      </form>}
      <Problem problem={problem ?? statusError.value} />
      {scanning && !scan && (
        <p class="row muted" role="status">
          <Spinner /> Looking through your folders
        </p>
      )}
      {listed && statusError.value && <p role="status">Showing the last available projects. Refresh before making changes.</p>}
      {!showAdd && groups.filter((g) => g.items.length).map((g) => (
        <section class="stack tight" key={g.title}>
          <h2 class="section-title">{g.title} ({g.items.length})</h2>
          <div inert={!!statusError.value}><StatusRows list={g.items} paths={new Map([...local].map(([k, p]) => [k, p.path]))} onOpen={(s) => setOpen(targetOf(s, local))} onSettings={(s) => setOpen(targetOf(s, local, true))} /></div>
        </section>
      ))}
      {showAdd && scan && (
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
      {open && (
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
