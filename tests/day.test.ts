import { expect, test } from "bun:test";
import type { ProjectStatus } from "../src/web/contract";
import { byDay, dailyWord, dayPlace, dayStops, daysAgo, itemOf, nextDaily, published, stages } from "../src/web/day";

const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

const project = (name: string, release: Partial<ProjectStatus["release"]> = {}, more: Partial<ProjectStatus> = {}): ProjectStatus => ({
  name, repo: `octo/${name}`, url: "", kind: "go", defaultBranch: "main",
  setup: { ok: true, problems: [], triggers: [] },
  protection: { ok: true, off: false, problems: [] },
  entry: { state: "merged", pr: null, proposal: null, blocked: null },
  app: { reaches: true, how: "run", at: null, since: null, reason: null, run: null, running: false, installUrl: "" },
  release: {
    latest: { tag: "v1.0.0", url: "", byHub: true }, draft: null, history: [], highest: "v1.0.0", next: "v1.0.1", autoTag: false, atHead: null, suggest: null,
    head: { sha: "a".repeat(40), subject: "", url: "" } as ProjectStatus["release"]["head"], ...release,
  },
  secrets: { names: [], published: true }, unreadable: null, config: null, ...more,
});
const fresh = (kind: "patch" | "major", auto: "daily" | "push" | null) => ({ changes: { since: "v1.0.0", commits: 2 }, suggest: { kind, reason: "" }, decision: "", ...(auto ? { auto, autoTag: true } : {}) });

test("the next daily run is the cron line's next UTC time", () => {
  expect(nextDaily(new Date("2026-12-30T03:22:59Z")).toISOString()).toBe("2026-12-30T03:23:00.000Z");
  expect(nextDaily(new Date("2026-12-30T03:23:00Z")).toISOString()).toBe("2026-12-31T03:23:00.000Z");
  expect(nextDaily(new Date("2026-12-31T20:00:00Z")).toISOString()).toBe("2027-01-01T03:23:00.000Z");
});

test("the next daily run has a word for every time of day", () => {
  for (let hour = 0; hour < 24; hour++) expect(["this morning", "today", "tonight", "tomorrow"]).toContain(dailyWord(local(30, hour)));
});

test("the strip keeps the night's releases until five in the morning and stays inside its edges", () => {
  expect(dayPlace(local(30, 2), local(30, 12))).toBe(3);
  expect(dayPlace(local(30, 18), local(30, 12))).toBeCloseTo(50);
  expect(dayPlace(local(31, 4), local(31, 4))).toBeGreaterThan(80);
  expect(dayPlace(local(31, 6), local(31, 6))).toBeLessThan(20);
  expect(dayPlace(local(29, 6), local(31, 6))).toBe(3);
});

test("releases of one repository are listed once, newest first, and stand together when they are close", () => {
  const at = (hour: number, minute = 0) => local(30, hour, minute).toISOString();
  const history = [{ tag: "v1.1.0", url: "", at: at(9) }, { tag: "v1.0.0", url: "", at: local(29, 9).toISOString() }];
  const list = [project("one", { history }), project("two", { history }, { repo: "octo/one" }), project("three", { history: [{ tag: "v2.0.0", url: "", at: at(9, 30) }] })];
  const done = published(list);
  expect(done.map((p) => `${p.s.name} ${p.tag}`)).toEqual(["three v2.0.0", "one v1.1.0", "one v1.0.0"]);
  const stops = dayStops(done, local(30, 16));
  expect(stops).toHaveLength(1);
  expect(stops[0]!.list.map((s) => s.name)).toEqual(["one", "three"]);
  expect(stops[0]!.at).toEqual(local(30, 9, 30));
  expect(dayStops(done, local(30, 9, 31))[0]!.place).toBeLessThan(dayPlace(local(30, 9, 31), local(30, 9, 31)));
  const days = byDay(done, 24);
  expect(days.map((d) => d.list.length)).toEqual([2, 1]);
  expect(days.map((d) => daysAgo(d.day, local(30, 16)))).toEqual([0, 1]);
  expect(byDay(done, 2)).toHaveLength(1);
});

test("a project stands where its next step is", () => {
  const daily = itemOf(project("a", fresh("patch", "daily")));
  expect(daily).toMatchObject({ lane: "daily", tag: "v1.0.1", approve: false });
  expect(stages(daily)).toEqual(["ok", "now", "open", "open"]);
  expect(itemOf(project("a", fresh("patch", "push")))).toMatchObject({ lane: "ready", tag: "v1.0.1" });
  expect(itemOf(project("a", fresh("patch", null)))).toMatchObject({ lane: "ready", tag: "v1.0.1" });
  expect(itemOf(project("a", { atHead: "v1.0.0" }))).toMatchObject({ lane: "calm" });
  const moving = itemOf(project("a", { draft: { id: 1, tag: "v1.0.1", url: "", note: null }, highest: "v1.0.1", atHead: "v1.0.1" }));
  expect(moving).toMatchObject({ lane: "live", tag: "v1.0.1" });
  expect(stages(moving)).toEqual(["ok", "ok", "now", "open"]);
  const refused = itemOf(project("a", { draft: { id: 1, tag: "v1.0.1", url: "", note: "a file is missing" }, highest: "v1.0.1", atHead: "v1.0.1" }));
  expect(refused.lane).toBe("waiting");
  expect(stages(refused)).toEqual(["ok", "ok", "bad", "open"]);
  expect(itemOf(project("a", {}, { paused: true })).lane).toBe("paused");
});
