import type { AddOptionsView, AddView, InspectView, Problem } from "./contract";

export type RunStepId = "add" | "setup" | "merge";
export type RunStep = { id: RunStepId; label: string; state: "open" | "wait" | "done" | "attention"; problem: Problem | null };
export type OneGo = { steps: RunStep[]; added: AddView | null; done: boolean };
export type Send = <T>(path: string, body: unknown) => Promise<T>;

const LABELS: Record<RunStepId, string> = { add: "Add the project", setup: "Merge the release files", merge: "Merge the hub entry" };

const problemOf = (e: unknown): Problem =>
  e && typeof e === "object" && "problem" in e && (e as { problem?: Problem }).problem ? (e as { problem: Problem }).problem : { reason: "tapster setup did not answer as expected", fix: "Reload the page and try again." };

export async function addInOneGo(send: Send, go: { hub: string; info: InspectView; options: AddOptionsView }, show: (run: OneGo) => void): Promise<OneGo> {
  const { info } = go;
  const run: OneGo = { steps: (Object.keys(LABELS) as RunStepId[]).map((id) => ({ id, label: LABELS[id], state: "open", problem: null })), added: null, done: false };
  const mark = (id: RunStepId, state: RunStep["state"], problem: Problem | null = null, label?: string) => {
    run.steps = run.steps.map((s) => (s.id === id ? { ...s, state, problem, label: label ?? s.label } : s));
    show({ ...run });
  };
  const step = async (id: RunStepId, f: () => Promise<string | void>): Promise<boolean> => {
    mark(id, "wait");
    try {
      mark(id, "done", null, (await f()) ?? undefined);
      return true;
    } catch (e) {
      mark(id, "attention", problemOf(e));
      return false;
    }
  };
  const ok =
    (await step("add", async () => {
      const added = await send<AddView>("/api/projects/add", { hub: go.hub, repo: info.repo, snapshot: null, options: go.options });
      run.added = added;
      if (!added.pr || !added.entry || !added.head) throw { problem: { reason: "tapster could not open the hub's pull request", fix: "The notes below say why. Merge the release files yourself, then fix the hub entry." } };
    })) &&
    (await step("setup", async () => {
      const setup = run.added!.setup;
      if (!setup) return "The release files need no change";
      await send("/api/projects/setup/merge", { repo: info.repo, number: setup.number, sha: setup.head });
    })) &&
    (await step("merge", async () => void (await send("/api/projects/merge", { hub: go.hub, name: info.name, repo: info.repo, entry: run.added!.entry, sha: run.added!.head }))));
  run.done = ok;
  show({ ...run });
  return run;
}
