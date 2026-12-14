import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { parse } from "yaml";
import { migrate, migrationWorkflow } from "../src/cli/migrate-sparkle";
import { GitHub } from "../src/github";

const owner = "octo";
const project = "octo/sample";
const hub = "octo/homebrew-tools";
const recipient = randomBytes(32).toString("base64");
const signer = randomBytes(32).toString("base64");
const workflow = migrationWorkflow(recipient, signer);

test("the owner-only migration binds both public keys and runs without project code", () => {
  const flow = parse(workflow);
  expect(Object.keys(flow.on)).toEqual(["workflow_dispatch"]);
  expect(flow.permissions).toEqual({});
  expect(flow.jobs.migrate.if).toContain("github.actor == github.repository_owner");
  expect(flow.jobs.migrate.if).toContain("github.event.repository.default_branch");
  expect(workflow).not.toContain("actions/checkout");
  expect(workflow).not.toContain(recipient);
  expect(workflow).not.toContain(signer);
  expect(workflow).not.toContain("__KEY_PIN__");
  expect(workflow).not.toBe(migrationWorkflow(recipient, recipient));
  expect(workflow).not.toBe(migrationWorkflow(signer, signer));
  expect(() => migrationWorkflow("bad", signer)).toThrow(/public key/);
});

function fixture(change = "") {
  const writes: string[] = [];
  const data = (text: string) => ({ content: Buffer.from(text).toString("base64") });
  let read = 0;
  const gh = new GitHub("test", async (url, init) => {
    const path = new URL(url.toString()).pathname;
    const answer = () => {
      if (path === "/user") return { login: owner };
      if (path === "/repos/" + project || path === "/repos/" + hub) return { permissions: { admin: true }, default_branch: "trunk", full_name: path.slice(7) };
      if (path.endsWith("/environments/tapster")) return { deployment_branch_policy: { custom_branch_policies: change !== "unlocked" } };
      if (path.endsWith("/deployment-branch-policies")) return { branch_policies: [{ name: "main" }] };
      if (path.endsWith("/activity")) return [{ after: "abc" }];
      if (path.includes("/git/ref/")) return { object: { sha: "abc" } };
      if (path.includes("/compare/")) return { status: "identical" };
      if (path.endsWith("/contents/tapster.yml")) return data(`version: 1
tap: ${hub}
packages:
  - name: sample
    repo: ${project}
    kind: app
    app: Sample.app
    bundle_id: com.example.Sample
    assets: { darwin-arm64: "Sample-{version}.app.tar.gz" }
    dmg: { name: "Sample-{version}.dmg" }
    sparkle: { key: sample, public_key: "${signer}" }
`);
      if (path.endsWith("/workflows/tapster.yml")) return data('SPARKLE_KEY_SAMPLE: "${{ secrets.SPARKLE_KEY_SAMPLE }}"');
      if (path.endsWith("/workflows/tapster-sparkle.yml")) return data(change === "modified" ? workflow + "# changed" : workflow);
      if (path.endsWith("/public-key")) return { key_id: "test", key: change === "rotated" && read > 1 ? signer : recipient };
      if (path.endsWith("/SPARKLE_PRIVATE_KEY")) return { name: "SPARKLE_PRIVATE_KEY" };
      if (path.endsWith("/SPARKLE_KEY_SAMPLE") && init?.method === "GET") {
        read++;
        return change === "existing" || (change === "race" && read > 1) ? { name: "SPARKLE_KEY_SAMPLE" } : null;
      }
      if (path.endsWith("/dispatches")) {
        writes.push("dispatch");
        return { workflow_run_id: 77 };
      }
      if (path.endsWith("/runs/77")) return { head_sha: change === "wrong revision" ? "def" : "abc", actor: { login: owner }, event: "workflow_dispatch", run_attempt: 1, status: "completed", conclusion: change === "failure" ? "failure" : "success" };
      if (path.endsWith("/runs/77/artifacts")) return { artifacts: [{ id: 42, name: "sparkle-migration", size_in_bytes: 300 }] };
      if (init?.method === "PUT" && path === "/repos/" + hub + "/environments/tapster/secrets/SPARKLE_KEY_SAMPLE") {
        writes.push("put");
        return {};
      }
      if (init?.method === "DELETE" && path.endsWith("/artifacts/42")) {
        writes.push("delete");
        return {};
      }
      throw Error(path);
    };
    const value = answer();
    return Response.json(value, { status: value === null ? 404 : 200 });
  }, async () => {});
  return { writes, run: () => migrate(gh, ".", project, hub, "sample", false, async () => randomBytes(92)) };
}

test("migration installs only the sealed value and removes the temporary artifact", async () => {
  const f = fixture();
  await f.run();
  expect(f.writes).toEqual(["dispatch", "put", "delete"]);
});

test.each(["unlocked", "modified", "existing", "race", "rotated", "wrong revision", "failure"])("refuses %s", async (change) => {
  const f = fixture(change);
  await expect(f.run()).rejects.toThrow();
  expect(f.writes).not.toContain("put");
  if (change === "race" || change === "rotated") expect(f.writes).toEqual(["dispatch", "delete"]);
});
