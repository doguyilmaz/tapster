import { expect, test } from "bun:test";
import { hubEntries } from "../src/cli/hubpr";
import { GitHub } from "../src/github";
import { FakeHub } from "./helpers/fakehub";

const AIMS = `
  - name: aims
    repo: octo/aims
    binaries: [aims]
    assets: { linux-amd64: "aims_{version}_linux_amd64.tar.gz" }
`;
const USAGE = `
  - name: aims-usage
    repo: octo/aims
    kind: app
    app: Aims Usage.app
    bundle_id: com.octo.aims.usage
    assets: { darwin-arm64: "Aims Usage-{version}.app.tar.gz" }
    dmg: { name: "Aims Usage-{version}.dmg" }
    sparkle: { key: aimsusage, feed: aims-usage.xml, public_key: "${"A".repeat(43)}=" }
`;
const yml = (packages: string) => `version: 1\ntap: octo/tap\npackages:${packages}`;

test("a proposed entry for a second package of a listed repository is its own package, told apart by name", async () => {
  const fake = new FakeHub("octo");
  const hub = fake.repo("homebrew-tap", { files: new Map([["tapster.yml", yml(AIMS)]]) });
  hub.branches.set("tapster-add-aims-usage", new Map([["tapster.yml", yml(`${AIMS}${USAGE}`)]]));
  hub.branches.set("tapster-add-aims", new Map([["tapster.yml", yml(AIMS)]]));
  hub.pulls.push({ number: 8, head: "tapster-add-aims-usage", html_url: "https://github.com/octo/homebrew-tap/pull/8", title: "Add aims-usage" });
  hub.pulls.push({ number: 9, head: "tapster-add-aims", html_url: "https://github.com/octo/homebrew-tap/pull/9", title: "Add aims" });
  const entries = await hubEntries(new GitHub("t", fake.fetch, async () => {}, "user"), "octo/homebrew-tap");
  expect(entries.map((e) => [e.name, e.repo, e.kind, e.state, e.pr])).toEqual([
    ["aims", "octo/aims", "go", "merged", null],
    ["aims-usage", "octo/aims", "app", "proposed", "https://github.com/octo/homebrew-tap/pull/8"],
  ]);
});
