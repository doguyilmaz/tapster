import { useEffect, useState } from "preact/hooks";
import type { Problem as ProblemView } from "../contract";
import { post } from "./api";
import { account, hubs, loadHubs, problemOf, session } from "./state";
import { Badge, Busy, Icon, Note, Problem, Spinner } from "./ui";

export function HubChooser({ onChosen, onCancel }: { onChosen: (name: string) => void; onCancel: (() => void) | null }) {
  const [problem, setProblem] = useState<ProblemView | null>(null);
  const [name, setName] = useState("homebrew-tap");
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [busy, setBusy] = useState(false);
  const login = account.value?.state === "ok" ? account.value.login : "you";
  useEffect(() => {
    loadHubs().catch((e) => setProblem(problemOf(e)));
  }, []);
  const list = hubs.value;
  const here = session.value?.here.hub ?? null;
  const taken = list?.some((h) => h.name.toLowerCase() === `${login}/${name}`.toLowerCase()) ?? false;
  const valid = /^homebrew-[A-Za-z0-9._-]{1,80}$/.test(name);
  const create = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const made = await post<{ hub: string }>("/api/hubs", { name, private: visibility === "private" });
      onChosen(made.hub);
    } catch (err) {
      setProblem(problemOf(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="stack chooser">
      <div class="hello">
        <div class="stack tight">
          <h1 class="title">Choose your hub</h1>
          <p class="lead">
            Pick the Homebrew tap that will sign and publish your releases. Setup runs on this computer. Your keys stay in your own accounts.
          </p>
          {onCancel && (
            <p>
              <button type="button" class="btn quiet" onClick={onCancel}>
                Keep the current hub
              </button>
            </p>
          )}
        </div>
        <div class="postage" aria-hidden="true">
          <img src="/courier.webp" alt="" width="180" height="180" />
          <svg viewBox="0 0 140 80" fill="none" stroke="currentColor" stroke-width="1.6">
            <circle cx="98" cy="40" r="37" /><circle cx="98" cy="40" r="32" />
            <path d="M75 28h46M75 52h46M5 25q14-7 29 0t31 0M5 35q14-7 29 0t31 0M5 45q14-7 29 0t31 0M5 55q14-7 29 0t31 0" />
            <text x="98" y="44" text-anchor="middle" font-weight="700" font-size="13" fill="currentColor" stroke="none">tapster</text>
          </svg>
        </div>
      </div>
      <Problem problem={problem} />
      <section class="stack tight" aria-labelledby="yours">
        <h2 id="yours" class="section-title">
          Your taps
        </h2>
        {list === null && !problem && (
          <p class="row muted">
            <Spinner /> Looking for repositories named homebrew-… on your account
          </p>
        )}
        {list?.length === 0 && <p class="muted">You have no repository named homebrew-… yet. Create one below.</p>}
        <div class="choices">
          {list?.map((h) => (
            <button type="button" class="choice" key={h.name} onClick={() => onChosen(h.name)}>
              <Icon name="package" />
              <span class="grow">
                <span class="mono">{h.name}</span>
                <span class="muted small">{h.tapster ? "Open existing hub" : "Set up this tap"}</span>
              </span>
              {h.name === here && <Badge tone="next">This folder</Badge>}
              <Badge tone={h.private ? "warn" : undefined}>{h.private ? "Private" : "Public"}</Badge>
              <Icon name="right" />
            </button>
          ))}
        </div>
      </section>
      <details class="card pad new-hub" open={list?.length === 0}>
        <summary class="section-title">Create a new tap</summary>
        <form class="stack" onSubmit={create}>
          <div class="field">
            <label for="tap-name">Repository name</label>
            <div class="row" style="flex-wrap: nowrap">
              <span class="mono muted">{login}/</span>
              <input class="input mono" id="tap-name" value={name} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value.trim())} spellcheck={false} autoComplete="off" />
            </div>
            <span class="hint">
              Users install with <code>brew install {login}/{name.replace(/^homebrew-/, "") || "tap"}/&lt;name&gt;</code>.
            </span>
          </div>
          <fieldset class="stack tight" style="border: 0; padding: 0; margin: 0">
            <legend class="label" style="font-weight: 600; font-size: 0.92rem; margin-bottom: 0.4rem">
              Visibility
            </legend>
            <label class="switch">
              <input type="radio" name="visibility" checked={visibility === "public"} onChange={() => setVisibility("public")} />
              <span>
                <strong>Public (recommended)</strong>
                <span>GitHub gives public repositories free macOS runners, which signing needs. It also gives them the protected environment that holds your keys.</span>
              </span>
            </label>
            <label class="switch">
              <input type="radio" name="visibility" checked={visibility === "private"} onChange={() => setVisibility("private")} />
              <span>
                <strong>Private</strong>
                <span>Needs GitHub Pro for the protected environment. Every run uses your plan's Actions minutes. Users can only install from public projects.</span>
              </span>
            </label>
          </fieldset>
          {taken && <Note tone="warn">You already have this repository. Pick it from the list above.</Note>}
          <div class="row">
            <Busy busy={busy} class="btn primary" type="submit" disabled={!valid || taken}>
              Create {login}/{name}
            </Busy>
            {!valid && <span class="muted small">The name must start with homebrew-.</span>}
          </div>
        </form>
      </details>
    </div>
  );
}
