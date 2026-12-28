import type { GitHub } from "../github";
import { scrub } from "../mask";
import { hubRunList } from "../web/api/hub";

type Failure = { reason: string; stopsEveryProject: boolean; fix?: string };

// The annotations of a run hold the reason only. These need a click of the user, which no log says.
const FIXES: Record<string, string> = {
  "the App is installed on the hub":
    "Ask the user to open the App at https://github.com/settings/installations and remove the hub from its repositories. The App belongs on the projects only. Then wait for the next hub run or start one with run_hub.",
  "the App is not installed on any of your repositories": "Ask the user to install the App on the projects. tapster add prints the link for each.",
};
const LOG_FIX = "Read the run's summary for the fix. The reasons are listed at https://tapster.doguyilmaz.com/reference/troubleshooting/.";

// Why the hub's latest finished run failed. A failure of the item "tapster" ends the run before any project publishes.
export async function lastFailure(gh: GitHub, hub: string): Promise<{ started: string; log: string; failures: Failure[] } | null> {
  const last = (await hubRunList(gh, hub)).find((r) => r.status === "completed" && r.conclusion !== "cancelled" && r.conclusion !== "skipped");
  if (last?.conclusion !== "failure") return null;
  const { jobs } = await gh.json<{ jobs: { id: number; conclusion: string | null }[] }>("GET", `/repos/${hub}/actions/runs/${last.id}/jobs?per_page=100`);
  const notes = await Promise.all(jobs.filter((j) => j.conclusion === "failure").map((j) =>
    gh.json<{ annotation_level: string; message: string }[]>("GET", `/repos/${hub}/check-runs/${j.id}/annotations?per_page=100`)));
  const messages = new Set(notes.flat().filter((n) => n.annotation_level === "failure").map((n) => scrub(n.message)));
  const failures = [...messages].map((message): Failure => {
    const reason = message.replace(/^tapster: /, "");
    const stopsEveryProject = reason !== message;
    return { reason, stopsEveryProject, ...(stopsEveryProject ? { fix: FIXES[reason] ?? LOG_FIX } : {}) };
  });
  return { started: last.created_at, log: last.html_url, failures };
}
