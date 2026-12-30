import type { HealthView } from "./contract";
import { capFirst } from "./steps";

type Check = HealthView["checks"][number];

const issues: Record<string, string> = {
  "the credentials this hub needs are stored": "Missing hub credentials",
  "every project rings the hub's doorbell": "Projects are missing the doorbell address",
  "the doorbell keeps the workflow's schedule": "Check the doorbell schedule",
  "the hub ran in the last day": "No scheduled or dispatched run in 24 hours",
  "the hub workflow is enabled": "Hub workflow disabled",
  "the hub workflow exists": "Hub workflow missing",
  "the hub workflow is tapster's template": "Hub workflow differs from the template",
  "the hub workflow runs only on schedule and manual dispatch": "Unexpected workflow triggers",
  "the tapster environment exists": "Missing tapster environment",
  "only main may open the tapster environment": "Environment access needs review",
  "main cannot be deleted or force-pushed, by anyone": "Incomplete protection on main",
  "the default workflow token is read-only": "Workflow token permissions need review",
  "the hub runs only GitHub's and tapster's actions, pinned by commit": "Review allowed actions",
  "only you can change the hub": "Check who can change the hub",
  "every Sparkle key is stored and passed to the sparkle step": "Sparkle key setup incomplete",
  "the Linux repositories can be signed and deployed": "Linux publishing needs attention",
  "every certificate the packages name is stored and passed to the workflow": "Check package certificates",
  "credentials are secrets, not variables": "Credentials exposed as variables",
  "tapster.yml is valid": "Check tapster.yml",
};

export function checkTitle({ name, ok, note }: Check): string {
  if (ok) return note?.startsWith("protection is off") ? name.replace(/ is protected$/, " has protection turned off") : capFirst(name);
  if (Object.hasOwn(issues, name)) return issues[name]!;
  if (name.endsWith(" is protected")) return name.replace(/ is protected$/, " needs protection");
  if (name.endsWith(" holds no release secrets")) return name.replace(/ holds no release secrets$/, " still has release secrets");
  if (name.endsWith(" exists")) return name.replace(/ exists$/, " could not be found");
  if (name.endsWith(" is valid for 30 more days")) return capFirst(name.replace(/ is valid for 30 more days$/, " needs renewal"));
  return `Failed check: ${name}`;
}

const WORKFLOW = new Set(["the hub workflow exists", "the hub workflow is tapster's template", "the hub workflow runs only on schedule and manual dispatch", "tapster.yml is valid"]);

export function checkDestination({ name, fix }: Check, packages: { name: string; repo: string }[]) {
  if (WORKFLOW.has(name) && (name !== "tapster.yml is valid" || fix === "Run tapster init.")) return { path: "/setup?step=files", label: "Review hub files" };
  if (name === "the credentials this hub needs are stored") {
    if (fix.includes("TAPSTER_APP_")) return { path: "/setup?step=app", label: "Check GitHub App" };
    if (fix.includes("MACOS_SIGN") || fix.includes("TAPSTER_TEAM_ID")) return { path: "/setup?step=certificate", label: "Check certificate" };
    if (fix.includes("MACOS_NOTARY")) return { path: "/setup?step=notary", label: "Check notarization key" };
    return { path: "/setup", label: "Open Settings" };
  }
  if (name === "every project rings the hub's doorbell" || name === "the doorbell keeps the workflow's schedule") return { path: "/setup?step=extras&tool=doorbell", label: "Open Doorbell" };
  if (name.includes("Sparkle key")) return { path: "/setup?step=extras&tool=sparkle", label: "Open Sparkle keys" };
  if (name.startsWith("the Linux repositories")) return { path: "/setup?step=extras&tool=linux", label: "Open Linux settings" };
  if (name === "the Developer ID certificate is valid for 30 more days") return { path: "/setup?step=certificate", label: "Check certificate" };
  if (name.startsWith("the Developer ID certificate ") || name.startsWith("every certificate ")) return { path: "/setup?step=extras&tool=certificates", label: "Check certificates" };
  const project = packages.find((p) => name === `${p.repo} is protected` || name === `${p.repo} holds no release secrets`);
  if (project) return { path: `/projects?package=${encodeURIComponent(project.name)}`, label: `Review ${project.name}` };
  return null;
}
