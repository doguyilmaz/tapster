import { useState } from "preact/hooks";
import type { Problem as ProblemView, ProjectStatus } from "../contract";
import { confirm } from "./confirm";
import { post } from "./api";
import { hubName, loadHub, loadStatuses, problemOf } from "./state";
import { Busy, DiffBlock, Note, Out, Problem } from "./ui";

type Plan = {
  hub: string; affected: string[]; before: string; after: string; impact: string; approval: string;
  pull: { url: string; head: string } | null;
};

export function Manage({ s }: { s: ProjectStatus }) {
  const [action, setAction] = useState(s.paused ? "resume" : "pause");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [done, setDone] = useState("");
  const run = async (stage: "preview" | "propose" | "merge") => {
    const hub = hubName.value;
    if (!hub || (plan && plan.hub !== hub)) return;
    if (stage === "merge" && plan && !await confirm(`Merge into ${hub} · main?`,
      <><p>{s.repo} · {plan.affected.join(", ")}</p><p>{plan.impact}</p></>, "Confirm merge")) return;
    setBusy(true);
    setProblem(null);
    try {
      const body = { hub, name: s.name, repo: s.repo, action, stage, approval: plan?.approval, head: plan?.pull?.head };
      if (stage === "merge") {
        const result = await post<{ closed: boolean; deleted: boolean }>("/api/projects/manage", body);
        setDone(`Merged on ${hub} · main. Close this panel to see the updated list.${result.closed ? result.deleted ? "" : " Check the proposal branch on GitHub before reusing it." : " Check the pull request on GitHub and close it if still open."}`);
        await Promise.all([loadHub(), loadStatuses(true)]);
      } else {
        setPlan(await post<Plan>("/api/projects/manage", body));
      }
    } catch (e) {
      setProblem(problemOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <details class="more" data-step="manage">
      <summary>Manage publishing and protection</summary>
      <div class="stack tight">
        {done ? <Note tone="info">{done} {plan?.impact}</Note> : <>
          <label>Change for {s.repo}
            <select class="input" disabled={busy || !!plan} value={action} onChange={(e) => setAction(e.currentTarget.value)}>
              {s.paused ? <option value="resume">Resume publishing</option> : <option value="pause">Pause publishing</option>}
              <option value="remove">Remove only {s.name}</option>
              <option value="disconnect">Disconnect every package in this repository</option>
              <option value="strict">Require strict protection</option>
              <option value="dependabot">Allow writers on dependabot/** branches</option>
            </select>
          </label>
          <p class="muted small">Only the hub configuration changes. Source files, clones, tags, releases, credentials, rules and App access stay in place.</p>
          {plan && <>
            <strong>{plan.hub} · main · tapster.yml</strong>
            <Note tone="warn" title={plan.affected.join(", ")}>{plan.impact}</Note>
            <DiffBlock before={plan.before} after={plan.after} label="Proposed change on main" />
            {plan.pull && <Out href={plan.pull.url}>Review pull request</Out>}
          </>}
          <Problem problem={problem} />
          <div class="row">
            <Busy class="btn secondary" busy={busy} onClick={() => run(!plan ? "preview" : plan.pull ? "merge" : "propose")}>
              {!plan ? "Preview changes" : plan.pull ? "Merge reviewed change" : "Open pull request"}
            </Busy>
            {plan && <button class="btn quiet" disabled={busy} onClick={() => { setPlan(null); setProblem(null); }}>{plan.pull ? "Leave open" : "Cancel"}</button>}
          </div>
        </>}
      </div>
    </details>
  );
}
