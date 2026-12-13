import { useEffect, useRef } from "preact/hooks";
import { signal } from "@preact/signals";
import type { FilesView, HubView, Problem as ProblemView, TapsterView } from "../contract";
import { ApiError, FOREIGN, get, hello, post } from "./api";
import { confirm } from "./confirm";
import { hub, loadHub, say, session } from "./state";
import { Busy, Cmd, DiffBlock, Note, Out, Problem, Spinner, useAction } from "./ui";

const CHECK_EVERY = 60_000;
const tapster = signal<TapsterView | null>(null);
const restarting = signal<{ version: string; lost: ProblemView | null } | null>(null);

async function loadTapster(): Promise<void> {
  try {
    const current = await hello();
    if (current.state !== "ok") return;
    if (session.value && current.version !== session.value.version) return location.reload();
    tapster.value = await get<TapsterView>("/api/tapster");
  } catch {
    return;
  }
}

let timer = 0;
export function watchTapster(): void {
  void loadTapster();
  clearInterval(timer);
  timer = window.setInterval(loadTapster, CHECK_EVERY);
}

// The service exits after a checked update and launchd or systemd starts the new one. The page waits for it without
// sending its token and reloads where it is only once the new process proves it holds this page's pairing.
async function waitFor(version: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const h = await hello();
    if (h.state === "ok" && h.version === version) return location.reload();
    if (h.state === "foreign") return void (restarting.value = { version, lost: FOREIGN });
    if (h.state === "unpaired") return void (restarting.value = { version, lost: { reason: `tapster ${version} runs but no longer knows this page`, fix: "Run tapster setup in a terminal for a fresh link." } });
  }
  restarting.value = { version, lost: { reason: `tapster ${version} did not come back`, fix: "Run tapster service status in a terminal. tapster service logs shows why it stopped." } };
}

const REVIEW = "tapster.reviewHub";
function reviewAfterRestart(value?: string | null): string | null {
  try {
    if (value === null) sessionStorage.removeItem(REVIEW);
    else if (value) sessionStorage.setItem(REVIEW, value);
    return sessionStorage.getItem(REVIEW);
  } catch { return null; }
}

function TapsterBanner({ t }: { t: TapsterView & { latest: string } }) {
  const [busy, problem, run] = useAction();
  const h = hub.value;
  const update = async (review: boolean) => {
    const ok = await confirm(
      `Update tapster to ${t.latest}?`,
      <>
        <p>
          tapster runs <code>{t.command}</code>, checks that the new command reports {t.latest} and carries the same signature, then restarts with it.
        </p>
        <p class="muted small">If a check fails, {t.running} keeps running and this page shows what to do.</p>
      </>,
      "Update tapster",
    );
    if (!ok) return;
    void run(async () => {
      reviewAfterRestart(review && h ? `${h.name}@${t.latest}` : null);
      try { await post("/api/tapster/update", { version: t.latest }); }
      catch (e) { reviewAfterRestart(null); throw e; }
      restarting.value = { version: t.latest, lost: null };
      void waitFor(t.latest);
    });
  };
  return (
    <div class="banner">
      <Note tone="info" title={`tapster ${t.latest} is available`}>
        <span>Local {t.running}{h && ` · Hub ${hubVersion(h)} · Review workflow changes after restart. GitHub needs separate approval.`}</span>
        {t.update === "here" ? (
          <div class="row">
            {h && <Busy busy={busy} class="btn primary small" onClick={() => update(true)}>Update and review hub</Busy>}
            <Busy busy={busy} class="btn secondary small" onClick={() => update(false)}>Update this {session.value?.platform === "darwin" ? "Mac" : "computer"} only</Busy>
            <Out class="btn secondary small" href={`https://github.com/doguyilmaz/tapster/releases/tag/v${t.latest}`}>
              What changed
            </Out>
          </div>
        ) : (
          <>
            <span>Update it in a terminal, then start tapster setup again:</span>
            {t.command && <Cmd text={t.command} />}
          </>
        )}
        <Problem problem={problem} />
      </Note>
    </div>
  );
}

function InstalledBanner({ t }: { t: TapsterView & { installed: string } }) {
  const [busy, problem, run] = useAction();
  const restart = () => run(async () => {
    await post("/api/tapster/restart", { version: t.installed });
    restarting.value = { version: t.installed, lost: null };
    void waitFor(t.installed);
  });
  return <div class="banner"><Note tone="warn" title={`tapster ${t.installed} is installed; setup still runs ${t.running}`}>
    <span>Restart setup to load the new interface and features. Your pairing is kept and this page reloads automatically.</span>
    <div class="row"><Busy busy={busy} class="btn primary small" onClick={restart}>Restart with {t.installed}</Busy></div>
    <Problem problem={problem} />
  </Note></div>;
}

function Restarting({ r }: { r: { version: string; lost: ProblemView | null } }) {
  if (r.lost)
    return (
      <div class="banner">
        <Problem problem={r.lost} />
      </div>
    );
  return (
    <div class="banner" role="status">
      <Note tone="info" title={`Updating tapster to ${r.version}`}>
        <span class="row">
          <Spinner label="" /> tapster setup restarts with the new version. This page reloads by itself.
        </span>
      </Note>
    </div>
  );
}

const hubVersion = (h: HubView) => h.files.pinned?.split(" ")[0]?.replace(/^v/, "") ?? "an older version";

function HubBanner({ h }: { h: HubView }) {
  const [busy, problem, run] = useAction();
  const running = session.value?.version ?? "this version";
  const update = () =>
    run(async () => {
      const body = { hub: h.name, every: h.files.every, remove: [], readme: false };
      const view = await post<FilesView>("/api/hub/files/preview", body);
      if (view.foreign.length) throw new ApiError({ reason: "main changed in ways only you may change it", fix: "Open Hub files in Setup to see the commits. tapster writes nothing to main until you review them." }, 0);
      const changes = view.files.filter((f) => f.change !== "same");
      if (!changes.length) return void (await loadHub());
      const ok = await confirm(
        `Update ${h.name} to tapster ${running}?`,
        <>
          <p>tapster writes {changes.length === 1 ? "this file" : `these ${changes.length} files`} to main in one commit, as the Hub files step does:</p>
          <ul class="log">
            {changes.map((f) => (
              <li key={f.path}>
                <code>{f.path}</code>
                <DiffBlock before={f.before ?? ""} after={f.change === "remove" ? "" : f.content} />
              </li>
            ))}
          </ul>
        </>,
        "Update the hub",
      );
      if (!ok) return;
      await post("/api/hub/files", { ...body, approval: view.approval });
      await loadHub();
      say("ok", `${h.name} now runs tapster ${running}.`);
    });
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || reviewAfterRestart() !== `${h.name}@${running}`) return;
    opened.current = true;
    reviewAfterRestart(null);
    say("ok", `Local update to ${running} verified. Review the hub separately.`);
    void update();
  }, [h.name, running]);
  const needed = h.files.update === "needed";
  if (!needed) return <div class="row banner"><span class="muted small">Hub {hubVersion(h)} · No hub code changes</span>
    <Busy busy={busy} class="btn quiet small" onClick={update}>Review optional update</Busy><Problem problem={problem} /></div>;
  return (
    <div class="banner">
      <Note tone={needed ? "warn" : "info"} title={`The hub runs tapster ${hubVersion(h)}`}>
        <span>{needed ? `tapster ${running} changes the code that runs in the hub, so update it.` : `tapster ${running} changes only the setup page and the terminal, so updating the hub is optional.`}</span>
        <div class="row">
          <Busy busy={busy} holds={(v) => v.files} class={`btn ${needed ? "primary" : "secondary"} small`} onClick={() => void update()}>
            Update the hub
          </Busy>
        </div>
        <Problem problem={problem} />
      </Note>
    </div>
  );
}

export function Banners() {
  const t = tapster.value;
  const h = hub.value;
  return (
    <>
      {restarting.value ? <Restarting r={restarting.value} /> : t?.installed ? <InstalledBanner t={{ ...t, installed: t.installed }} /> : t?.latest ? <TapsterBanner t={{ ...t, latest: t.latest }} /> : null}
      {!restarting.value && !t?.installed && !t?.latest && h && h.files.workflow === "older" && h.files.update && <HubBanner h={h} />}
    </>
  );
}

