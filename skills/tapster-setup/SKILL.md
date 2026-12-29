---
name: tapster-setup
description: Set up a Tapster hub, prepare a project for the setup panel or check release readiness before adding it. Covers GoReleaser, Bun, Mac apps with Sparkle, custom tapster.project.yml builds, private repositories and signing for distribution.
---

# Set up tapster

tapster turns the user's Homebrew tap into a hub that signs, notarizes and publishes the releases of their projects.
Projects build and open draft releases; the hub, a GitHub Actions workflow in the tap, does the rest. Docs:
https://tapster.doguyilmaz.com/

## Rules

- Never ask the user to paste a key, a password, a token or a `.p12`/`.p8` file into the chat. Never read those files
  yourself. The user enters them in tapster's own page or prompts, which store them in their GitHub account.
- Creating the GitHub App needs the user's click on GitHub. Apple files live on the user's computer. You cannot do these
  steps for them; tell them what to click or drop.
- tapster serves personal GitHub accounts, not organizations.
- For project preparation, keep changes in the project. Leave workflow generation and hub integration to
  the setup panel unless the user asks you to handle them. `tapster add` can change repository settings and
  open a hub PR. Permission to push or merge the project does not extend to the hub.

## Check first

1. `bun --version` (install from https://bun.sh if missing).
2. `gh auth status` (the GitHub CLI must be signed in; `gh auth login` if not, `gh auth refresh -s workflow` if the
   `workflow` scope is missing).
3. Start with Tapster MCP. Use `hub_status` to identify the hub and `local_projects` to match the exact
   clone, repository and package. If a tool or field is missing, check `tapster --version` and use
   read-only CLI checks to fill the gaps.
4. For an existing hub, run `preview_upgrade` with the intended released Tapster build. Review the pin, files,
   schedule notes and code comparison before proposing an update in setup → Hub files. Preserve newer pins.
   Keep the existing MCP server and skills. No additional plugin is needed.
   When checking for updates, compare the hub pin, CLI, running MCP server and installed skills separately.
   Compare skill files with the intended revision and preserve newer local changes.
5. Use `release_status` to see proposed package changes and open configuration PRs. Review app identity, paths and
   signing settings in setup before enabling automated tags. Let Tapster generate the changes and package files.
   Never hand-edit the tap to bypass setup. Confirm the project builds the expected release assets first.
6. Use `plan_release` to simulate the next bump and `explain_blocker` to investigate a wait. A preview authorizes
   no writes. Confirm the user's intended automation mode before enabling it, as the next run can publish immediately.

For a panel handoff, report the detected package type, build command, output path, main bundle ID for
Mac apps and any remaining blockers. Separate what Tapster generates from what the project must supply.
Check the default branch and pending local changes before suggesting a refresh. The panel checks the
branch before adding a project. A committed workflow alone does not establish hub membership.

## Custom Mac apps

Check the clone root for `tapster.project.yml` before treating a Bun project as a CLI. A custom Mac build can
produce a DMG without Sparkle. Check `local_projects` for `declaredApp` or `notSupported`. If the installed
Tapster predates custom builds, use a build that supports them before running setup or add. A custom
manifest takes precedence over Sparkle discovery. For an app that uses Sparkle, check that the proposed
entry includes `sparkle` before proceeding.

- Use schema version 1. Under `app`, set `path` to the relative .app output, `bundle_id` to the production
  Info.plist identifier and `build` to a single command run from the root. Inspect the command without running
  it during discovery. The workflow supplies `VERSION` without the tag prefix and `GITHUB_RUN_NUMBER` for builds.
- `architecture` defaults to `arm64`. Use `universal` for both architectures. Pin `bun` to a full version if needed.
- Check the ad hoc signed app and each bundled helper against the intended IDs before the first tag.
  Compare `declaredApp.bundleId` with `release_status` → `appSigning.bundleId`. Review helper paths and identifiers
  under Configuration. Changing a shipped ID can affect updates and preferences.
- Review the generated workflow and manifest together before committing. A private project's DMG is available
  to users with repository access through its GitHub release.

## Mac app checks before the first tag

- For a Sparkle app, compare the source and built Info.plist with the proposed entry. Check `SUFeedURL`,
  `SURequireSignedFeed` and `SUVerifyUpdateBeforeExtraction` (both flags true). Match `SUPublicEDKey` to
  `sparkle.public_key`. A missing value or literal `<SUPublicEDKey>` blocks setup. Reuse the signing key
  for an existing app. Check the keychain account and hub label before creating anything.
- With authorization, create a new Sparkle key under **Optional extras → Sparkle keys** or run
  `tapster init --sparkle <label> --new` in the hub clone. In the panel, choose the app: tapster also adds the
  key to its entry and uses a key the keychain already has under that label. Only the public half goes in the
  project and entry. Verify an encrypted backup outside Git with `tapster sparkle verify <file>`. Keep an offline copy
  and save the recovery code separately. Local key creation and hub storage are separate steps.
- The panel's **Read or store a key** list comes from merged hub entries. Select the label and enter
  the actual Keychain account, which may differ from the one filled in. For an existing key the CLI
  equivalent is `tapster init --sparkle <label>`. Add `--account <account>` when the key is under neither the
  label nor `ed25519`. Verify hub storage with `doctor` after the entry is merged.
- An entry with a `sparkle` section publishes nothing until the hub holds its key. `explain_blocker` and
  `tapster add` report a missing one. The user runs the command because macOS asks them to allow the
  keychain read and tapster asks for an offline backup. Never read, print or pass on the key yourself.
- Test the release build with tag inputs when authorized. For `v1.2.3`, expect `CFBundleShortVersionString`
  of `1.2.3`. Keep integer build numbers increasing across releases. Check that the packaged app starts
  and can find its helpers without the checkout.
- Tapster signs nested code with the entitlements declared under `code`. For an embedded Bun executable,
  check `com.apple.security.cs.allow-jit: true` under that executable's app-relative path → `entitlements`.
  Add the path to `cask.binaries` only for commands Homebrew should link. If the repository description
  exceeds 80 characters, supply a short `description` in the entry.
- Preserve repository visibility. A public hub can expose package metadata. For private Sparkle releases,
  check how the app authenticates both the feed and disk image downloads. Git over SSH does not authenticate
  those HTTPS requests. An app can use an existing `gh` session to fetch both assets from the same
  release. Preserve the signed feed bytes and keep credentials out of bundles, URLs and logs.

## The easy way: the setup page

Ask the user to run, in their own terminal:

```sh
bunx @doguyilmaz/tapster setup
```

It opens a page served by their computer that walks through: choosing or creating the tap, protecting it, creating
the GitHub App, the Apple certificate and notary key (for macOS builds), writing the hub files and adding the projects
it finds on their computer. Each stop shows what it changes on GitHub. Help them read the page; do not try to drive it.

## The terminal way

In the tap clone run `bunx @doguyilmaz/tapster init`. In a project clone run `bunx @doguyilmaz/tapster add`.
Use `--allow-dependabot` to keep Dependabot's pull requests and `--workflow <file>` for a custom build workflow.
Review the generated changes and merge the hub entry before activation.

## After setup

- Keep the signing App installed on the projects and never on the hub. In its installation choose
  **Only select repositories** and leave the hub unticked. **All repositories** includes the hub and stops every
  hub run. The doorbell App is the opposite: it is installed on the hub only. Only the user changes installations.
- Run `bunx @doguyilmaz/tapster doctor` in the hub clone or use the MCP `doctor` tool.
- For automatic releases select `--auto` for daily checks or `--auto push` for default-branch pushes. Verify the
  project packaging and the hub pin first. If the project already creates tags itself, check `--auto-tag` and keep
  a single tag producer. Keep the build workflow tag-triggered.
- For manual releases only, review the GitHub tip and version in setup under Projects → Release before dispatch.
  Skip markers such as `[skip ci]` or `skip-checks: true` can prevent a tag from starting the build.
- Preserve existing `paths` or `paths-ignore` when refreshing push mode. Check the preview before applying it.
  For a documentation site use `site/**` in the automatic workflow's `paths-ignore` and `site/` in the project's
  `ignorePaths`. A filtered push needs a manual run to process a Release trailer immediately. Keep CI filters separate.
- The hub picks up drafts on its schedule. The optional doorbell starts it right away.
- A project's settings in the hub (its entry in `tapster.yml`) change from tapster setup: open the project under
  Projects and use Configuration. tapster proposes what the entry lacks and merges an edit only when it changes that
  entry alone.
- An app of another Apple team (such as a client's) signs with its own certificate: its entry gets
  `certificate: <label>`, then the user stores that `.p12` in tapster setup (Optional extras, Certificates for single
  apps) or with `tapster init --certificate <label>` in the hub clone. See
  https://tapster.doguyilmaz.com/guides/certificates/.
- Problems with a release: use the tapster-releases skill.
