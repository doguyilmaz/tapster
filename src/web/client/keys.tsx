import { signal } from "@preact/signals";
import { useState } from "preact/hooks";
import type { HubView } from "../contract";
import { post } from "./api";
import { confirm } from "./confirm";
import { go, loadHub, loadStatuses, say } from "./state";
import { Badge, Busy, Copy, DiffBlock, Field, FileDrop, Note, Out, Problem, useAction } from "./ui";

export function AppKeyForm({ h, onDone, onCancel }: { h: HubView; onDone(): void; onCancel?: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, problem, run] = useAction();
  const save = async (e: Event) => {
    e.preventDefault();
    if (!file || !await confirm(`Store the replacement App key in ${h.name}?`, <p>tapster verifies the key belongs to {h.app.slug}, checks its installation and replaces the hub's private key. Delete the old key on GitHub after the new key is stored.</p>, "Store the key")) return;
    void run(async () => {
      const data = new FormData(); data.set("hub", h.name); data.set("pem", file);
      await post("/api/hub/app/key", data);
      setFile(null); await loadHub(); onDone();
      say("ok", "Stored the App key. Delete the downloaded file and revoke older keys in the App's settings.");
    });
  };
  return <form class="stack tight" onSubmit={save}>
    <p class="muted">Open the GitHub App's settings, scroll to Private keys and generate a private key. Choose the downloaded .pem file here.</p>
    <Out href={`https://github.com/settings/apps/${h.app.slug ?? ""}`}>Open the App's settings</Out>
    <FileDrop name="app-pem" accept=".pem" label="The signing App's .pem file" file={file} onFile={setFile} hint="The key goes only into this hub's protected environment. Revoke older keys on GitHub after it is stored." />
    <Problem problem={problem} />
    <div class="row"><Busy busy={busy} disabled={!file} holds={(v) => v.app} class="btn primary small" type="submit">Store the App key</Busy>
    {onCancel && <button type="button" class="btn quiet small" onClick={onCancel} disabled={busy}>Cancel</button>}</div>
  </form>;
}

type Package = HubView["packages"][number];
type SparklePlan = { before: string; entry: string | null; publicKey: string | null };

// The app the user came from when Configuration sent them to the Sparkle keys.
const sparkleApp = signal<string | null>(null);

// Shown until the app's key is in its entry and in the hub.
export function SparkleSettings({ h, project }: { h: HubView; project: Package }) {
  const label = project.sparkle;
  if (label === undefined || h.extras.sparkle.some((s) => s.label === label && s.stored)) return null;
  return <div class="card pad stack tight sparkle-settings">
    <div class="spread">
      <strong>Automatic updates</strong>
      <button type="button" class="btn quiet small" onClick={() => { sparkleApp.value = project.name; go("/setup?step=extras&tool=sparkle"); }}>{label ? "Store the key" : "Add a Sparkle key"}</button>
    </div>
    <p class="muted small">{label ? `The hub does not hold the Sparkle key ${label} yet. New releases of ${project.name} wait for it.` : "An app that updates through Sparkle needs a key. This one has none."}</p>
    {label && <div><Badge tone="warn">Key missing</Badge></div>}
  </div>;
}

const labelFor = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 40);

export function NewSparkleKey({ h, onAdded }: { h: HubView; onAdded: (label: string) => void }) {
  const apps = h.packages.filter((p) => p.sparkle === null);
  const [picked, setPicked] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [made, setMade] = useState<{ publicKey: string; account: string; app: string | null } | null>(null);
  const [proposal, setProposal] = useState<string | null>(null);
  const [busy, problem, run] = useAction();
  const app = picked === "" ? undefined : apps.find((p) => p.name === (picked ?? sparkleApp.value)) ?? apps[0];
  const label = typed ?? (app ? labelFor(app.name) : "");
  const create = async () => {
    if (!await confirm("Create a new Sparkle key?", <p>tapster saves a new key in this computer's keychain using account {label}. Then put its public key in the app and its hub entry. Keep an offline backup before storing it in the hub.</p>, "Create the key")) return;
    setMade({ ...await post<{ publicKey: string; account: string }>("/api/hub/sparkle/new", { hub: h.name, label }), app: null });
  };
  const createFor = async (p: Package) => {
    const target = { hub: h.name, name: p.name, repo: p.repo };
    const preview = () => post<SparklePlan>("/api/projects/entry/sparkle", { ...target, label });
    let plan = await preview();
    const found = plan.entry !== null;
    if (!found) {
      await post("/api/hub/sparkle/new", { hub: h.name, label });
      plan = await preview();
    }
    if (!await confirm(`Add the Sparkle key to ${p.name}?`, <>
      <p>{found ? `Your keychain already has the key ${label}.` : `The new key ${label} is in your keychain.`} tapster proposes and merges this entry change in {h.name}. New releases of {p.name} then wait until you store the key in the hub.</p>
      <DiffBlock before={plan.before} after={plan.entry!} label={`Sparkle key of ${p.name}`} />
    </>, "Add the key")) {
      say("info", `The key ${label} stays in your keychain. The hub did not change.`);
      return;
    }
    try {
      const opened = await post<{ pr: string; head: string; entry: string }>("/api/projects/entry/propose", { ...target, entry: plan.entry, before: plan.before });
      setProposal(opened.pr);
      await post("/api/projects/entry/merge", { ...target, entry: opened.entry, sha: opened.head, before: plan.before });
      setProposal(null);
    } catch (error) {
      void loadHub();
      void loadStatuses(true);
      throw error;
    }
    setMade({ publicKey: plan.publicKey!, account: label, app: p.name });
    onAdded(label);
    await loadHub();
    void loadStatuses(true);
    say("ok", `Added the Sparkle key ${label} to ${p.name}. Store it in the hub next.`);
  };
  return <form class="card pad stack tight" onSubmit={(e) => { e.preventDefault(); void run(() => app ? createFor(app) : create()); }}>
    <strong>Create a Sparkle key</strong>
    {made ? <Note tone="ok" title={made.app ? `Added to the entry of ${made.app}` : `Saved in your keychain as ${made.account}`}>
      <span>Public key (SUPublicEDKey): <code style="overflow-wrap: anywhere">{made.publicKey}</code> <Copy text={made.publicKey} /></span>
      <span>{made.app ? `Put this public key in the app. Then read the key ${made.account} above to back it up and store it in the hub.` : `For a rotation, set sparkle.next_key to ${made.account} and sparkle.next_public_key to this public key in the project's Configuration. Then read the key above to back it up and store it in the hub.`}</span>
      <button type="button" class="btn secondary small" onClick={() => { setMade(null); setTyped(null); setPicked(null); }}>Create another key</button>
    </Note> : <>
      {apps.length > 0 && <div class="field"><label for="sparkle-new-app">App</label>
        <select id="sparkle-new-app" class="input" value={app?.name ?? ""} onChange={(e) => { setPicked((e.currentTarget as HTMLSelectElement).value); setTyped(null); }}>
          {apps.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
          <option value="">None, only create a key</option>
        </select>
      </div>}
      <Field name="sparkle-new-label" label="Key label" value={label} onInput={setTyped} hint={app ? "Lowercase letters and digits. A key your keychain already has under this label is used as it is." : "Lowercase letters and digits, for example myapp2. Existing keys are kept."} />
      <Busy busy={busy} disabled={!/^[a-z0-9]{1,40}$/.test(label)} holds={(v) => [v.packages, v.extras.sparkle]} class="btn secondary small" type="submit">{app ? `Create and add to ${app.name}` : "Create in my keychain"}</Busy></>}
    <Problem problem={problem} />
    {proposal && <Out href={proposal} class="btn secondary small">Review the pending entry change</Out>}
  </form>;
}
