import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ProjectStatus } from "../contract";
import { bumps, projectSteps, projectUpdates, releaseMode } from "../status";
import { groups, projectSummary, type ProjectFocus, type ProjectSummary } from "../summary";
import { Airmail } from "./airmail";
import { go, lastChecked, selectedPackage, statusCached, statusError, tilde } from "./state";
import { KIND, projectTitle } from "./status";
import { Icon, type IconName, Out } from "./ui";

type Open = (s: ProjectStatus, focus?: ProjectFocus | "settings") => void;
type Row = { project: ProjectStatus; summary: ProjectSummary };
const groupNames = Object.keys(groups) as (keyof typeof groups)[];
const summarize = (list: ProjectStatus[]): Row[] => list.map((project) => ({ project, summary: projectSummary(project) }));

function ProjectRows({ rows, onPick, current, settings }: { rows: Row[]; onPick: (s: ProjectStatus) => void; current?: ProjectStatus; settings?: (s: ProjectStatus) => void }) {
  return (
    <ul class="packages">
      {rows.map(({ project: s, summary }) => (
        <li class="project-item" key={s.name}>
          <button type="button" class="select-project" aria-current={current === s ? "true" : undefined} onClick={() => onPick(s)}>
            <span class={`signal ${summary.group}`} aria-hidden="true" />
            <span class="name">{s.name}</span>
            <span class="row-tag">{s.release.draft?.tag ?? s.release.latest?.tag}</span>
            <span class="row-state">{summary.title}</span>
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

function ProjectDetail({ item, path, onOpen }: { item: Row; path?: string; onOpen: Open }) {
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
  const settings = path ? `Release settings for ${title}` : "Add the project’s clone folder to edit release settings";
  return (
    <article class="project-detail" aria-labelledby="project-title">
      <button type="button" class="all-projects" onClick={() => {
        go("/projects", true);
        requestAnimationFrame(() => document.querySelector<HTMLElement>(".select-project[aria-current]")?.focus());
      }}><Icon name="back" /> All projects</button>
      <div class="project-heading">
        <div>
          <h2 id="project-title" tabIndex={-1}>{s.name}</h2>
          <div class="origin">
            <Out class="external" href={s.url}>{s.repo}</Out>
            <span>{KIND[s.kind] ?? s.kind}</span>
          </div>
        </div>
        <button class="btn secondary small edit-release" type="button" disabled={!path} title={settings} aria-label={`Release settings for ${title}`} onClick={() => onOpen(s, "settings")}>
          <Icon name="sliders" /><span>Release settings</span>
        </button>
      </div>
      <div class="shipment">
        <div class="postcard">
          <Airmail delivered={summary.group === "current"} />
          <div class="message">
            <div class={`stage ${summary.group}`}><span class={`signal ${summary.group}`} />{groups[summary.group]}</div>
            <h3>{summary.title}</h3>
            <p>{summary.detail}</p>
            <div class="row">
              <button class="btn primary inspect" type="button" onClick={() => onOpen(s, summary.focus)}>{summary.action}<Icon name="arrow" /></button>
              {r.failure && <Out class="external" href={r.failure.url}>Failed job</Out>}
            </div>
          </div>
        </div>
        {!s.unreadable && <div class="wiring">
          {wiring.map(([id, label, value]) => {
            const state = steps.find((step) => step.id === id)?.state;
            const off = id === "protect" && s.protection.off;
            return <button type="button" key={id} onClick={() => onOpen(s, id)}>
              <span class={off ? "off" : state}><Icon name={off ? "alert" : state === "done" ? "check" : state === "wait" ? "loader" : "circle"} /></span>
              <span>{label}<small>{value}</small></span>
            </button>;
          })}
        </div>}
      </div>
      {!s.unreadable && <>
        <div class="spread">
          <h3 class="section-title">Release details</h3>
          <button class="text-link full-project" type="button" onClick={() => onOpen(s)}>All project details <Icon name="right" /></button>
        </div>
        <dl class="ledger">
          <Entry icon="tag" label="Latest release">
            {r.latest ? <><Out class="external" href={r.latest.url}>{r.latest.tag}</Out><span class="muted">{r.latest.byHub ? "Published by the hub" : "No hub record"}</span></> : r.unavailable ? "Release list unavailable" : "Not published yet"}
          </Entry>
          {r.draft && <Entry icon="file" label="Draft"><Out class="external" href={r.draft.url}>{r.draft.tag}</Out>{r.multiple && "Multiple drafts"}</Entry>}
          <Entry icon="git" label={s.defaultBranch}>
            {head ? <><Out class="mono" href={head.url}>{head.sha.slice(0, 7)}</Out><span>{head.subject}</span></> : "Commit unavailable"}
          </Entry>
          {r.changes && <Entry icon="branch" label="New commits">
            <span class="project-change-dot" />{r.changes.commits.toLocaleString()} since {r.changes.since}
            {estimate && <span title={r.suggest!.reason}>{r.estimate ? "Estimated" : "Suggested"} {estimate}</span>}
          </Entry>}
          {mode && <Entry icon="clock" label="Tagging"><span title={mode.detail}>{mode.label}</span>
            {r.auto === "daily" && <span class="muted">03:23 UTC</span>}
          </Entry>}
          <Entry icon="folder" label="Local clone">
            {path ? <span class="mono">{tilde(path)}</span> : <button type="button" class="text-link" onClick={() => go(`/projects?add&package=${encodeURIComponent(s.name)}`)}>Locate clone <Icon name="right" /></button>}
          </Entry>
          {updates.filter((u) => u.id === "config").map((u) => <Entry key={u.id} icon="pr" label="Hub configuration">
            <button class="text-link" type="button" onClick={() => onOpen(s, "config")}>{u.label} <Icon name="right" /></button>
          </Entry>)}
          {s.shares?.length ? <Entry icon="package" label="Shares tags with">{s.shares.join(", ")}</Entry> : null}
        </dl>
      </>}
    </article>
  );
}

function Entry({ icon, label, children }: { icon: IconName; label: string; children: ComponentChildren }) {
  return <div><dt><Icon name={icon} />{label}</dt><dd>{children}</dd></div>;
}

export function Directory({ list, paths, onOpen, refreshing, refresh }: {
  list: ProjectStatus[];
  paths: Map<string, string>;
  onOpen: Open;
  refreshing: boolean;
  refresh: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const rows = useMemo(() => summarize(list), [list]);
  const term = query.trim().toLowerCase();
  const groupsOfRows = groupNames.map((group) => ({
    group,
    items: rows.filter(({ project: s, summary }) => summary.group === group &&
      (!filter || filter === group) && (!term || s.repo.toLowerCase().includes(term) || s.name.toLowerCase().includes(term))),
  }));
  const matches = groupsOfRows.flatMap((g) => g.items);
  const selected = selectedPackage.value;
  const chosen = matches.find(({ project }) => project.name === selected);
  const current = chosen ?? matches[0];
  const stale = Boolean(statusError.value);
  const pick = (s: ProjectStatus) => {
    if (s.name !== selected) go(`/projects?package=${encodeURIComponent(s.name)}`, Boolean(selected));
  };
  useEffect(() => {
    if (selected && !chosen && (term || filter)) go("/projects", true);
  }, [selected, chosen, term, filter]);
  useEffect(() => {
    if (!chosen) return;
    if (window.matchMedia("(max-width: 860px)").matches) {
      document.getElementById("project-title")?.focus({ preventScroll: true });
    } else {
      document.querySelector(".index .select-project[aria-current]")?.scrollIntoView({ block: "nearest" });
    }
  }, [chosen?.project.name]);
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
    <div id="in-hub" class={`directory${chosen ? " picking" : ""}`}>
      <h1 class="sr">Projects</h1>
      <section class="index" aria-label="Project list">
        <div class="spread">
          <div class="list-title" aria-hidden="true">Projects <span>{list.length}</span></div>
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
            <select aria-label="Filter by status" value={filter} onChange={(e) => setFilter(e.currentTarget.value)}>
              <option value="">All projects</option>
              {groupNames.map((key) => <option key={key} value={key}>{groups[key]} ({rows.filter((r) => r.summary.group === key).length})</option>)}
            </select>
          </label>
        </div>
        <span class="sr" role="status">{matches.length} of {list.length} packages shown</span>
        {stale && <strong class="small muted">Saved projects · Read only</strong>}
        <div class="index-groups">
          {groupsOfRows.map(({ group, items }) => items.length > 0 && (
            <section key={group}>
              <h2>{groups[group]} <span>{items.length}</span></h2>
              <ProjectRows rows={items} current={current?.project} onPick={pick} />
            </section>
          ))}
          {!matches.length && <div class="empty">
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
      <div class="reading">
        {stale && <div class="mobile-retry">
          <button type="button" class="text-link" onClick={() => go("/projects", true)}><Icon name="back" /> All projects</button>
          <button type="button" class="btn secondary" onClick={refresh} disabled={refreshing}><Icon name="refresh" spin={refreshing} />Refresh</button>
        </div>}
        <fieldset class="project-view" disabled={stale}>
          {current ? <ProjectDetail key={current.project.name} item={current} path={paths.get(current.project.repo.toLowerCase())} onOpen={onOpen} /> :
            <div class="no-match"><Airmail /><p>Try another repository or package name.</p></div>}
        </fieldset>
      </div>
    </div>
  );
}
