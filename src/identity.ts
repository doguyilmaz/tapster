import type { CodeItem } from "./bundle";
import { type AppPackage, BUNDLE_ID, type Owner, claimant } from "./config";
import { TapsterError } from "./errors";

const refuse = (what: string) => new TapsterError(what, "Set the identifier under code in tapster.yml or fix the bundle's CFBundleIdentifier.");

// owners: the bundle ids of every package in the hub; nested code must not take one that belongs to another package.
export function identifierFor(item: CodeItem, pkg: Pick<AppPackage, "bundle_id" | "code">, owners: Owner[]): string {
  if (item.path === ".") {
    if (item.bundleId !== pkg.bundle_id) throw refuse(`the app's CFBundleIdentifier is ${item.bundleId ?? "missing"}, not ${pkg.bundle_id}`);
    return pkg.bundle_id;
  }
  const configured = pkg.code[item.path]?.identifier;
  let id: string;
  if (item.kind === "bundle") {
    const own = item.bundleId;
    if (!own || !BUNDLE_ID.test(own)) throw refuse(`${item.path} has no valid CFBundleIdentifier`);
    if (configured && configured !== own) throw refuse(`${item.path} says ${own} in its Info.plist, but code sets ${configured}`);
    if (!bundleIdAllowed(item.path, own, pkg)) throw refuse(`${item.path} claims the identifier ${own}, which belongs outside ${pkg.bundle_id}`);
    id = own;
  } else id = configured ?? defaultIdentifier(pkg.bundle_id, item.path);
  const other = claimant(id, pkg.bundle_id, owners);
  if (other) throw refuse(`${item.path} would be signed as ${id}, inside the bundle id ${other.id} of ${other.name}`);
  return id;
}

export const defaultIdentifier = (bundleId: string, path: string) => `${bundleId}.${path.split("/").pop()!.replace(/[^A-Za-z0-9.-]/g, "-")}`;

const SPARKLE = /^Contents\/Frameworks\/Sparkle\.framework\/Versions\/[^/]+(\/|$)/;

export function bundleIdAllowed(path: string, id: string, pkg: Pick<AppPackage, "bundle_id">): boolean {
  if (id.startsWith(`${pkg.bundle_id}.`)) return true;
  return id.startsWith("org.sparkle-project.") && SPARKLE.test(path);
}
