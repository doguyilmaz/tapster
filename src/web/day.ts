import type { ProjectStatus } from "./contract";
import { bumps, idle, pendingAuto } from "./status";
import { type ProjectSummary, projectSummary } from "./summary";

const HOUR = 3_600_000;

// The template's cron line for daily automatic releases, in UTC.
const DAILY = { hour: 3, minute: 23 };

export function nextDaily(now: Date): Date {
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), DAILY.hour, DAILY.minute));
  return at > now ? at : new Date(at.getTime() + 24 * HOUR);
}

const midnight = (d: Date, days = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);

// How a person would name the next daily run when they look at the page now.
export function dailyWord(now: Date): "this morning" | "today" | "tonight" | "tomorrow" {
  const at = nextDaily(now);
  const today = midnight(at).getTime() === midnight(now).getTime();
  if (today && at.getHours() < 12) return at.getHours() < 6 && now.getHours() < 5 ? "tonight" : "this morning";
  if (today) return at.getHours() < 18 ? "today" : "tonight";
  return at.getHours() < 9 ? "tonight" : "tomorrow";
}

// The strip runs from two in the morning to ten the next day and moves on at five, so the night's releases stay on it.
const FIRST = 2;
const SPAN = 32;
export const dayStart = (now: Date): Date => midnight(new Date(now.getTime() - 5 * HOUR));

export function dayPlace(at: Date, now: Date): number {
  const hours = (at.getTime() - dayStart(now).getTime()) / HOUR;
  return Math.min(97, Math.max(3, ((hours - FIRST) / SPAN) * 100));
}

export type Lane = "live" | "waiting" | "daily" | "ready" | "calm" | "paused";
export type Item = { s: ProjectStatus; summary: ProjectSummary; lane: Lane; tag: string | null; approve: boolean };

// What a project is doing, as every view sorts it. waiting: only the owner can move it on.
export function itemOf(s: ProjectStatus): Item {
  const summary = projectSummary(s);
  const pending = pendingAuto(s);
  const r = s.release;
  const change = r.changes ? (r.suggest ? bumps(r.highest)[r.suggest.kind] : r.next) : null;
  const lane: Lane =
    summary.group === "paused" ? "paused"
    : summary.group === "attention" ? "waiting"
    : summary.group === "active" ? "live"
    : summary.group === "current" ? "calm"
    : pending && r.auto === "daily" ? "daily"
    : (r.auto === "daily" || r.auto === "push") && idle(s) ? "calm"
    : "ready";
  return { s, summary, lane, tag: r.draft?.tag ?? (lane === "live" ? r.highest : pending?.tag ?? change), approve: pending?.approve ?? false };
}

export const items = (list: ProjectStatus[]): Item[] => list.map(itemOf);

export type Published = { s: ProjectStatus; tag: string; url: string; at: Date };

// Packages of one repository share its releases, so each release is listed once, for the first of them.
export function published(list: ProjectStatus[]): Published[] {
  const seen = new Set<string>();
  return list.flatMap((s) => s.release.history.flatMap((r) => {
    const key = `${s.repo.toLowerCase()} ${r.tag}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ s, tag: r.tag, url: r.url, at: new Date(r.at) }];
  })).sort((a, b) => b.at.getTime() - a.at.getTime());
}

export type DayStop = { place: number; at: Date; list: ProjectStatus[] };

// Today's releases for the strip, all left of the current time. Those closer than an icon's width stand together at the last of them.
export function dayStops(done: Published[], now: Date): DayStop[] {
  const from = dayStart(now).getTime() + FIRST * HOUR;
  const stops: DayStop[] = [];
  for (const p of done.filter((x) => x.at.getTime() >= from && x.at <= now).reverse()) {
    const place = Math.max(3, Math.min(dayPlace(p.at, now), dayPlace(now, now) - 7));
    const last = stops.at(-1);
    if (last && place - last.place < 6) {
      last.at = p.at;
      if (!last.list.some((s) => s.repo === p.s.repo)) last.list.push(p.s);
    } else stops.push({ place, at: p.at, list: [p.s] });
  }
  return stops;
}

// Past releases by local day, newest first.
export function byDay(done: Published[], max: number): { day: Date; list: Published[] }[] {
  const days: { day: Date; list: Published[] }[] = [];
  for (const p of done.slice(0, max)) {
    const day = midnight(p.at);
    if (days.at(-1)?.day.getTime() === day.getTime()) days.at(-1)!.list.push(p);
    else days.push({ day, list: [p] });
  }
  return days;
}

export const daysAgo = (day: Date, now: Date): number => Math.round((midnight(now).getTime() - midnight(day).getTime()) / (24 * HOUR));

export type StageState = "ok" | "now" | "open" | "bad";

// The four stops between commits and users: Commits, Tag, Sign, Publish.
export function stages(i: Item): StageState[] {
  const r = i.s.release;
  const broken = i.lane === "waiting" && !i.approve;
  if (i.lane === "calm") return ["ok", "ok", "ok", "ok"];
  if (r.draft) return ["ok", "ok", broken ? "bad" : "now", "open"];
  if (broken && r.failedBuild) return ["ok", "bad", "open", "open"];
  return [r.changes || r.head ? "ok" : "now", "now", "open", "open"];
}
