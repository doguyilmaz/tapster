import { expect, test } from "bun:test";
import { managementPlan } from "../src/cli/manage";
import { parseConfig } from "../src/config";

const hub = "octo/homebrew-tap";
const text = `version: 1
tap: octo/tap
packages:
  - name: first
    repo: octo/tools
    binaries: [one]
    assets: { linux-amd64: one.tgz }
  - name: second
    repo: octo/tools
    binaries: [two]
    assets: { linux-amd64: two.tgz }
  # Preserve the unrelated project
  - name: other
    repo: octo/other
    binaries: [other]
    assets: { linux-amd64: other.tgz }
`;
const list = (s: string) => parseConfig(s, "octo").packages;

test("pause, resume and policy cover every sibling and preserve unrelated configuration", () => {
  const paused = managementPlan(hub, text, "second", "pause");
  expect(paused.affected).toEqual(["first", "second"]);
  expect(list(paused.after).map((p) => p.paused)).toEqual([true, true, undefined]);
  expect(paused.after).toContain("# Preserve the unrelated project");
  const resumed = managementPlan(hub, paused.after, "first", "resume");
  expect(list(resumed.after)).toEqual(list(text));
  const policy = managementPlan(hub, text, "second", "dependabot");
  expect(list(policy.after).map((p) => p.protection)).toEqual(["dependabot", "dependabot", "on"]);
  expect(list(managementPlan(hub, policy.after, "first", "strict").after)).toEqual(list(text));
  expect(() => managementPlan(hub, text, "unknown", "remove")).toThrow();
  expect(() => managementPlan(hub, paused.after, "first", "pause")).toThrow();
});

test("remove targets a single package, disconnect targets a repository and the last removal leaves a valid empty hub", () => {
  const single = managementPlan(hub, text, "first", "remove");
  expect(list(single.after)).toEqual(list(text).slice(1));
  expect(single.impact).toContain("second");
  const whole = managementPlan(hub, text, "first", "disconnect");
  expect(list(whole.after)).toEqual(list(text).slice(2));
  expect(whole.approval).not.toBe(single.approval);
  expect(list(managementPlan(hub, whole.after, "other", "disconnect").after)).toEqual([]);
});
