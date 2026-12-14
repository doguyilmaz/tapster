import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pins from "../../templates/pins.json";
import template from "../../templates/project/sparkle-migration.yml" with { type: "text" };
import { isApp, NAME, parseConfig } from "../config";
import { TapsterError } from "../errors";
import type { GitHub } from "../github";
import { readHubFile } from "../hubcommit";
import { runPath } from "../run";
import { checkHub, checkedMain, lockedEnvironment, or404 } from "../web/api/access";
import { cliGh, currentRepo, userGitHub } from "./gh";
import { FLOW } from "./hubfiles";
import { readRegular, writeInside } from "./paths";
import { waitFor } from "./poll";

const file = "tapster-sparkle.yml";
const path = `.github/workflows/${file}`;
const fail = (reason: string, fix = "Check the project and hub settings, then run tapster migrate-sparkle again.") => new TapsterError(reason, fix);

export function migrationWorkflow(recipient: string, signer: string): string {
  const hash = createHash("sha256");
  for (const key of [recipient, signer]) {
    const raw = Buffer.from(key, "base64");
    if (raw.length !== 32 || raw.toString("base64") !== key) throw fail("invalid public key");
    hash.update(raw);
  }
  const upload = pins["actions/upload-artifact"];
  return template.replace("__KEY_PIN__", hash.digest("hex")).replace("__UPLOAD_SHA__", upload.sha).replace("__UPLOAD_TAG__", upload.tag);
}

async function destination(gh: GitHub, owner: string, hub: string, project: string, name: string) {
  const repo = await gh.json<{ full_name: string; permissions: { admin: boolean } }>("GET", `/repos/${hub}`);
  if (!repo.permissions.admin || repo.full_name !== hub) throw fail("use the current name of a hub you administer");
  await lockedEnvironment(gh, hub);
  const head = await checkedMain(gh, hub, owner, true);
  const config = parseConfig(await readHubFile(gh, hub, "tapster.yml", head) ?? "", owner);
  const pkg = config.packages.find((p) => p.name === name);
  if (!pkg || !isApp(pkg) || pkg.repo !== project || !pkg.sparkle || pkg.sparkle.next_key) throw fail("the hub needs a matching app with one active Sparkle key");
  const label = pkg.sparkle.key;
  if (config.packages.some((p) => p !== pkg && isApp(p) && (p.sparkle?.key === label || p.sparkle?.next_key === label))) throw fail("the Sparkle label is shared by multiple apps");
  const secret = `SPARKLE_KEY_${label.toUpperCase()}`;
  const base = `/repos/${hub}/environments/tapster/secrets`;
  if (await or404(gh.json("GET", `${base}/${secret}`))) throw fail("the hub already has this key", "Use tapster doctor to check the existing setup.");
  const flow = await readHubFile(gh, hub, FLOW, head);
  if (!flow?.includes(`${secret}: "\${{ secrets.${secret} }}"`)) throw fail("the hub workflow does not pass this key", "Run tapster init --workflow in the hub and merge the result first.");
  const recipient = await gh.json<{ key_id: string; key: string }>("GET", `${base}/public-key`);
  if (!recipient.key_id) throw fail("GitHub returned no environment key id");
  return { url: `${base}/${secret}`, recipient, workflow: migrationWorkflow(recipient.key, pkg.sparkle.public_key) };
}

async function download(project: string, run: number): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), "tapster-sparkle-"));
  try {
    await runPath(cliGh(), "gh", ["run", "download", String(run), "--repo", project, "--name", "sparkle-migration", "--dir", dir], { timeoutMs: 60_000 });
    const data = readRegular(join(dir, "sparkle.sealed"), 176);
    if (!data || ![92, 176].includes(data.length)) throw fail("invalid sealed Sparkle key");
    return data;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Run = { head_sha: string; event: string; run_attempt: number; status: string; conclusion: string; actor: { login: string } };
export async function migrate(gh: GitHub, dir: string, project: string, hub: string, name: string, prepare: boolean, receive = download) {
  const { login } = await gh.json<{ login: string }>("GET", "/user");
  checkHub(hub, login);
  if (!NAME.test(name) || project.split("/")[0] !== login || project === hub) throw fail("choose an app in a separate project you own");
  const api = `/repos/${project}`;
  const repo = await gh.json<{ full_name: string; default_branch: string; permissions: { admin: boolean } }>("GET", api);
  if (!repo.permissions.admin || repo.full_name !== project) throw fail("use the current name of a project you administer");
  const branch = repo.default_branch;
  const dest = await destination(gh, login, hub, project, name);
  if (!await or404(gh.json("GET", `${api}/actions/secrets/SPARKLE_PRIVATE_KEY`))) throw fail("SPARKLE_PRIVATE_KEY is missing from the project");
  if (prepare) {
    if (existsSync(join(dir, path))) throw fail(`${path} already exists`, "Review it before replacing it.");
    await writeInside(dir, path, dest.workflow);
    console.log(`Review and merge ${path} into ${branch}. Repeat the command without --prepare.`);
    return;
  }
  const sha = (await gh.json<{ object: { sha: string } }>("GET", `${api}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`)).object.sha;
  if (await readHubFile(gh, project, path, sha) !== dest.workflow) throw fail("the migration workflow on the default branch does not match both current keys", "Prepare the workflow again and review it before merging.");
  const dispatch = await gh.json<{ workflow_run_id: number }>("POST", `${api}/actions/workflows/${file}/dispatches`, {
    ref: branch, return_run_details: true, inputs: { recipient: dest.recipient.key },
  });
  const run = dispatch?.workflow_run_id;
  if (!Number.isSafeInteger(run) || run <= 0) throw fail("GitHub did not identify the migration run");
  console.log(`Checking https://github.com/${project}/actions/runs/${run}`);
  const result = await waitFor(async () => {
    const current = await gh.json<Run>("GET", `${api}/actions/runs/${run}`);
    if (current.head_sha !== sha || current.event !== "workflow_dispatch" || current.run_attempt !== 1 || current.actor.login !== login) throw fail("the migration run changed");
    return current.status === "completed" ? current : null;
  }, { intervalMs: 5000 });
  if (result?.conclusion !== "success") throw fail("the migration workflow did not succeed", "Check the run and both public keys. The hub key was not changed.");
  const { artifacts } = await gh.json<{ artifacts: { id: number; name: string; size_in_bytes: number }[] }>("GET", `${api}/actions/runs/${run}/artifacts`);
  const artifact = artifacts[0];
  if (artifacts.length !== 1 || !artifact || artifact.name !== "sparkle-migration" || artifact.size_in_bytes > 4096) throw fail("unexpected migration artifact");
  try {
    const sealed = await receive(project, run);
    const current = await destination(gh, login, hub, project, name);
    if (dest.workflow !== current.workflow || dest.url !== current.url || dest.recipient.key_id !== current.recipient.key_id) throw fail("the hub configuration changed during migration");
    await gh.json("PUT", dest.url, { key_id: dest.recipient.key_id, encrypted_value: sealed.toString("base64") });
    console.log("Stored the Sparkle signing key in the hub. Keep the original until you verify an update and have an offline backup.");
  } finally {
    await gh.json("DELETE", `${api}/actions/artifacts/${artifact.id}`).catch(() => console.warn("GitHub could not delete the sealed artifact. It expires in one day."));
  }
}

export async function migrateSparkle(args: string[]) {
  const [hub, name, option] = args;
  if (!hub || !name || args.length > 3 || (option !== undefined && option !== "--prepare")) throw fail("expected a hub and package", "Run tapster migrate-sparkle --help.");
  await migrate(await userGitHub(), process.cwd(), await currentRepo(), hub, name, option === "--prepare");
}
