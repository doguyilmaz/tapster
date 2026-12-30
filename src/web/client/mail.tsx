import { type ComponentChildren, Fragment } from "preact";
import { useState } from "preact/hooks";
import type { HubView } from "../contract";
import type { Item } from "../day";
import { expiresSoon, extrasState, stops } from "../steps";
import { Logo } from "./look";
import { autoRunOf, lane, running, startAuto, version } from "./release";
import { go, hub, hubCached, hubName, mac, macChoice, openProject, statusCached, statuses } from "./state";
import { Busy, Letter, ofProject } from "./ui";
import { UpdateLetters } from "./update";

const SHOWN = 3;

type Post = { key: string; at: ComponentChildren };

const day = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString("en", { day: "numeric", month: "long" });

export function Approve({ i, small }: { i: Item; small?: boolean }) {
  return (
    <Busy busy={running(autoRunOf(i.s))} holds={ofProject(i.s, (p) => p.release)} class={small ? "btn secondary small" : "btn primary small"} onClick={() => void startAuto(i.s, i.tag!)}>
      {small ? "Approve" : `Approve ${version(i.tag!)}`}
    </Busy>
  );
}

function projectPost(i: Item): Post {
  const { s, summary } = i;
  return {
    key: `project:${s.name}`,
    at: (
      <Letter icon={<Logo s={s} />} title={i.approve ? `${s.name} ${version(i.tag!)} has a breaking change` : `${s.name}: ${summary.title.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())}`} action={<>
        <button type="button" class={i.approve ? "btn quiet small" : "btn primary small"} onClick={() => openProject(s.name, summary.focus ?? null)}>{i.approve ? "Read it first" : summary.action}</button>
        {i.approve && <Approve i={i} />}
      </>}>
        <p>{i.approve ? "It goes out when you approve it." : summary.detail}</p>
      </Letter>
    ),
  };
}

function hubPosts(h: HubView): Post[] {
  const posts: Post[] = [];
  const add = (key: string, icon: string, title: string, text: string, label: string, to: string) =>
    posts.push({ key, at: <Letter icon={icon} title={title} action={<button type="button" class="btn primary small" onClick={() => go(to)}>{label}</button>}><p>{text}</p></Letter> });
  const cert = h.apple.certificate;
  if (cert && expiresSoon(cert.expires)) {
    const over = Date.parse(`${cert.expires}T00:00:00Z`) < Date.now();
    add("certificate", "key", `Your Apple certificate ${over ? "ended" : "ends"} on ${day(cert.expires)}`, over ? "Mac releases wait for a new one." : "Mac releases stop after that day.", "Renew", "/setup?step=certificate");
  }
  const extras = extrasState(h);
  if (extras.attention) {
    const tool = h.extras.sparkle.some((s) => !s.stored) ? "sparkle" : "certificates";
    add("extras", "key", extras.status, "The hub needs it to publish the projects that use it.", "Open", `/setup?step=extras&tool=${tool}`);
  }
  void macChoice.value;
  const open = stops(h, mac(h.name)).find((s) => (s.state === "now" || s.state === "attention") && s.id !== "project" && !(s.id === "certificate" && cert));
  if (open) add("setup", "sliders", "Finish setting up the hub", `Next step: ${open.name}.`, "Continue", `/setup?step=${open.id}`);
  if (h.issue) add("issue", "pulse", "The hub found a problem", `It keeps the details in issue #${h.issue.number}.`, "Look at it", "/setup?step=health");
  if (h.invalid.length) add("invalid", "file", `The hub leaves out ${h.invalid.map((i) => i.name).join(", ")}`, h.invalid[0]!.reason, "Open", "/setup?step=project");
  return posts;
}

// Everything only the owner can move on, the same in every view. The box is gone when nothing is left.
export function Mail() {
  const [all, setAll] = useState(false);
  const h = hub.value;
  const posts = [...lane("waiting").map(projectPost), ...(h && h.name === hubName.value ? hubPosts(h) : [])];
  const shown = all ? posts : posts.slice(0, posts.length > SHOWN + 1 ? SHOWN : posts.length);
  const rest = posts.length - shown.length;
  return (
    <section class="mail" aria-label="Needs you" aria-busy={hubCached.value || (statusCached.value && statuses.value !== null)}>
      <ul>
        <UpdateLetters />
        {shown.map((p) => <Fragment key={p.key}>{p.at}</Fragment>)}
        {rest > 0 && <li class="letter more"><button type="button" class="btn quiet small" onClick={() => setAll(true)}>Show {rest} more</button></li>}
      </ul>
    </section>
  );
}
