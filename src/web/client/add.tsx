import type { ComponentChildren } from "preact";
import { signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { AddOptionsView, AddView, DiffView, InspectView, OwnProject, Problem as ProblemView, ProjectStatus, SetupPull } from "../contract";
import { type OneGo, addInOneGo } from "../oneclick";
import { notes } from "../steps";
import { post } from "./api";
import { CertificateChoice, validCertificateLabel } from "./certificates";
import { confirm } from "./confirm";
import { Logo } from "./look";
import { adding, go, hub, hubName, loadHub, loadOwned, openProject, owned, problemOf, recall, remember, say, statusError, statusOf, statuses } from "./state";
import { KIND } from "./status";
import { Badge, Busy, DiffBlock, Icon, Mark, Note, Problem, Out, Spinner } from "./ui";

export const inspect = (repo: string) => post<InspectView>("/api/projects/inspect", { hub: hubName.value, repo });

// What tapster did or still does to a repository. It outlives the form, so leaving the page stops nothing and hides nothing.
export type Flow = { hub: string; repo: string; name: string; run: OneGo | null; added: AddView | null; busy: boolean };
const flows = signal<Record<string, Flow>>({});
export const flowOf = (repo: string): Flow | null => {
  const flow = flows.value[repo.toLowerCase()];
  return flow?.hub === hubName.value ? flow : null;
};
const setFlow = (repo: string, next: Partial<Flow> | null) => {
  const key = repo.toLowerCase();
  const { [key]: old, ...rest } = flows.value;
  flows.value = next ? { ...rest, [key]: { ...(old ?? { hub: hubName.value!, repo, name: "", run: null, added: null, busy: false }), ...next } } : rest;
};

function Switch({ checked, onChange, title, children }: { checked: boolean; onChange: (v: boolean) => void; title: string; children: ComponentChildren }) {
  return (
    <label class="switch">
      <input type="checkbox" checked={checked} onChange={(e) => onChange((e.currentTarget as HTMLInputElement).checked)} />
      <span>
        <strong>{title}</strong>
        <span>{children}</span>
      </span>
    </label>
  );
}

const CHANGE: Record<DiffView["files"][number]["change"], { label: string; tone?: "next" | "warn" }> = {
  create: { label: "New", tone: "next" },
  update: { label: "Changed", tone: "warn" },
  same: { label: "No changes" },
};

function Diff({ view }: { view: DiffView }) {
  return (
    <div class="stack tight files">
      {view.files.map((f) => (
        <details class="file" key={f.path} open={f.change !== "same"}>
          <summary>
            <Icon name="file" />
            <code>{f.path}</code>
            <Badge tone={CHANGE[f.change].tone}>{CHANGE[f.change].label}</Badge>
          </summary>
          {f.before === null ? (
            <pre class="block diff" tabIndex={0}>
              {f.after}
            </pre>
          ) : (
            <DiffBlock before={f.before} after={f.after} />
          )}
        </details>
      ))}
    </div>
  );
}

export function MergeSetup({ repo, setup, base, onMerged }: { repo: string; setup: SetupPull; base: string; onMerged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const merge = async () => {
    if (!(await confirm("Merge the release files?", <p>tapster merges the pull request into {base} of {repo} with your GitHub sign-in.</p>, "Merge"))) return;
    setBusy(true);
    setProblem(null);
    try {
      await post("/api/projects/setup/merge", { repo, number: setup.number, sha: setup.head });
      say("ok", `Merged the release files of ${repo}.`);
      await onMerged();
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="stack tight box" aria-labelledby="release-files">
      <h3 id="release-files" class="section-title">Release files</h3>
      <span class="muted small">A pull request brings tapster's release files to {base}.</span>
      <Problem problem={problem} />
      <div class="row">
        <Busy busy={busy} class="btn primary" onClick={() => void merge()}>
          Merge the release files
        </Busy>
        <Out class="btn secondary" href={setup.url}>Review on GitHub</Out>
      </div>
    </section>
  );
}

const ONE_GO = "tapster.oneGo";

function AddForm({ info, hubName, status, onBusy, onAdded, onFailed, onOneGo, onCancel }: {
  info: InspectView; hubName: string; status: ProjectStatus | null; onBusy: (busy: boolean) => void;
  onAdded: (a: AddView) => Promise<void>; onFailed: (p: ProblemView) => void; onOneGo: (o: AddOptionsView) => void; onCancel: (() => void) | null;
}) {
  const [workflow, setWorkflow] = useState(info.workflow ?? "release.yml");
  const [autoTag, setAutoTag] = useState(status?.release.autoTag ?? false);
  const [auto, setAuto] = useState<AddOptionsView["auto"]>(info.auto ?? null);
  const [dependabot, setDependabot] = useState(false);
  const [strict, setStrict] = useState(false);
  const [force, setForce] = useState(false);
  const [certificate, setCertificate] = useState<string | null>(null);
  const [oneGo, setOneGo] = useState(recall(ONE_GO) !== "0");
  const [preview, setPreview] = useState<DiffView | null>(null);
  const previewId = useRef(0);
  const [busy, setBusy] = useState<"add" | "preview" | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const noWorkflow = info.kind === "go" && info.workflows.length === 0;
  const automatic = auto === "daily" || auto === "push";
  const macosOffered = info.macos !== false || (info.kind === "bun" && force);
  const certificateOffered = macosOffered && !info.inHub && !info.proposed;
  const h = hub.value;
  const badCertificate = certificateOffered && !validCertificateLabel(certificate);
  const options = { workflow, autoTag: automatic || (auto !== "off" && autoTag), auto, dependabot, strict, force, ...(certificateOffered && certificate ? { certificate } : {}) };
  const shares = info.shares ?? [];
  // A second package needs its files added to the existing workflow by hand first, so it is not added in one go.
  const offered = !info.proposed && !info.inHub && (!status || status.entry.state === "missing") && shares.length === 0;
  const inOneGo = offered && oneGo;
  // A project in the hub has shown its diff already, so one click applies it.
  const merges = info.inHub;
  useLayoutEffect(() => { previewId.current++; setPreview(null); }, [workflow, autoTag, auto, dependabot, strict, force, certificate]);
  const act = async (what: "add" | "preview", f: () => Promise<void>) => {
    setBusy(what);
    if (what === "add") onBusy(true);
    setProblem(null);
    try {
      await f();
    } catch (e) {
      setProblem(problemOf(e));
      if (what === "add") {
        setPreview(null);
        onFailed(problemOf(e));
      }
    } finally {
      if (what === "add") onBusy(false);
      setBusy(null);
    }
  };
  const add = async () => {
    if (dependabot && !(await confirm("Allow writers on Dependabot branches?", <p>Anyone with write access to {info.repo}, including the hub App, could run workflows on dependabot/** branches. This changes GitHub rules even if the next step fails.</p>, "Allow exception"))) return;
    if (inOneGo) return onOneGo(options);
    return act("add", async () => {
      const added = await post<AddView>("/api/projects/add", { hub: hubName, repo: info.repo, snapshot: preview!.snapshot, options });
      let stopped: ProblemView | null = null;
      if (merges && added.setup) {
        try {
          await post("/api/projects/setup/merge", { repo: info.repo, number: added.setup.number, sha: added.setup.head });
        } catch (e) {
          stopped = problemOf(e);
        }
      }
      await onAdded(added);
      if (stopped) onFailed(stopped);
    });
  };
  const toggle = (on: boolean) => {
    setOneGo(on);
    remember(ONE_GO, on ? null : "0");
  };
  return (
    <>
      <dl class="facts">
        <dt>Kind</dt>
        <dd>{KIND[info.kind]}</dd>
        <dt>Branch</dt>
        <dd class="mono">{info.defaultBranch}</dd>
        <dt>Repository</dt>
        <dd>
          {info.private ? "Private" : "Public"}, {info.protected ? "protected by tapster's rulesets" : "not protected yet"}
        </dd>
        <dt>Hub</dt>
        <dd>{info.inHub ? "Already in the hub" : info.proposed ? "Proposed, waiting for you to merge" : "Not in the hub yet"}</dd>
      </dl>
      {shares.length > 0 && (
        <Note tone="info" title={`A new package of ${info.repo}: ${info.name}`}>
          <span>
            The hub publishes {shares.join(" and ")} from {info.repo} already. {info.name} shares its releases: every release must carry the files of each package and the hub holds a draft until it does.
            {info.releaseFlow === "missing" ? "" : " tapster keeps the release workflow as it is and lists what it must add for the app."}
          </span>
        </Note>
      )}
      {info.private && (
        <Note tone="warn" title="This repository is private">
          <span>The hub can publish it, but Homebrew, Scoop, apt and dnf users can only install from public projects. Its rulesets need a paid plan; without them the hub refuses it unless you accept the risk with protection: off.</span>
        </Note>
      )}
      {macosOffered && !info.apple && !certificate && <Note tone="info" title="The hub has no default Apple credentials">{certificateOffered ? "Choose an app-specific certificate below to include macOS builds or store the default under Apple certificate in Settings." : "Store the default under Apple certificate in Settings or choose a certificate for this project in Optional extras."}</Note>}
      <div class="stack tight">
        <h3 class="section-title">{status ? "Release settings" : "Options"}</h3>
        {certificateOffered && h && <>
          <CertificateChoice h={h} id="add-certificate" value={certificate} onChange={setCertificate} />
          {certificate && <p class="muted small">After merging the hub entry, store certificate {certificate} and any missing notarization key in Optional extras → Certificates for single apps before publishing.</p>}
        </>}
        {info.kind === "go" &&
          (noWorkflow ? (
            <Note tone="error" title="No workflow runs GoReleaser">
              <span>tapster edits the workflow that runs goreleaser/goreleaser-action. Add one to .github/workflows first.</span>
            </Note>
          ) : (
            <div class="field">
              <label for="workflow">The workflow that runs GoReleaser</label>
              <select id="workflow" class="input" value={workflow} onChange={(e) => setWorkflow((e.currentTarget as HTMLSelectElement).value)}>
                {info.workflows.map((w) => (
                  <option key={w} value={w}>
                    .github/workflows/{w}
                  </option>
                ))}
              </select>
            </div>
          ))}
        {info.kind !== "go" && info.releaseFlow === "other" && shares.length === 0 && (
          <Switch checked={force} onChange={setForce} title="Replace the existing release workflow">
            .github/workflows/release.yml exists and tapster does not recognize it. Without this, tapster only adds the step that rings the hub, if the workflow opens a draft release.
          </Switch>
        )}
        <div class="field">
          <label for="auto-release">Release mode</label>
          <select id="auto-release" class="input" value={auto ?? "keep"} onChange={(e) => {
            const mode = (e.currentTarget as HTMLSelectElement).value;
            setAuto(mode === "keep" ? null : mode as "daily" | "push" | "off");
          }}>
            {!info.auto && <option value="keep">Keep the current release process</option>}
            <option value="daily">Automatic, once a day</option>
            <option value="push">Automatic, on push</option>
            <option value="off">Manual</option>
          </select>
          <p class="muted small">Daily checks at 03:23 UTC. Push checks follow the path filters in tapster-auto.yml on the default branch. If GitHub skips a push, use Run workflow to check it now. Tapster picks the version from commits and project rules. GitHub environment approvals still apply. For a major release, choose major in Run workflow or add a Release: major trailer.</p>
        </div>
        {!automatic && auto !== "off" && (
          <Switch checked={autoTag} onChange={setAutoTag} title="Let the release workflow push tags">
            For workflows that decide the version and tag by themselves. tapster adds a deploy key that only the default branch's release environment can use; the rulesets let deploy keys tag.
          </Switch>
        )}
        {info.policy === "dependabot" && <Switch checked={strict} onChange={(v) => { setStrict(v); setDependabot(false); }} title="Restore strict branch coverage">Block writes to dependabot/** under the same rules as every other branch.</Switch>}
        {(!info.policy || info.policy === "dependabot") && <Switch checked={dependabot} onChange={(v) => { setDependabot(v); setStrict(false); }} title="Allow Dependabot branches">
          {info.dependabot ? "This project uses Dependabot. " : ""}Branches named dependabot/... stay open to anything with write access, the hub's App included, so a stolen App key could run your workflows on its own code there.
        </Switch>}
        {info.policy === "on" && <p class="muted small">Strict branch coverage. Review a policy change in the project before allowing Dependabot branches.</p>}
      </div>
      <div class="stack tight">
        <h3 class="section-title">What tapster does</h3>
        <ul class="checks">
          <li>
            <Icon name="right" />
            <span>{shares.length > 0 && info.releaseFlow !== "missing" ? "Keeps the release workflow as it is and lists the steps it needs for the app: build it signed ad hoc, pack it, add its checksum, attest it and ring the hub once every file is on the draft." : info.kind === "go" ? `Edits .goreleaser.yaml and .github/workflows/${workflow}: drafts instead of releases, an attestation step and the step that rings the hub.` : "Writes .github/workflows/release.yml: build, attest, open a draft and ring the hub."}{inOneGo ? "" : merges ? " tapster merges them through a pull request." : " A pull request brings the files to the project."}</span>
          </li>
          <li>
            <Icon name="right" />
            <span>Checks branch and tag rules on {info.repo}. {dependabot ? "Writers can change dependabot/** branches." : info.policy === "dependabot" && !strict ? "Keeps the current Dependabot setting." : "Covers all branches."}</span>
          </li>
          <li>
            <Icon name="right" />
            <span>{status && status.entry.state !== "missing" ? `Keeps the project's entry in ${hubName} as it is.` : shares.length > 0 ? `Proposes an entry for ${info.name} to ${hubName} as a pull request; the entries of ${shares.join(" and ")} stay as they are.` : `Proposes the project's entry to ${hubName} as a pull request.`}</span>
          </li>
          {(automatic || (autoTag && auto !== "off")) && (
            <li>
              <Icon name="right" />
              <span>Adds the deploy key "tapster tags" and a release environment.</span>
            </li>
          )}
          {auto && (
            <li>
              <Icon name="right" />
              <span>{automatic ? "Writes tapster-auto.yml to analyze versions and push release tags without per-release approval." : "Disables tapster's automatic release workflow. The existing tag key and repository rules are kept."}</span>
            </li>
          )}
          {inOneGo && (
            <li>
              <Icon name="right" />
              <span>Merges its pull request into {info.defaultBranch}, then the hub entry, with your GitHub sign-in. It stops at the first step that fails.</span>
            </li>
          )}
        </ul>
      </div>
      {offered && (
        <Switch checked={oneGo} onChange={toggle} title="Add and merge in one go">
          Turn it off to approve each merge yourself. This browser remembers your choice. Review the changes first if you want to see them before anything happens.
        </Switch>
      )}
      {preview && (preview.files.some((f) => f.change !== "same") ? <Diff view={preview} /> : <span class="row muted"><Icon name="check" /> The release files need no change.</span>)}
      <Problem problem={problem} />
      <div class="row">
        {(preview || inOneGo) && (
          <Busy busy={busy === "add"} class="btn primary" onClick={add} disabled={noWorkflow || badCertificate || busy !== null}>
            {inOneGo ? "Add and merge" : merges ? "Update and merge" : status ? "Update the project" : `Add to ${hubName}`}
          </Busy>
        )}
        {!preview && (
          <Busy busy={busy === "preview"} class={inOneGo ? "btn secondary" : "btn primary"} disabled={noWorkflow || badCertificate || busy !== null} onClick={() => act("preview", async () => {
            const id = ++previewId.current;
            const view = await post<DiffView>("/api/projects/preview", { hub: hubName, repo: info.repo, options });
            if (id === previewId.current) setPreview(view);
          })}>
            <Icon name="eye" />
            Review the changes
          </Busy>
        )}
        {onCancel && (
          <button type="button" class="btn quiet" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </>
  );
}

function RunSteps({ run }: { run: OneGo }) {
  const stopped = run.steps.find((x) => x.state === "attention");
  return (
    <section class="stack tight" aria-labelledby="one-go">
      <h3 id="one-go" class="section-title">
        In one go
      </h3>
      <ol class="checks" aria-live="polite">
        {run.steps.map((x) => (
          <li key={x.id}>
            <Mark state={x.state} />
            <span class="stack tight grow">
              <span>{x.label}</span>
              {x.problem && <Problem problem={x.problem} />}
            </span>
          </li>
        ))}
      </ol>
      {stopped && <p class="muted small">tapster stopped there and did nothing after it. Open the project to finish it by hand.</p>}
    </section>
  );
}

export function Outcome({ flow }: { flow: Flow }) {
  const { run, added, busy, repo } = flow;
  const lines = added ? notes(added.lines) : [];
  return (
    <section class="stack tight box" aria-label={`What tapster did in ${repo}`}>
      {run && <RunSteps run={run} />}
      {!run && busy && <p class="row" role="status"><Spinner /> Preparing {repo}</p>}
      {added && !run && <Note tone="ok" title={`tapster prepared ${repo}`} />}
      {lines.length > 0 && (
        <details class="more" open={lines.some((n) => n.block)}>
          <summary>What changed</summary>
          <ul class="checks small">
            {lines.map((n, i) => (
              <li key={i}>
                <Icon name="right" />
                <span class="stack tight grow">
                  <span class="muted">{n.text}</span>
                  {n.block && <pre class="block" tabIndex={0}>{n.block}</pre>}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {!busy && <div class="row"><button type="button" class="btn quiet small" onClick={() => setFlow(repo, null)}>Dismiss</button></div>}
    </section>
  );
}

// Reads a repository, shows the options and applies them. name: one package of a repository that publishes several.
function Prepare({ repo, name, status, onDone, onCancel }: { repo: string; name?: string; status: ProjectStatus | null; onDone: (name: string) => void; onCancel: () => void }) {
  const [info, setInfo] = useState<InspectView | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const flow = flowOf(repo);
  const read = async () => {
    try {
      const next = await inspect(repo);
      setInfo(next);
      return next;
    } catch (e) {
      setProblem(problemOf(e));
      return null;
    }
  };
  useEffect(() => void read(), [repo]);
  const settle = async (added: AddView) => {
    setFlow(repo, { added });
    void loadOwned(true).catch(() => undefined);
    void loadHub();
    const s = await statusOf(repo, name).catch(() => null) ?? await statusOf(repo).catch(() => null);
    setFlow(repo, { busy: false });
    if (s && s.entry.state !== "missing") onDone(s.name);
  };
  const oneGo = async (options: AddOptionsView) => {
    if (!info || !hubName.value) return;
    if (!(await confirm(`Add ${repo} and merge its hub entry?`, <p>tapster merges its release files into {info.defaultBranch} and the entry into the hub's main.</p>, "Add and merge"))) return;
    setFlow(repo, { busy: true, run: null, added: null });
    const done = await addInOneGo(post, { hub: hubName.value, info, options }, (run) => setFlow(repo, { run, ...(run.added ? { added: run.added } : {}) }));
    if (done.done) say("ok", `Added ${repo} and merged its hub entry.`);
    if (done.added) return settle(done.added);
    setFlow(repo, { busy: false });
    void loadHub();
    void read();
  };
  return (
    <>
    {flow && (flow.busy || (flow.run && !flow.added)) && <Outcome flow={flow} />}
    <div class="stack" hidden={flow?.busy}>
      <Problem problem={problem} />
      {!info ? !problem && <p class="row muted" role="status"><Spinner /> Reading the project from GitHub</p>
        : info.setup ? <MergeSetup repo={repo} setup={info.setup} base={info.defaultBranch} onMerged={async () => {
            await read();
            const s = await statusOf(repo, name).catch(() => null);
            if (s && s.entry.state !== "missing") onDone(s.name);
          }} />
        : <AddForm
            info={info}
            hubName={hubName.value!}
            status={status}
            onBusy={(busy) => setFlow(repo, busy ? { busy, run: null, added: null } : { busy })}
            onAdded={settle}
            onOneGo={(o) => void oneGo(o)}
            onFailed={(p) => {
              setProblem(p);
              say("error", p.reason);
              void read();
            }}
            onCancel={onCancel}
          />}
    </div>
    </>
  );
}

export function ReleaseSettings({ s, onClose }: { s: ProjectStatus; onClose: () => void }) {
  return (
    <>
      <div class="head-of">
        <Logo s={s} />
        <div>
          <h1>Release settings</h1>
          <p class="muted">{s.repo}</p>
        </div>
        <button type="button" class="btn secondary" onClick={onClose}><Icon name="back" />Back</button>
      </div>
      <Prepare repo={s.repo} name={s.name} status={s} onDone={onClose} onCancel={onClose} />
    </>
  );
}

function Own({ p }: { p: OwnProject }) {
  const name = p.adds ?? p.repo.split("/")[1]!;
  const open = () => go(`/projects?${new URLSearchParams({ add: p.repo, ...(p.adds ? { name: p.adds } : {}) })}`);
  return (
    <li class="line own">
      <Logo s={{ repo: p.repo, name }} />
      <div>
        {p.kind ? <button type="button" class="open" onClick={open}>{name}</button> : <span class="open">{name}</span>}
        <p class="muted">{p.kind ? `${KIND[p.kind]}${p.adds ? `, a new package of ${p.repo}` : ""}` : p.why}</p>
      </div>
      {p.kind && <button type="button" class="btn secondary small" onClick={open} aria-label={`Add ${p.adds ?? p.repo}`}>Add</button>}
    </li>
  );
}

function Choose() {
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [reading, setReading] = useState(false);
  const name = hubName.value;
  const kept = owned.value?.hub === name ? owned.value : null;
  const listed = statuses.value?.hub === name ? statuses.value.list : null;
  const read = async (fresh: boolean) => {
    setReading(true);
    setProblem(null);
    await loadOwned(fresh).catch((e) => setProblem(problemOf(e)));
    setReading(false);
  };
  useEffect(() => {
    if (!kept || Date.now() - kept.at > 60_000) void read(false);
  }, [name]);
  const known = new Set((listed ?? []).map((s) => s.repo.toLowerCase()));
  // A repository with an app the hub does not list yet stays offered, though it is in the hub.
  const inHub = (p: OwnProject) => !p.adds && (known.has(p.repo.toLowerCase()) || p.inHub || p.proposed !== null);
  const projects = kept?.view.projects.filter((p) => !inHub(p)) ?? [];
  const ready = projects.filter((p) => p.kind);
  const other = projects.filter((p) => !p.kind);
  return (
    <>
      <div class="spread">
        <h1 class="title">{listed?.length === 0 ? "Add your first project" : "Add a project"}</h1>
        <button type="button" class="btn secondary" onClick={() => void read(true)} disabled={reading}><Icon name="refresh" spin={reading} />Refresh</button>
      </div>
      <Problem problem={problem ?? statusError.value} />
      {!kept && !problem && <p class="row muted" role="status"><Spinner /> Reading your repositories from GitHub</p>}
      {kept && <>
        {kept.view.unread > 0 && <p role="status">GitHub did not show {kept.view.unread} {kept.view.unread === 1 ? "repository" : "repositories"}. Refresh to try again.</p>}
        {ready.length > 0 ? (
          <section class="group" aria-label="Ready to add"><ul class="lines">{ready.map((p) => <Own key={`${p.repo} ${p.adds ?? ""}`} p={p} />)}</ul></section>
        ) : kept.view.unread === 0 && <p class="muted">{kept.view.projects.length ? "Every repository tapster can publish is in the hub already." : "You have no repositories of your own on GitHub yet."}</p>}
        {other.length > 0 && (
          <details class="fold others">
            <summary><span>{other.length} other {other.length === 1 ? "repository" : "repositories"} tapster cannot publish yet</span><Icon name="down" /></summary>
            <ul class="lines">{other.map((p) => <Own key={p.repo} p={p} />)}</ul>
          </details>
        )}
        <p class="muted small">Forks and archived repositories are not listed.{kept.view.truncated ? " Only the 1,000 repositories you pushed to last are." : ""}</p>
      </>}
    </>
  );
}

export function Add() {
  const at = adding.value;
  if (!hub.value) return <p class="row" role="status"><Spinner /> Reading the hub from GitHub</p>;
  const repo = at?.repo;
  if (!repo) return <div class="stack narrow"><Choose /></div>;
  const name = at.name ?? repo.split("/")[1] ?? repo;
  const status = statuses.value?.list.find((s) => s.repo.toLowerCase() === repo.toLowerCase() && (!at.name || s.name === at.name)) ?? null;
  return (
    <div class="stack narrow">
      <article class="sheet">
        <div class="head-of">
          <Logo s={{ repo, name }} />
          <div>
            <h1>Add {name}</h1>
            <p class="muted">{repo}</p>
          </div>
        </div>
        <Prepare key={`${repo} ${at.name ?? ""}`} repo={repo} name={at.name} status={status} onDone={(n) => openProject(n)} onCancel={() => go("/projects?add")} />
      </article>
    </div>
  );
}
