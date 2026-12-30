import type { ComponentChildren } from "preact";
import type { ProjectStatus } from "../contract";
import { type Item, stages } from "../day";
import { version } from "./release";
import { logos } from "./state";
import { Icon } from "./ui";

const TINTS = 6;

export function Logo({ s, class: cls = "" }: { s: Pick<ProjectStatus, "repo" | "name">; class?: string }) {
  const uri = logos.value[s.repo.toLowerCase()];
  if (uri) return <img class={`logo ${cls}`} src={uri} alt="" />;
  const tint = [...s.name].reduce((n, c) => n + c.charCodeAt(0), 0) % TINTS;
  return <span class={`logo initial tint-${tint} ${cls}`} aria-hidden="true">{s.name.slice(0, 1).toUpperCase()}</span>;
}

export function Jump({ i, to }: { i: Item; to?: string | null }) {
  const r = i.s.release;
  const from = r.latest?.tag ?? r.highest;
  const next = to === undefined ? i.tag : to;
  const moves = next && next !== from && i.lane !== "calm" && i.lane !== "paused";
  return (
    <span class="hop num">
      {from ? moves ? <span class="was">{version(from)}</span> : <b>{version(from)}</b> : !moves && <span class="muted">No release yet</span>}
      {moves && <>{from && <Icon name="arrow" label="to" />}<b>{version(next)}</b></>}
    </span>
  );
}

export const STAGES = ["Commits", "Tag", "Sign", "Publish"] as const;

export function Mini({ i, children }: { i: Item; children: ComponentChildren }) {
  return (
    <div class={`mini ${i.lane}`}>
      <ol aria-hidden="true">{stages(i).map((state, at) => <li key={at} class={`at-${state}`} />)}</ol>
      <span class="muted">{children}</span>
    </div>
  );
}
