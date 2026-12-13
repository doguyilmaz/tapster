import { isDeepStrictEqual } from "node:util";
import { parse, parseDocument } from "yaml";
import { spot, entryText } from "../hubentry";
import { NAME, parseHub } from "../config";
import { TapsterError } from "../errors";
import type { GitHub } from "../github";
import { readHubFile } from "../hubcommit";
import { digest } from "../web/git";
import { userGitHub } from "./gh";
import { hubFile, hubName, openHubPull } from "./hubpr";

export const managementCommands = ["pause", "resume", "remove", "disconnect", "policy"] as const;
export const actions = ["pause", "resume", "remove", "disconnect", "strict", "dependabot"] as const;
type Action = typeof actions[number];
export const manageHelp = `tapster pause|resume|remove|disconnect <package> --hub owner/homebrew-tap [--dry-run|--apply]
tapster policy <package> --hub owner/homebrew-tap --strict|--allow-dependabot [--dry-run|--apply]

Preview by default. --apply opens a pull request for review. Only remove targets one package.
Pause stops future hub checks for this repository. Existing runs and project workflows can still finish.`;

export function managementPlan(hub: string, before: string, name: string, action: Action) {
  const owner = hub.split("/")[0]!;
  const parsed = parseHub(before, owner);
  const { packages } = parsed.config;
  const pkg = packages.find((p) => p.name === name);
  if (!pkg) throw new TapsterError(`${name} is no longer listed in ${hub}`, "Refresh Projects. To reconnect, use tapster add in the project clone.");
  const repo = pkg.repo;
  const related = packages.filter((p) => p.repo.toLowerCase() === repo.toLowerCase());
  const affected = (action === "remove" ? [pkg] : related).map((p) => p.name);
  const remaining = related.filter((p) => !affected.includes(p.name)).map((p) => p.name);
  if (parsed.invalid.some((item) => item.name === name || item.repo?.toLowerCase() === repo.toLowerCase())) {
    throw new TapsterError("This repository has an invalid package", "Correct its entries in tapster.yml before changing the shared release.");
  }
  let after = before;
  const expected = parse(before);
  const removing = action === "remove" || action === "disconnect";
  for (const target of affected) {
    const at = spot(after, target);
    const text = entryText(after, target);
    if (!at || !text) throw new TapsterError("The entry cannot be edited separately", "Review tapster.yml on GitHub.");
    const row = expected.packages[at.index];
    const doc = parseDocument(text);
    if (removing) {
      expected.packages.splice(at.index, 1);
    } else if (action === "resume") {
      doc.deleteIn([0, "paused"]);
      delete row.paused;
    } else {
      const field = action === "pause" ? "paused" : "protection";
      const value = action === "pause" ? true : action === "strict" ? "on" : "dependabot";
      doc.setIn([0, field], value);
      row[field] = value;
    }
    const indent = " ".repeat(at.indent);
    const replacement = removing ? expected.packages.length ? "" : indent + "[]"
      : doc.toString({ lineWidth: 0 }).trimEnd().split("\n").map((line) => indent + line).join(before.includes("\r\n") ? "\r\n" : "\n");
    after = after.slice(0, at.start) + replacement + after.slice(at.end);
  }
  if (!isDeepStrictEqual(parseHub(after, owner).invalid, parsed.invalid)) {
    throw new TapsterError("This change affects package validation", "Review tapster.yml on GitHub.");
  }
  if (!isDeepStrictEqual(parse(after), expected)) throw new TapsterError("This edit would affect another setting", "Review tapster.yml on GitHub.");
  if (isDeepStrictEqual(parse(before), expected)) throw new TapsterError("The requested setting is already in effect", "Refresh Projects.");
  const impact = removing
    ? `Existing installations and published downloads stay available. Hub updates stop for ${affected.join(", ")}. ${remaining.length ? `Keep shared workflows, keys and App access for ${remaining.join(", ")}.` : "After merge, review the project’s Actions workflows and Settings. Remove App access in GitHub’s installation settings only after checking other integrations. Review generated rules and deploy keys individually. Keep custom files and shared credentials."} Reconnect with tapster add in the clone.`
    : action === "pause" ? "Future hub checks skip this repository. Running jobs may finish. Project workflows can still create drafts. To stop automatic tagging, review tapster add --auto off separately."
    : action === "resume" ? "The next hub check can publish existing drafts for this repository."
    : `${action === "dependabot" ? "Any writer can push to dependabot/** under this exception." : "The hub will require protection on all branches."} After merge, verify the live rules separately with tapster doctor. If needed, run tapster add ${action === "strict" ? "--strict" : "--allow-dependabot"} --hub ${hub} in the clone.`;
  return { hub, name, action, repo, affected, impact, before, after, approval: digest([hub, name, action, repo, before, after]) };
}

type Plan = ReturnType<typeof managementPlan>;
type Pull = { number: number; html_url: string; base: { ref: string }; head: { ref: string; sha: string; repo: { full_name: string } | null } };
export const managementBranch = (p: Plan) => `tapster-${p.action}-${p.name}`;
export const stalePlan = () => new TapsterError("The project or the proposed change has changed", "Preview the change again and review any existing pull request on GitHub.");

export async function pendingManagement(gh: GitHub, p: Plan) {
  const branch = managementBranch(p);
  const head = encodeURIComponent(`${p.hub.split("/")[0]}:${branch}`);
  const pulls = await gh.json<Pull[]>("GET", `/repos/${p.hub}/pulls?state=open&head=${head}&per_page=10`);
  const pr = pulls.find((v) => v.head.ref === branch && v.head.repo?.full_name.toLowerCase() === p.hub.toLowerCase());
  if (!pr) return null;
  const files = await gh.json<{ filename: string; status: string }[]>("GET", `/repos/${p.hub}/pulls/${pr.number}/files?per_page=100`);
  if (pr.base.ref !== "main" || files.length !== 1 || files[0]?.filename !== "tapster.yml" || files[0].status !== "modified" ||
    await readHubFile(gh, p.hub, "tapster.yml", pr.head.sha) !== p.after) throw stalePlan();
  return { head: pr.head.sha, url: pr.html_url, number: pr.number };
}

export async function proposeManagement(gh: GitHub, p: Plan) {
  const { text, sha } = await hubFile(gh, p.hub);
  if (text !== p.before) throw stalePlan();
  const existing = await pendingManagement(gh, p);
  if (existing) return existing;
  const branch = managementBranch(p);
  return openHubPull(gh, p.hub, {
    branch, sha, resume: true, text: p.after, title: `${p.action} · ${p.affected.join(", ")}`, body: p.impact,
    taken: `Review ${branch} on GitHub. If the file was committed, open a pull request from that branch and retry. Otherwise remove the empty branch and retry.`,
  });
}

export async function manage(command: string, args: string[]) {
  const [name, ...flags] = args;
  const index = flags.indexOf("--hub");
  const hub = index >= 0 ? flags.splice(index, 2)[1] : null;
  const policy = flags.filter((f) => f === "--strict" || f === "--allow-dependabot");
  const apply = flags.includes("--apply");
  if (!name || !NAME.test(name) || !hub || policy.length !== Number(command === "policy") ||
      (apply && flags.includes("--dry-run")) || flags.some((f) => ![...policy, "--apply", "--dry-run"].includes(f))) throw new TapsterError("Invalid project options", manageHelp);
  const action = command === "policy" ? policy[0] === "--strict" ? "strict" : "dependabot" : command;
  if (!actions.some((a) => a === action)) throw new TapsterError("Unknown project operation", manageHelp);
  if (!hubName(hub).split("/")[1]!.startsWith("homebrew-")) throw new TapsterError("Choose a homebrew- hub", manageHelp);
  const gh = await userGitHub();
  const { login } = await gh.json<{ login: string }>("GET", "/user");
  if (login.toLowerCase() !== hub.split("/")[0]!.toLowerCase()) throw new TapsterError("Choose a hub you own", manageHelp);
  const plan = managementPlan(hub, (await hubFile(gh, hub)).text, name, action as Action);
  console.log(`${hub} · main · tapster.yml\n${plan.repo} · ${plan.affected.join(", ")}\n${plan.impact}\n\nProposed tapster.yml\n${plan.after}`);
  if (apply) console.log(`Review and merge on GitHub: ${(await proposeManagement(gh, plan)).url}`);
  else console.log("Dry run. Use --apply to open a pull request.");
}
