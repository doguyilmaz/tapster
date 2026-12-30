import { useEffect, useLayoutEffect } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { nextDaily } from "../day";
import { Add } from "./add";
import { Board, Timeline, word } from "./board";
import { Mail } from "./mail";
import { Project } from "./project";
import { clock, lane, list, now, refreshLive } from "./release";
import { Sky } from "./sky";
import { type View, adding, go, hubName, lastChecked, loadLogos, loadStatuses, showView, statusCached, statusError, statuses, view } from "./state";
import { Icon, Problem } from "./ui";

const LIVE = 30_000;
const STALE = 60_000;
const IDLE = 10 * 60_000;

const TABS: { id: View; icon: string; label: string }[] = [
  { id: "board", icon: "board", label: "Board" },
  { id: "project", icon: "panes", label: "Project" },
  { id: "timeline", icon: "clock", label: "Timeline" },
];

const COUNT = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

function headline(): string {
  if (!list.value) return "Projects";
  const daily = lane("daily").length;
  const live = lane("live").length;
  const many = (n: number) => `${COUNT[n] ?? n} release${n === 1 ? "" : "s"}`;
  if (daily) return `${many(daily)} ${daily === 1 ? "goes" : "go"} out ${word().toLowerCase()}`;
  if (live) return `${many(live)} on the way`;
  return `Nothing goes out at ${clock(nextDaily(now.value))}`;
}

const PANES: Record<View, () => ComponentChildren> = { board: () => <Board />, project: () => <Project />, timeline: () => <Timeline /> };

function Views() {
  const at = view.value;
  const stale = Boolean(statusError.value);
  return (
    <>
      <Sky />
      <div class="body">
        <Mail />
        <Problem problem={statusError.value} />
        {stale && list.value && <p class="muted" role="status">Showing the last projects tapster read. Refresh before you change anything.</p>}
        <div class="views" id="view">
          <h1 class="title">{headline()}</h1>
          <div class="seg" role="group" aria-label="View">
            {TABS.map((t) => <button type="button" key={t.id} aria-pressed={at === t.id} onClick={() => showView(t.id)}><Icon name={t.icon} />{t.label}</button>)}
          </div>
        </div>
        <fieldset class="pane" disabled={stale} inert={stale}>{(list.value || !stale) && PANES[at]()}</fieldset>
      </div>
    </>
  );
}

export function Projects() {
  const name = hubName.value;
  useLayoutEffect(() => {
    if (!name) return;
    if (!lastChecked.value || Date.now() - lastChecked.value > 15_000 || statusError.value) void loadStatuses();
  }, [name]);
  const read = lastChecked.value !== null;
  useEffect(() => {
    if (read) void loadLogos();
  }, [name, read]);
  // An open page keeps up with GitHub: projects on their way often, the whole list on return and now and then.
  useEffect(() => {
    const older = (than: number) => lastChecked.value !== null && Date.now() - lastChecked.value > than;
    const back = () => {
      if (!document.hidden && older(STALE)) void loadStatuses(false, true);
    };
    const timer = setInterval(() => {
      if (document.hidden) return;
      if (older(IDLE)) void loadStatuses(false, true);
      else void refreshLive();
    }, LIVE);
    document.addEventListener("visibilitychange", back);
    addEventListener("focus", back);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", back);
      removeEventListener("focus", back);
    };
  }, [name]);
  const empty = !statusCached.value && statuses.value?.hub === name && statuses.value.list.length === 0;
  useEffect(() => {
    if (empty && !adding.value) go("/projects?add", true);
  }, [empty]);
  return adding.value ? <div class="body"><Add /></div> : <Views />;
}
