import { useEffect, useRef, useState } from "preact/hooks";
import type { ConfigView, EntryCheck, Problem as ProblemView, ProjectStatus } from "../contract";
import { capFirst } from "../steps";
import { post } from "./api";
import { confirm } from "./confirm";
import { hub, hubName, problemOf, say, statusOf } from "./state";
import { CertificateSettings } from "./certificates";
import { SparkleSettings } from "./keys";
import { Busy, DiffBlock, Icon, Note, Out, Problem, ofProject } from "./ui";

type Opened = { pr: string; head: string; entry: string };

const target = (s: ProjectStatus) => ({ hub: hubName.value, name: s.name, repo: s.repo });

function Editor({ s, c, onDone, onCancel }: { s: ProjectStatus; c: ConfigView; onDone: (problem: ProblemView | null) => void; onCancel: () => void }) {
  const [text, setText] = useState(c.entry);
  const [check, setCheck] = useState<EntryCheck>({ before: c.entry, problem: null, same: true });
  const [checking, setChecking] = useState(false);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);
  useEffect(() => {
    const n = ++asked.current;
    if (text === c.entry) {
      setChecking(false);
      setCheck({ before: c.entry, problem: null, same: true });
      return;
    }
    setChecking(true);
    const timer = window.setTimeout(async () => {
      try {
        const r = await post<EntryCheck>("/api/projects/entry/check", { ...target(s), entry: text });
        if (n === asked.current) setCheck(r);
      } catch (e) {
        if (n === asked.current) setCheck({ before: c.entry, problem: problemOf(e), same: false });
      } finally {
        if (n === asked.current) setChecking(false);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [text]);
  const id = `entry-${s.name}`;
  const bad = !checking && check.problem;
  const ready = !checking && !check.problem && !check.same;
  const land = async () => {
    if (check.identityChange && !(await confirm("Approve the new signing identity?", <p>{check.identityChange}</p>, "Approve identity"))) return;
    if (!(await confirm(`Merge the entry of ${s.name} into the hub?`, <p>tapster merges the change to the entry of {s.name} into the hub's main. The hub publishes from main on its next run.</p>, "Merge"))) return;
    setBusy(true);
    try {
      const opened = await post<Opened>("/api/projects/entry/propose", { ...target(s), entry: text, before: check.before });
      await post("/api/projects/entry/merge", { ...target(s), entry: opened.entry, before: check.before, approveIdentity: !!check.identityChange, sha: opened.head });
      say("ok", `Merged the change to the entry of ${s.name}.`);
      onDone(null);
    } catch (e) {
      onDone(problemOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="stack tight">
      <div class="field">
        <label for={id}>The entry of {s.name}</label>
        <textarea
          id={id}
          class="input mono entry-edit"
          rows={Math.min(28, text.split("\n").length + 2)}
          value={text}
          onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)}
          spellcheck={false}
          autoComplete="off"
          aria-invalid={bad ? "true" : undefined}
          aria-describedby={`${id}-hint`}
        />
        <span class={bad ? "hint bad" : "hint"} id={`${id}-hint`} role="status">
          {checking ? "Checking the entry as part of the hub's tapster.yml." : check.problem ? `${capFirst(check.problem.reason)}. ${check.problem.fix}` : check.same ? "Nothing changed yet." : "The hub accepts this entry."}
        </span>
      </div>
      <div class="row">
        <button type="button" class="btn secondary small" aria-expanded={show} onClick={() => setShow(!show)}>
          {show ? "Hide the change" : "Show the change"}
        </button>
        <Busy busy={busy} holds={ofProject(s, (p) => p.config)} class="btn primary small" disabled={!ready} onClick={land}>
          {!busy && <Icon name="pr" />}
          Propose and merge
        </Busy>
        <button type="button" class="btn quiet small" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
      {show && <DiffBlock before={check.before} after={text} label={`The change to the entry of ${s.name} against main`} />}
      <p class="muted small">tapster opens a pull request on {hubName.value} that changes only these lines. It checks that pull request again and merges it with your GitHub sign-in.</p>
    </div>
  );
}

export function Configuration({ s, onStatus }: { s: ProjectStatus; onStatus: (s: ProjectStatus) => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const c = s.config;
  if (!c) return null;
  const refresh = async () => {
    const next = await statusOf(s.repo, s.name).catch(() => null);
    if (next) onStatus(next);
  };
  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await f();
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setBusy(false);
      await refresh();
    }
  };
  const approve = () =>
    confirm(
      c.identityChange ? "Approve the new signing identity and merge?" : `Merge the update of ${s.name} into the hub?`,
      <>
        {c.identityChange && <p><strong>{c.identityChange}</strong></p>}
        <p>tapster merges the change to the entry of {s.name} into the hub's main. The hub publishes from main on its next run.</p>
      </>,
      c.identityChange ? "Approve identity and merge" : "Merge",
    );
  const land = (opened: () => Promise<{ head: string | null; entry: string | null }>) =>
    act(async () => {
      const { head, entry } = await opened();
      await post("/api/projects/entry/merge", { ...target(s), entry, before: c.entry, approveIdentity: !!c.identityChange, sha: head });
      say("ok", `Merged the update of ${s.name}.`);
    });
  const propose = async () => (await approve()) && land(() => post<Opened>("/api/projects/entry/propose", { ...target(s), entry: c.update, before: c.entry }));
  const merge = async () => (await approve()) && land(async () => c.pending!);
  const p = c.pending;
  const h = hub.value;
  const certificateProject = h?.packages.find((p) => p.name === s.name && p.repo === s.repo && p.macos);
  return (
    <section data-step="config" class="stack tight config" aria-labelledby={`config-${s.name}`}>
      <div class="spread">
        <h3 id={`config-${s.name}`} class="section-title">
          Configuration
        </h3>
        {!editing && !p && (
          <button type="button" class="btn quiet small" onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
      </div>
      <p class="muted small">
        Only you can change what the hub signs. The GitHub App cannot edit the entry in {hubName.value}.
      </p>
      {editing ? (
        <Editor
          s={s}
          c={c}
          onCancel={() => setEditing(false)}
          onDone={(trouble) => {
            setEditing(false);
            setProblem(trouble);
            void refresh();
          }}
        />
      ) : (
        <details class="entry-source">
          <summary><Icon name="file" /> View entry in tapster.yml</summary>
          <pre class="block" tabIndex={0} aria-label={`The entry of ${s.name}`}>{c.entry}</pre>
        </details>
      )}
      {!editing && p && (
        <Note tone="info" title="An update waits in a pull request">
          {p.entry ? (
            <>
              {c.identityChange && <strong>{c.identityChange}</strong>}
              <span>It changes only these lines of the entry. tapster checks it again and merges it with your GitHub sign-in.</span>
              <DiffBlock before={c.entry} after={p.entry} label={`The update of ${s.name}`} />
            </>
          ) : (
            <span>tapster cannot merge it from here: {p.blocked}</span>
          )}
          <div class="row">
            {p.entry && p.head && (
              <Busy busy={busy} holds={ofProject(s, (p) => p.config)} class="btn primary small" onClick={merge}>
                {!busy && <Icon name="pr" />}
                Merge the update
              </Busy>
            )}
            <Out href={p.pr} class={p.entry ? "btn secondary small" : "btn primary small"}>
              {p.entry ? "Review on GitHub" : "Review and merge on GitHub"}
            </Out>
          </div>
        </Note>
      )}
      {!editing && !p && c.update && (
        <Note tone="info" title="Review the proposed configuration">
          <span>tapster read this from {c.from.join("; ")}. Check the changes below before you merge them.</span>
          {c.identityChange && <strong>{c.identityChange}</strong>}
          <DiffBlock before={c.entry} after={c.update} label={`The update tapster proposes for ${s.name}`} />
          <div class="row">
            <Busy busy={busy} holds={ofProject(s, (p) => p.config)} class="btn primary small" onClick={propose}>
              {!busy && <Icon name="pr" />}
              Merge the update
            </Busy>
          </div>
        </Note>
      )}
      {!editing && c.manual.length > 0 && (
        <Note tone="warn" title="Write these in the entry by hand">
          <ul class="log">
            {c.manual.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </Note>
      )}
      <Problem problem={problem} />
      {!editing && !p && h && certificateProject && <CertificateSettings key={`${h.name}:${s.name}:${certificateProject.certificate ?? "default"}`} h={h} project={certificateProject} onDone={() => void refresh()} />}
      {!editing && !p && h && certificateProject && <SparkleSettings h={h} project={certificateProject} />}
    </section>
  );
}
