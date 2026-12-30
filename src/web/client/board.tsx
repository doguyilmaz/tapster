import type { ComponentChildren } from "preact";
import { type Item, byDay, dailyWord, daysAgo, nextDaily } from "../day";
import { canRelease, pendingAuto } from "../status";
import { Jump, Logo, Mini } from "./look";
import { Approve } from "./mail";
import { autoRunOf, clock, history, lane, list, now, running, says, startAuto, version } from "./release";
import { hub, openProject } from "./state";
import { Busy, Icon, Out, ofProject } from "./ui";

export const word = () => {
  const w = dailyWord(now.value);
  return w[0]!.toUpperCase() + w.slice(1);
};

// The one thing a person can do for a project from a list.
export function Act({ i }: { i: Item }) {
  const { s, summary } = i;
  if (i.approve) return <Approve i={i} small />;
  const open = (label: string) => <button type="button" class="btn secondary small" onClick={() => openProject(s.name, summary.focus ?? null)}>{label}</button>;
  if (i.lane === "live") {
    const run = autoRunOf(s)?.run;
    return run && !s.release.draft ? <Out class="btn secondary small" href={run.url}>Open run</Out> : open("Follow");
  }
  if (i.lane === "waiting" || i.lane === "paused") return open("Review");
  if (pendingAuto(s)) {
    return (
      <Busy busy={running(autoRunOf(s))} holds={ofProject(s, (p) => p.release)} class="btn secondary small" onClick={() => void startAuto(s, i.tag!)}>
        Release now
      </Busy>
    );
  }
  return open(canRelease(s).ok ? "Release" : "Review");
}

function Row({ i }: { i: Item }) {
  return (
    <li class="line">
      <Logo s={i.s} />
      <button type="button" class="open" onClick={() => openProject(i.s.name)}>{i.s.name}</button>
      <Jump i={i} />
      <Mini i={i}>{says(i)}</Mini>
      <Act i={i} />
    </li>
  );
}

function Group({ title, rows }: { title: string; rows: Item[] }) {
  if (!rows.length) return null;
  return (
    <section class="group">
      <h2 class="heading">{title}</h2>
      <ul class="lines">{rows.map((i) => <Row key={i.s.name} i={i} />)}</ul>
    </section>
  );
}

function Quiet({ title, rows }: { title: string; rows: Item[] }) {
  if (!rows.length) return null;
  return (
    <section class="group">
      <h2 class="heading">{title}</h2>
      <ul class="lines quiet">
        {rows.map((i) => (
          <li class="line" key={i.s.name}>
            <Logo s={i.s} />
            <button type="button" class="open" onClick={() => openProject(i.s.name)}>{i.s.name}</button>
            <Jump i={i} />
          </li>
        ))}
      </ul>
    </section>
  );
}

// Names the hub lists, until GitHub answers where they stand.
export function Reading() {
  const packages = hub.value?.packages ?? [];
  return (
    <section class="group" aria-busy="true">
      <h2 class="heading" role="status">Checking releases</h2>
      <ul class="lines quiet waiting">
        {packages.map((p) => <li class="line" key={p.name}><Logo s={p} /><span class="open">{p.name}</span></li>)}
      </ul>
    </section>
  );
}

export function Board() {
  if (!list.value) return <Reading />;
  return (
    <>
      <Group title="On the way" rows={lane("live")} />
      <Group title="Waiting for you" rows={lane("waiting")} />
      <Group title={word()} rows={lane("daily")} />
      <Group title="Ready to release" rows={lane("ready")} />
      <Quiet title="Nothing new" rows={lane("calm")} />
      <Quiet title="Paused" rows={lane("paused")} />
    </>
  );
}

function Event({ time, i, title, text, done, children }: { time: string; i: Pick<Item, "s">; title: string; text: ComponentChildren; done?: boolean; children?: ComponentChildren }) {
  return (
    <li class={`event${done ? " past" : ""}`}>
      <time class="num">{time}</time>
      <div class="line">
        <Logo s={i.s} />
        <div>
          <button type="button" class="open num" onClick={() => openProject(i.s.name)}>{title}</button>
          <p class="muted">{text}</p>
        </div>
        {children}
      </div>
    </li>
  );
}

const PAST = 24;

const news = (i: Item): string => {
  const notes = i.s.release.notes ?? [];
  if (!notes.length) return says(i);
  return notes.length > 1 ? `${notes[0]!.text} and ${notes.length - 1} more` : notes[0]!.text;
};
const titled = (i: Item) => `${i.s.name}${i.tag ? ` ${version(i.tag)}` : ""}`;

export function Timeline() {
  if (!list.value) return <Reading />;
  const at = now.value;
  const part = (title: string, rows: Item[], time: string, text: (i: Item) => string) => rows.length > 0 && (
    <section>
      <h2 class="heading">{title}</h2>
      <ul>{rows.map((i) => <Event key={i.s.name} time={time} i={i} title={titled(i)} text={text(i)}><Act i={i} /></Event>)}</ul>
    </section>
  );
  const days = byDay(history.value, PAST);
  return (
    <div class="time">
      {part("Waiting for you", lane("waiting"), "", says)}
      {part("Ready to release", lane("ready"), "", news)}
      {part(word(), lane("daily"), clock(nextDaily(at)), news)}
      {part("Now", lane("live"), clock(at), says)}
      {days.map(({ day, list }) => {
        const ago = daysAgo(day, at);
        return (
          <section key={day.getTime()}>
            <h2 class="heading">{ago === 0 ? "Earlier today" : ago === 1 ? "Yesterday" : day.toLocaleDateString("en", { weekday: "long", day: "numeric", month: "long" })}</h2>
            <ul>
              {list.map((p) => (
                <Event key={`${p.s.repo} ${p.tag}`} done time={clock(p.at)} i={p} title={`${p.s.name} ${version(p.tag)}`} text="Published">
                  <a class="out" href={p.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${p.s.name} ${version(p.tag)} on GitHub`}><Icon name="external" /></a>
                </Event>
              ))}
            </ul>
          </section>
        );
      })}
      {!days.length && <p class="muted">Published releases show up here.</p>}
    </div>
  );
}
