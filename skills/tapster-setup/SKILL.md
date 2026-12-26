---
name: tapster-setup
description: Set up a tapster release hub or add a project to one. Use for GoReleaser, Bun or Mac apps with Sparkle or a custom tapster.project.yml build. Covers signing, notarization and publishing through Homebrew, Scoop, apt or dnf.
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

## Check first

1. `bun --version` (install from https://bun.sh if missing).
2. `gh auth status` (the GitHub CLI must be signed in; `gh auth login` if not, `gh auth refresh -s workflow` if the
   `workflow` scope is missing).
3. If the tapster MCP server is connected, call `hub_status` to see what is done.
4. For an existing hub, run `preview_upgrade` with the intended released Tapster build. Review the pin, files,
   schedule notes and code comparison before proposing an update in setup → Hub files. Preserve newer pins.
   Keep the existing MCP server and skills. No additional plugin is needed.
5. Use `release_status` to see proposed package changes and open configuration PRs. Review app identity, paths and
   signing settings in setup before enabling automated tags. Let Tapster generate the changes and package files.
   Never hand-edit the tap to bypass setup. Confirm the project builds the expected release assets first.
6. Use `plan_release` to simulate the next bump and `explain_blocker` to investigate a wait. A preview authorizes
   no writes. Confirm the user's intended automation mode before enabling it, as the next run can publish immediately.

## Custom Mac apps

Check the clone root for `tapster.project.yml` before treating a Bun project as a CLI. A custom Mac build can
produce a DMG without Sparkle. Check `local_projects` for `declaredApp` or `notSupported`. If the installed
Tapster predates custom builds, use a build that supports them before running setup or add.

- Use schema version 1. Under `app`, set `path` to the relative .app output, `bundle_id` to the production
  Info.plist identifier and `build` to a single command run from the root. Inspect the command without running
  it during discovery. The workflow supplies `VERSION` without the tag prefix and `GITHUB_RUN_NUMBER` for builds.
- `architecture` defaults to `arm64`. Use `universal` for both architectures. Pin `bun` to a full version if needed.
- Check the ad hoc signed app and each bundled helper against the intended IDs before the first tag.
  Compare `declaredApp.bundleId` with `release_status` → `appSigning.bundleId`. Review helper paths and identifiers
  under Configuration. Changing a shipped ID can affect updates and preferences.
- Review the generated workflow and manifest together before committing. A private project's DMG is available
  to users with repository access through its GitHub release.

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

- Run `bunx @doguyilmaz/tapster doctor` in the hub clone or use the MCP `doctor` tool.
- For automatic releases select `--auto` for daily checks or `--auto push` for default-branch pushes. Verify the
  project packaging and the hub pin first. If the project already creates tags itself, check `--auto-tag` and keep
  a single tag producer. Keep the build workflow tag-triggered.
- For manual releases only, review the GitHub tip and version in setup under Projects → Release before dispatch.
  Skip markers such as `[skip ci]` or `skip-checks: true` can prevent a tag from starting the build.
- Documentation-only changes normally produce no automatic release. An explicit Release trailer can request one.
  Use the project's CI path filters to control documentation builds.
- The hub picks up drafts on its schedule. The optional doorbell starts it right away.
- A project's settings in the hub (its entry in `tapster.yml`) change from tapster setup: open the project under
  Projects and use Configuration. tapster proposes what the entry lacks and merges an edit only when it changes that
  entry alone.
- An app of another Apple team (such as a client's) signs with its own certificate: its entry gets
  `certificate: <label>`, then the user stores that `.p12` in tapster setup (Optional extras, Certificates for single
  apps) or with `tapster init --certificate <label>` in the hub clone. See
  https://tapster.doguyilmaz.com/guides/certificates/.
- Problems with a release: use the tapster-releases skill.
