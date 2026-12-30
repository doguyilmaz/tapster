import { signal } from "@preact/signals";
import { type AccountView, type BellCloud, type HubChoice, type HubView, type LogosView, type Problem, type ProjectStatus, type RepositoriesView, type SessionView, type StatusView, HUB_VIEW_VERSION, STATUS_VIEW_VERSION } from "../contract";
import type { Answer, Landing, MacChoice } from "../steps";
import { withRows } from "../status";
import type { ProjectFocus } from "../summary";
import { ApiError, get, quietly } from "./api";

const HUB_KEY = "tapster.hub";
const VIEW_KEY = "tapster.view";
const STATUS_KEY = "tapster.status";
const PANEL_KEY = "tapster.panel";
const LOGOS_KEY = "tapster.logos";

const saved = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

export const remember = (key: string, value: string | null) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    return;
  }
};

export const recall = saved;

export const themes = ["system", "light", "dark"] as const;
export type Theme = typeof themes[number];
export const theme = signal<Theme>(themes.find((t) => t === recall("tapster.theme")) ?? "system");
export function applyTheme(t: Theme): void {
  theme.value = t;
  document.documentElement.dataset.theme = t;
}

// Health was a page of its own, so old links to it open that part of the settings.
if (location.pathname === "/health") history.replaceState(null, "", "/setup?step=health");
export const path = signal(location.pathname);
const stepFromUrl = () => location.pathname === "/setup" ? new URLSearchParams(location.search).get("step") : null;
export const openStop = signal(stepFromUrl());
const extraFromUrl = () => stepFromUrl() === "extras" ? new URLSearchParams(location.search).get("tool") : null;
export const openExtra = signal(extraFromUrl());
const query = (name: string) => location.pathname === "/projects" ? new URLSearchParams(location.search).get(name) : null;
export const selectedPackage = signal(query("package"));

export const VIEWS = ["board", "project", "timeline"] as const;
export type View = typeof VIEWS[number];
const viewFrom = (value: string | null) => VIEWS.find((v) => v === value);
const viewFromUrl = (): View => query("package") ? "project" : viewFrom(query("view")) ?? viewFrom(saved(PANEL_KEY)) ?? "board";
export const view = signal<View>(viewFromUrl());

// repo: the repository being added, null for the list to choose from. name: one more package of a repository in the hub.
type Adding = { repo: string | null; name?: string };
const addingFromUrl = (): Adding | null => {
  const repo = query("add");
  return repo === null ? null : { repo: repo || null, name: query("name") ?? undefined };
};
export const adding = signal<Adding | null>(addingFromUrl());

// Where the project page opens: one of its parts or its release settings.
export type Focus = ProjectFocus | "settings";
export const focus = signal<Focus | null>(null);
export const session = signal<SessionView | null>(null);
export const account = signal<AccountView | null>(null);
export const accountError = signal<Problem | null>(null);
export const hubs = signal<HubChoice[] | null>(null);
export const hubName = signal<string | null>(saved(HUB_KEY));
export const hub = signal<HubView | null>(null);
export const hubLoading = signal(false);
export const hubError = signal<Problem | null>(null);
export const hubCached = signal(false);
export const toast = signal<{ tone: "ok" | "error" | "info"; text: string } | null>(null);

let waiting: ((view: HubView | null) => void)[] = [];

function settle(view: HubView | null): void {
  hubCached.value = false;
  const done = waiting;
  waiting = [];
  setTimeout(() => done.forEach((f) => f(view)));
}

export const freshHub = (): Promise<HubView | null> => (hubCached.value ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(hub.value));

export const dropView = () => {
  remember(VIEW_KEY, null);
  remember(STATUS_KEY, null);
  remember(LOGOS_KEY, null);
  logos.value = {};
  logosAsked = null;
};

// The saved view leaves out what only this setup's memory holds: an App key or a Cloudflare token waiting to be used.
function saveView(view: HubView): void {
  const doorbell = { ...view.extras.doorbell, key: false, cloudflare: null, accounts: null };
  remember(VIEW_KEY, JSON.stringify({ v: HUB_VIEW_VERSION, view: { ...view, app: { ...view.app, held: false }, extras: { ...view.extras, doorbell } } }));
}

export function restoreHub(): void {
  const name = hubName.value;
  if (!name || hub.value) return;
  const saved = ((): { v?: unknown; view?: HubView } | null => {
    try {
      return JSON.parse(recall(VIEW_KEY) ?? "null");
    } catch {
      return null;
    }
  })();
  if (saved?.v !== HUB_VIEW_VERSION || saved.view?.name !== name) return;
  hub.value = saved.view;
  hubCached.value = true;
}

function readRoute(): void {
  path.value = location.pathname;
  adding.value = addingFromUrl();
  view.value = viewFromUrl();
  openStop.value = stepFromUrl();
  openExtra.value = extraFromUrl();
  selectedPackage.value = query("package");
}

export function go(to: string, replace = false): void {
  if (replace) history.replaceState(null, "", to);
  else history.pushState(null, "", to);
  readRoute();
  window.scrollTo({ top: 0 });
}

// Moves between the views without moving the page, unless the reader is below the place where the new view starts.
function turn(to: string): void {
  history.pushState(null, "", to);
  readRoute();
  const top = document.getElementById("view")?.getBoundingClientRect().top ?? 0;
  const header = document.querySelector("header")?.getBoundingClientRect().height ?? 0;
  if (top < header) window.scrollBy({ top: top - header - 12 });
}

export function showView(next: View): void {
  if (next === view.value) return;
  remember(PANEL_KEY, next);
  focus.value = null;
  turn(`/projects?view=${next}`);
}

export function openProject(name: string, at: Focus | null = null): void {
  focus.value = at;
  if (view.value !== "project" || selectedPackage.value !== name || adding.value) turn(`/projects?package=${encodeURIComponent(name)}`);
}

export function pickStep(step: string, tool?: string): void {
  if (step === openStop.value && (!tool || tool === openExtra.value)) return;
  const query = new URLSearchParams({ step });
  if (tool) query.set("tool", tool);
  history.pushState(null, "", `/setup?${query}`);
  readRoute();
}

addEventListener("popstate", readRoute);

export function say(tone: "ok" | "error" | "info", text: string): void {
  toast.value = { tone, text };
  setTimeout(() => {
    if (toast.value?.text === text) toast.value = null;
  }, 5000);
}

export const problemOf = (e: unknown): Problem => (e instanceof ApiError ? e.problem : { reason: "something went wrong", fix: "Reload the page and try again." });

export async function loadAccount(): Promise<void> {
  try {
    account.value = await get<AccountView>("/api/account");
    accountError.value = null;
    if (account.value.state !== "ok") dropView();
  } catch (e) {
    accountError.value = problemOf(e);
  }
}

export async function loadHubs(): Promise<void> {
  const list = await get<{ hubs: HubChoice[] }>("/api/hubs");
  hubs.value = list.hubs;
}

export function chooseHub(name: string | null, load = true): void {
  if (name !== hubName.value) {
    appResult.value = null;
    doorbellResult.value = null;
    dropView();
  }
  loading = null;
  owning = null;
  hubRequest++;
  ownedRequest++;
  hubLoading.value = false;
  hubName.value = name;
  remember(HUB_KEY, name);
  hub.value = null;
  if (hubCached.value) settle(null);
  hubError.value = null;
  statuses.value = null;
  rowRead.clear();
  lastChecked.value = null;
  if (statusCached.value) settleStatuses(null);
  statusError.value = null;
  owned.value = null;
  if (name && load) {
    restoreHub();
    void loadHub();
  }
}

export const statuses = signal<{ hub: string; list: ProjectStatus[] } | null>(null);
export const lastChecked = signal<number | null>(null);
export const statusError = signal<Problem | null>(null);
export const statusCached = signal(false);

let statusWaiting: ((list: ProjectStatus[] | null) => void)[] = [];

function settleStatuses(list: ProjectStatus[] | null): void {
  statusCached.value = false;
  const done = statusWaiting;
  statusWaiting = [];
  setTimeout(() => done.forEach((f) => f(list)));
}

export const freshStatuses = (): Promise<ProjectStatus[] | null> => (statusCached.value ? new Promise((resolve) => statusWaiting.push(resolve)) : Promise.resolve(statuses.value?.list ?? null));

const saveStatuses = (hub: string, list: ProjectStatus[]) => remember(STATUS_KEY, JSON.stringify({ v: STATUS_VIEW_VERSION, hub, list }));

function restoreStatuses(name: string): void {
  if (statuses.value?.hub === name) return;
  const saved = ((): { v?: unknown; hub?: unknown; list?: unknown } | null => {
    try {
      return JSON.parse(recall(STATUS_KEY) ?? "null");
    } catch {
      return null;
    }
  })();
  if (saved?.v !== STATUS_VIEW_VERSION || saved.hub !== name || !Array.isArray(saved.list)) return;
  statuses.value = { hub: name, list: saved.list as ProjectStatus[] };
  statusCached.value = true;
}

let loading: { hub: string; done: Promise<void> } | null = null;
let hubRequest = 0;
let ownedRequest = 0;
let rowReads = 0;
const rowRead = new Map<string, number>();

// The last list paints at once while GitHub is asked again; a failed answer leaves a read-only list with a warning.
// quiet: a read nobody asked for, so its failure changes nothing on the page.
export function loadStatuses(force = false, quiet = false): Promise<void> {
  const name = hubName.value;
  if (!name) return Promise.resolve();
  if (!force && loading?.hub === name) return loading.done;
  restoreStatuses(name);
  const request = { hub: name, done: Promise.resolve() };
  loading = request;
  const since = rowReads;
  request.done = (async () => {
    try {
      const view = await (quiet ? quietly : get)<StatusView>(`/api/projects/status?hub=${encodeURIComponent(name)}`);
      if (loading !== request) return;
      let list = view.projects;
      // A project read again after this list was asked for is newer than its row here.
      const shown = statuses.value?.hub === name ? statuses.value.list : [];
      for (const [repo, at] of rowRead) if (at > since) list = withRows(list, repo, shown.filter((s) => s.repo.toLowerCase() === repo));
      statuses.value = { hub: name, list };
      statusError.value = null;
      lastChecked.value = Date.now();
      saveStatuses(name, list);
      if (statusCached.value) settleStatuses(list);
    } catch (e) {
      if (loading === request && !quiet) {
        statusError.value = problemOf(e);
        remember(STATUS_KEY, null);
        if (statusCached.value) settleStatuses(null);
      }
    } finally {
      if (loading === request) loading = null;
    }
  })();
  return request.done;
}

// Reads every package of the repository and answers the one named or else the first; each replaces its own row.
export async function statusOf(repo: string, name?: string, quiet = false): Promise<ProjectStatus | null> {
  const hub = hubName.value;
  if (!hub) return null;
  const at = ++rowReads;
  const list = (await (quiet ? quietly : get)<StatusView>(`/api/projects/status?hub=${encodeURIComponent(hub)}&repo=${encodeURIComponent(repo)}`)).projects;
  if (hubName.value !== hub) return null;
  const s = name ? list.find((x) => x.name === name && x.entry.state !== "missing") ?? null : list[0] ?? null;
  const now = statuses.value;
  const listed = list.filter((x) => x.entry.state !== "missing");
  if (now?.hub === hub) {
    rowRead.set(repo.toLowerCase(), at);
    statuses.value = { hub, list: withRows(now.list, repo, listed) };
    if (!statusCached.value) saveStatuses(hub, statuses.value.list);
  }
  if (name && !s) throw new ApiError({ reason: "This package is no longer listed", fix: "Refresh the list." }, 0);
  return s;
}

const savedLogos = (): Record<string, string | null> => {
  try {
    const kept = JSON.parse(saved(LOGOS_KEY) ?? "{}") as unknown;
    return kept && typeof kept === "object" ? (kept as Record<string, string | null>) : {};
  } catch {
    return {};
  }
};

// Small copies of the projects' logos by lowercase repository name; null for a project without one.
export const logos = signal<Record<string, string | null>>(savedLogos());

const EDGE = 112;

// A logo as a small square image without its empty margin, so every project looks the same size in a list. A mark on a
// transparent ground gets a tile it stands out from.
async function smallLogo(uri: string): Promise<string | null> {
  const img = new Image();
  img.src = uri;
  try {
    await img.decode();
  } catch {
    return null;
  }
  const ratio = img.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1;
  const [w, h] = ratio > 1 ? [EDGE, EDGE / ratio] : [EDGE * ratio, EDGE];
  const draw = (x: number, y: number, scale: number, ground?: string) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = EDGE;
    const g = canvas.getContext("2d", { willReadFrequently: true })!;
    g.imageSmoothingQuality = "high";
    if (ground) {
      g.fillStyle = ground;
      g.fillRect(0, 0, EDGE, EDGE);
    }
    g.drawImage(img, ((EDGE - w) / 2 - x) * scale, ((EDGE - h) / 2 - y) * scale, w * scale, h * scale);
    return { canvas, g };
  };
  const { g } = draw(0, 0, 1);
  const pixels = g.getImageData(0, 0, EDGE, EDGE).data;
  let [left, top, right, bottom] = [EDGE, EDGE, -1, -1];
  let filled = 0;
  let light = 0;
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i]! < 24) continue;
    filled++;
    light += (pixels[i - 3]! * 3 + pixels[i - 2]! * 6 + pixels[i - 1]!) / 10;
    const at = (i - 3) / 4;
    const [x, y] = [at % EDGE, Math.floor(at / EDGE)];
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (right < 0) return null;
  const box = Math.max(right - left, bottom - top) + 1;
  const mark = filled < box * box * 0.78;
  const side = mark ? box * 1.3 : box;
  const ground = mark ? (light / filled > 190 ? "#26356b" : "#ffffff") : undefined;
  return draw((left + right + 1 - side) / 2, (top + bottom + 1 - side) / 2, EDGE / side, ground).canvas.toDataURL("image/webp", 0.9);
}

let logosAsked: string | null = null;

// Once per visit and hub: the server keeps them for a day and asks GitHub only after that.
export async function loadLogos(): Promise<void> {
  const name = hubName.value;
  if (!name || logosAsked === name) return;
  logosAsked = name;
  try {
    const found = (await quietly<LogosView>(`/api/projects/logos?hub=${encodeURIComponent(name)}`)).logos;
    const small = await Promise.all(Object.entries(found).map(async ([repo, uri]) => [repo, uri && await smallLogo(uri)] as const));
    if (hubName.value !== name) return;
    logos.value = Object.fromEntries(small);
    remember(LOGOS_KEY, JSON.stringify(logos.value));
  } catch {
    logosAsked = null;
  }
}

export const owned = signal<{ hub: string; view: RepositoriesView; at: number } | null>(null);
let owning: { hub: string; done: Promise<void> } | null = null;

// fresh: ask again even while an earlier question is open, because the hub changed since.
export function loadOwned(fresh = false): Promise<void> {
  const name = hubName.value;
  if (!name) return Promise.resolve();
  if (!fresh && owning?.hub === name) return owning.done;
  const id = ++ownedRequest;
  const done = get<RepositoriesView>(`/api/projects?hub=${encodeURIComponent(name)}`).then((view) => {
    if (ownedRequest === id) owned.value = { hub: name, view, at: Date.now() };
  }).finally(() => {
    if (owning?.done === done) owning = null;
  });
  owning = { hub: name, done };
  return done;
}

export async function loadHub(): Promise<void> {
  const name = hubName.value;
  if (!name) return;
  const id = ++hubRequest;
  hubLoading.value = true;
  try {
    const view = await get<HubView>(`/api/hub?hub=${encodeURIComponent(name)}`);
    if (hubRequest === id) {
      hub.value = view;
      hubError.value = null;
      saveView(view);
      if (hubCached.value) settle(view);
    }
  } catch (e) {
    if (hubRequest === id) {
      hubError.value = problemOf(e);
      if (hubCached.value) {
        hub.value = null;
        dropView();
        settle(null);
      }
    }
  } finally {
    if (hubRequest === id) hubLoading.value = false;
  }
}

const MAC_KEY = (name: string) => `tapster.mac.${name}`;
export const macChoice = signal<Record<string, MacChoice>>({});

export function mac(name: string): MacChoice | null {
  const value = macChoice.value[name] ?? saved(MAC_KEY(name));
  return value === "yes" || value === "no" || value === "apps" ? value : null;
}

export function setMac(name: string, choice: MacChoice): void {
  remember(MAC_KEY(name), choice);
  macChoice.value = { ...macChoice.value, [name]: choice };
}

export const appResult = signal<Answer | null>(null);

export const doorbellResult = signal<Landing["doorbell"]>(null);

export const back = signal<Landing | null>(null);

export function setCloud(name: string, cloud: BellCloud): void {
  const h = hub.value;
  if (h?.name === name) hub.value = { ...h, extras: { ...h.extras, doorbell: { ...h.extras.doorbell, ...cloud } } };
}
