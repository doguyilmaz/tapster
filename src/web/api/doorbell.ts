import { randomBytes } from "node:crypto";
import { z } from "zod";
import { TapsterError } from "../../errors";
import { readHubFile } from "../../hubcommit";
import { register } from "../../mask";
import { type CreatedApp, convertManifest, permissionLines } from "../../cli/appflow";
import { Cloudflare, TOKEN_PAGE, accountTarget, pickAccount, tokenAccounts } from "../../cli/cloudflare";
import { checkDoorbellKey, deployDoorbell, doorbellManifest, doorbellRepos, doorbellStage, hubInstallation, onlyHub, ringProjects } from "../../cli/doorbell";
import { hubEnv, setEnvVariable } from "../../cli/gh";
import { FLOW } from "../../cli/hubfiles";
import { everyFromFlow } from "../../cli/schedule";
import { installLink } from "../../cli/hubpr";
import type { AppStart, BellCloud, BellInstallView, DoorbellDone, DoorbellView } from "../contract";
import { type Ctx, type Routes, type Session, readJson } from "../server";
import { hubFrom, keyOperation, lockedEnvironment } from "./access";

const HOLD = 3_600_000;
const PEM_LIMIT = 16 * 1024;
const ORPHAN = "If GitHub created the App anyway, delete it at https://github.com/settings/apps first, because its name would block a new one. Then create it again.";

const hubBody = z.object({ hub: z.string() }).strict();

function heldCloudflare(s: Session, hub: string) {
  const held = s.cloudflare.get(hub);
  if (held && Date.now() - held.at > HOLD) s.cloudflare.delete(hub);
  return s.cloudflare.get(hub) ?? null;
}

export function cloudView(s: Session, hub: string): BellCloud {
  const cloud = heldCloudflare(s, hub);
  return {
    cloudflare: cloud?.target ? { account: cloud.target.account.name, subdomain: cloud.target.subdomain } : null,
    accounts: cloud && !cloud.target ? cloud.accounts : null,
  };
}

export function doorbellView(s: Session, hub: string, v: (name: string) => string | null, ids: { owner: number; hub: number }): DoorbellView {
  const bell = s.bells.get(hub);
  const id = v("TAPSTER_DOORBELL_APP_ID");
  const slug = v("TAPSTER_DOORBELL_APP_SLUG");
  const app = id && slug ? { id, slug } : bell ? { id: bell.id, slug: bell.slug } : null;
  return {
    on: v("TAPSTER_DOORBELL") !== null,
    origin: v("TAPSTER_DOORBELL"),
    app,
    install: app ? installLink(app.slug, ids.owner, ids.hub) : null,
    key: Boolean(bell),
    ...cloudView(s, hub),
    tokenPage: TOKEN_PAGE,
  };
}

const storeBell = (hub: string, app: { id: string; slug: string }) => Promise.all([setEnvVariable(hub, "TAPSTER_DOORBELL_APP_ID", app.id), setEnvVariable(hub, "TAPSTER_DOORBELL_APP_SLUG", app.slug)]);

export async function bellCallback(c: Ctx, pending: { hub: string; owner: string }, code: string, back: (q: Record<string, string>) => Response): Promise<Response> {
  let created: CreatedApp;
  try {
    created = await convertManifest(code, pending.owner, ORPHAN, c.s.deps.fetch);
  } catch (e) {
    const p = e instanceof TapsterError ? e : new TapsterError("GitHub did not hand over the doorbell App", "Try again from Settings.");
    return back({ doorbell: "failed", hub: pending.hub, reason: p.reason, fix: p.fix });
  }
  register(created.pem);
  const app = { id: String(created.id), pem: created.pem, slug: created.slug, at: Date.now() };
  c.s.bells.set(pending.hub, app);
  try {
    await storeBell(pending.hub, app);
  } catch {
    return back({ doorbell: "unstored", hub: pending.hub, reason: "the hub did not take the doorbell App's ID", fix: "This setup still holds the App. Deploy the doorbell here; tapster stores the ID again first." });
  }
  return back({ doorbell: "created", hub: pending.hub });
}

const vars = async (gh: Parameters<typeof hubEnv>[0], hub: string) => ({ variables: (await hubEnv(gh, hub, "variables")).map((x) => ({ name: x.name, value: x.value ?? "" })) });

// A token that reaches several accounts never picks one by itself: the person picks it in setup.
async function cloudflare(c: Ctx): Promise<BellCloud> {
  const body = await readJson(c.req, z.object({ hub: z.string(), token: z.string().max(400) }).strict());
  const { hub } = await hubFrom(c, body.hub);
  const token = body.token.trim();
  if (!/^[A-Za-z0-9._-]{20,400}$/.test(token)) throw new TapsterError("that is not a Cloudflare API token", "Paste the token Cloudflare showed after Create Token. Cloudflare shows it once; create a new one if it is gone.");
  const cf = new Cloudflare(token, c.s.deps.fetch);
  const accounts = await tokenAccounts(cf);
  const target = accounts.length > 1 ? null : await accountTarget(cf, accounts[0]!, hub);
  c.s.cloudflare.set(hub, { token, accounts, target, at: Date.now() });
  return cloudView(c.s, hub);
}

const NO_TOKEN = () => new TapsterError("this setup holds no Cloudflare token", "Paste the token again: tapster keeps it in memory for an hour at most.");

async function account(c: Ctx): Promise<BellCloud> {
  const body = await readJson(c.req, z.object({ hub: z.string(), account: z.string().regex(/^[0-9a-f]{32}$/) }).strict());
  const { hub } = await hubFrom(c, body.hub);
  const held = heldCloudflare(c.s, hub);
  if (!held) throw NO_TOKEN();
  held.target = await accountTarget(new Cloudflare(held.token, c.s.deps.fetch), pickAccount(held.accounts, body.account), hub);
  return cloudView(c.s, hub);
}

async function appStart(c: Ctx): Promise<AppStart> {
  const { hub } = await readJson(c.req, hubBody);
  const { gh, login } = await hubFrom(c, hub);
  const now = vars(gh, hub);
  now.catch(() => undefined);
  await lockedEnvironment(gh, hub);
  if (doorbellStage(await now) !== "new") throw new TapsterError("the hub already has a doorbell App", "Reload the page; it continues with that App.");
  const state = randomBytes(16).toString("hex");
  for (const [k, p] of c.s.pending) if (Date.now() - p.at > HOLD) c.s.pending.delete(k);
  c.s.pending.set(state, { hub, owner: login, at: Date.now(), kind: "doorbell" });
  const manifest = doorbellManifest(login, hub, `http://${c.req.headers.get("host")}/app/callback`) as { name: string };
  return { action: `https://github.com/settings/apps/new?state=${state}`, manifest: JSON.stringify(manifest), permissions: permissionLines(manifest), name: manifest.name };
}

async function key(c: Ctx) {
  let form: Awaited<ReturnType<Request["formData"]>>;
  try {
    form = await c.req.formData();
  } catch {
    throw new TapsterError("the form could not be read", "Reload the page and try again.");
  }
  const { gh, hub } = await hubFrom(c, form.get("hub"));
  return keyOperation(c.s, hub, async () => {
    await lockedEnvironment(gh, hub);
    const rotating = form.get("rotate") === "true";
    const file = form.get("pem");
    if (!(file instanceof File) || file.size === 0) throw new TapsterError("no .pem file was attached", "Drop the .pem file GitHub downloaded and try again.");
    if (file.size > PEM_LIMIT) throw new TapsterError("that .pem file is too large", "Drop the .pem file GitHub downloaded for the doorbell App.");
    const v = await vars(gh, hub);
    if (doorbellStage(v) !== (rotating ? "done" : "resume")) throw new TapsterError("the hub has no doorbell App waiting for a key", "Reload the page.");
    const id = v.variables.find((x) => x.name === "TAPSTER_DOORBELL_APP_ID")!.value;
    const slug = v.variables.find((x) => x.name === "TAPSTER_DOORBELL_APP_SLUG")!.value;
    const pem = await file.text();
    await checkDoorbellKey(id, slug, pem, c.s.deps.fetch);
    c.s.bells.set(hub, { id, pem, slug, at: Date.now() });
    return { held: true };
  });
}

const heldBell = (s: Session, hub: string) => {
  const bell = s.bells.get(hub);
  if (!bell) throw new TapsterError("this setup holds no key of the doorbell App", "Create the App here first. If it exists, drop a new private key of it here.");
  return bell;
};

async function installation(c: Ctx): Promise<BellInstallView> {
  const { hub } = await hubFrom(c, c.url.searchParams.get("hub"));
  const bell = heldBell(c.s, hub);
  return hubInstallation(bell.id, bell.pem, hub, c.s.deps.fetch);
}

async function deploy(c: Ctx): Promise<DoorbellDone> {
  const { hub, rotate = false } = await readJson(c.req, z.object({ hub: z.string(), rotate: z.boolean().optional() }).strict());
  const { gh } = await hubFrom(c, hub);
  return keyOperation(c.s, hub, async () => {
    await lockedEnvironment(gh, hub);
    const bell = heldBell(c.s, hub);
    const cloud = heldCloudflare(c.s, hub);
    if (!cloud) throw NO_TOKEN();
    if (!cloud.target) throw new TapsterError("no Cloudflare account is picked yet", "Pick the account for the doorbell in step 1.");
    const target = cloud.target;
    const current = await vars(gh, hub);
    const stage = doorbellStage(current);
    if (stage === "done" && !rotate) throw new TapsterError("the hub already has a doorbell", "Choose Replace the doorbell key to redeploy it with a new key.");
    if (rotate && stage !== "done") throw new TapsterError("the hub has no working doorbell to rotate", "Set up the doorbell first.");
    if (rotate && target.origin !== current.variables.find((v) => v.name === "TAPSTER_DOORBELL")?.value) throw new TapsterError("this Cloudflare account does not run the existing doorbell", "Use a token for the account at the existing doorbell address. Nothing was changed.");
    if (rotate && (bell.id !== current.variables.find((v) => v.name === "TAPSTER_DOORBELL_APP_ID")?.value || bell.slug !== current.variables.find((v) => v.name === "TAPSTER_DOORBELL_APP_SLUG")?.value)) throw new TapsterError("the doorbell App changed while this page was open", "Reload and choose the replacement key again.");
    const installed = onlyHub(hub, await hubInstallation(bell.id, bell.pem, hub, c.s.deps.fetch));
    await storeBell(hub, bell);
    const [flow, config] = await Promise.all([readHubFile(gh, hub, FLOW, "main"), readHubFile(gh, hub, "tapster.yml", "main")]);
    const every = (flow && everyFromFlow(flow)) || 10;
    const repos = config === null ? [] : doorbellRepos(config, hub.split("/")[0]!);
    const origin = await deployDoorbell(gh, new Cloudflare(cloud.token, c.s.deps.fetch), target, { hub, appId: bell.id, pem: bell.pem, installation: installed, every });
    const rung = rotate ? { rung: [], missed: [] } : await ringProjects(hub, repos, origin);
    c.s.cloudflare.delete(hub);
    c.s.bells.delete(hub);
    return { origin, ...rung };
  });
}

export const doorbellRoutes: Routes = {
  "POST /api/hub/doorbell/cloudflare": cloudflare,
  "POST /api/hub/doorbell/account": account,
  "POST /api/hub/doorbell/app": appStart,
  "POST /api/hub/doorbell/key": key,
  "GET /api/hub/doorbell/installation": installation,
  "POST /api/hub/doorbell/deploy": deploy,
};
