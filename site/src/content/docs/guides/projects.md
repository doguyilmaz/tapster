---
title: Manage projects
description: Pause publishing, remove a package or disconnect a repository without deleting releases.
---

Open **Projects**, choose a package and expand **Manage publishing and protection**. Preview the affected packages and the changes to `tapster.yml` on the hub’s `main` branch. Cancel before opening a pull request to leave GitHub unchanged. You can also leave the pull request open and review it later.

## Choose the scope

- **Pause** adds `paused: true` to every package from that repository. Update the hub workflow first so its Action understands this field. Future checks skip the repository. A running job can still finish. The project's workflows can still tag and create drafts. To disable automatic tags separately, run `tapster add --auto off` in the clone, review the workflow and push it.
- **Resume** removes the pause. Check for older drafts first. The next hub run may publish one.
- **Remove** drops one package. Other packages from that repository keep their entries. If they share a draft, review the release workflow and archive names before the next release.
- **Disconnect** drops every package from the same repository. Existing installs and published releases stay in place. The hub stops updating the removed packages. Review any package listings you still distribute.

## Use the terminal

The command takes a package name even for repository-wide changes. Run it without `--apply` to see the proposal. Add `--apply` to open a pull request. Review and merge it on GitHub or in Projects.

```sh
tapster pause example --hub octo/homebrew-tap --dry-run
tapster pause example --hub octo/homebrew-tap --apply
tapster resume example --hub octo/homebrew-tap
tapster remove example --hub octo/homebrew-tap
tapster disconnect example --hub octo/homebrew-tap
```

Repeating a proposal reuses an open pull request with the same change. If the branch exists without a pull request, inspect the commit on GitHub and open the pull request from that branch. If the hub changed, preview the new diff before merging.

## After disconnecting

Tapster leaves the source, local clones, history, tags, downloads, signing credentials and branch rules intact. In the project's Actions settings, disable any automatic release workflow you no longer use. Review custom workflow edits before removing generated steps in a separate pull request.

Check deploy keys, the release environment and repository rules in GitHub Settings. Remove only resources you can attribute exclusively to this integration, confirming each change separately. Keep protections needed by other workflows and never delete shared keys. Only the owner can remove the repository from the GitHub App’s installation settings. Check that no other package needs access first.

To reconnect, use **Add project** or run `tapster add --hub octo/homebrew-tap` from the clone. Review the hub entry, restore any required App access and check existing drafts before merging.

## Recover a draft

Opening a project only checks release status. For a failed job, open its link and compare the bundle ID and helper paths under **Configuration**. Confirm the app’s identity before merging any correction. Use **Recheck existing draft** to ask the hub to check that draft again. Packages sharing a release are checked together. If the result is unknown, inspect the hub runs before retrying.

## Custom Mac builds

Add `tapster.project.yml` at the root of a project with its own macOS build. The setup page reads the file from the default branch on GitHub.

```yaml title="tapster.project.yml"
version: 1
app:
  path: dist/Example.app
  bundle_id: com.example.app
  build: bun install --frozen-lockfile && bun run mac
  architecture: arm64
  bun: "1.5.0"
```

`path` is the repository-relative output of the build. Use the bundle identifier from the app's Info.plist.
`build` runs from the repository root in a macOS Actions job with read-only repository access. It receives
`VERSION` from the tag without its `v` prefix and must write an ad hoc signed app with that version. Use
`GITHUB_RUN_NUMBER` if the app needs an increasing integer build number.

`architecture` defaults to `arm64`. Set it to `universal` when the build includes both Apple Silicon and Intel.
Set `bun` to a full version to have the workflow install Bun before the build.

The hub signs and notarizes the release DMG. Private projects keep the DMG in their GitHub release, where repository
access is required to download it. This build setup does not use Sparkle.
