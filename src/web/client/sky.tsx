import { useState } from "preact/hooks";
import type { ProjectStatus } from "../contract";
import { dayPlace, dayStops, nextDaily } from "../day";
import { Logo } from "./look";
import { clock, history, lane, now } from "./release";
import { openProject } from "./state";

const STARS = Array.from({ length: 34 }, (_, i) => ({
  x: i < 6 ? 8 + i * 17 : 600 + ((i * 97) % 340),
  y: 8 + ((i * 41) % 66),
  r: i % 5 ? 0.9 : 1.5,
  o: 0.45 + (i % 4) * 0.16,
}));

const SHOWN = 3;

function Stop({ list, place, label, says, is }: { list: ProjectStatus[]; place: number; label: string; says: string; is?: "live" | "next" }) {
  const names = list.map((s) => s.name).join(", ");
  return (
    <button type="button" class={`stop num${is ? ` ${is}` : ""}`} style={{ left: `${place}%` }} title={`${names}: ${says}`} aria-label={`${names}: ${says}`} onClick={() => openProject(list[0]!.name)}>
      <i>
        {list.slice(0, SHOWN).map((s) => <Logo key={s.name} s={s} />)}
        {list.length > SHOWN && <em>+{list.length - SHOWN}</em>}
      </i>
      <span>{label}</span>
    </button>
  );
}

let walked = false;

// One day of releases: today's on the left, the current time where the courier stands and the next daily run on the right.
export function Sky() {
  const at = now.value;
  const here = dayPlace(at, at);
  const daily = lane("daily").map((i) => i.s);
  const live = lane("live").map((i) => i.s);
  const due = nextDaily(at);
  const night = dayPlace(due, at);
  const [first] = useState(() => !walked && (walked = true));
  return (
    <section class={`day${first ? " fresh" : ""}`} aria-label="Releases today">
      <svg class="deco" viewBox="0 0 1000 158" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <g fill="#fff">{STARS.map((s, i) => <circle key={i} cx={s.x} cy={s.y} r={s.r} opacity={s.o} />)}</g>
        <path fill="#fdeecb" d="M699 23a13 13 0 1 0 14 17 11 11 0 0 1-14-17z" />
        <path fill="#fff" opacity=".8" d="M286 40q3-10 13-8 5-11 16-7 11 2 11 11 9-2 11 4zM452 60q2-7 9-6 4-8 12-5 8 1 8 8 7-1 8 3z" />
      </svg>
      <div class="ground back" />
      <div class="ground front" />
      <div class="trail" />
      <div class="trail walked" style={{ width: `${here}%` }} />
      {dayStops(history.value, at).map((stop) => <Stop key={stop.at.getTime()} list={stop.list} place={stop.place} label={clock(stop.at)} says={`published at ${clock(stop.at)}`} />)}
      {live.length > 0 && <Stop is="live" list={live} place={Math.min(here + 9, 96)} label="On the way" says="on the way" />}
      {daily.length > 0 && night - here > (live.length ? 17 : 5) && <Stop is="next" list={daily} place={night} label={clock(due)} says={`goes out at ${clock(due)}`} />}
      <img class="me" src="/walker.webp" alt="" width="82" height="82" style={{ left: `${here}%` }} />
      <span class="menow num" style={{ left: `${here}%` }}>{clock(at)}</span>
    </section>
  );
}
