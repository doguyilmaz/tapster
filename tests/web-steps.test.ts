import { expect, test } from "bun:test";
import type { CertificateView, HubView, SparkleView } from "../src/web/contract";
import { extrasState, installStep, landing, linuxWrite, stops, toolState } from "../src/web/steps";

const hub = (o: { apple?: Partial<HubView["apple"]>; files?: Partial<HubView["files"]>; certificates?: CertificateView[]; sparkle?: SparkleView[] } = {}): HubView => ({
  name: "octo/homebrew-tap",
  url: "u",
  private: false,
  empty: false,
  protect: { done: true, environment: true, checks: [], others: [] },
  app: { id: "1", slug: "s", key: true, held: false, install: null },
  apple: { needed: true, certificate: { team: "5MYT4VYJFC", expires: "2099-02-01" }, certificateStored: true, notary: true, ...o.apple },
  files: { config: true, state: true, readme: true, workflow: "current", pinned: "v1.6.0 (0123456)", update: null, every: null, ...o.files },
  packages: [],
  invalid: [],
  issue: null,
  extras: { doorbell: { on: false, origin: null, app: null, install: null, key: false, cloudflare: null, accounts: null, tokenPage: "" }, linux: { wanted: false, stored: false, gpg: false, keystore: null, maintainer: null, tools: [], left: [] }, sparkle: o.sparkle ?? [], certificates: o.certificates ?? [] },
});

const status = (h: HubView, id: string) => stops(h, null).find((s) => s.id === id)!.status;

test("app-specific certificates do not require the unused hub default certificate", () => {
  const h = hub({ apple: { needed: null, certificate: null, certificateStored: false, notary: false }, certificates: [{ label: "app", packages: ["pix"], stored: true, team: "ABCDE12345", expires: "2100-01-01", notary: "own", wired: true }] });
  for (const choice of [null, "apps"] as const) {
    const list = stops(h, choice);
    expect(list.find((s) => s.id === "macos")!.status).toEqual(["App-specific certificates"]);
    for (const id of ["certificate", "notary"]) expect(list.find((s) => s.id === id)!.state).toBe("skipped");
  }
  expect(stops(h, "yes").find((s) => s.id === "certificate")!.status).toEqual(["Not stored yet"]);
});

test("an older pin needs attention only when the hub's code changed", () => {
  const files = (h: HubView) => stops(h, null).find((s) => s.id === "files")!;
  expect(files(hub({ files: { workflow: "older", update: "needed" } })).state).toBe("attention");
  expect(files(hub({ files: { workflow: "older", update: "optional" } })).state).not.toBe("attention");
  expect(files(hub({ files: { workflow: "older", update: "optional" } })).status).toEqual(["Runs v1.6.0 (0123456)", "Newer setup, same hub code"]);
  expect(files(hub({ files: { workflow: "older", update: null } })).state).toBe("attention");
});

test("a stop that holds two facts shows each on its own line", () => {
  expect(status(hub(), "certificate")).toEqual(["Team 5MYT4VYJFC", "Expires 2099-02-01"]);
  expect(status(hub({ files: { workflow: "older" } }), "files")).toEqual(["Runs v1.6.0 (0123456)", "Update available"]);
  expect(status(hub({ files: { workflow: "other", pinned: null } }), "files")).toEqual(["Runs a workflow tapster did not write", "Review it"]);
  expect(status(hub({ files: { workflow: "newer" } }), "files")).toEqual(["Runs v1.6.0 (0123456)", "Newer than this tapster"]);
  expect(status(hub(), "files")).toEqual(["Runs v1.6.0 (0123456)"]);
  expect(status(hub({ apple: { certificate: null } }), "certificate")).toEqual(["Not stored yet"]);
  for (const s of stops(hub(), null)) for (const line of s.status) expect(line).not.toMatch(/, (expires|update|review|newer)/i);
});

test("coming back from GitHub lands on the section the person left, with what GitHub answered", () => {
  expect(landing("")).toBeNull();
  expect(landing("?saved=cloudflare")).toBeNull();
  expect(landing("?doorbell=created&hub=octo%2Fhomebrew-tap")).toEqual({ hub: "octo/homebrew-tap", open: "extras", title: "Back from GitHub: finishing the doorbell App", app: null, doorbell: { kind: "created" } });
  expect(landing("?doorbell=unstored&hub=octo%2Fhomebrew-tap&reason=r&fix=f")).toMatchObject({ open: "extras", doorbell: { kind: "unstored", problem: { reason: "r", fix: "f" } } });
  expect(landing("?doorbell=failed&hub=octo%2Fhomebrew-tap")).toMatchObject({ open: "extras", doorbell: { kind: "failed" } });
  expect(landing("?app=created&hub=octo%2Fhomebrew-tap")).toEqual({ hub: "octo/homebrew-tap", open: "app", title: "Back from GitHub: finishing the GitHub App", app: { kind: "created" }, doorbell: null });
  expect(landing("?app=failed&hub=octo%2Fhomebrew-tap&reason=r&fix=f")).toMatchObject({ open: "app", app: { kind: "failed", problem: { reason: "r", fix: "f" } } });
  expect(landing("?app=unknown")).toEqual({ hub: null, open: "app", title: "Back from GitHub: finishing the GitHub App", app: { kind: "unknown" }, doorbell: null });
});

test("an install step waits on GitHub only after the person clicked through to it", () => {
  expect(installStep(null, false)).toBe("ask");
  expect(installStep({ id: null, wide: false }, false)).toBe("ask");
  expect(installStep(null, true)).toBe("waiting");
  expect(installStep({ id: null, wide: false }, true)).toBe("waiting");
  expect(installStep({ id: 5, wide: false }, false)).toBe("done");
  expect(installStep({ id: 5, wide: false }, true)).toBe("done");
  expect(installStep({ id: 5, wide: true }, false)).toBe("wide");
  expect(installStep({ id: 5, wide: true }, true)).toBe("wide");
});

test("the Linux button says what it writes to tapster.yml", () => {
  expect(linuxWrite(true, 0)).toBe("Write the maintainer to tapster.yml");
  expect(linuxWrite(false, 1)).toBe("Write 1 tool to tapster.yml");
  expect(linuxWrite(true, 2)).toBe("Write the maintainer and 2 tools to tapster.yml");
  expect(linuxWrite(false, 0)).toBe("Nothing to write");
});

test("Optional extras needs attention while a certificate a package names is missing or expires soon", () => {
  const now = Date.parse("2099-01-01T00:00:00Z");
  const cert = (label: string, o: Partial<CertificateView> = {}): CertificateView => ({ label, packages: ["pix"], stored: true, team: "5MYT4VYJFC", expires: "2100-01-01", notary: "hub", wired: true, ...o });
  expect(extrasState(hub(), now)).toEqual({ attention: false, status: "Doorbell, apt and dnf, Sparkle, certificates" });
  expect(extrasState(hub({ certificates: [cert("acme"), cert("beta", { notary: "own" })] }), now).attention).toBe(false);
  expect(extrasState(hub({ certificates: [cert("acme", { stored: false, team: null, expires: null, notary: null })] }), now)).toEqual({ attention: true, status: "Certificate acme: not stored yet" });
  expect(extrasState(hub({ certificates: [cert("acme", { notary: "needed" })] }), now).status).toBe("Certificate acme: needs a notarization key");
  expect(extrasState(hub({ certificates: [cert("acme", { expires: "2099-01-20" })] }), now).status).toBe("Certificate acme: renew it soon");
  expect(extrasState(hub({ certificates: [cert("acme", { wired: false, expires: "2099-01-20" })] }), now)).toEqual({ attention: true, status: "Certificate acme: not in the hub workflow" });
  expect(extrasState(hub({ certificates: [cert("acme", { notary: "needed" }), cert("beta", { stored: false })] }), now)).toEqual({ attention: true, status: "2 certificates need you" });
});

test("Optional extras needs attention while the hub lacks a Sparkle key an app names", () => {
  const key = (label: string, stored = false): SparkleView => ({ label, stored, account: null });
  expect(extrasState(hub({ sparkle: [key("pix", true)] })).attention).toBe(false);
  expect(extrasState(hub({ sparkle: [key("pix"), key("ebb", true)] }))).toEqual({ attention: true, status: "Sparkle key pix: not stored yet" });
  expect(extrasState(hub({ sparkle: [key("pix"), key("ebb")] })).status).toBe("2 Sparkle keys need you");
  const missing: CertificateView = { label: "acme", packages: ["pix"], stored: false, team: null, expires: null, notary: null, wired: true };
  expect(extrasState(hub({ sparkle: [key("pix")], certificates: [missing] })).status).toBe("2 keys and certificates need you");
});

test("each tool's switch reads as text, including what a write changes", () => {
  expect([toolState(true, true), toolState(false, false), toolState(false, true), toolState(true, false)]).toEqual(["On", "Off", "Turns on", "Turns off"]);
});
