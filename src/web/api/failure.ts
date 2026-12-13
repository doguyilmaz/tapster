import type { GitHub, Release } from "../../github";
import { TapsterError } from "../../errors";
import { scrub } from "../../mask";
import type { HubRunState } from "./hub";
import type { ReleaseFailure } from "../contract";

type Job = { id: number; name: string; conclusion: string | null; html_url: string; steps?: { name: string; conclusion: string | null }[] };
type Annotation = { annotation_level: string; title?: string; message: string };

// A hub run can contain many projects. Only an annotation from the matching work item identifies a failed release.
export async function releaseFailure(gh: GitHub, hub: string, runs: HubRunState[], name: string, draft: Release, memo: Map<string, unknown>): Promise<ReleaseFailure | null> {
  const prefix = `${name} ${draft.tag_name}: `;
  const since = Date.parse(draft.created_at);
  for (const run of runs) {
    if (run.conclusion !== "failure" || Date.parse(run.updated_at ?? run.created_at) < since) continue;
    const key = `failures:${hub}:${run.id}:${run.updated_at ?? run.created_at}`;
    const load = async () => {
      const { jobs } = await gh.json<{ jobs: Job[] }>("GET", `/repos/${hub}/actions/runs/${run.id}/jobs?per_page=100`);
      return Promise.all(jobs.filter((j) => j.conclusion === "failure").map(async (job) => ({
        job, notes: await gh.json<Annotation[]>("GET", `/repos/${hub}/check-runs/${job.id}/annotations?per_page=100`),
      })));
    };
    if (!memo.has(key)) memo.set(key, load().catch(() => {
      memo.delete(key);
      throw new TapsterError("GitHub did not return the failed jobs", "Check the hub workflow before retrying this draft.");
    }));
    for (const { job, notes } of await (memo.get(key) as ReturnType<typeof load>)) {
      const hit = notes.find((n) => n.annotation_level === "failure" && n.message.startsWith(prefix) && (!n.title?.startsWith("tapster draft ") || n.title === `tapster draft ${draft.id}`));
      if (hit) return {
        reason: scrub(hit.message.slice(prefix.length)), step: job.steps?.find((s) => s.conclusion === "failure")?.name ?? job.name,
        url: job.html_url, head: run.head_sha, run: run.id,
      };
    }
  }
  return null;
}
