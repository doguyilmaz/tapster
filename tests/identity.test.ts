import { expect, test } from "bun:test";
import { identifierFor } from "../src/identity";
import { parseConfig, parseHub, bundleOwners, hubOwners, type AppPackage } from "../src/config";
import { TapsterError } from "../src/errors";

const hub = parseConfig(`version: 1
tap: o/tap
packages:
  - name: b
    repo: o/b
    kind: app
    app: B.app
    bundle_id: com.o.B
    assets: { darwin-arm64: "B-{version}.app.tar.gz" }
    dmg: { name: "B-{version}.dmg" }
    code:
      Contents/MacOS/Helper: { identifier: com.o.B.PowerHelper }
  - name: usage
    repo: o/usage
    kind: app
    app: Usage.app
    bundle_id: com.o.B.Usage
    assets: { darwin-arm64: "U-{version}.app.tar.gz" }
    dmg: { name: "U-{version}.dmg" }
  - name: tools
    repo: o/tools
    binaries: [tools]
    assets: { darwin-arm64: "tools.tar.gz" }
    app: { name: Tools.app, bundle_id: com.o }
`, "o");
const pkg = hub.packages[0] as AppPackage;
const owners = bundleOwners(hub.packages);

test("the app, nested bundles and loose code get hub identifiers", () => {
  expect(identifierFor({ path: ".", kind: "bundle", bundleId: "com.o.B" }, pkg, owners)).toBe("com.o.B");
  expect(identifierFor({ path: "Contents/PlugIns/X.appex", kind: "bundle", bundleId: "com.o.B.X" }, pkg, owners)).toBe("com.o.B.X");
  expect(identifierFor({ path: "Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices/Installer.xpc", kind: "bundle", bundleId: "org.sparkle-project.InstallerLauncher" }, pkg, owners)).toBe("org.sparkle-project.InstallerLauncher");
  expect(identifierFor({ path: "Contents/MacOS/Helper", kind: "file", bundleId: null }, pkg, owners)).toBe("com.o.B.PowerHelper");
  expect(identifierFor({ path: "Contents/Resources/bin/hafif", kind: "file", bundleId: null }, pkg, owners)).toBe("com.o.B.hafif");
});

test.each([
  ["another app's id on a nested bundle", { path: "Contents/PlugIns/X.appex", kind: "bundle" as const, bundleId: "com.o.Other" }],
  ["Sparkle's prefix outside Sparkle", { path: "Contents/PlugIns/X.appex", kind: "bundle" as const, bundleId: "org.sparkle-project.X" }],
  ["an app whose id is not bundle_id", { path: ".", kind: "bundle" as const, bundleId: "com.o.Other" }],
])("refuses %s", (_, item) => {
  expect(() => identifierFor(item, pkg, owners)).toThrow(TapsterError);
});

test("a configured identifier for a bundle must match its CFBundleIdentifier", () => {
  const withBundle = { ...pkg, code: { ...pkg.code, "Contents/PlugIns/X.appex": { identifier: "com.o.B.X" } } } as AppPackage;
  expect(identifierFor({ path: "Contents/PlugIns/X.appex", kind: "bundle", bundleId: "com.o.B.X" }, withBundle, owners)).toBe("com.o.B.X");
  expect(() => identifierFor({ path: "Contents/PlugIns/X.appex", kind: "bundle", bundleId: "com.o.B.Y" }, withBundle, owners)).toThrow(TapsterError);
});

test("Sparkle identifiers are allowed only inside the app's own Sparkle framework", () => {
  expect(() => identifierFor({ path: "Contents/Resources/Sparkle.framework/Versions/B/XPCServices/X.xpc", kind: "bundle", bundleId: "org.sparkle-project.X" }, pkg, owners)).toThrow(TapsterError);
  expect(identifierFor({ path: "Contents/Frameworks/Sparkle.framework/Versions/B", kind: "bundle", bundleId: "org.sparkle-project.Sparkle" }, pkg, owners)).toBe("org.sparkle-project.Sparkle");
});

test("nested code may not take an identifier inside another package's bundle id", () => {
  const usage = hub.packages[1] as AppPackage;
  expect(identifierFor({ path: "Contents/MacOS/Helper", kind: "file", bundleId: null }, usage, owners)).toBe("com.o.B.Usage.Helper");
  expect(identifierFor({ path: "Contents/MacOS/B", kind: "file", bundleId: null }, pkg, owners)).toBe("com.o.B.B");
  expect(() => identifierFor({ path: "Contents/MacOS/Usage", kind: "file", bundleId: null }, pkg, owners)).toThrow(/com.o.B.Usage of usage/);
  expect(() => identifierFor({ path: "Contents/PlugIns/X.appex", kind: "bundle", bundleId: "com.o.B.usage.helper" }, pkg, owners)).toThrow(/of usage/);
  const configured = { ...pkg, code: { "Contents/MacOS/Helper": { identifier: "com.o.B.Usage.Helper" } } } as AppPackage;
  expect(() => identifierFor({ path: "Contents/MacOS/Helper", kind: "file", bundleId: null }, configured, owners)).toThrow(/of usage/);
});

test("a child package may not sign nested code as its parent, even through the Sparkle exception", () => {
  const nested = parseConfig(`version: 1
tap: o/tap
packages:
  - name: parent
    repo: o/parent
    kind: app
    app: Parent.app
    bundle_id: org.sparkle-project.parent
    assets: { darwin-arm64: "P-{version}.app.tar.gz" }
    dmg: { name: "P-{version}.dmg" }
  - name: child
    repo: o/child
    kind: app
    app: Child.app
    bundle_id: org.sparkle-project.parent.child
    assets: { darwin-arm64: "C-{version}.app.tar.gz" }
    dmg: { name: "C-{version}.dmg" }
`, "o");
  const child = nested.packages[1] as AppPackage;
  const all = bundleOwners(nested.packages);
  const xpc = (bundleId: string) => ({ path: "Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices/X.xpc", kind: "bundle" as const, bundleId });
  expect(() => identifierFor(xpc("org.sparkle-project.parent"), child, all)).toThrow(/org.sparkle-project.parent of parent/);
  expect(() => identifierFor(xpc("org.sparkle-project.parent.other"), child, all)).toThrow(/of parent/);
  expect(identifierFor(xpc("org.sparkle-project.InstallerLauncher"), child, all)).toBe("org.sparkle-project.InstallerLauncher");
  expect(identifierFor(xpc("org.sparkle-project.parent.child.X"), child, all)).toBe("org.sparkle-project.parent.child.X");
  expect(identifierFor({ path: "Contents/MacOS/Helper", kind: "file", bundleId: null }, child, all)).toBe("org.sparkle-project.parent.child.Helper");
});

test("an invalid entry still holds its bundle id against other packages' nested code", () => {
  const { config, invalid } = parseHub(`version: 1
tap: o/tap
packages:
  - name: b
    repo: o/b
    kind: app
    app: B.app
    bundle_id: com.o.B
    assets: { darwin-arm64: "B-{version}.app.tar.gz" }
    dmg: { name: "B-{version}.dmg" }
  - name: usage
    repo: o/usage
    kind: app
    app: Usage.app
    bundle_id: com.o.B.Usage
    assets: { darwin-arm64: "U-{version}.app.tar.gz" }
    dmg: { name: "U-{version}.dmg", volume: 7 }
  - name: tool
    repo: o/tool
    binaries: [tool]
    assets: { darwin-arm64: "tool.tar.gz" }
    app: { name: Tool.app, bundle_id: com.o.B.Tool, binaries: 3 }
  - name: junk
    repo: o/junk
    bundle_id: "not an id"
`, "o");
  expect(config.packages.map((p) => p.name)).toEqual(["b"]);
  expect(invalid.map((i) => [i.name, i.bundleIds])).toEqual([["usage", ["com.o.B.Usage"]], ["tool", ["com.o.B.Tool"]], ["junk", undefined]]);
  const b = config.packages[0] as AppPackage;
  const plugin = (bundleId: string) => ({ path: "Contents/PlugIns/X.appex", kind: "bundle" as const, bundleId });
  expect(identifierFor(plugin("com.o.B.Usage.helper"), b, bundleOwners(config.packages))).toBe("com.o.B.Usage.helper");
  expect(() => identifierFor(plugin("com.o.B.Usage.helper"), b, hubOwners(config.packages, invalid))).toThrow(/com.o.B.Usage of usage/);
  expect(() => identifierFor(plugin("com.o.B.Tool"), b, hubOwners(config.packages, invalid))).toThrow(/com.o.B.Tool of tool/);
  expect(identifierFor(plugin("com.o.B.X"), b, hubOwners(config.packages, invalid))).toBe("com.o.B.X");
});
