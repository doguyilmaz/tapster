import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { AddOptionsView, AddView, CommitResult, DiffView, InspectView, LocalProject, Problem as ProblemView, ProjectStatus } from "../contract";
import { type OneGo, addInOneGo, oneGoRefusal } from "../oneclick";
import type { ProjectFocus } from "../summary";
import type { ProjectStepId } from "../status";
import { notes } from "../steps";
import { post } from "./api";
import { confirm } from "./confirm";
import { hub, loadClones, loadHub, problemOf, recall, remember, say, statusCached, statusError, statuses, statusOf, tilde } from "./state";
import { CertificateChoice, validCertificateLabel } from "./certificates";
import { KIND, Mark, StatusCard, projectTitle } from "./status";
import { BranchSync } from "./sync";
import { Badge, Busy, Cmd, DiffBlock, Icon, Note, Problem, Spinner, useTrap } from "./ui";

// name: one package of a repository that publishes several; without it the sheet shows the repository's first.
export type SheetTarget = { repo: string; name?: string; path: string | null; others: string[]; details?: LocalProject["details"]; listed: boolean; settings?: boolean; focus?: ProjectFocus };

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

const CHANGE: Record<DiffView["files"][number]["change"], { label: string; tone?: "next" | "error" | "warn" }> = {
  create: { label: "New", tone: "next" },
  remove: { label: "Removed", tone: "error" },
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
            <DiffBlock before={f.before} after={f.after ?? ""} />
          )}
        </details>
      ))}
    </div>
  );
}

function Sends({ ahead, unpushed }: Pick<CommitResult, "ahead" | "unpushed">) {
  if (ahead === null) return <span class="muted small">tapster cannot tell which commits Push sends: this clone has no copy of the branch from GitHub yet.</span>;
  if (!unpushed.some((c) => !c.tapster)) return null;
  return (
    <Note tone="warn" title="Push also sends commits that are not tapster's">
      <ul class="log">
        {unpushed.map((c) => (
          <li key={c.sha}>
            <code>{c.sha.slice(0, 7)}</code> {c.subject}
          </li>
        ))}
      </ul>
      {ahead > unpushed.length && <span>And {ahead - unpushed.length} more.</span>}
    </Note>
  );
}

function Changes({ repo, path, files, ahead, unpushed, revision, onLocalCommit, onBusy }: {
  repo: string; path: string; files: string[]; onLocalCommit?: () => Promise<void>; onBusy?: (busy: boolean) => void;
} & Pick<CommitResult, "ahead" | "unpushed" | "revision">) {
  const [diff, setDiff] = useState<DiffView | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [committed, setCommitted] = useState<CommitResult | null>(null);
  const [pushed, setPushed] = useState(false);
  const [review, setReview] = useState(0);
  const sends = committed ?? { ahead, unpushed };
  const existing = Boolean(onLocalCommit);
  useEffect(() => {
    setDiff(null);
    setProblem(null);
    let active = true;
    if (files.length) post<DiffView>("/api/projects/diff", { path, files, existing }).then(
      (view) => { if (active) setDiff(view); },
      (e) => { if (active) setProblem(problemOf(e)); },
    );
    return () => { active = false; };
  }, [path, files.join("\n"), existing, review]);
  const act = async (name: string, f: () => Promise<void>) => {
    setBusy(name);
    onBusy?.(true);
    setProblem(null);
    try {
      await f();
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setBusy(null);
      onBusy?.(false);
    }
  };
  const real = diff?.files.filter((f) => f.change !== "same") ?? [];
  const nothing = files.length === 0 || (diff !== null && real.length === 0);
  const commit = async () => {
    if (!diff?.snapshot) return;
    if (existing && !await confirm("Commit the reviewed release files?", <p>Tapster will create a separate local commit with the files shown here. You can review it again before pushing.</p>, "Commit locally")) return;
    await act("commit", async () => {
      const result = await post<CommitResult>("/api/projects/commit", { path, revision, snapshot: diff.snapshot, files: real.map((f) => f.path), existing });
      setCommitted(result);
      if (onLocalCommit) {
        say("ok", "Reviewed release files committed locally.");
        await onLocalCommit();
      }
    });
  };
  const push = (
    <Busy
      busy={busy === "push"}
      class="btn primary"
      onClick={() =>
        act("push", async () => {
          await post("/api/projects/push", { path, revision: committed?.revision ?? revision });
          setPushed(true);
          say("ok", `Pushed ${repo}.`);
        })
      }
    >
      Push
    </Busy>
  );
  return (
    <div class="stack tight">
      {files.length > 0 && !diff && !problem && <Spinner label="Reading the changes" />}
      {diff && <Diff view={diff} />}
      <Problem problem={problem} />
      {existing && problem && <button type="button" class="btn secondary" onClick={() => setReview((n) => n + 1)}>Review again</button>}
      {nothing ? (
        <>
          <div class="row">
            <span class="row muted">
              <Icon name="check" /> {existing ? "No working file changes to commit. Review the Git index if the files are still listed above." : "No changes: the clone's files match its last commit."}
            </span>
            {!existing && ahead !== null && ahead > 0 && (pushed ? <Badge tone="ok">Pushed</Badge> : push)}
          </div>
          {ahead !== null && ahead > 0 && !pushed && <Sends {...sends} />}
        </>
      ) : (
        diff && (
          <>
            <div class="row">
              {committed ? (
                <Badge tone="ok">Committed</Badge>
              ) : (
                <Busy
                  busy={busy === "commit"}
                  class="btn primary"
                  onClick={commit}
                >
                  Commit {real.length === 1 ? "this file" : "these files"}
                </Busy>
              )}
              {!existing && committed && (pushed ? <Badge tone="ok">Pushed</Badge> : push)}
            </div>
            {committed && !pushed && <Sends {...sends} />}
            <p class="muted small">tapster commits only these files, in your own git setup: your hooks and commit signing apply.</p>
          </>
        )
      )}
    </div>
  );
}

const ONE_GO = "tapster.oneGo";

function AddForm({ info, hubName, status, onBusy, onAdded, onOneGo, onLocalCommit, onCancel }: {
  info: InspectView; hubName: string; status: ProjectStatus | null; onBusy: (busy: boolean) => void;
  onAdded: (a: AddView) => void; onOneGo: (o: AddOptionsView) => void; onLocalCommit: () => Promise<void>; onCancel: (() => void) | null;
}) {
  const [workflow, setWorkflow] = useState(info.workflow ?? "release.yml");
  const [autoTag, setAutoTag] = useState(status?.release.autoTag ?? false);
  const [auto, setAuto] = useState<AddOptionsView["auto"]>(info.auto ?? null);
  const [dependabot, setDependabot] = useState(false);
  const [strict, setStrict] = useState(false);
  const [force, setForce] = useState(false);
  const [certificate, setCertificate] = useState<string | null>(null);
  const [oneGo, setOneGo] = useState(recall(ONE_GO) === "1");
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
  const refusal = offered && oneGo ? oneGoRefusal(info) : null;
  const inOneGo = offered && oneGo && !refusal;
  useEffect(() => { previewId.current++; setPreview(null); }, [workflow, autoTag, auto, dependabot, strict, force, certificate]);
  const act = async (what: "add" | "preview", f: () => Promise<void>) => {
    setBusy(what);
    if (what === "add") onBusy(true);
    setProblem(null);
    try {
      await f();
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      if (what === "add") onBusy(false);
      setBusy(null);
    }
  };
  const add = async () => {
    if (dependabot && !(await confirm("Allow writers on Dependabot branches?", <p>Anyone with write access to {info.repo}, including the hub App, could run workflows on dependabot/** branches. This changes GitHub rules even if the next step fails.</p>, "Allow exception"))) return;
    if (inOneGo) return onOneGo(options);
    return act("add", async () => {
      onAdded(await post<AddView>("/api/projects/add", { hub: hubName, path: info.path, revision: info.revision, options }));
      void loadHub();
    });
  };
  const toggle = (on: boolean) => {
    setOneGo(on);
    remember(ONE_GO, on ? "1" : null);
  };
  return (
    <>
      <dl class="facts">
        <dt>Kind</dt>
        <dd>{KIND[info.kind]}</dd>
        <dt>Branch</dt>
        <dd class="mono">{info.branch}</dd>
        <dt>GitHub</dt>
        <dd>{info.behind == null || info.ahead === null ? "Branch comparison unavailable" : `${info.ahead} ahead · ${info.behind} behind ${info.defaultBranch}`}</dd>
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
      {info.dirty.length > 0 && (
        <Note tone="warn" title="Uncommitted changes in files tapster edits">
          <span>Review these files and commit them locally to continue setup.</span>
          <Changes repo={info.repo} path={info.path} revision={info.revision} files={info.dirty} ahead={info.ahead} unpushed={info.unpushed} onLocalCommit={onLocalCommit} onBusy={onBusy} />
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
          {info.dependabot ? "This clone uses Dependabot. " : ""}Branches named dependabot/... stay open to anything with write access, the hub's App included, so a stolen App key could run your workflows on its own code there.
        </Switch>}
        {info.policy === "on" && <p class="muted small">Strict branch coverage. Review a policy change in the project before allowing Dependabot branches.</p>}
      </div>
      <div class="stack tight">
        <h3 class="section-title">What tapster does</h3>
        <ul class="checks">
          <li>
            <Icon name="right" />
            <span>{shares.length > 0 && info.releaseFlow !== "missing" ? "Keeps the release workflow as it is and lists the steps it needs for the app: build it signed ad hoc, pack it, add its checksum, attest it and ring the hub once every file is on the draft." : info.kind === "go" ? `Edits .goreleaser.yaml and .github/workflows/${workflow}: drafts instead of releases, an attestation step and the step that rings the hub.` : "Writes .github/workflows/release.yml: build, attest, open a draft and ring the hub."}{inOneGo ? "" : " You review and commit these in the next step."}</span>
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
              <span>Commits only its own files, pushes {info.defaultBranch} and merges the hub entry with your GitHub sign-in. It stops at the first step that fails.</span>
            </li>
          )}
        </ul>
      </div>
      {offered && (
        <Switch checked={oneGo} onChange={toggle} title="Add, commit, push and merge in one go">
          Off by default. This browser remembers your choice. Check the changes first if you want to see them before anything happens.
        </Switch>
      )}
      {refusal && (
        <Note tone="warn" title="Not in one go for this clone">
          <span>{refusal} Use the separate setup steps below.</span>
        </Note>
      )}
      {preview && <Diff view={preview} />}
      <Problem problem={problem} />
      <div class="row">
        <Busy busy={busy === "add"} class="btn primary" onClick={add} disabled={info.branch !== info.defaultBranch || info.behind !== 0 || info.dirty.length > 0 || noWorkflow || badCertificate || busy !== null}>
          {inOneGo ? "Add, commit, push and merge" : status ? "Update the project" : `Add to ${hubName}`}
        </Busy>
        {!preview && (
          <Busy busy={busy === "preview"} class="btn secondary" disabled={noWorkflow || badCertificate || busy !== null} onClick={() => act("preview", async () => {
            const id = ++previewId.current;
            const view = await post<DiffView>("/api/projects/preview", { hub: hubName, path: info.path, options });
            if (id === previewId.current) setPreview(view);
          })}>
            <Icon name="eye" />
            Check the changes first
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

function OtherClones({ path, others, details, onPick }: { path: string; others: string[]; details?: LocalProject["details"]; onPick: (p: string) => void }) {
  const label = (dir: string) => {
    const f = details?.find((d) => d.path === dir);
    return f ? `${tilde(dir)} · ${f.branch ?? "detached HEAD"}${f.changed ? " · " + new Date(f.changed).toLocaleString() : ""}` : tilde(dir);
  };
  return (
    <Note tone="info" title="This repository has more than one clone here">
      <span>Selected {label(path)}. Initial choices prefer a matching folder name, then the default branch and recent activity.</span>
      <ul class="log">
        {others.map((o) => (
          <li key={o} class="row" style="justify-content: space-between">
            <code>{label(o)}</code>
            <button type="button" class="btn secondary small" onClick={() => onPick(o)}>
              Use this clone
            </button>
          </li>
        ))}
      </ul>
    </Note>
  );
}

export function ProjectSheet({ target, hubName, onClose }: { target: SheetTarget; hubName: string; onClose: () => void }) {
  const [only, setOnly] = useState<ProjectStepId | undefined>(() => {
    const id = target.focus;
    return id === "config" || id === "manage" || id === "failure" ? undefined : id;
  });
  const [path, setPath] = useState(target.path);
  const [others, setOthers] = useState(target.others);
  const listed = statuses.value?.hub === hubName ? (statuses.value.list.find((x) => x.repo.toLowerCase() === target.repo.toLowerCase() && (!target.name || x.name === target.name)) ?? null) : null;
  const [status, setStatus] = useState<ProjectStatus | null>(listed);
  const [waiting, setWaiting] = useState(target.listed && !listed);
  const [info, setInfo] = useState<InspectView | null>(null);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [editing, setEditing] = useState(Boolean(target.settings && target.path));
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
  const request = useRef(0);
  const inspect = async (dir: string) => {
    const id = ++request.current;
    try {
      const next = await post<InspectView>("/api/projects/inspect", { hub: hubName, path: dir });
      if (id !== request.current) return;
      if (next.path !== dir || next.repo.toLowerCase() !== target.repo.toLowerCase()) throw new Error("Clone changed");
      setInfo(next);
    } catch (e) {
      if (id === request.current) setProblem(problemOf(e));
    }
  };
  const needsClone = !only || only === "setup" || only === "protect" || only === "entry";
  useEffect(() => {
    setInfo(null);
    setProblem(null);
    if (path && needsClone) void inspect(path);
    return () => { request.current++; };
  }, [path, needsClone]);
  useEffect(() => {
    if (!waiting) return;
    statusOf(target.repo, target.name)
      .then((s) => setStatus(s && s.entry.state !== "missing" ? s : null), (e) => setProblem(problemOf(e)))
      .finally(() => setWaiting(false));
  }, []);
  const pick = (p: string) => {
    setOthers([...others.filter((o) => o !== p), ...(path ? [path] : [])]);
    request.current++;
    setInfo(null);
    setPath(p);
    setEditing(false);
    setAdded(null);
    setRun(null);
  };
  const onAdded = (a: AddView) => {
    setAdded(a);
    setEditing(false);
    if (path) void inspect(path);
    void loadClones().catch(() => undefined);
    void statusOf(target.repo, target.name ?? info?.name).then(setStatus, (e) => setProblem(problemOf(e)));
  };
  const oneGo = async (options: AddOptionsView) => {
    if (!info) return;
    if (!(await confirm(`Add ${target.repo} and merge its hub entry?`, <p>tapster commits its own files, pushes {info.defaultBranch} and merges the hub entry into the hub's main.</p>, "Add and merge"))) return;
    setEditing(false);
    const done = await addInOneGo(post, { hub: hubName, info, options }, (r) => {
      setRun(r);
      if (r.added) setAdded(r.added);
    });
    if (done.added) onAdded(done.added);
    void loadHub();
    if (done.done) say("ok", `Added ${target.repo} and merged its hub entry.`);
  };
  const running = run !== null && run.steps.some((x) => x.state === "wait");
  const addFixes = needsClone && status !== null && (status.entry.state === "missing" || (!status.protection.ok && !status.protection.off) || (!status.setup.ok && (!info || !info.ready)));
  const fix = (id: ProjectStepId): ComponentChildren => {
    if (!path) return id === "setup" || addFixes ? <span class="muted small">No clone of it turned up on this computer. Add its folder in Projects or run tapster add in a clone.</span> : null;
    if (id !== "setup" || !info) return null;
    if (added?.files.length && !run?.done) return <span class="muted small">Commit and push the changes above{info.branch === info.defaultBranch ? "" : `, then merge them into ${info.defaultBranch}`}. Then click Refresh.</span>;
    if (!info.ready) return <span class="muted small">The clone does not have tapster's release files yet. Update the project below.</span>;
    if (info.dirty.length) {
      return (
        <>
          <span class="muted small">Review and commit the release files before pushing.</span>
          <Changes repo={target.repo} path={info.path} revision={info.revision} files={info.dirty} ahead={info.ahead} unpushed={info.unpushed} onLocalCommit={() => inspect(info.path)} onBusy={setApplying} />
        </>
      );
    }
    if (info.ahead !== null && info.ahead > 0) {
      return (
        <>
          <span class="muted small">The clone's last commit has tapster's files but is not on GitHub yet.</span>
          <Changes repo={target.repo} path={info.path} revision={info.revision} files={[]} ahead={info.ahead} unpushed={info.unpushed} />
        </>
      );
    }
    return <span class="muted small">{info.branch === info.defaultBranch ? `The clone has tapster's files. Push ${info.branch}, then check again.` : `The clone's branch ${info.branch} has tapster's files. Merge it into ${info.defaultBranch} on GitHub.`}</span>;
  };
  const card = status && <StatusCard only={only} s={status} onStatus={setStatus} fix={fix} onSettings={!only && info && !added ? () => setEditing(true) : undefined} />;
  return (
    <Frame focus={editing ? undefined : target.focus} title={status ? projectTitle(status) : target.repo} sub={path ? tilde(path) : "No clone on this computer"} onClose={applying || running ? () => say("info", "Wait for the current step to finish.") : onClose}>
      {path && needsClone && !info && !problem && (!status || editing) && (
        <p class="row muted" role="status">
          <Spinner /> Reading the clone and its repository
        </p>
      )}
      <Problem problem={problem} />
      {!only && path && others.length > 0 && !added && !running && !applying && <OtherClones details={target.details} path={path} others={others} onPick={pick} />}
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
          {!running && !run?.done && info && (
            <section class="stack tight">
              <h3 class="section-title">Review and commit the changes</h3>
              <Changes repo={target.repo} path={info.path} revision={info.revision} files={added.files} ahead={info?.ahead ?? null} unpushed={info?.unpushed ?? []} />
            </section>
          )}
          {!running && (card ?? <Spinner label="Reading the project's status" />)}
        </>
      ) : status && (!editing || (!info && problem)) ? (
        <>
          {card}
          {addFixes && info && (
            <div class="row" style="border-top: 1px solid var(--line); padding-top: 1rem">
              <button type="button" class="btn primary" onClick={() => setEditing(true)}>
                Update the project
                <Icon name="arrow" />
              </button>
              <span class="muted small">tapster prepares the release files, protects the repository and proposes a missing entry.</span>
            </div>
          )}
          {addFixes && !path && <Cmd text="bunx @doguyilmaz/tapster add" />}
          {needsClone && path && !info && !problem && <p class="row muted small" role="status"><Spinner /> Reading the clone and its repository</p>}
          {only && <button class="text-link show-all" type="button" onClick={() => {
            setOnly(undefined);
            requestAnimationFrame(() => document.querySelector<HTMLElement>(".sheet-head button")?.focus());
          }}>All project details <Icon name="right" /></button>}
        </>
      ) : (
        info && (
          <>
          <BranchSync key={info.path} info={info} onBusy={setApplying} onSynced={async () => {
            if (path) await inspect(path);
            void loadClones().catch(() => undefined);
          }} />
          <AddForm key={info.revision} onBusy={setApplying}
            info={info}
            hubName={hubName}
            status={status}
            onAdded={(a) => {
              setRun(null);
              onAdded(a);
            }}
            onOneGo={(o) => void oneGo(o)}
            onLocalCommit={() => inspect(info.path)}
            onCancel={status && !applying ? () => setEditing(false) : null}
          />
          </>
        )
      )}
    </Frame>
  );
}
