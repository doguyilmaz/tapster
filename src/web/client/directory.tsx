import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { HubView, ProjectStatus } from "../contract";
import { bumps, pendingAuto, projectSteps, projectUpdates, releaseMode } from "../status";
import { groups, projectSummary, type ProjectFocus, type ProjectSummary } from "../summary";
import { Airmail } from "./airmail";
import { go, lastChecked, selectedPackage, statusCached, statusError } from "./state";
import { KIND, projectTitle } from "./status";
import { Icon, type IconName, Out, Spinner } from "./ui";

type Open = (s: ProjectStatus, focus?: ProjectFocus | "settings") => void;
type Row = { project: ProjectStatus; summary: ProjectSummary };
const groupNames = Object.keys(groups) as (keyof typeof groups)[];
const summarize = (list: ProjectStatus[]): Row[] => list.map((project) => ({ project, summary: projectSummary(project) }));

function RowState({ project: s, summary }: Row) {
  const r = s.release;
  if (summary.group === "current") return <span class="row-tag">{r.latest?.tag}</span>;
  if (summary.group === "active" && summary.focus === "release") {
    return <>
      <span class="row-tag">{r.draft?.tag ?? r.highest}</span>
      <span class="row-state">{r.draft ? r.draft.waiting?.length ? "Waiting for files" : "Draft open" : "Awaiting draft"}</span>
    </>;
  }
  if (summary.focus === "release" && r.changes && !r.failedBuild) {
    const pending = pendingAuto(s);
    if (pending) return <><span class="row-tag">{pending.tag}</span><span class="row-state">{pending.approve ? "Breaking change needs approval" : "Waiting"}</span></>;
    if (r.suggest && !r.autoTag) return <><span class="row-tag">{bumps(r.highest)[r.suggest.kind]}</span><span class="row-state">Suggested {r.suggest.kind}</span></>;
  }
  return <span class="row-state">{summary.title}</span>;
}

// The state text already names a configuration update; the mark covers what a released project would hide.
function RowUpdate({ project, summary }: Row) {
  const update = projectUpdates(project).find((u) => u.id === "workflow" || (u.id === "config" && summary.focus !== "config"));
  return update ? <span class="row-update" title={`${update.label}: ${update.detail}`}><Icon name="refresh" label={update.label} /></span> : null;
}

function PackageName({ name }: { name: string }) {
  const split = Math.max(0, name.length - 8);
  return <span class="name" title={name}><span>{name.slice(0, split)}</span>{name.slice(split)}</span>;
}

function ProjectRows({ rows, onPick, current, settings }: { rows: Row[]; onPick: (s: ProjectStatus) => void; current?: ProjectStatus; settings?: (s: ProjectStatus) => void }) {
  return (
    <ul class="packages">
      {rows.map(({ project: s, summary }) => (
        <li class="project-item" key={s.name}>
          <button type="button" class="select-project" aria-current={current === s ? "true" : undefined} onClick={() => onPick(s)}>
            <span class={`signal ${summary.group}`} aria-hidden="true" />
            <span class="row-name"><PackageName name={s.name} /><RowUpdate project={s} summary={summary} /></span>
            <RowState project={s} summary={summary} />
          </button>
          {settings && <button type="button" class="btn quiet" aria-label={`Release settings for ${projectTitle(s)}`} title="Release settings" onClick={() => settings(s)}><Icon name="sliders" /></button>}
        </li>
      ))}
    </ul>
  );
}

export function SetupProjects({ list, onOpen }: { list: ProjectStatus[]; onOpen: Open }) {
  return <ProjectRows rows={summarize(list)} onPick={onOpen} settings={(s) => onOpen(s, "settings")} />;
}

function backToList() {
  go("/projects", true);
  requestAnimationFrame(() => document.querySelector<HTMLElement>(".index .select-project[aria-current]")?.focus({ preventScroll: true }));
}

function ProjectDetail({ item, onOpen }: { item: Row; onOpen: Open }) {
  const { project: s, summary } = item;
  const r = s.release;
  const title = projectTitle(s);
  const mode = releaseMode(s);
  const updates = projectUpdates(s);
  const head = r.head;
  const estimate = !r.draft && !r.atHead && r.suggest ? bumps(r.highest)[r.suggest.kind] : null;
  const steps = projectSteps(s);
  const wiring = [
    ["setup", "Release workflow", s.setup.ok ? s.defaultBranch : "Not ready"],
    ["protect", "Protection", s.protection.off ? "Off" : s.protection.ok ? s.protection.dependabot ? "Dependabot exception" : "All branches" : "Review rules"],
    ["entry", "Hub entry", s.entry.state === "merged" ? "Merged" : s.entry.state === "proposed" ? "Proposed" : "Missing"],
    ["app", "GitHub App", s.app.running ? "Checking" : s.app.reaches === null ? "Not checked" : s.app.reaches ? "Has access" : "No access"],
  ] as const;
  const tracking = summary.group === "active" && summary.focus === "release";
  const published = summary.group === "current" && r.latest;
  const milestone = published && published.byHub ? 3 : tracking ? r.draft ? 2 : 1 : 0;
  const settings = `Release settings for ${title}`;
  return (
    <article class="project-detail" aria-labelledby="project-title">
      <button type="button" class="all-projects" onClick={backToList}><Icon name="back" /> All projects</button>
      <div class="project-heading">
        <div>
          <h2 id="project-title" tabIndex={-1}>{s.name}</h2>
          <div class="origin">
            <Out class="external" href={s.url}>{s.repo}</Out>
            <span>{KIND[s.kind] ?? s.kind}</span>
          </div>
        </div>
        <button class="btn secondary small edit-release" type="button" title={settings} aria-label={`Release settings for ${title}`} onClick={() => onOpen(s, "settings")}>
          <Icon name="sliders" /><span>Release settings</span>
        </button>
      </div>
      <section class={`release-summary ${summary.group}`} aria-label="Release status">
        {milestone > 0 && <Airmail delivered={milestone === 3} />}
        <div class="release-brief">
          <span class="state-icon"><Icon name={published ? "check" : summary.group === "attention" ? "alert" : tracking ? "tag" : "clock"} /></span>
          <div>
            <h3>{summary.title}</h3>
            <p>{tracking && !r.draft ? "Waiting for the release workflow to open a draft." : summary.detail}</p>
          </div>
          <div class="row">
            {published ? <Out class="btn secondary small inspect" href={published.url}>View release</Out> :
              <button class="btn primary inspect" type="button" onClick={() => onOpen(s, summary.focus)}>{summary.action}<Icon name="right" /></button>}
            {r.failure && <Out class="external" href={r.failure.url}>Failed job</Out>}
          </div>
        </div>
        {milestone > 0 && <ol class="milestones" aria-label="Release progress">
          {["Tag", "Draft", "Publish"].map((label, i) => {
            const done = i < milestone;
            return <li key={label} class={done ? "complete" : ""} aria-current={i === milestone ? "step" : undefined}>
              <span>{done && <Icon name="check" />}</span>{label}
              <span class="sr">{done ? " completed" : i === milestone ? " pending" : " not started"}</span>
            </li>;
          })}
        </ol>}
      </section>
      {!s.unreadable && <>
        <div class="detail-grid">
          <section>
            <h3 class="section-title">Release details</h3>
            <dl class="ledger">
              <Entry icon="tag" label="Published">
                {r.latest ? <><Out class="external" href={r.latest.url}>{r.latest.tag}</Out><span class="muted">{r.latest.byHub ? "By the hub" : "No hub record"}</span></> : r.unavailable ? "Release list unavailable" : "No releases yet"}
              </Entry>
              {r.draft && <Entry icon="file" label="Draft"><Out class="external" href={r.draft.url}>{r.draft.tag}</Out>{r.multiple && "Multiple drafts"}</Entry>}
              <Entry icon="git" label="Branch">
                <span class="mono">{s.defaultBranch}</span>{head ? <><Out class="mono" href={head.url}>{head.sha.slice(0, 7)}</Out><span class="subject">{head.subject}</span></> : "Commit unavailable"}
              </Entry>
              {r.changes && <Entry icon="branch" label="New commits">
                <span class="project-change-dot" />{r.changes.commits.toLocaleString()} since {r.changes.since}
                {!estimate && r.decision && <span class="muted">{r.decision}</span>}
                {estimate && <span title={r.suggest!.reason}>{r.estimate ? "Estimated" : "Suggested"} {estimate}</span>}
              </Entry>}
              {mode && <Entry icon="clock" label="Tagging"><span title={mode.detail}>{mode.label}</span>
                {r.auto === "daily" && <span class="muted">03:23 UTC</span>}
              </Entry>}
              {updates.filter((u) => u.id === "config").map((u) => <Entry key={u.id} icon="pr" label="Hub configuration">
                <button class="text-link" type="button" onClick={() => onOpen(s, "config")}>{u.label} <Icon name="right" /></button>
              </Entry>)}
              {updates.filter((u) => u.id === "workflow").map((u) => <Entry key={u.id} icon="git" label="Automatic releases">
                <span class="project-change-dot" /><span title={u.detail}>{u.label}</span>
              </Entry>)}
              {s.shares?.length ? <Entry icon="package" label="Shares tags with">{s.shares.join(", ")}</Entry> : null}
            </dl>
          </section>
          <section>
            <h3 class="section-title">Project checks</h3>
            <div class="wiring">
              {wiring.map(([id, label, value]) => {
                const state = steps.find((step) => step.id === id)?.state;
                const off = id === "protect" && s.protection.off;
                return <button type="button" key={id} onClick={() => onOpen(s, id)}>
                  <span class={off ? "off" : state}><Icon name={off ? "alert" : state === "done" ? "check" : state === "wait" ? "loader" : "circle"} /></span>
                  <span>{label}<small>{value}</small></span>
                  <Icon name="right" />
                </button>;
              })}
            </div>
          </section>
        </div>
        <button class="text-link full-project" type="button" onClick={() => onOpen(s)}>All project details <Icon name="right" /></button>
      </>}
    </article>
  );
}

function Entry({ icon, label, children }: { icon: IconName; label: string; children: ComponentChildren }) {
  return <div><dt><Icon name={icon} />{label}</dt><dd>{children}</dd></div>;
}

export function Directory({ list, packages, onOpen, refreshing, refresh }: {
  list: ProjectStatus[] | null;
  packages: HubView["packages"];
  onOpen: Open;
  refreshing: boolean;
  refresh: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const rows = useMemo(() => summarize(list ?? []), [list]);
  const term = query.trim().toLowerCase();
  const groupsOfRows = groupNames.map((group) => ({
    group,
    items: rows.filter(({ project: s, summary }) => summary.group === group &&
      (!filter || filter === group) && (!term || s.repo.toLowerCase().includes(term) || s.name.toLowerCase().includes(term))),
  }));
  const matches = groupsOfRows.flatMap((g) => g.items);
  const selected = selectedPackage.value;
  const chosen = matches.find(({ project }) => project.name === selected);
  const last = useRef<string>();
  const current = chosen ?? matches.find(({ project }) => project.name === last.current) ?? matches[0];
  const reading = useRef<HTMLDivElement>(null);
  const groupsRef = useRef<HTMLDivElement>(null);
  const stale = Boolean(statusError.value);
  const pick = (s: ProjectStatus) => {
    if (s.name !== selected) go(`/projects?package=${encodeURIComponent(s.name)}`, Boolean(selected));
  };
  useEffect(() => {
    if (list && selected && !chosen && (term || filter)) go("/projects", true);
  }, [list, selected, chosen, term, filter]);
  useLayoutEffect(() => {
    const name = current?.project.name;
    reading.current?.scrollTo(0, 0);
    last.current = name;
    const selectedRow = groupsRef.current?.querySelector<HTMLElement>(".select-project[aria-current]");
    if (chosen && window.matchMedia("(max-width: 860px)").matches) {
      document.getElementById("project-title")?.focus({ preventScroll: true });
    } else if (selectedRow && groupsRef.current) {
      const box = groupsRef.current.getBoundingClientRect();
      const rect = selectedRow.getBoundingClientRect();
      if (rect.top < box.top) groupsRef.current.scrollTop += rect.top - box.top;
      else if (rect.bottom > box.bottom) groupsRef.current.scrollTop += rect.bottom - box.bottom;
    }
  }, [current?.project.name, chosen?.project.name]);
  useEffect(() => {
    const keyboard = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.altKey || e.ctrlKey || e.defaultPrevented ||
          document.querySelector('[role="dialog"], .confirm') || !input.current?.getClientRects().length ||
          (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]"))) return;
      e.preventDefault();
      input.current.focus();
      input.current.select();
    };
    document.addEventListener("keydown", keyboard);
    return () => document.removeEventListener("keydown", keyboard);
  }, []);
  return (
    <div id={list ? "in-hub" : undefined} class={`directory${chosen || (!list && selected) ? " picking" : ""}`}>
      <h1 class="sr">Projects</h1>
      <section class="index" aria-label="Project list" onKeyDown={(e) => {
        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key) || e.altKey || e.ctrlKey || e.metaKey) return;
        const buttons = Array.from(groupsRef.current?.querySelectorAll<HTMLButtonElement>(".select-project") ?? []);
        const at = buttons.indexOf(e.target as HTMLButtonElement);
        if (at < 0) return;
        e.preventDefault();
        if (at === 0 && e.key === "ArrowUp") return input.current?.focus();
        const next = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : at + (e.key === "ArrowUp" ? -1 : 1);
        buttons[next]?.focus();
      }}>
        <div class="spread">
          <div class="list-title" aria-hidden="true">Projects <span>{list?.length ?? (packages.length || "")}</span></div>
          <button class="add-project" type="button" onClick={() => go("/projects?add")}><Icon name="plus" />Add project</button>
        </div>
        <div class="tools">
          <label class="search">
            <Icon name="search" />
            <input ref={input} type="search" aria-label="Find a project" placeholder="Find a project" value={query}
              onKeyDown={(e) => {
                if (e.isComposing || !matches.length) return;
                if (e.key === "Enter") pick(matches[0]!.project);
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  document.querySelector<HTMLElement>(".index .select-project")?.focus();
                }
              }} onInput={(e) => setQuery(e.currentTarget.value)} />
            {!query && <kbd>/</kbd>}
          </label>
          <label class={`filter${filter ? " applied" : ""}`} title="Filter by status">
            <Icon name="filter" />
            <select aria-label="Filter by status" disabled={!list} value={filter} onChange={(e) => setFilter(e.currentTarget.value)}>
              <option value="">All projects</option>
              {groupNames.map((key) => <option key={key} value={key}>{groups[key]} ({rows.filter((r) => r.summary.group === key).length})</option>)}
            </select>
          </label>
        </div>
        <span class="sr" role="status">{list ? `${matches.length} of ${list.length} packages shown` : "Reading project status"}</span>
        {stale && <strong class="small muted">Saved projects · Read only</strong>}
        <div class="index-groups" ref={groupsRef}>
          {groupsOfRows.map(({ group, items }) => items.length > 0 && (
            <section key={group}>
              <h2>{groups[group]} <span>{items.length}</span></h2>
              <ProjectRows rows={items} current={current?.project} onPick={pick} />
            </section>
          ))}
          {!list && <section aria-busy="true">
            <h2>Checking releases</h2>
            {packages.filter((p) => p.repo.toLowerCase().includes(term) || p.name.toLowerCase().includes(term)).map((p) =>
              <div class="loading-name" key={p.name}><span class="signal" />{p.name}</div>
            )}
          </section>}
          {list && !matches.length && <div class="empty">
            <strong>No matching projects</strong>
            <button type="button" class="text-link" onClick={() => { setFilter(""); setQuery(""); }}>Clear filters</button>
          </div>}
        </div>
        <div class="sync actions">
          <span role="status">{refreshing || statusCached.value ? "Checking GitHub…" : stale ? "Refresh failed" : lastChecked.value
            ? `Checked at ${new Date(lastChecked.value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Saved projects"}</span>
          <button type="button" class="text-link" onClick={refresh} disabled={refreshing}><Icon name="refresh" spin={refreshing} />Refresh</button>
        </div>
      </section>
      <div class="reading" ref={reading}>
        {stale && <div class="mobile-retry">
          <button type="button" class="text-link" onClick={backToList}><Icon name="back" /> All projects</button>
          <button type="button" class="btn secondary" onClick={refresh} disabled={refreshing}><Icon name="refresh" spin={refreshing} />Refresh</button>
        </div>}
        <fieldset class="project-view" disabled={stale} inert={stale}>
          {!list ? <div class="project-detail row muted" role="status"><Spinner />Checking release status…</div> :
            current ? <ProjectDetail key={current.project.name} item={current} onOpen={onOpen} /> :
            <div class="no-match"><Airmail /><p>Try another repository or package name.</p></div>}
        </fieldset>
      </div>
    </div>
  );
}
