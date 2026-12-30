import type { ProjectStatus } from "./contract";
import { canRelease, idle, pendingAuto, projectNext, projectUpdates, releaseMode, skipNote, type ProjectStepId } from "./status";

export const groups = {
  attention: "Needs attention",
  next: "Next up",
  active: "In progress",
  current: "Released",
  paused: "Paused",
};

export type ProjectFocus = ProjectStepId | "failure" | "config" | "manage";

export type ProjectSummary = {
  group: keyof typeof groups;
  title: string;
  detail: string;
  action: string;
  focus?: ProjectFocus;
};

export function projectSummary(s: ProjectStatus): ProjectSummary {
  const r = s.release;
  const draft = r.draft;
  const next = projectNext(s);
  const config = projectUpdates(s).find((u) => u.id === "config");
  const issue = (title: string, detail: string, action: string, focus?: ProjectFocus): ProjectSummary =>
    ({ group: "attention", title, detail, action, focus });
  const active = (title: string, detail: string, action: string, focus: ProjectFocus): ProjectSummary =>
    ({ group: "active", title, detail, action, focus });

  const ready = (title: string, detail: string, action: string, focus: ProjectFocus): ProjectSummary =>
    ({ group: "next", title, detail, action, focus });

  if (s.unreadable) return issue("Repository unavailable", s.unreadable, "Review project");
  if (r.unavailable || r.unverified) return issue("Release status unverified", "GitHub did not return enough information to verify this release. Check again before retrying.", "Review status", "release");
  if (r.failure) return issue(`${r.failure.step} failed`, r.failure.reason, "Review failure", "failure");
  if (draft?.note) return issue(`Draft ${draft.tag} blocked`, draft.note, config ? "Review configuration" : "Review draft", config ? "config" : "release");
  if (s.paused) return { group: "paused", title: "Publishing paused", detail: `The hub skips ${s.repo} until you resume publishing. Existing releases remain available.`, action: "Manage publishing", focus: "manage" };
  if (config) return issue(s.config?.pending ? "Review configuration changes" : "Update the hub entry", config.detail, "Review configuration", "config");
  switch (next?.id) {
    case "setup":
      return issue(next.label, s.setup.problems[0] || `The project needs a workflow that opens a draft release on ${s.defaultBranch}.`, "Review workflow", "setup");
    case "protect":
      return issue(next.label, s.protection.problems[0] || "Check which branches and tags the hub can publish.", "Review protection", "protect");
    case "entry":
      return issue(next.label, s.entry.blocked || (s.entry.pr ? "Review the package and its files before merging the open pull request." : "Add the package to the hub so it can verify and publish drafts."), "Review hub entry", "entry");
    case "app":
      if (s.app.running) return active("Checking App access", `The hub is checking whether its GitHub App can reach ${s.repo}.`, "View check", "app");
      if (s.app.reaches === false) return issue("App access needed", s.app.reason || `The hub’s GitHub App cannot reach ${s.repo}.`, "Review access", "app");
      return ready("Verify App access", `Check that the hub’s GitHub App can read drafts and publish releases for ${s.name}.`, "Review access", "app");
    case "secrets":
      return issue("Review old secrets", "The hub has published a release. Check which project secrets you can now remove.", "Review secrets", "secrets");
  }
  if (draft) {
    if (draft.waiting?.length) return active(`Waiting for files for ${draft.tag}`, `This draft also needs files from ${draft.waiting.join(" and ")} before the hub can publish it.`, "Track draft", "release");
    return active(`Draft ${draft.tag}`, "The project opened a draft. Follow the hub’s checks before it publishes the release.", "Track draft", "release");
  }
  if (next) {
    const gate = canRelease(s);
    if (next.state === "wait" && r.highest) return active(`Tagged ${r.highest}`, "The tag exists on GitHub. Check the build and its draft release.", "Track release", "release");
    const failed = r.failedBuild ? `The build of ${r.failedBuild.tag} failed. ` : "";
    if (failed && r.atHead) return issue(next.label, "The release workflow ended before it opened a draft. Run it again on GitHub or push a fix.", "Review failure", "release");
    if (r.head?.skip) return issue("Release skipped", skipNote(s.defaultBranch, r.head) ?? next.label, "Review commit", "release");
    const pending = pendingAuto(s);
    if (pending?.approve) return issue(next.label, `${failed}A commit marks a breaking change. Automatic releases wait for you to approve a major version.`, "Review release", "release");
    if (pending) return ready(next.label, `${failed}${r.auto === "daily" ? "The next daily check releases it." : "The next matching push releases it."} You can also release it now.`, "Review release", "release");
    if (r.autoTag) return ready(r.changes ? "New commits" : next.label, releaseMode(s)!.detail, "Review automation", "release");
    if (!gate.ok) return issue("Check the latest commit", gate.why ?? next.label, "Review commit", "release");
    return ready(r.latest ? "Review the next release" : "Prepare the first release", failed + (r.decision || r.suggest?.reason || `Choose a version for the latest commit on ${s.defaultBranch}. Review the tag before creating it on GitHub.`), "Review release", "release");
  }
  if (!r.latest || (r.atHead && r.atHead !== r.latest.tag)) return ready(`Tagged ${r.atHead}`, "This commit has a tag. Check the workflow before creating another release.", "Review tag", "release");
  return { group: "current", title: `Published ${r.latest.tag}`, detail: idle(s) && r.changes ? "Commits since then change only documentation, automation or ignored paths." : r.latest.byHub ? "The hub published this release on GitHub." : `The latest commit on ${s.defaultBranch} already has this release on GitHub.`, action: "View release", focus: "release" };
}
