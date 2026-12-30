---
title: "Commands"
description: "Every tapster command and option."
sidebar:
  order: 1
---

Run each command with `bunx @doguyilmaz/tapster <command>`. Every command takes `--help`.

## tapster

Opens the setup in your browser: choosing the hub, its protection, the GitHub App, the Apple credentials, the hub files,
your projects and the hub's health. Under **Optional extras** it also deploys the
[doorbell](/guides/doorbell/), makes the [apt and dnf](/guides/linux/) key and stores Sparkle keys and the
[certificates of single apps](/guides/certificates/). It does what `init`,
`add` and `doctor` do. It needs no clone of the hub. See [Create the hub](/tutorial/hub/).

Run `tapster` if it is installed or `bunx @doguyilmaz/tapster`. Run `tapster --help` (also `-h` or `help`) to see
commands and options without opening the page.

| Option | What it does |
| --- | --- |
| `--no-open` | Prints the link instead of opening the browser. |
| `--port <port>` | Listens on another port than 8277. Password managers save entries per address, so keep one port. |
| `--tapster <commit>` | Pins the hub workflow to a tapster commit, for a tapster built from a checkout. |

The page runs on `127.0.0.1` only. The link it opens works once; press Enter in the terminal for a fresh one. It stops
with Ctrl+C, with the power button on the page or after two hours without use.

When the [tapster service](/guides/service/) runs, `tapster` without `--port` or `--tapster` asks it for a link and
opens its page instead. `tapster setup --service` is what the service itself runs: it opens no browser, prints no link,
never stops by itself and reads its port from `~/.config/tapster/service.json`.

## tapster setup

An alias for `tapster`, kept for existing commands and scripts. It accepts the same options listed above.
Use `tapster setup --help` for its help.

## tapster service

Keeps tapster setup running on this computer, so its page is always there and offers each new tapster release. It needs
tapster installed with Homebrew, Bun or npm. See [Keep setup running](/guides/service/).

| Command | What it does |
| --- | --- |
| `service install` | Starts the service now and at every login: a LaunchAgent on macOS, a systemd user unit on Linux. It takes port 8277 or the next free one up to 8299. |
| `service uninstall` | Stops the service and removes the LaunchAgent or the unit and `~/.config/tapster`. tapster itself stays installed. |
| `service restart` | Loads the installed version after an upgrade. |
| `service status` | Says whether the service is installed, which version runs and at which address. |
| `service logs` | Shows the service's recent log. |

## tapster init

Run it in a clone of your hub. Each option below adds or changes one part of it. `init` and `init --workflow` also
rewrite the hub workflow for the tapster that runs them; review the diff before you push.

| Command | What it does |
| --- | --- |
| `init` | Protects the hub, creates its App, stores your Apple credentials and writes `tapster.yml`, the workflow and a README. Each step can run again and skips what is done. See [Create the hub](/tutorial/hub/). |
| `init --every <minutes>` | Sets how often the hub looks for drafts: 5, 6, 10, 12, 15, 20 or 30 minutes. Longer intervals must be 60 minutes times a divisor of 24. The default is 10 for a public hub and 60 for a private one. |
| `init --workflow` | Rewrites the hub workflow, pinned to the tapster that runs the command. See [Upgrade tapster](/guides/upgrade/). |
| `init --tapster <commit>` | Pins the workflow to a specific tapster commit. Goes with `init` or `init --workflow`. |
| `init --sparkle <label> [--account <account>]` | Stores a Sparkle key from your login keychain in the hub. Without `--account`, tapster looks under the label and `ed25519`. See [Mac apps with Sparkle](/guides/sparkle/). |
| `init --sparkle <label> --new` | Makes a new Sparkle key, keeps it in your login keychain and stores it in the hub. |
| `init --linux` | Makes the key that signs the apt and dnf repositories and turns on GitHub Pages. Needs GnuPG. See [apt and dnf](/guides/linux/). |
| `init --doorbell` | Deploys the Worker that starts the hub when a project releases, through Cloudflare's API. Asks for a Cloudflare API token with a hidden prompt. Set `CLOUDFLARE_API_TOKEN` to skip the prompt. When the token reaches several accounts, tapster asks which one; `CLOUDFLARE_ACCOUNT_ID` answers that in advance. See [Faster releases](/guides/doorbell/). |
| `init --rotate app` | Stores a new private key for the hub's App. |
| `init --rotate certificate` | Stores a new Developer ID certificate. |
| `init --rotate notary` | Stores a new App Store Connect API key. |
| `init --certificate <label>` | Stores the Developer ID certificate of the packages with `certificate: <label>`. For a certificate of another team it also asks for that team's App Store Connect API key. Adds the certificate to the hub workflow; commit and push it. See [Sign apps with another certificate](/guides/certificates/). |
| `init --certificate <label> --notary` | Stores a new App Store Connect API key for that certificate's team. |
| `init --rotate doorbell` | Gives the doorbell a new key and redeploys it with the tapster you run and the hub's schedule. Asks for the token the same way. |
| `init --rotate linux` | Makes a new Linux key. The old one keeps signing next to it. |
| `init --rotate linux --finish` | Stops signing with the previous Linux key. |

See [Rotate a key](/guides/rotate/) for when and how to rotate.

## tapster add

Run it in a clone of a project. It prepares the project's release workflow, protects the project and proposes it to the
hub. See [Add a project](/tutorial/project/). In a repository the hub lists already, it proposes an app no entry lists
as a new package beside the existing ones and keeps their release workflow, see
[An app beside a listed package](/guides/sparkle/#an-app-beside-a-listed-package).

| Option | What it does |
| --- | --- |
| `--hub owner/repo` | The hub that publishes this project. `add` asks once and remembers it in the clone's git config. |
| `--workflow file.yml` | The workflow that runs GoReleaser, when it is not `release.yml`. |
| `--certificate label` | Selects an app-specific Developer ID certificate for a new hub entry, including macOS builds without hub default credentials. Upload it after merging the entry. For existing projects, change the choice under **Hub entry** in setup. |
| `--auto-tag` | Lets the project's release workflow push tags with a deploy key. See [Releases tagged by a workflow](/guides/auto-tag/). |
| `--auto [daily\|push\|off]` | Picks versions and tags automatically. Daily at 03:23 UTC by default; `push` checks each default-branch push and `off` returns to manual releases. Includes the tag key when enabled. See [Automatic releases](/guides/auto-tag/). |
| `--allow-dependabot` | Leaves branches named `dependabot/...` open so Dependabot can open pull requests. See [Dependabot](/guides/dependabot/). |
| `--force` | Replaces an existing release workflow. |

## tapster status

Lists every project of the hub with its published version, the version that comes next and what needs you. It runs from
any folder.

| Option | What it does |
| --- | --- |
| `--repo owner/name` | Shows only this project. |
| `--hub owner/repo` | The hub to read, when you have more than one. |
| `--json` | Prints the same as JSON for a script. |

## tapster release

Releases the latest commit of a project's default branch. It shows the commit and the version, asks once and refuses
what the **Release** button refuses. It suggests a version from the commits. Add `patch`, `minor` or `major` to choose
one yourself. An [automatic project](/guides/auto-tag/) starts its **tapster auto** workflow. A breaking change from
`v1.0.0` on needs `tapster release major`. Any other project gets the tag on GitHub. Your clone stays as it is.

| Option | What it does |
| --- | --- |
| `--repo owner/name` | The project, when you are not in its clone. |
| `--hub owner/repo` | The hub that publishes it, when you have more than one. |
| `--yes`, `-y` | Releases without asking. A script or CI needs it. |

## tapster doctor

It reads the hub as it is on GitHub's `main` branch and checks every setting its security depends on. Each finding names
the command that fixes it. It runs from any folder. Pass `--hub owner/repo` when you have more than one hub.

## tapster mcp

Serves tapster's tools to an AI assistant over MCP, on stdin and stdout. See
[Use tapster with an AI assistant](/guides/ai/). It takes no options.

## tapster upgrade

Tells how this tapster was installed and upgrades it. For Homebrew it runs `brew update` and
`brew upgrade --cask tapster`; for a global Bun or npm install it runs that tool's install command. For bunx and a
checkout it prints what to run instead: `bunx @doguyilmaz/tapster@latest` or `git pull`. It takes no options. To move
the hub to the new version, open tapster setup and write the Hub files.

## tapster --version

Shows the version of tapster and the commit it pins hubs to.
