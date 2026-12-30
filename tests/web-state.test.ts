import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import type { ProjectStatus } from "../src/web/contract";

// The page's code needs the DOM types, which the tests do not load, so its path stays out of the type check.
const STATE: string = "../src/web/client/state";
type State = {
  hubName: { value: string | null };
  statuses: { value: { list: ProjectStatus[] } | null };
  statusError: { value: unknown };
  loadStatuses(force?: boolean, quiet?: boolean): Promise<void>;
  statusOf(repo: string, name?: string): Promise<ProjectStatus | null>;
};
const asked: { path: string; answer: (projects: ProjectStatus[]) => void; fail: () => void }[] = [];
const had = Object.getOwnPropertyDescriptor(globalThis, "location");
let state: State;

beforeAll(async () => {
  Object.defineProperty(globalThis, "location", { value: { pathname: "/projects", search: "" }, configurable: true });
  const get = (path: string) => new Promise((resolve, reject) => asked.push({ path, answer: (projects) => resolve({ projects }), fail: () => reject(new Error("offline")) }));
  mock.module("../src/web/client/api", () => ({
    ApiError: class extends Error {},
    post: () => Promise.reject(new Error("unused")),
    get,
    quietly: get,
  }));
  state = await import(STATE);
});
afterAll(() => {
  if (had) Object.defineProperty(globalThis, "location", had);
  else Reflect.deleteProperty(globalThis, "location");
});

const row = (name: string, tag: string) => ({ name, repo: `o/${name}`, entry: { state: "merged" }, release: { next: tag } }) as unknown as ProjectStatus;
const shown = () => state.statuses.value!.list.map((s) => `${s.name} ${s.release.next}`);

beforeEach(async () => {
  asked.length = 0;
  state.hubName.value = "o/tap";
  const first = state.loadStatuses(true);
  asked.shift()!.answer([row("a", "v1"), row("b", "v1")]);
  await first;
});

test("a slow list does not bring back the older row of a project read meanwhile", async () => {
  const list = state.loadStatuses(true);
  const one = state.statusOf("o/a", "a");
  asked[1]!.answer([row("a", "v2")]);
  await one;
  asked[0]!.answer([row("a", "v1"), row("b", "v2")]);
  await list;
  expect(shown()).toEqual(["a v2", "b v2"]);
  const later = state.loadStatuses(true);
  asked[2]!.answer([row("a", "v3"), row("b", "v3")]);
  await later;
  expect(shown()).toEqual(["a v3", "b v3"]);
});

test("a quiet read that fails leaves the page as it was, one the user asked for says so", async () => {
  const quiet = state.loadStatuses(false, true);
  asked[0]!.fail();
  await quiet;
  expect(state.statusError.value).toBeNull();
  expect(shown()).toEqual(["a v1", "b v1"]);
  const asking = state.loadStatuses();
  asked[1]!.fail();
  await asking;
  expect(state.statusError.value).not.toBeNull();
});
