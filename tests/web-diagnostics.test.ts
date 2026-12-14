import { expect, test } from "bun:test";
import { checkDestination, checkTitle } from "../src/web/diagnostics";

const failed = (name: string, fix = "") => ({ name, ok: false, fix });

test("health explains the failure without asserting a passing condition", () => {
  const check = failed("octo/river is protected");
  expect(checkTitle(check)).toBe("octo/river needs protection");
  expect(checkTitle({ ...check, ok: true, note: "protection is off for river" })).toBe("octo/river has protection turned off");
  expect(checkTitle(failed("octo/river holds no release secrets"))).toBe("octo/river still has release secrets");
  expect(checkTitle(failed("unknown condition"))).toBe("Failed check: unknown condition");
  expect(checkTitle(failed("constructor"))).toBe("Failed check: constructor");
});

test("repair links use the package name and keep failure text out of the URL", () => {
  const check = failed("octo/river is protected");
  expect(checkDestination(check, [{ name: "river-cli", repo: "octo/river" }])?.path).toBe("/projects?package=river-cli");
  expect(checkDestination(check, [])).toBeNull();
  expect(checkDestination(failed("octo/doorbell is protected"), [{ name: "bell", repo: "octo/doorbell" }])?.path).toBe("/projects?package=bell");
  expect(checkDestination(failed("tapster.yml is valid", "Run tapster init."), [])).toEqual({ path: "/setup?step=files", label: "Review hub files" });
  expect(checkDestination(failed("tapster.yml is valid", "Correct the entry."), [])).toBeNull();
  const missing = "the credentials this hub needs are stored";
  expect(checkDestination(failed(missing, "Missing: MACOS_NOTARY_KEY"), [])?.path).toBe("/setup?step=notary");
  expect(checkDestination(failed(missing, "Missing: MACOS_SIGN_P12"), [])?.path).toBe("/setup?step=certificate");
  expect(checkDestination(failed(missing, "Missing: TAPSTER_APP_ID"), [])?.path).toBe("/setup?step=app");
  expect(checkDestination(failed("the doorbell keeps the workflow's schedule"), [])?.path).toBe("/setup?step=extras&tool=doorbell");
});
