import { signal } from "@preact/signals";
import { render } from "preact";
import type { Problem as ProblemView, SessionView } from "../contract";
import { ApiError, claim, get, post, whenSignedOut } from "./api";
import { AccountGate, Stopped, Waiting, NoSession } from "./gates";
import { Health } from "./health";
import { HubChooser } from "./hubs";
import { Projects } from "./projects";
import { Back, Setup } from "./setup";
import { landing } from "../steps";
import { account, accountError, appResult, back, chooseHub, doorbellResult, dropView, go, hub, hubCached, hubError, hubName, loadAccount, loadHub, path, problemOf, recall, remember, restoreHub, say, session, statusCached, toast } from "./state";
import { Icon, Note, Problem, Spinner } from "./ui";
import { Confirm } from "./confirm";
import { Banners, watchTapster } from "./update";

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

const themes = ["system", "light", "dark"] as const;
type Theme = typeof themes[number];
const theme = signal<Theme>(themes.find((t) => t === recall("tapster.theme")) ?? "system");
const applyTheme = (t: Theme) => {
  theme.value = t;
  document.documentElement.dataset.theme = t;
};
applyTheme(theme.value);

function Link({ to, icon, children }: { to: string; icon: "package" | "sliders" | "pulse"; children: string }) {
  const current = !choosing.value && (path.value === to || (to === "/setup" && path.value === "/"));
  return (
    <a href={to} aria-current={current ? "page" : undefined} onClick={(e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      choosing.value = false;
      if (path.value !== to || location.search) go(to);
    }}>
      <Icon name={icon} />
      {children}
    </a>
  );
}

function Header() {
  const acc = account.value;
  const name = hubName.value;
  const version = session.value?.version;
  return (
    <header class="top">
      <a href="#main" class="skip" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>Skip to content</a>
      <div class="bar">
        <div class="brand">
          <img src="/logo.webp" alt="" width="36" height="36" />
          <span>
            tapster
            {version && <small>v{version}</small>}
          </span>
        </div>
        {name && <>
          <button type="button" class="picker" onClick={() => (choosing.value = !choosing.value)} aria-label={`Hub: ${name}. Choose another hub`} aria-expanded={choosing.value} title={name}>
            <span><small>{name.split("/")[0]} / </small>{name.split("/")[1]}</span>
            <Icon name="down" />
          </button>
          <nav class="nav" aria-label="Sections">
            <Link to="/projects" icon="package">Projects</Link>
            <Link to="/health" icon="pulse">Health</Link>
            <Link to="/setup" icon="sliders">Setup</Link>
          </nav>
        </>}
        <span class="checking" role="status" aria-live="polite">
          {(hubCached.value || statusCached.value) && <><Spinner label="" />Checking GitHub…</>}
        </span>
        <div class="end">
          {acc?.state === "ok" && <span class="who" title={acc.login}>@{acc.login}</span>}
          <label class="appearance" title={`Appearance (${theme.value})`}>
            <Icon name={theme.value === "system" ? "screen" : theme.value === "light" ? "sun" : "moon"} />
            <select aria-label="Appearance" value={theme.value} onChange={(e) => {
              const value = e.currentTarget.value as Theme;
              remember("tapster.theme", value);
              applyTheme(value);
            }}>
              {themes.map((t) => <option key={t} value={t}>{t[0]!.toUpperCase() + t.slice(1)}</option>)}
            </select>
          </label>
          {session.value?.service === false && (
            <button type="button" class="quit" onClick={quit} title="Stop tapster setup" aria-label="Stop tapster setup">
              <Icon name="power" />
            </button>
          )}
        </div>
      </div>
    </header>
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
      <HubChooser
        onChosen={(name) => {
          choosing.value = false;
          chooseHub(name);
          go("/setup", true);
        }}
        onCancel={hubName.value ? () => (choosing.value = false) : null}
      />
    );
  }
  if (path.value === "/projects" || path.value === "/health") {
    if (hubError.value) return <div class="stack"><Problem problem={hubError.value} /><button class="btn secondary" onClick={() => void loadHub()}>Try again</button></div>;
    if (path.value === "/health" && !hub.value) return <p class="row" role="status"><Spinner /> Reading the hub from GitHub</p>;
  }
  if (path.value === "/projects") return <Projects key={hubName.value} />;
  if (path.value === "/health") return <Health key={hubName.value} />;
  return <Setup />;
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
          <Back title={back.value.title} />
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
        <Banners />
        <Page />
      </main>
      <Toast />
      <Confirm />
    </>
  );
}

render(<App />, document.getElementById("app")!);
void start().catch((e) => say("error", problemOf(e).reason));
