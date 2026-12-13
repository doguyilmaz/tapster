import { z } from "zod";
import { NAME } from "../../config";
import { hubFile } from "../../cli/hubpr";
import { actions, managementBranch, managementPlan, pendingManagement, proposeManagement, stalePlan } from "../../cli/manage";
import { type Routes, readJson } from "../server";
import { hubFrom, writeMain } from "./access";

const input = z.object({
  hub: z.string(), name: z.string().regex(NAME), repo: z.string(), action: z.enum(actions),
  stage: z.enum(["preview", "propose", "merge"]), approval: z.string().optional(), head: z.string().optional(),
}).strict();

export const manageRoutes: Routes = {
  "POST /api/projects/manage": async (c) => {
    const q = await readJson(c.req, input);
    const { gh, hub, login } = await hubFrom(c, q.hub);
    const plan = managementPlan(hub, (await hubFile(gh, hub)).text, q.name, q.action);
    if (plan.repo.toLowerCase() !== q.repo.toLowerCase()) throw stalePlan();
    if (q.stage === "preview") return { ...plan, pull: await pendingManagement(gh, plan) };
    if (q.approval !== plan.approval) throw stalePlan();
    if (q.stage === "propose") return { ...plan, pull: await proposeManagement(gh, plan) };
    const pr = await pendingManagement(gh, plan);
    if (!pr || pr.head !== q.head) throw stalePlan();
    await writeMain(gh, hub, login, async (_, read) => {
      if (await read("tapster.yml") !== plan.before) throw stalePlan();
      const settings = await gh.json<{ allow_merge_commit?: boolean }>("GET", `/repos/${hub}`);
      return {
        message: `${q.action} · ${plan.affected.join(", ")} (#${pr.number})`,
        files: [{ path: "tapster.yml", content: plan.after }],
        parents: settings.allow_merge_commit === false ? [] : [pr.head],
        ready: async () => {
          const current = await pendingManagement(gh, plan);
          if (current?.head !== pr.head || current.number !== pr.number) throw stalePlan();
        },
      };
    }, { strict: true, moved: stalePlan });
    c.s.memo.delete(`hub-text:${hub}`);
    const closed = await gh.json("PATCH", `/repos/${hub}/pulls/${pr.number}`, { state: "closed" }).then(() => true, () => false);
    const branch = managementBranch(plan);
    const ref = await gh.json<{ object: { sha: string } }>("GET", `/repos/${hub}/git/ref/heads/${branch}`).catch(() => null);
    const deleted = closed && ref?.object.sha === pr.head &&
      await gh.json("DELETE", `/repos/${hub}/git/refs/heads/${branch}`).then(() => true, () => false);
    return { merged: true, closed, deleted };
  },
};
