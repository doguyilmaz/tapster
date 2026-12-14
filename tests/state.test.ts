import { expect, test } from "bun:test";
import { checkBuildOrder, latestPublished, parseState, recordedChecksums, serializeState, upsert } from "../src/state";
import { TapsterError } from "../src/errors";

const sum = "c".repeat(64);

test("build numbers survive publication and must increase in release order", () => {
  const app = { macos: "sequoia", identifiers: [], build: "999" };
  const state = upsert(parseState(null), "sample", { tag: "v1.2.3", releaseId: 1, checksums: sum, status: "published", app });
  const old = latestPublished(parseState(serializeState(state)), "sample")!;
  expect(old.app?.build).toBe("999");
  const check = (build: string) => checkBuildOrder("v1.2.4", build, old.tag, old.app?.build);
  expect(() => check("1000")).not.toThrow();
  for (const b of ["998", "999", "1.2.4"]) expect(() => check(b)).toThrow(/CFBundleVersion/);
  expect(() => checkBuildOrder("v1.2.2", "998", old.tag, old.app?.build)).not.toThrow();
  expect(() => checkBuildOrder("v1.2.4", "1.2.4", old.tag)).not.toThrow();
  expect(() => checkBuildOrder("v1.2.4", "1", old.tag)).toThrow(/CFBundleVersion/);
});

test("upsert replaces by release id and keeps the newest first", () => {
  let s = parseState(null);
  s = upsert(s, "aims", { tag: "v1.0.0", releaseId: 1, checksums: sum, status: "publishing" });
  s = upsert(s, "aims", { tag: "v1.0.0", releaseId: 1, checksums: sum, status: "published" });
  s = upsert(s, "aims", { tag: "v1.1.0-rc.1", releaseId: 2, checksums: sum, status: "published" });
  s = upsert(s, "aims", { tag: "v0.9.0", releaseId: 3, checksums: sum, status: "published" });
  expect(s.packages.aims!.map((e) => e.tag)).toEqual(["v1.1.0-rc.1", "v1.0.0", "v0.9.0"]);
  expect(latestPublished(s, "aims")!.tag).toBe("v1.0.0");
});

test("serialization is stable and round-trips", () => {
  const s = upsert(parseState(null), "b", { tag: "v1.0.0", releaseId: 9, checksums: sum, status: "published" });
  const text = serializeState(s);
  expect(serializeState(parseState(text))).toBe(text);
  expect(text.endsWith("\n")).toBe(true);
});

test("a damaged state is an error with a fix", () => {
  expect(() => parseState('{"version":1,"packages":{"x":[{"tag":"v1.0.0#{}"}]}}')).toThrow(TapsterError);
  expect(() => parseState("not json")).toThrow(TapsterError);
});

test("the recorded checksums of a publishing release", () => {
  let s = upsert(parseState(null), "aims", { tag: "v1.0.0", releaseId: 1, checksums: sum, status: "published" });
  s = upsert(s, "aims", { tag: "v1.1.0", releaseId: 2, checksums: "d".repeat(64), status: "publishing" });
  expect(recordedChecksums(s, "aims", 2)).toBe("d".repeat(64));
  expect(recordedChecksums(s, "aims", 1)).toBeUndefined();
  expect(recordedChecksums(s, "other", 2)).toBeUndefined();
});

test("publishing entries are never trimmed away", () => {
  let s = parseState(null);
  s = upsert(s, "aims", { tag: "v0.0.1", releaseId: 1000, checksums: sum, status: "publishing" });
  for (let i = 1; i <= 25; i++) s = upsert(s, "aims", { tag: `v1.0.${i}`, releaseId: i, checksums: sum, status: "published" });
  expect(s.packages.aims!.some((e) => e.releaseId === 1000)).toBe(true);
  expect(s.packages.aims!.filter((e) => e.status === "published").length).toBe(20);
});

test("app facts ride along in a state entry", () => {
  const s = upsert(parseState(null), "hafifpix", { tag: "v1.3.1", releaseId: 5, checksums: sum, status: "published", app: { macos: "sequoia", identifiers: ["com.o.HafifPix"] } });
  expect(parseState(serializeState(s)).packages.hafifpix![0]!.app).toEqual({ macos: "sequoia", identifiers: ["com.o.HafifPix"] });
  expect(() => parseState(serializeState(upsert(parseState(null), "x", { tag: "v1.0.0", releaseId: 1, checksums: sum, status: "published" })))).not.toThrow();
});
