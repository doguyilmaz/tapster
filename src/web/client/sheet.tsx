import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { AddOptionsView, AddView, DiffView, InspectView, Problem as ProblemView, ProjectStatus, SetupPull } from "../contract";
import { type OneGo, addInOneGo } from "../oneclick";
import type { ProjectFocus } from "../summary";
import type { ProjectStepId } from "../status";
import { notes } from "../steps";
import { post } from "./api";
import { confirm } from "./confirm";
import { hub, loadHub, loadOwned, problemOf, recall, remember, say, statusCached, statusError, statuses, statusOf } from "./state";
import { CertificateChoice, validCertificateLabel } from "./certificates";
import { KIND, Mark, StatusCard, projectTitle } from "./status";
import { Badge, Busy, DiffBlock, Icon, Note, Out, Problem, Spinner, useTrap } from "./ui";

// name: one package of a repository that publishes several; without it the sheet shows the repository's first.
export type SheetTarget = { repo: string; name?: string; listed: boolean; settings?: boolean; focus?: ProjectFocus };

function Frame({ title, sub, onClose, children, focus }: { focus?: ProjectFocus; title: string; sub: ComponentChildren; onClose: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useTrap(ref, () => close.current());
  useLayoutEffect(() => {
    if (!ref.current) return;
    ref.current.scrollTop = 0;
    if (!focus) return;
    const region = ref.current.querySelector<HTMLElement>(`[data-step="${focus}"]`);
    if (!region) return;
    if (region instanceof HTMLDetailsElement) region.open = true;
    region.tabIndex = -1;
    region.focus({ preventScroll: true });
    if (focus === "config" || focus === "manage" || focus === "failure") {
      const header = ref.current.querySelector(".sheet-head")!;
      ref.current.scrollTop = region.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 16;
    }
  }, [focus]);
  return (
    <>
      <div class="sheet-back" onClick={onClose} />
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title" ref={ref}>
        <div class="sheet-head">
          <div class="stack tight" style="flex: 1; min-width: 0; gap: 0.1rem">
            <h2 id="sheet-title" class="section-title mono" style="font-size: 1.05rem; overflow-wrap: anywhere">
              {title}
            </h2>
            <span class="faint small" title={typeof sub === "string" ? sub : undefined}>
              {sub}
            </span>
          </div>
          <button type="button" class="btn quiet small" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div class="sheet-body">{children}</div>
      </div>
    </>
  );
}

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

function MergeSetup({ repo, setup, base, onMerged, onBusy }: { repo: string; setup: SetupPull; base: string; onMerged: () => Promise<void>; onBusy: (busy: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const merge = async () => {
    if (!(await confirm("Merge the release files?", <p>tapster merges the pull request into {base} of {repo} with your GitHub sign-in.</p>, "Merge"))) return;
    setBusy(true);
    onBusy(true);
    setProblem(null);
    try {
      await post("/api/projects/setup/merge", { repo, number: setup.number, sha: setup.head });
      say("ok", `Merged the release files of ${repo}.`);
      await onMerged();
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  };
  return (
    <section class="stack tight" aria-labelledby="release-files">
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
  onAdded: (a: AddView) => void; onFailed: (p: ProblemView) => void; onOneGo: (o: AddOptionsView) => void; onCancel: (() => void) | null;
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
      onAdded(added);
      if (stopped) onFailed(stopped);
      void loadHub();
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
      {macosOffered && !info.apple && !certificate && <Note tone="info" title="The hub has no default Apple credentials">{certificateOffered ? "Choose an app-specific certificate below to include macOS builds or store the default under Apple certificate in Setup." : "Store the default under Apple certificate in Setup or choose a certificate for this project in Optional extras."}</Note>}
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
            <span class="stack tight" style="gap: 0.3rem; flex: 1; min-width: 0">
              <span>{x.label}</span>
              {x.problem && <Problem problem={x.problem} />}
            </span>
          </li>
        ))}
      </ol>
      {stopped && <p class="muted small">tapster stopped there and did nothing after it. The steps below finish it by hand.</p>}
    </section>
  );
}

export function ProjectSheet({ target, hubName, onClose }: { target: SheetTarget; hubName: string; onClose: () => void }) {
  const [only, setOnly] = useState<ProjectStepId | undefined>(() => {
    const id = target.focus;
    return id === "config" || id === "manage" || id === "failure" ? undefined : id;
  });
  const listed = statuses.value?.hub === hubName ? (statuses.value.list.find((x) => x.repo.toLowerCase() === target.repo.toLowerCase() && (!target.name || x.name === target.name)) ?? null) : null;
  const [status, setStatus] = useState<ProjectStatus | null>(listed);
  const [waiting, setWaiting] = useState(target.listed && !listed);
  const [info, setInfo] = useState<InspectView | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [editing, setEditing] = useState(Boolean(target.settings));
  const [added, setAdded] = useState<AddView | null>(null);
  const [applying, setApplying] = useState(false);
  const [run, setRun] = useState<OneGo | null>(null);
  const cached = useRef(statusCached.value);
  useEffect(() => {
    if (cached.current && !statusCached.value) {
      setStatus(listed);
      if (!listed) setProblem(statusError.value);
    }
    cached.current = statusCached.value;
  }, [statusCached.value]);
  useEffect(() => {
    if (listed && status) setStatus(listed);
  }, [listed]);
  const request = useRef(0);
  const inspect = async () => {
    const id = ++request.current;
    try {
      const next = await post<InspectView>("/api/projects/inspect", { hub: hubName, repo: target.repo });
      if (id !== request.current) return;
      setInfo(next);
      return next;
    } catch (e) {
      if (id === request.current) setProblem(problemOf(e));
    }
  };
  const needsSource = !only || only === "setup" || only === "protect" || only === "entry";
  useEffect(() => {
    setInfo(null);
    setProblem(null);
    if (needsSource) void inspect();
    return () => { request.current++; };
  }, [needsSource]);
  useEffect(() => {
    if (!waiting) return;
    statusOf(target.repo, target.name)
      .then((s) => setStatus(s && s.entry.state !== "missing" ? s : null), (e) => setProblem(problemOf(e)))
      .finally(() => setWaiting(false));
  }, []);
  const onAdded = (a: AddView) => {
    setAdded(a);
    setEditing(false);
    void inspect();
    void loadOwned(true).catch(() => undefined);
    void statusOf(target.repo, target.name ?? info?.name).then(setStatus, (e) => setProblem(problemOf(e)));
  };
  const oneGo = async (options: AddOptionsView) => {
    if (!info) return;
    if (!(await confirm(`Add ${target.repo} and merge its hub entry?`, <p>tapster merges its release files into {info.defaultBranch} and the entry into the hub's main.</p>, "Add and merge"))) return;
    setEditing(false);
    const done = await addInOneGo(post, { hub: hubName, info, options }, (r) => {
      setRun(r);
      if (r.added) setAdded(r.added);
    });
    if (done.added) onAdded(done.added);
    else void inspect();
    void loadHub();
    if (done.done) say("ok", `Added ${target.repo} and merged its hub entry.`);
  };
  const running = run !== null && run.steps.some((x) => x.state === "wait");
  const addFixes = needsSource && status !== null && (status.entry.state === "missing" || (!status.protection.ok && !status.protection.off) || (!status.setup.ok && (!info || !info.ready)));
  const merged = async () => {
    await Promise.all([inspect(), statusOf(target.repo, target.name ?? info?.name).then(setStatus, (e) => setProblem(problemOf(e)))]);
  };
  const mergeSetup = !running && info?.setup && <MergeSetup repo={target.repo} setup={info.setup} base={info.defaultBranch} onMerged={merged} onBusy={setApplying} />;
  const fix = (id: ProjectStepId): ComponentChildren => {
    if (id !== "setup" || !info) return null;
    if (info.setup) return <span class="muted small">Merge the release files above.</span>;
    return !info.ready && <span class="muted small">Update the project below to propose tapster's release files.</span>;
  };
  const card = status && <StatusCard only={only} s={status} onStatus={setStatus} fix={fix} onSettings={!only && info && !added ? () => setEditing(true) : undefined} />;
  return (
    <Frame focus={editing ? undefined : target.focus} title={status ? projectTitle(status) : target.repo} sub={info ? `${info.defaultBranch} on GitHub` : "On GitHub"} onClose={applying || running ? () => say("info", "Wait for the current step to finish.") : onClose}>
      {needsSource && !info && !problem && (!status || editing) && (
        <p class="row muted" role="status">
          <Spinner /> Reading the project from GitHub
        </p>
      )}
      <Problem problem={problem} />
      {run && <RunSteps run={run} />}
      {waiting ? (
        <p class="row muted" role="status">
          <Spinner /> Reading where {target.repo} stands
        </p>
      ) : running && !added ? null : added ? (
        <>
          <Note tone="ok" title={`tapster prepared ${target.repo}`} />
          <ul class="checks small">
            {notes(added.lines).map((n, i) => (
              <li key={i}>
                <Icon name="right" />
                <span class="stack tight" style="min-width: 0">
                  <span class="muted" style="overflow-wrap: anywhere">
                    {n.text}
                  </span>
                  {n.block && (
                    <pre class="block" tabIndex={0}>
                      {n.block}
                    </pre>
                  )}
                </span>
              </li>
            ))}
          </ul>
          {mergeSetup}
          {!running && (card ?? <Spinner label="Reading the project's status" />)}
        </>
      ) : status && (!editing || (!info && problem)) ? (
        <>
          {mergeSetup}
          {card}
          {addFixes && info && !info.setup && (
            <div class="row" style="border-top: 1px solid var(--line); padding-top: 1rem">
              <button type="button" class="btn primary" onClick={() => setEditing(true)}>
                Update the project
                <Icon name="arrow" />
              </button>
              <span class="muted small">tapster prepares the release files, protects the repository and proposes a missing entry.</span>
            </div>
          )}
          {needsSource && !info && !problem && <p class="row muted small" role="status"><Spinner /> Reading the project from GitHub</p>}
          {only && <button class="text-link show-all" type="button" onClick={() => {
            setOnly(undefined);
            requestAnimationFrame(() => document.querySelector<HTMLElement>(".sheet-head button")?.focus());
          }}>All project details <Icon name="right" /></button>}
        </>
      ) : (
        info && (
          mergeSetup || <AddForm onBusy={setApplying}
            info={info}
            hubName={hubName}
            status={status}
            onAdded={(a) => {
              setRun(null);
              onAdded(a);
            }}
            onOneGo={(o) => void oneGo(o)}
            onFailed={async (p) => {
              if ((await inspect())?.setup) setProblem(p);
            }}
            onCancel={status && !applying ? () => setEditing(false) : null}
          />
        )
      )}
    </Frame>
  );
}
