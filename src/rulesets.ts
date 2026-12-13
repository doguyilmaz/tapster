import { GitHubError } from "./errors";
import { type GitHub, early } from "./github";

const ADMIN_ONLY: { actor_id: number | null; actor_type: string; bypass_mode: string }[] = [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }];
const DEPLOY_KEYS = { actor_id: null, actor_type: "DeployKey", bypass_mode: "always" };

export const TAG_RULESET = {
  name: "tapster tags",
  target: "tag",
  enforcement: "active",
  bypass_actors: ADMIN_ONLY,
  conditions: { ref_name: { include: ["~ALL"], exclude: [] as string[] } },
  rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }],
};

export const BRANCH_RULESET = {
  name: "tapster branches",
  target: "branch",
  enforcement: "active",
  bypass_actors: ADMIN_ONLY,
  conditions: { ref_name: { include: ["~ALL"], exclude: [] as string[] } },
  rules: [{ type: "creation" }, { type: "update" }, { type: "deletion" }, { type: "non_fast_forward" }],
};

export const DEPENDABOT_BRANCHES = "refs/heads/dependabot/**";

export function rulesetBodies(deployKeys: boolean, dependabot = false): [typeof TAG_RULESET, typeof BRANCH_RULESET] {
  const bypass_actors = deployKeys ? [...ADMIN_ONLY, DEPLOY_KEYS] : ADMIN_ONLY;
  const conditions = { ref_name: { include: ["~ALL"], exclude: dependabot ? [DEPENDABOT_BRANCHES] : [] } };
  return [{ ...TAG_RULESET, bypass_actors }, { ...BRANCH_RULESET, conditions }];
}

type Ruleset = {
  id: number;
  name: string;
  target: string;
  enforcement: string;
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
  rules?: { type: string }[];
  bypass_actors?: { actor_id: number | null; actor_type: string }[];
  current_user_can_bypass?: string;
};

export type Viewer = "app" | "admin";

function bypassable(r: Ruleset, viewer: Viewer): boolean {
  if (viewer === "app") return r.current_user_can_bypass !== "never";
  return (r.bypass_actors ?? []).some((a) => !(a.actor_type === "DeployKey" || (a.actor_type === "RepositoryRole" && a.actor_id === 5)));
}

async function kind(gh: GitHub, repo: string, target: "tag" | "branch", wanted: string[], viewer: Viewer, dependabot: boolean): Promise<{ problems: string[]; ok: boolean }> {
  let list: Ruleset[];
  try {
    list = await gh.json<Ruleset[]>("GET", `/repos/${repo}/rulesets?targets=${target}`);
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 403 || e.status === 404)) return { problems: ["GitHub offers no rulesets on this repository; private repositories need a paid plan for them"], ok: false };
    throw e;
  }
  const active = await Promise.all(list.filter((r) => r.target === target && r.enforcement === "active").map((r) => gh.json<Ruleset>("GET", `/repos/${repo}/rulesets/${r.id}`)));
  if (active.length === 0) return { problems: [`no active ${target} ruleset protects every ${target}`], ok: false };
  const allowed = target === "branch" && dependabot ? [DEPENDABOT_BRANCHES] : [];
  const covering = active.filter((r) => (r.conditions?.ref_name?.include ?? []).includes("~ALL") && (r.conditions?.ref_name?.exclude ?? []).every((x) => allowed.includes(x)));
  if (covering.length === 0) return { problems: [`no active ${target} ruleset covers every ${target} (~ALL) without exclusions`], ok: false };
  const problems = covering.filter((r) => bypassable(r, viewer)).map((r) => `the App or another actor can bypass ${r.name}`);
  const held = new Set(covering.filter((r) => !bypassable(r, viewer)).flatMap((r) => (r.rules ?? []).map((x) => x.type)));
  const missing = wanted.filter((w) => !held.has(w));
  if (missing.length) problems.push(`the ${target} rulesets do not restrict ${missing.join(", ")}`);
  return { problems, ok: problems.length === 0 };
}

async function assess(gh: GitHub, repo: string, branch: string, viewer: Viewer, dependabot = false): Promise<{ tag: string[]; branch: string[] }> {
  // All three reads start at once; they are awaited in the order they were once made, so the first failure stays the same.
  const tagP = kind(gh, repo, "tag", TAG_RULESET.rules.map((r) => r.type), viewer, false);
  const headP = early(kind(gh, repo, "branch", BRANCH_RULESET.rules.map((r) => r.type), viewer, dependabot));
  const rulesP = early(gh.json<{ type: string }[]>("GET", `/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`));
  const tag = await tagP;
  const head = await headP;
  if (head.ok) {
    const live = new Set((await rulesP).map((r) => r.type));
    if (!["update", "deletion", "non_fast_forward"].every((t) => live.has(t))) head.problems.push("GitHub does not enforce rulesets on this repository; private repositories need a paid plan for them");
  }
  return { tag: tag.problems, branch: head.problems };
}

export async function protectionProblems(gh: GitHub, repo: string, branch: string, viewer: Viewer, dependabot = false): Promise<string[]> {
  const found = await assess(gh, repo, branch, viewer, dependabot);
  return [...found.tag, ...found.branch];
}

export type Protection = { status: "created" | "exists" | "unavailable"; deployKeys: boolean; dependabot: boolean };

export async function createProtection(gh: GitHub, repo: string, branch: string, deployKeys = false, dependabot?: boolean): Promise<Protection> {
  let existing: Ruleset[];
  try {
    existing = await gh.json<Ruleset[]>("GET", `/repos/${repo}/rulesets`);
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 403 || e.status === 404)) return { status: "unavailable", deployKeys, dependabot: !!dependabot };
    throw e;
  }
  const ours = await Promise.all(existing.filter((r) => r.name === TAG_RULESET.name || r.name === BRANCH_RULESET.name).map((r) => gh.json<Ruleset>("GET", `/repos/${repo}/rulesets/${r.id}`)));
  const keys = deployKeys || ours.some((r) => (r.bypass_actors ?? []).some((a) => a.actor_type === "DeployKey"));
  const bot = dependabot ?? ours.some((r) => (r.conditions?.ref_name?.exclude ?? []).includes(DEPENDABOT_BRANCHES));
  const result = (status: Protection["status"]): Protection => ({ status, deployKeys: keys, dependabot: bot });
  const before = await assess(gh, repo, branch, "admin", bot);
  if (before.tag.concat(before.branch).some((p) => p.includes("offers no rulesets"))) return result("unavailable");
  const rewrite = keys !== ours.some((r) => (r.bypass_actors ?? []).some((a) => a.actor_type === "DeployKey")) || bot !== ours.some((r) => (r.conditions?.ref_name?.exclude ?? []).includes(DEPENDABOT_BRANCHES));
  if (before.tag.length + before.branch.length === 0 && !rewrite) return result("exists");
  const [tagBody, branchBody] = rulesetBodies(keys, bot);
  try {
    for (const [body, problems] of [[tagBody, before.tag], [branchBody, before.branch]] as const) {
      if (problems.length === 0 && !rewrite) continue;
      const same = existing.find((r) => r.name === body.name);
      if (same) await gh.json("PUT", `/repos/${repo}/rulesets/${same.id}`, body);
      else await gh.json("POST", `/repos/${repo}/rulesets`, body);
    }
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 403 || e.status === 422)) return result("unavailable");
    throw e;
  }
  return result((await protectionProblems(gh, repo, branch, "admin", bot)).length === 0 ? "created" : "unavailable");
}
