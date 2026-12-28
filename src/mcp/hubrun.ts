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

// Every failed job also says this, whatever went wrong in it.
const SUMMARY = "tapster: some items failed; see the summary";

// Why the hub's latest finished run failed. When the check job fails with the item "tapster", no project gets any
// further. Other failures name their project and leave the rest alone.
export async function lastFailure(gh: GitHub, hub: string): Promise<{ started: string; log: string; failures: Failure[] } | null> {
  const last = (await hubRunList(gh, hub)).find((r) => r.status === "completed" && r.conclusion !== "cancelled" && r.conclusion !== "skipped");
  if (last?.conclusion !== "failure") return null;
  const { jobs } = await gh.json<{ jobs: { id: number; name: string; conclusion: string | null }[] }>("GET", `/repos/${hub}/actions/runs/${last.id}/jobs?per_page=100`);
  const failures = await Promise.all(jobs.filter((j) => j.conclusion === "failure").map(async (job) => {
    const notes = await gh.json<{ annotation_level: string; message: string }[]>("GET", `/repos/${hub}/check-runs/${job.id}/annotations?per_page=100`);
    const messages = notes.filter((n) => n.annotation_level === "failure" && n.message !== SUMMARY).map((n) => scrub(n.message));
    return [...new Set(messages)].map((message): Failure => {
      const stopsEveryProject = job.name === "check" && message.startsWith("tapster: ");
      const reason = stopsEveryProject ? message.slice("tapster: ".length) : message;
      return { reason, stopsEveryProject, ...(stopsEveryProject ? { fix: FIXES[reason] ?? LOG_FIX } : {}) };
    });
  }));
  return { started: last.created_at, log: last.html_url, failures: failures.flat() };
}
