import { signal } from "@preact/signals";
import { render } from "preact";
import type { Problem as ProblemView, SessionView } from "../contract";
import { ApiError, claim, get, post, whenSignedOut } from "./api";
import { AccountGate, Stopped, Waiting, NoSession } from "./gates";
import { HubChooser } from "./hubs";
import { Projects } from "./projects";
import { clock } from "./release";
import { Back, Setup } from "./setup";
import { landing } from "../steps";
import { account, accountError, adding, appResult, applyTheme, back, chooseHub, doorbellResult, dropView, go, hub, hubCached, hubError, hubLoading, hubName, lastChecked, loadAccount, loadHub, loadStatuses, path, problemOf, restoreHub, say, session, statusCached, theme, toast } from "./state";
import { Icon, Note, Problem, Spinner } from "./ui";
import { Confirm } from "./confirm";
import { tapster, watchTapster } from "./update";

type Boot = { kind: "claiming" } | { kind: "ready" } | { kind: "no-session" } | { kind: "failed"; problem: ProblemView } | { kind: "stopped" };
const boot = signal<Boot>({ kind: "claiming" });
const choosing = signal(false);

function readReturn(): void {
  const l = landing(location.search);
  if (!l) return;
  go(l.open === "extras" ? "/setup?step=extras&tool=doorbell" : "/setup?step=app", true);
  if (l.hub && l.hub !== hubName.value) chooseHub(l.hub, false);
  appResult.value = l.app;
  doorbellResult.value = l.doorbell;
  back.value = l;
}

async function start(): Promise<void> {
  const code = /^#c=([0-9a-f]{32})$/.exec(location.hash)?.[1];
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  if (code) {
    try {
      await claim(code);
    } catch (e) {
      boot.value = { kind: "failed", problem: problemOf(e) };
      return;
    }
  }
  try {
    session.value = await get<SessionView>("/api/session");
  } catch (e) {
    boot.value = e instanceof ApiError && e.status === 401 ? { kind: "no-session" } : { kind: "failed", problem: problemOf(e) };
    return;
  }
  readReturn();
  if (!back.value) restoreHub();
  if (path.value === "/" && hub.value?.packages.length && !back.value) go("/projects", true);
  boot.value = { kind: "ready" };
  const signedIn = loadAccount();
  const here = session.value.here.hub;
  if (!hubName.value && here) chooseHub(here, false);
  const chosen = hubName.value;
  const loading = chosen ? loadHub() : Promise.resolve();
  await signedIn;
  if (path.value === "/" && hubName.value && !back.value) {
    await loading;
    if (path.value === "/" && hub.value?.name === chosen && hub.value.packages.length) go("/projects", true);
  }
  watchTapster();
}

whenSignedOut(() => {
  dropView();
  boot.value = { kind: "no-session" };
});

async function quit(): Promise<void> {
  try {
    await post("/api/quit");
  } catch {
    return;
  }
  boot.value = { kind: "stopped" };
}

applyTheme(theme.value);

function Link({ to, icon, current, children }: { to: string; icon: string; current: boolean; children: string }) {
  return (
    <a href={to} aria-label={children} aria-current={current ? "page" : undefined} onClick={(e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      choosing.value = false;
      if (location.pathname + location.search !== to) go(to);
    }}>
      <Icon name={icon} />
      <span>{children}</span>
    </a>
  );
}

function Header() {
  const name = hubName.value;
  const at = choosing.value ? null : path.value === "/setup" || path.value === "/" ? "settings" : adding.value ? "add" : "projects";
  return (
    <header class="top">
      <a href="#main" class="skip" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>Skip to content</a>
      <div class="bar">
        <a class="brand" href="/projects" aria-label="tapster, all projects" onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          if (!name) return;
          choosing.value = false;
          go("/projects");
        }}>
          <img src="/logo.webp" alt="" width="32" height="32" />
          <b>tapster</b>
        </a>
        {name && <>
          <button type="button" class="picker" onClick={() => (choosing.value = !choosing.value)} aria-label={`Hub: ${name}. Choose another hub`} aria-expanded={choosing.value} title={name}>
            <span>{name.split("/")[1]}</span>
            <Icon name="down" />
          </button>
          <nav class="nav" aria-label="Sections">
            {at !== "projects" && <Link to="/projects" icon="board" current={false}>Projects</Link>}
            <Link to="/projects?add" icon="plus" current={at === "add"}>Add project</Link>
            <Link to="/setup" icon="sliders" current={at === "settings"}>Settings</Link>
          </nav>
        </>}
        <span class="checking" role="status" aria-live="polite">
          {(hubCached.value || statusCached.value) && <><Spinner label="" />Checking GitHub…</>}
        </span>
        {session.value?.service === false && (
          <button type="button" class="quit" onClick={quit} title="Stop tapster setup" aria-label="Stop tapster setup">
            <Icon name="power" />
          </button>
        )}
      </div>
    </header>
  );
}

const refreshing = signal(false);
async function refresh(): Promise<void> {
  refreshing.value = true;
  await Promise.all([loadHub(), loadStatuses(true)]);
  refreshing.value = false;
}

function Footer() {
  const h = hub.value;
  const t = tapster.value;
  const busy = refreshing.value || hubLoading.value || statusCached.value;
  if (!h) return null;
  return (
    <footer class="foot">
      <a href="/setup?step=health" onClick={(e) => { e.preventDefault(); go("/setup?step=health"); }}>
        <Icon name={h.issue ? "alert" : "check"} />{h.issue ? "The hub needs attention" : "Hub works"}
      </a>
      <span role="status">{busy ? "Checking GitHub" : lastChecked.value ? `Checked at ${clock(new Date(lastChecked.value))}` : ""}</span>
      <button type="button" onClick={() => void refresh()} disabled={busy}><Icon name="refresh" spin={busy} />Refresh</button>
      <span class="version">tapster {session.value?.version}{t?.latest && t.auto && !t.failed ? `, ${t.latest} installs by itself` : ""}</span>
    </footer>
  );
}

function Toast() {
  const t = toast.value;
  if (!t) return null;
  return (
    <div class="toast" role="status" onClick={() => (toast.value = null)}>
      <Note tone={t.tone}>
        <span>{t.text}</span>
      </Note>
    </div>
  );
}

function Page() {
  if (!hubName.value || choosing.value) {
    return (
      <div class="body"><HubChooser
        onChosen={(name) => {
          choosing.value = false;
          chooseHub(name);
          go("/setup", true);
        }}
        onCancel={hubName.value ? () => (choosing.value = false) : null}
      /></div>
    );
  }
  if (path.value !== "/projects") return <div class="body"><Setup /></div>;
  if (hubError.value) return <div class="body stack"><Problem problem={hubError.value} /><div class="row"><button class="btn secondary" onClick={() => void loadHub()}>Try again</button></div></div>;
  return <Projects key={hubName.value} />;
}

function App() {
  const b = boot.value;
  if (b.kind === "claiming") return <Waiting text="Opening tapster setup" />;
  if (b.kind === "stopped") return <Stopped />;
  if (b.kind === "no-session" || b.kind === "failed") return <NoSession problem={b.kind === "failed" ? b.problem : null} />;
  const acc = account.value;
  if (!acc && accountError.value) return <AccountGate />;
  if (!acc && back.value) {
    return (
      <>
        <Header />
        <main id="main" tabIndex={-1}>
          <div class="body"><Back title={back.value.title} /></div>
        </main>
      </>
    );
  }
  if (!acc && !hubCached.value) return <Waiting text="Checking your GitHub sign-in" />;
  if (acc && (acc.state !== "ok" || acc.missing.length)) return <AccountGate />;
  return (
    <>
      <Header />
      <main id="main" tabIndex={-1}>
        <Page />
      </main>
      {hubName.value && !choosing.value && path.value === "/projects" && <Footer />}
      <Toast />
      <Confirm />
    </>
  );
}

render(<App />, document.getElementById("app")!);
void start().catch((e) => say("error", problemOf(e).reason));
