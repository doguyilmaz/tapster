import type { HubView, Problem, ProjectStatus } from "./contract";
import { projectStop } from "./status";

export type StopId = "protect" | "app" | "macos" | "certificate" | "notary" | "files" | "project";
export type StopState = "done" | "now" | "later" | "skipped" | "attention";
export type Stop = { id: StopId; name: string; state: StopState; status: string[] };

const DAY = 86_400_000;

export function expiresSoon(expires: string, now = Date.now()): boolean {
  const end = Date.parse(`${expires}T00:00:00Z`);
  return !Number.isNaN(end) && end - now < 30 * DAY;
}

export type MacChoice = "yes" | "no" | "apps";

export function macNeeded(h: HubView, choice: MacChoice | null): boolean | null {
  if (h.apple.needed) return true;
  if (choice === "yes") return true;
  if (h.extras.certificates.length) return false;
  return choice === null ? null : false;
}

export function stops(h: HubView, choice: MacChoice | null, now = Date.now(), projects: ProjectStatus[] | null = null): Stop[] {
  const mac = macNeeded(h, choice);
  const apps = mac === false && (choice === "apps" || h.extras.certificates.length > 0);
  const passed = h.protect.checks.filter((c) => c.ok).length;
  const mine = projectStop(projects, h.packages.length);
  const raw: { id: StopId; name: string; done: boolean; skipped?: boolean; attention?: boolean; status: string[] }[] = [
    {
      id: "protect",
      name: "Protect the hub",
      done: h.protect.done,
      status: [h.protect.done ? "All protections are on" : passed ? `${passed} of ${h.protect.checks.length} protections on` : "Not protected yet"],
    },
    {
      id: "app",
      name: "Create the GitHub App",
      done: Boolean(h.app.id && h.app.slug && h.app.key),
      attention: Boolean(h.app.id && !h.app.key),
      status: [h.app.id && !h.app.key ? "The App's private key is missing" : h.app.slug ? h.app.slug : "Not created yet"],
    },
    {
      id: "macos",
      name: "macOS or not",
      done: mac === true || apps,
      skipped: mac === false && !apps,
      status: [mac === true ? "Signs macOS software" : apps ? "App-specific certificates" : mac === false ? "No macOS builds" : "Your answer"],
    },
    {
      id: "certificate",
      name: "Apple certificate",
      done: Boolean(h.apple.certificate && h.apple.certificateStored),
      skipped: mac === false,
      attention: Boolean(h.apple.certificate && expiresSoon(h.apple.certificate.expires, now)),
      status: mac === false ? ["Not needed"] : h.apple.certificate ? [`Team ${h.apple.certificate.team}`, `Expires ${h.apple.certificate.expires}`] : ["Not stored yet"],
    },
    {
      id: "notary",
      name: "Notarization key",
      done: h.apple.notary,
      skipped: mac === false,
      status: [mac === false ? "Not needed" : h.apple.notary ? "Stored" : "Not stored yet"],
    },
    {
      id: "files",
      name: "Hub files",
      done: h.files.config && h.files.state && h.files.workflow !== "missing",
      attention: (h.files.workflow === "older" && h.files.update !== "optional") || h.files.workflow === "other",
      status:
        h.files.workflow === "missing"
          ? ["Not written yet"]
          : h.files.workflow === "older"
            ? [`Runs ${h.files.pinned}`, h.files.update === "optional" ? "Newer setup, same hub code" : "Update available"]
            : h.files.workflow === "other"
              ? [`Runs ${h.files.pinned ?? "a workflow tapster did not write"}`, "Review it"]
              : h.files.workflow === "newer"
                ? [`Runs ${h.files.pinned}`, "Newer than this tapster"]
                : [`Runs ${h.files.pinned}`],
    },
    {
      id: "project",
      name: "Your projects",
      done: mine.done,
      status: [mine.status],
    },
  ];
  let current = false;
  return raw.map((r) => {
    let state: StopState;
    if (r.skipped) state = "skipped";
    else if (r.attention) state = "attention";
    else if (r.done) state = "done";
    else if (!current) {
      state = "now";
      current = true;
    } else state = "later";
    return { id: r.id, name: r.name, state, status: r.status };
  });
}

// The Optional extras line in the route. A certificate or Sparkle key that a package names is no longer optional: the
// hub cannot publish the package without it. A certificate the workflow does not pass or that expires soon needs
// attention too.
export function extrasState(h: HubView, now = Date.now()): { attention: boolean; status: string } {
  const open = h.extras.certificates.flatMap((c) => {
    if (!c.stored) return [`Certificate ${c.label}: not stored yet`];
    if (c.notary === "needed") return [`Certificate ${c.label}: needs a notarization key`];
    if (!c.wired) return [`Certificate ${c.label}: not in the hub workflow`];
    return c.expires && expiresSoon(c.expires, now) ? [`Certificate ${c.label}: renew it soon`] : [];
  });
  const keys = h.extras.sparkle.filter((s) => !s.stored).map((s) => `Sparkle key ${s.label}: not stored yet`);
  const all = [...keys, ...open];
  if (all.length === 0) return { attention: false, status: "Doorbell, apt and dnf, Sparkle, certificates" };
  const what = open.length === 0 ? "Sparkle keys" : keys.length === 0 ? "certificates" : "keys and certificates";
  return { attention: true, status: all.length === 1 ? all[0]! : `${all.length} ${what} need you` };
}

export const firstOpen = (list: Stop[]): StopId => (list.find((s) => s.state === "now" || s.state === "attention") ?? list[list.length - 1]!).id;

export function lineDiff(before: string, after: string): { kind: "ctx" | "add" | "del"; text: string }[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) return [...a.map((text) => ({ kind: "del" as const, text })), ...b.map((text) => ({ kind: "add" as const, text }))];
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: { kind: "ctx" | "add" | "del"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "ctx", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ kind: "del", text: a[i++]! });
    else out.push({ kind: "add", text: b[j++]! });
  }
  while (i < n) out.push({ kind: "del", text: a[i++]! });
  while (j < m) out.push({ kind: "add", text: b[j++]! });
  return out;
}

export function changedOnly(lines: { kind: "ctx" | "add" | "del"; text: string }[], context = 3): ({ kind: "ctx" | "add" | "del"; text: string } | { kind: "gap"; text: string })[] {
  const keep = lines.map((l, i) => l.kind !== "ctx" || lines.slice(Math.max(0, i - context), i + context + 1).some((x) => x.kind !== "ctx"));
  const out: ({ kind: "ctx" | "add" | "del"; text: string } | { kind: "gap"; text: string })[] = [];
  let skipped = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (skipped) out.push({ kind: "gap", text: `${skipped} unchanged lines` });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped) out.push({ kind: "gap", text: `${skipped} unchanged lines` });
  return out;
}

export const DIFF_MARK = { add: "+ ", del: "- ", gap: "@ ", ctx: "  " } as const;

export const changeText = (before: string, after: string) => changedOnly(lineDiff(before, after)).map((l) => `${DIFF_MARK[l.kind]}${l.text}`).join("\n");

export type NoteItem = { text: string; block: string | null };

const dedent = (lines: string[]) => {
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)![0].length));
  return lines.map((l) => l.slice(indent)).join("\n").trimEnd();
};

// Names such as doguyilmaz/ebb or tapster.yml keep their case; only a plain first word gets a capital.
export const capFirst = (s: string) => (/^[a-z]+[\s:;,]/.test(s) ? s.charAt(0).toUpperCase() + s.slice(1) : s);

export function notes(lines: string[]): NoteItem[] {
  const out: NoteItem[] = [];
  for (const said of lines) {
    const [first = "", ...more] = said.split("\n");
    const head = first.trim().replace(/^- /, "");
    if (!head || /^proposed the hub entry in |^open this page and choose Install/.test(head)) continue;
    const last = out.at(-1);
    let item: NoteItem;
    if (first.startsWith("  ") && last && last.block === null) {
      item = last;
      item.text += `${/[.:;!?]$/.test(item.text) ? "" : "."} ${head}`;
    } else {
      item = { text: capFirst(head), block: null };
      out.push(item);
    }
    let i = 0;
    while (i < more.length && !item.text.endsWith(":")) item.text += ` ${more[i++]!.trim()}`;
    if (i < more.length) item.block = dedent(more.slice(i));
  }
  return out;
}

export type Answer = { kind: "created" } | { kind: "failed" | "unstored"; problem: Problem } | { kind: "unknown" };
export type Landing = { hub: string | null; open: "app" | "extras"; title: string; app: Answer | null; doorbell: Exclude<Answer, { kind: "unknown" }> | null };

export function landing(search: string): Landing | null {
  const q = new URLSearchParams(search);
  const app = q.get("app");
  const bell = q.get("doorbell");
  if (!app && !bell) return null;
  const hub = q.get("hub");
  const problem = { reason: q.get("reason") ?? "the App could not be created", fix: q.get("fix") ?? "Try again." };
  if (bell) return { hub, open: "extras", title: "Back from GitHub: finishing the doorbell App", app: null, doorbell: bell === "created" ? { kind: "created" } : { kind: bell === "unstored" ? "unstored" : "failed", problem } };
  const answer: Answer = app === "created" ? { kind: "created" } : app === "failed" || app === "unstored" ? { kind: app, problem } : { kind: "unknown" };
  return { hub, open: "app", title: "Back from GitHub: finishing the GitHub App", app: answer, doorbell: null };
}

export type InstallStep = "ask" | "waiting" | "done" | "wide";

// Only the person's click on GitHub installs an App, so nothing waits on GitHub until they went there.
export function installStep(found: { id: number | null; wide: boolean } | null, asked: boolean): InstallStep {
  if (found && found.id !== null) return found.wide ? "wide" : "done";
  return asked ? "waiting" : "ask";
}

export const toolState = (saved: boolean, picked: boolean) => (saved === picked ? (saved ? "On" : "Off") : picked ? "Turns on" : "Turns off");

export function linuxWrite(maintainer: boolean, tools: number): string {
  const parts = [...(maintainer ? ["the maintainer"] : []), ...(tools ? [`${tools} ${tools === 1 ? "tool" : "tools"}`] : [])];
  return parts.length ? `Write ${parts.join(" and ")} to tapster.yml` : "Nothing to write";
}
