import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { HubView, InspectView, Problem as ProblemView, ProjectStatus } from "../contract";
import { type Item, type Lane, dailyWord, nextDaily, stages } from "../day";
import { BUMPS, type ProjectStep, type ProjectStepId, awaitingDraft, bumps, canRelease, pendingAuto, projectSteps, projectUpdates, releasableParent, releaseMode, tagCommand, tagProblem } from "../status";
import { MergeSetup, Outcome, ReleaseSettings, flowOf, inspect } from "./add";
import { post } from "./api";
import { Reading, word } from "./board";
import { Configuration } from "./config";
import { confirm } from "./confirm";
import { Jump, Logo, STAGES } from "./look";
import { Manage } from "./manage";
import { autoRunOf, clock, list, now, running, says, startAuto, version } from "./release";
import { type Focus, focus, hub, hubName, openProject, problemOf, say, selectedPackage, statusOf } from "./state";
import { AppStep, EntryStep, Follow, KIND, projectTitle, sentence, when } from "./status";
import { Busy, Cmd, Icon, Mark, Note, Out, Problem, Spinner, ofProject } from "./ui";

const ORDER: Lane[] = ["live", "waiting", "daily", "ready", "calm", "paused"];
const SEARCH_FROM = 9;

function List({ rows, current }: { rows: Item[]; current: Item }) {
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const term = query.trim().toLowerCase();
  const shown = rows.filter(({ s }) => !term || s.repo.toLowerCase().includes(term) || s.name.toLowerCase().includes(term));
  useEffect(() => {
    const row = box.current?.querySelector<HTMLElement>("[aria-current]");
    const rail = row?.closest("ul");
    if (row && rail && rail.scrollWidth > rail.clientWidth) rail.scrollLeft = row.offsetLeft - (rail.clientWidth - row.offsetWidth) / 2;
  }, [current.s.name]);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.altKey || e.ctrlKey || e.defaultPrevented || !input.current || document.querySelector(".confirm") ||
          (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]"))) return;
      e.preventDefault();
      input.current.focus();
      input.current.select();
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, []);
  const move = (e: KeyboardEvent) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key) || e.altKey || e.ctrlKey || e.metaKey) return;
    const buttons = [...(box.current?.querySelectorAll<HTMLButtonElement>("li button") ?? [])];
    const at = buttons.indexOf(e.target as HTMLButtonElement);
    if (at < 0 && e.key !== "ArrowDown") return;
    e.preventDefault();
    buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : at + (e.key === "ArrowUp" ? -1 : 1)]?.focus();
  };
  return (
    <div class="rail" ref={box} onKeyDown={move}>
      {rows.length >= SEARCH_FROM && (
        <label class="search">
          <Icon name="search" />
          <input ref={input} type="search" aria-label="Find a project" placeholder="Find a project" value={query} onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.isComposing && shown[0]) openProject(shown[0].s.name); }} />
        </label>
      )}
      <ul>
        {shown.map((i) => (
          <li key={i.s.name}>
            <button type="button" class={i.lane} aria-current={i.s.name === current.s.name ? "true" : undefined} onClick={() => openProject(i.s.name)}>
              <Logo s={i.s} />
              <span class="name" title={i.s.name}>{i.s.name}</span>
              <span class="spot"><span class="sr">{says(i)}</span></span>
            </button>
          </li>
        ))}
      </ul>
      {!shown.length && <p class="muted small">No project has this name.</p>}
    </div>
  );
}

const BUMP_LABEL = { patch: "Patch", minor: "Minor", major: "Major" };

const inFlight = (s: ProjectStatus) => {
  const { draft, latest, atHead } = s.release;
  return draft?.tag ?? awaitingDraft(s.release) ?? (latest?.tag !== atHead ? atHead : null);
};

// The version that goes out next and the one button that sends it.
function Ship({ i, onTagged }: { i: Item; onTagged: (tag: string) => void }) {
  const { s } = i;
  const r = s.release;
  const pending = pendingAuto(s);
  const gate = canRelease(s);
  const versions = bumps(r.highest);
  const preferred = pending ? pending.tag : r.suggest ? versions[r.suggest.kind] : r.decision ? "" : r.next;
  const [picked, setPicked] = useState(preferred);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  useEffect(() => setPicked(preferred), [preferred]);
  const run = autoRunOf(s);
  if (i.lane === "live") {
    return (
      <div class="ship">
        <Jump i={i} />
        {run?.run && !r.draft && <Out class="btn secondary" href={run.run.url}>Open run</Out>}
      </div>
    );
  }
  if (!pending && !gate.ok) {
    const parent = r.head?.skip ? releasableParent(r.head) : null;
    const before = parent ? tagCommand(s.repo, r.next, { sha: parent.sha }) : null;
    const last = r.history[0];
    const moving = inFlight(s);
    return (
      <>
        <div class="ship">
          <Jump i={i} to={moving} />
          {last && !moving && <span class="muted">{when(last.at)}</span>}
        </div>
        {!s.paused && !moving && i.lane !== "calm" && !r.unavailable && !r.failure && <p class="muted">{gate.why}</p>}
        {before && <Cmd text={before} />}
      </>
    );
  }
  // The workflow never goes below the bump it finds, so the page offers only that one and higher.
  const kinds = pending ? BUMPS.slice(BUMPS.indexOf(pending.kind)) : BUMPS;
  const tag = pending && !kinds.some((kind) => versions[kind] === picked) ? pending.tag : picked.trim();
  const bad = !tag ? null : tagProblem(tag, r.highest);
  const head = r.head!;
  const id = `version-${s.name}`;
  const release = async () => {
    if (pending) return startAuto(s, tag);
    if (!(await confirm(`Tag ${tag} on ${s.repo}?`, <>
      <p>tapster creates the tag {tag} at {head.sha.slice(0, 7)}, the latest commit on {s.defaultBranch}. The project's release workflow builds it, then the hub signs and publishes it.</p>
      <p class="muted small">{head.subject}</p>
    </>, `Tag ${tag}`))) return;
    setBusy(true);
    setProblem(null);
    try {
      await post("/api/projects/release", { hub: hubName.value, repo: s.repo, tag, sha: head.sha });
      onTagged(tag);
      say("ok", `Tagged ${tag} on ${s.repo}.`);
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setBusy(false);
      void statusOf(s.repo, s.name).catch(() => undefined);
    }
  };
  return (
    <>
      <div class="ship">
        <Jump i={i} to={bad ? preferred || null : tag || null} />
        {(kinds.length > 1 || !tag) && (
          <div class="seg num" role="group" aria-label="Version">
            {kinds.map((kind) => <button type="button" key={kind} title={BUMP_LABEL[kind]} aria-pressed={tag === versions[kind]} onClick={() => setPicked(versions[kind])}>{version(versions[kind])}</button>)}
          </div>
        )}
        <Busy busy={busy || running(run)} holds={ofProject(s, (p) => p.release)} class="btn primary" onClick={() => void release()} disabled={!tag || Boolean(bad)}>
          {!tag ? "Pick a version" : pending?.approve ? `Approve ${version(tag)}` : `Release ${version(tag)}${pending ? " now" : ""}`}
        </Busy>
      </div>
      {!tag && r.decision && <p class="muted">{r.decision}</p>}
      {!pending && r.suggest && tag === preferred && <p class="muted small">{r.estimate ? "Estimated from commit messages" : "Suggested"} because {r.suggest.reason}.</p>}
      {s.entry.state !== "merged" && <p class="muted">The hub publishes it once you merge the hub entry below.</p>}
      {s.app.reaches === false && <p class="muted">The hub cannot publish it until its App reaches the project.</p>}
      <Problem problem={problem ?? run?.problem ?? null} />
      {run?.run?.status === "completed" && <p class="muted" role="status">{run.run.conclusion === "success" ? "tapster auto finished without a new tag." : "tapster auto did not finish."} <a href={run.run.url} target="_blank" rel="noopener noreferrer">Open run</a></p>}
      {!pending && (
        <details class="more">
          <summary>Another version or a terminal</summary>
          <div class="stack tight">
            <div class="field">
              <label for={id}>Version</label>
              <input id={id} class="input mono" value={picked} onInput={(e) => setPicked(e.currentTarget.value)} spellcheck={false} autoComplete="off" aria-invalid={bad ? "true" : undefined} aria-describedby={`${id}-hint`} />
              <span class={bad ? "hint bad" : "hint"} id={`${id}-hint`}>{bad ? `${bad}.` : r.highest ? `The highest tag on GitHub is ${r.highest}.` : "GitHub has no version tag for this project yet."}</span>
            </div>
            {tag && !bad && <Cmd text={tagCommand(s.repo, tag, { sha: head.sha }) ?? ""} />}
          </div>
        </details>
      )}
    </>
  );
}

function shipping(h: HubView | null, s: ProjectStatus): { signed: string; to: string } {
  const p = h?.packages.find((x) => x.name === s.name && x.repo === s.repo);
  const linux = h?.extras.linux.tools.some((t) => t.name === s.name && t.repo === s.repo && t.on);
  const signed = p?.macos === false || !p ? "Checksums only" : [p.certificate ? `Apple certificate ${p.certificate}` : "Apple certificate", ...(p.sparkle ? ["Sparkle key"] : [])].join(", ");
  const to = [s.private ? "GitHub" : s.kind === "app" && !p ? "GitHub" : "Homebrew", ...(p?.sparkle ? ["In-app update"] : []), ...(linux ? ["apt and dnf"] : [])].join(", ");
  return { signed, to };
}

function Way({ i, h }: { i: Item; h: HubView | null }) {
  const r = i.s.release;
  const { signed, to } = shipping(h, i.s);
  const due = nextDaily(now.value);
  const moving = inFlight(i.s);
  const says = [
    r.changes ? `${r.changes.commits.toLocaleString()} since ${version(r.changes.since)}` : `On ${i.s.defaultBranch}`,
    moving ? version(moving)
      : i.lane === "live" ? "Checking the version"
      : i.approve ? "After your approval"
      : i.lane === "daily" ? `${word()} at ${clock(due)}`
      : pendingAuto(i.s) ? "On the next push" : "When you release",
    signed,
    to,
  ];
  return (
    <ol class="way" aria-label="From commits to users">
      {stages(i).map((state, at) => (
        <li key={at} class={`at-${state}`} aria-current={state === "now" ? "step" : undefined}>
          <b>{STAGES[at]}</b>{says[at]}
        </li>
      ))}
    </ol>
  );
}

function Fold({ id, state, title, value, open, children }: { id: string; state: ProjectStep["state"] | "off"; title: string; value: string; open: boolean; children: ComponentChildren }) {
  return (
    <details class="fold" data-step={id} open={open}>
      <summary>
        {state === "off" ? <span class="no"><Icon name="alert" label="Off" /></span> : <Mark state={state} />}
        <span>{title}</span>
        <span class="muted">{value}</span>
        <Icon name="down" />
      </summary>
      <div class="stack tight">{children}</div>
    </details>
  );
}

function Checks({ s, info }: { s: ProjectStatus; info: InspectView | null }) {
  const steps = projectSteps(s);
  const state = (id: ProjectStepId) => steps.find((x) => x.id === id)?.state ?? "done";
  const undone = (id: ProjectStepId) => state(id) !== "done";
  const config = projectUpdates(s).find((u) => u.id === "config");
  const settings = <button type="button" class="btn secondary small" onClick={() => openProject(s.name, "settings")}>Update the project</button>;
  const fix = info?.setup ? <p class="muted">Merge the release files above.</p> : <div class="row">{settings}</div>;
  const left = s.secrets.names;
  return (
    <section class="sec">
      <h2 class="heading">Checks</h2>
      <Fold id="setup" state={state("setup")} title="Release workflow" value={s.setup.ok ? "Ready" : "Not ready"} open={undone("setup") || s.setup.triggers.length > 0}>
        {s.setup.ok ? (
          <p class="muted">On {s.defaultBranch}, the release workflow opens drafts, attests the archives and leaves signing to the hub.</p>
        ) : (
          <><p class="muted">{sentence(s.setup.problems)}</p>{fix}</>
        )}
        {s.setup.ok && s.setup.triggers.length > 0 && (
          <Note tone="warn" title="A merge can start a release">
            <span>The release workflow also starts on {s.setup.triggers.join(" and ")}. Merge such a change only once the hub entry is merged and the hub's App reaches {s.repo}. Otherwise the hub refuses the draft and you release again.</span>
          </Note>
        )}
      </Fold>
      <Fold id="protect" state={s.protection.off ? "off" : state("protect")} title="Protection" value={s.protection.off ? "Off" : s.protection.ok ? (s.protection.dependabot ? "Dependabot exception" : "All branches") : "Not protected"} open={undone("protect")}>
        {s.protection.off ? (
          <p class="muted">The hub entry sets protection: off, so a stolen App key could tag code the hub would sign.</p>
        ) : s.protection.ok ? (
          <p class="muted">{s.protection.dependabot ? "The hub allows writers on dependabot/** branches." : "Rules cover all branches."} {s.release.autoTag ? "Deploy keys can push tags." : "Tag protection is active."}</p>
        ) : (
          <><p class="muted">Not protected by tapster's rulesets. {sentence(s.protection.problems)}</p>{fix}</>
        )}
      </Fold>
      <Fold id="entry" state={config ? "attention" : state("entry")} title="Hub entry" value={config ? config.label : s.entry.state === "merged" ? "Merged" : s.entry.state === "proposed" ? "Waits for your merge" : "Missing"} open={undone("entry") || Boolean(config)}>
        {s.entry.state === "proposed" ? <EntryStep s={s} /> : s.entry.state === "missing" ? <><p class="muted">Not in the hub yet.</p>{fix}</> : s.config ? <Configuration s={s} /> : <p class="muted">In {hubName.value}'s tapster.yml.</p>}
      </Fold>
      <Fold id="app" state={state("app")} title="Hub access" value={s.app.running ? "Checking" : s.app.reaches === null ? "Not checked" : s.app.reaches ? "Works" : "No access"} open={undone("app")}>
        <AppStep s={s} />
      </Fold>
      {left.length > 0 && (
        <Fold id="secrets" state={state("secrets")} title="Old release secrets" value={`${left.length} left`} open={s.secrets.published}>
          {s.secrets.published ? <>
            <p class="muted">The hub has published a release of {s.name}, so these secrets are no longer needed. tapster shows their names only.</p>
            {left.map((n) => <Cmd key={n} text={`gh secret delete ${n} --repo ${s.repo}`} />)}
          </> : <p class="muted">{s.repo} still holds {left.join(", ")}. Keep them until the hub has published a release of {s.name}. The commands to delete them show up here then.</p>}
        </Fold>
      )}
      {s.entry.state === "merged" && (
        <Fold id="manage" state={s.paused ? "wait" : "done"} title="Publishing" value={s.paused ? "Paused" : "On"} open={Boolean(s.paused)}>
          <Manage key={s.name} s={s} />
        </Fold>
      )}
    </section>
  );
}

const access = (s: ProjectStatus) => s.app.running ? "Checking" : s.app.reaches === null ? "Not checked" : s.app.reaches ? "Works" : "No access";
const HISTORY = 6;
const short = (iso: string) => {
  const d = new Date(iso);
  const today = d.toDateString() === now.value.toDateString();
  return today ? `Today, ${clock(d)}` : d.toLocaleDateString("en", { day: "numeric", month: "short", ...(d.getFullYear() === now.value.getFullYear() ? {} : { year: "numeric" }) });
};

function Facts({ i, h }: { i: Item; h: HubView | null }) {
  const { s } = i;
  const r = s.release;
  const { signed, to } = shipping(h, s);
  const mode = releaseMode(s);
  const releases = r.auto === "daily" ? `Every ${dailyWord(now.value) === "tonight" ? "night" : "day"} at ${clock(nextDaily(now.value))}` : r.auto === "push" ? "After each push" : mode?.label === "Tag key" ? "By its own workflow" : "When you release";
  return (
    <div class="two">
      <section class="sec">
        <div class="spread">
          <h2 class="heading">How it ships</h2>
          <button type="button" class="btn quiet small" onClick={() => openProject(s.name, "settings")}>Change</button>
        </div>
        <dl class="pairs">
          <div><dt>Releases</dt><dd title={mode?.detail}>{releases}</dd></div>
          <div><dt>Signed with</dt><dd>{signed}</dd></div>
          <div><dt>Goes to</dt><dd>{to}</dd></div>
          <div><dt>Hub access</dt><dd class={s.app.reaches ? "good" : s.app.reaches === false ? "wrong" : ""}>{access(s)}</dd></div>
          {r.head && <div><dt>Latest commit</dt><dd><a href={r.head.url} target="_blank" rel="noopener noreferrer" title={r.head.subject} class="mono">{r.head.sha.slice(0, 7)}</a></dd></div>}
          {s.shares?.length ? <div><dt>Shares releases with</dt><dd>{s.shares.join(", ")}</dd></div> : null}
        </dl>
      </section>
      <section class="sec">
        <h2 class="heading">Published</h2>
        {r.history.length ? (
          <ul class="pairs num">
            {r.history.slice(0, HISTORY).map((x) => <li key={x.tag}><a href={x.url} target="_blank" rel="noopener noreferrer"><b>{version(x.tag)}</b></a><span class="muted">{short(x.at)}</span></li>)}
          </ul>
        ) : <p class="muted">{r.unavailable ? "GitHub did not return the releases." : "No releases yet."}</p>}
        {r.latest && !r.latest.byHub && <p class="muted small">The hub did not publish {version(r.latest.tag)}.</p>}
      </section>
    </div>
  );
}

function Trouble({ s }: { s: ProjectStatus }) {
  const r = s.release;
  if (r.unavailable || r.unverified) return <Note tone="warn">GitHub did not return enough to verify this release. Refresh before you release again.</Note>;
  if (r.failure) return <div data-step="failure"><Note tone="error" title={r.failure.step}><span>{r.failure.reason}</span><a href={r.failure.url} target="_blank" rel="noopener noreferrer">Failed job</a></Note></div>;
  if (r.draft?.note) return <Note tone="error" title={`The hub will not publish the draft ${r.draft.tag}`}><span>{r.draft.note}</span><a href={r.draft.url} target="_blank" rel="noopener noreferrer">Open the draft</a></Note>;
  if (r.failedBuild) return <Note tone="warn" title={`The build of ${r.failedBuild.tag} failed`}><span>It opened no draft, so the hub had nothing to publish. {r.atHead ? "Run it again on GitHub or push a fix." : "The next version replaces it."}</span><a href={r.failedBuild.url} target="_blank" rel="noopener noreferrer">Open the run</a></Note>;
  return null;
}

function Page({ i }: { i: Item }) {
  const { s } = i;
  const h = hub.value;
  const ref = useRef<HTMLElement>(null);
  const [tagged, setTagged] = useState<string | null>(null);
  const [info, setInfo] = useState<InspectView | null>(null);
  const r = s.release;
  const open = !s.unreadable && projectSteps(s).some((x) => x.state !== "done" && (x.id === "setup" || x.id === "protect" || x.id === "entry"));
  const settings = focus.value === "settings";
  const read = () => inspect(s.repo).then(setInfo, () => undefined);
  useEffect(() => {
    setInfo(null);
    if (open) void read();
  }, [open, s.repo]);
  const at: Focus | null = focus.value;
  useEffect(() => {
    if (!at || at === "settings") return;
    focus.value = null;
    if (at === "release") return;
    const part = ref.current?.querySelector<HTMLElement>(`[data-step="${at === "config" ? "entry" : at}"]`);
    if (!part) return;
    if (part instanceof HTMLDetailsElement) part.open = true;
    (part.querySelector<HTMLElement>("summary") ?? part).focus({ preventScroll: true });
    part.scrollIntoView({ block: "center" });
  }, [at]);
  if (settings) return <article class="sheet" ref={ref}><ReleaseSettings key={s.repo} s={s} onClose={() => (focus.value = null)} /></article>;
  const moving = inFlight(s) ?? tagged;
  const calm = i.lane === "calm" || i.lane === "paused";
  const flow = flowOf(s.repo);
  return (
    <article class="sheet" aria-labelledby="project-title" ref={ref}>
      <div class="head-of">
        <Logo s={s} />
        <div>
          <h1 id="project-title">{s.name}</h1>
          <p class="muted">{i.lane === "waiting" && !i.approve ? i.summary.title : says(i)} · {KIND[s.kind] ?? s.kind}</p>
        </div>
        <Out href={s.url} class="btn secondary">{projectTitle(s) === s.repo ? "Open on GitHub" : s.repo}</Out>
      </div>
      {s.unreadable ? (
        <Note tone="error" title={`GitHub did not show ${s.repo}`}><span>{s.unreadable} If the repository was renamed or deleted, change or remove its entry in the hub's tapster.yml.</span></Note>
      ) : <>
        {flow && <Outcome flow={flow} />}
        {info?.setup && <MergeSetup repo={s.repo} setup={info.setup} base={info.defaultBranch} onMerged={async () => { await Promise.all([read(), statusOf(s.repo, s.name)]); }} />}
        <Ship key={s.name} i={i} onTagged={setTagged} />
        {s.paused && <p class="muted">The hub skips {s.repo} until you resume publishing. Existing releases stay available.</p>}
        <Trouble s={s} />
        {!calm && <Way i={i} h={h} />}
        {moving && !s.paused && !r.unavailable && <Follow key={`${moving}:${r.draft?.id}`} s={s} tag={moving} />}
        {!calm && r.notes && r.notes.length > 0 && (
          <section class="sec">
            <h2 class="heading">Release notes</h2>
            <ul class="notes">{r.notes.map((n) => <li key={n.text}><span class={n.kind === "Breaking" ? "wrong" : "muted"}>{n.kind}</span><span>{n.text}</span></li>)}</ul>
          </section>
        )}
        <Facts i={i} h={h} />
        <Checks s={s} info={info} />
      </>}
    </article>
  );
}

export function Project() {
  if (!list.value) return <Reading />;
  const rows = ORDER.flatMap((lane) => list.value!.filter((i) => i.lane === lane));
  const current = rows.find((i) => i.s.name === selectedPackage.value) ?? rows[0];
  if (!current) return null;
  return (
    <div class="desk">
      <List rows={rows} current={current} />
      <Page key={current.s.name} i={current} />
    </div>
  );
}
