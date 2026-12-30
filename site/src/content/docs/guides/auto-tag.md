---
title: "Automatic releases and workflow tags"
description: "Pick versions and release automatically, with the tag key restricted to the project's default branch."
sidebar:
  order: 6
---

[Adding a project protects it](/tutorial/project/#1-choose-the-options) so that only you can create or
move its tags. That also stops a workflow that tags releases by itself, for example one that picks the next version
after each merge to `main`.

`--auto` writes the version analysis and tagging workflow too. `--auto-tag` gives an existing tagging workflow a key
without choosing versions for it. Both keep the key in an environment restricted to the default branch.

## Automatic releases

In a project clone, run:

```sh
bunx @doguyilmaz/tapster add --auto
```

Review, commit and push the generated files. Merge the project's hub entry and install the hub's App as usual.
The new `.github/workflows/tapster-auto.yml` checks the default branch daily at **03:23 UTC**, even when tapster is
closed. GitHub may delay scheduled runs. You can also run **tapster auto** from GitHub Actions to check sooner.

For a check on pushes to the default branch, use `tapster add --auto push`. The setup page offers the same choices under
Projects → **Release settings** beside the project’s badges → **Release mode**. Review the changes and click **Update and merge**: tapster opens a pull request on the project and merges it. Choosing automatic mode authorizes releases from the default branch
without a separate approval for each version. Existing environment approval requirements are kept and still apply.

The build workflow stays separate and starts from a version tag. Auto mode requires it to explicitly accept `v*`
or `v[0-9]+.[0-9]+.[0-9]+` tags and refuses additional branch or path filters on that push trigger.

### Skip documentation pushes

In push mode, a new `tapster-auto.yml` uses `paths-ignore` for `docs/`, `doc/`, common files such as
`README.md` and selected workflow files. A push that also changes code still runs. Refreshing push mode
keeps the project's existing `paths` or `paths-ignore` list, including its order. Use only one of the two.

If `site/` contains documentation, add `site/**` to `paths-ignore` and `site/` to `ignorePaths` in
`.github/tapster-release.json`. The first skips the GitHub run. The second keeps site changes out of the
version calculation on later pushes, daily checks and manual runs.

GitHub applies the filter before tapster can read a `Release:` trailer. For a filtered push with a deliberate
release request, run **tapster auto** manually or wait for the next matching push.

### Release what is waiting

Commits made before you turned on push mode wait until the next matching push, because GitHub skips the push that
only adds `tapster-auto.yml`. The setup page then shows the waiting version, such as **v0.1.7 is waiting**.
**Release v0.1.7 now** starts **tapster auto** for you. The workflow checks the version again before it tags.
The same button releases ahead of the daily check.

Pick **Minor** or **Major** beside it for a bigger bump. From `v1.0.0` on, a breaking change shows
**v2.0.0 needs your approval** and waits for that button. A project whose `tapster-auto.yml` was written before
this choice existed shows an update mark in the project list. [Update it](#keep-the-workflow-current) first.

### How the version is chosen

The workflow reads commits since the highest version tag and compares the two trees.
It checks commit messages against the paths that still differ. A feature whose files were restored
cannot promote an unrelated fix. Breaking changes still receive an explicit check.

| Change | Automatic result |
| --- | --- |
| `fix:`, `perf:` or ordinary code commits | Patch, such as `v1.2.3` to `v1.2.4` |
| `feat:` or `feat(cli):` | Minor, such as `v1.2.3` to `v1.3.0` |
| `feat!:` or a `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer before `v1.0.0` | Minor |
| Breaking change at `v1.0.0` or later | Stops until an explicit major decision |
| `Release: minor` or `Release: major` trailer | At least that bump; it cannot hide a larger breaking change |
| Only known documentation or automation paths or fully reverted changes | No release unless a commit trailer requests one |

A trailer is a line in the last paragraph of a commit message, separated from the subject by a blank line:

```text
Remove the legacy configuration format

Release: major
```

`Release: patch` can deliberately release a build-workflow fix that would otherwise be skipped. Invalid trailer
values stop the run. Normal merge commits also contribute the PR title when it uses Conventional Commits.
The largest required bump wins across all accumulated commits. Explicit major means the next major even for a
`v0.x.y` project. A project with no version tags starts at `v0.1.0` or `v1.0.0` with an explicit major decision.

### Choosing a minimum bump

For one release, open **Actions → tapster auto → Run workflow** on the default branch. Leave
**Minimum version bump** at `auto` or choose `patch`, `minor` or `major`. External callers can set
the workflow dispatch input `bump` to the same values. An explicit `major` approves a breaking change
for that commit only. Tapster stops if the branch has moved. An input cannot lower the detected bump,
override an invalid trailer, bypass a pending draft or force a release with no changes.

For a recurring rule, commit an optional `.github/tapster-release.json` in the project:

```json
{ "ignorePaths": ["site/", "screenshots.json"], "minorPaths": ["public-api/", "schema.json"] }
```

With these rules, changing only `site/` or `screenshots.json` produces no version. A site feature followed
by a command fix gets a patch. An ordinary fix under `public-api/` or in `schema.json` gets a minor bump.
A single commit touching both the site and the command still counts. An explicit `Release:` trailer still applies.

Both lists are optional. Each accepts up to 100 literal paths relative to the repository root. End a directory
with a slash. Globs and parent paths are rejected. `ignorePaths` takes priority over `minorPaths`.
Use a regular file up to 16 KiB. Changing the rules alone can affect changes waiting since the last tag.

The setup page and MCP read the rules and the history from GitHub, so
their suggestions follow the same rules without a clone.

The skipped paths are `docs/`, `doc/`, `.github/`, `.agents/` and `.claude/`, plus root README, CHANGELOG,
CONTRIBUTING, CODE_OF_CONDUCT and LICENSE files. Unknown paths, dependencies, build files and assets count as code.
Documentation commits do not raise the bump for an unrelated code fix. A docs commit at the tip still includes code
changes waiting below it in the next release.

This is deterministic commit analysis. It does not infer whether arbitrary code changes break an API. Use `feat!:`
or a breaking-change footer when they do. Unclassified code changes use patch; no AI service or extra API key is used.

### When automation waits

Auto mode creates no new tag while a version draft waits for the hub. It stops if the highest version tag is a
prerelease, is outside the default branch's history or requires analyzing more than 5000 commits. Make a stable
manual release first in those cases. A tip with a GitHub skip-ci marker is also left untagged.

The analysis job has a read token and no tag key. A separate job in the `release` environment checks the current
branch tip and every tag again before pushing one tag, without force. If anything changed after analysis, the run
leaves it for the next check. Neither job installs dependencies or runs project code, so project scripts never
receive the tag key.

### Keep the workflow current

The project's `tapster-auto.yml` holds only the schedule or push filter and a call to your hub's workflow of the same
name. The two jobs and the pinned tapster version live in the hub, where only you can change them. Updating the hub
therefore updates every project. The project passes one secret to that workflow, its own tag key.

GitHub lets a project call a workflow only from a public repository. With a private hub each project keeps a copy of
the two jobs with its own pinned version. The setup page tells you when a newer tapster plans releases differently.

If a project limits which actions may run, allow `doguyilmaz/tapster/*` in its Actions settings.

Projects set up with an earlier tapster still carry the whole script. The setup page marks them in the project list and
offers one **Update all**. It commits the hub files first, then replaces `tapster-auto.yml` in each project
through a pull request that it merges. Your release mode, schedule and path filters stay as they are. Other hand edits
are replaced. The change itself releases nothing. From a terminal, run `tapster add --auto push` (or
`tapster add --auto` for daily checks) and commit the file.

To return to manual releases:

```sh
bunx @doguyilmaz/tapster add --auto off
```

Commit and push the disabled workflow. The manual Release button becomes available once GitHub has that change.
The existing deploy key and rulesets are kept; remove the deploy key in GitHub settings if nothing else needs it.
Running `tapster add` without an auto option keeps an existing automatic workflow as it is.

### Reading the project list

Each row shows the next version. An automatic project shows the version that is waiting. A manual one shows the
suggested version and its bump. The project details show **Auto · daily**, **Auto · push**, **Tag key** when a tag key
exists and automatic tagging is unconfirmed or **Manual**. **New commits** means the default branch
has commits after its highest version tag; documentation-only commits may still be skipped by automation.
**Config update**, **Config PR** and **Review config** describe changes needed in the hub entry.

These indicators stay separate from the release stage. A draft can be waiting for the hub while newer commits are
already visible in the list. A previous published release no longer hides those commits. A new tag with no release
yet shows **Tagged v1.2.3; awaiting draft** rather than saying there is nothing new. If its build fails before a draft
opens, the project moves to **Needs attention** with a link to the run.

The page reads the list again when you come back to a tab that is more than a minute old.

## Set it up

If your own workflow already chooses versions, use `--auto-tag` instead:

In a clone of the project:

```sh
bunx @doguyilmaz/tapster add --auto-tag
```

tapster then:

1. creates a `release` environment in the project that only the default branch may use;
2. makes an SSH key, stores its private half as the `TAPSTER_TAG_KEY` secret of that environment and adds the public
   half as a deploy key named `tapster tags`;
3. lets deploy keys pass the project's tag rules. Branches remain restricted to the owner.

:::note[Where your keys go]{icon="padlock"}
The tag key lives only in the project's `release` environment. tapster makes it in a temporary folder and deletes the
folder right after. A workflow on another branch cannot read it.
:::

:::note
Environments need a public project or GitHub Pro. If the project already has other deploy keys with write access,
tapster names them: they can now push tags too. Remove the ones you do not need.
:::

## Push tags with the key

tapster prints the steps for your workflow, with the checkout action pinned by commit. Put them in the job that decides
the version:

```yaml
    environment: release
    steps:
      - uses: actions/checkout@<commit> # <version>
        with: { ssh-key: "${{ secrets.TAPSTER_TAG_KEY }}" }
      # ... compute VERSION ...
      - name: Push the release tag
        run: git tag "v$VERSION" && git push origin "v$VERSION"
```

A tag pushed with this key starts the project's release workflow, which a tag pushed with the workflow's own
`GITHUB_TOKEN` would not. From there the release goes through the hub as usual.

To replace the key, delete the deploy key `tapster tags` in the project's settings and run `tapster add --auto-tag`
again. Every setup checks that only the default branch can use the environment, even when the key already exists.
Extra branch or tag deployment policies are refused. Existing reviewer requirements are preserved.

Running `tapster add` again later keeps this. You do not have to pass `--auto-tag` each time.
