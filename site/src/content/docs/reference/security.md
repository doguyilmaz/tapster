---
title: "Security"
description: "Where each key lives, who can use it and what stops a stolen one."
sidebar:
  order: 3
---

tapster has no server and no account. It is a command you run on your computer and a GitHub Action that runs in your
hub. Your keys go from your computer to your own GitHub repository or Cloudflare account and nowhere else. No one else,
including tapster's author, ever receives them.

tapster's own code does use the keys: inside your hub's runs, at the exact commit your hub workflow pins. A newer
tapster reaches them only after you run `tapster init --workflow` and push the result.

## Where each key lives

| Key | Where it is stored | Who can use it |
| --- | --- | --- |
| Developer ID certificate (`.p12`) and its password | Secrets of your hub's `tapster` environment | Hub workflows on `main` |
| App Store Connect API key (`.p8`) | Secrets of your hub's `tapster` environment | Hub workflows on `main` |
| Certificate of a single app (`certificate: <label>`) and its team's API key | Secrets of your hub's `tapster` environment | Only the steps that sign and notarize macOS code |
| tapster App private key | Secret of your hub's `tapster` environment | Hub workflows on `main` |
| Sparkle key of each app | Secret of the `tapster` environment and your login keychain | Only the step that signs the feed |
| Linux signing key | Secret of the `tapster` environment and your login keychain | Only the job that signs packages |
| Doorbell App private key | Secret of your Cloudflare Worker | The Worker |
| Cloudflare API token | Nowhere: tapster keeps it in memory while it deploys the doorbell | tapster on your computer, for that run |
| Tag key (with `--auto-tag`) | Secret of the project's `release` environment | The project's workflows on its default branch |

Your projects hold no signing keys. They build, attest and open a draft release.

tapster reads each key once while you set it up and hands it to the GitHub CLI through standard input. The GitHub CLI
encrypts it for your repository before it leaves your computer. The doorbell's key goes to your Cloudflare account through
Cloudflare's API, as a secret of the Worker. The Cloudflare token you give for that is used for that one run and never
stored. tapster does not print keys or tokens, keep copies in files or put them on a command line. Keys that tapster
creates for you (Sparkle and Linux) also stay in your login keychain, because GitHub never gives a secret back. macOS
asks you before any app reads them from there.

## What stops a stolen key

The tapster App can write releases to your projects. If someone stole its key, they could try to tag code and have your
hub sign it. Several checks stop that:

- **Only you can tag.** `tapster add` gives each project rulesets so that only you can create, move or delete its tags
  and branches. With `--auto-tag`, a deploy key that only the default branch's workflows can read may push tags. It does not bypass branch protection.
- **The draft must come from the project.** The hub signs a draft only when its tag exists and the draft was opened by
  the project's own workflow or by you. Every file in it must have been uploaded the same way.
- **Every file must match.** Each file must match `checksums.txt`. A public project must also attest its files in its
  own release workflow. The hub verifies that attestation before signing. It checks the files once more right before
  it publishes.
- **The hub watches itself.** tapster runs only from the hub workflow on `main`. It stops when the App is installed on
  the hub. It also stops when a file on `main` changed after your last push, unless the hub wrote it itself: casks,
  Scoop manifests and its state. Your next push marks `main` as reviewed again.

A draft the hub refuses is never signed. See [Troubleshooting](/reference/troubleshooting/#on-a-draft) for how it tells
you.

## What runs next to a key

- The jobs that hold keys run tapster's code, GitHub's own actions pinned by commit and, for Linux packages, signing
  tools installed from Ubuntu. The hub does not run Homebrew.
- The job that attests runs apart from the jobs that sign.
- The hub reaches each project with a token limited to that one repository and revokes it when the work is done.
- The Sparkle key reaches only the step that signs the feed. The hub refuses a Sparkle key whose public half differs
  from the one your installed apps trust. The check step learns only whether each key is stored.
- The job that builds Linux packages has no key. The job that signs them rebuilds what each package must contain and
  refuses anything else.
- The check job's own token can only read the hub's files and issues.
- The report job holds no keys. Its token may write the hub's issues and nothing else. It opens, edits and closes one
  issue, `tapster: the hub needs attention`. The findings reach it as an input of tapster's step, never through a shell.
- The doorbell's App may only start the hub's workflow. The Worker accepts only GitHub's own tokens from your
  repositories, made for its address.

## The setup page

`tapster setup` serves its page from your computer, on `127.0.0.1` only.

- The link it opens holds a code that works once. The page trades it for a session token. A copy of the link in your
  browser history, your terminal or another program's view of the command line is worthless once used. If a link is
  used twice, tapster ends every session. A new link replaces the token of the one before.
- The page keeps the token in its own browser storage: for one `tapster setup` in the tab only, with the
  [service](/guides/service/) in that browser. Browsers scope that storage to the exact address, port included, so
  no other site and no other program served on another port of `127.0.0.1` can read it. The browser sends no cookie.
- Every request needs the token in its `Authorization` header. Another site cannot send that header to the page without
  the browser asking the page first. The page never allows it. A request whose `Origin` is not the page itself is
  refused. The page answers only requests addressed to `127.0.0.1` or `localhost` on its port, which stops DNS
  rebinding.
- The page loads no script from elsewhere and runs no inline script. Its content security policy forbids both, so text
  from GitHub that shows on the page cannot run as code and read the token.
- Without the service, the session ends with `tapster setup`. With the service, it lasts up to 30 days and locks after
  12 hours without a request. Only an update hands the session to the next process: a hash of the token in a private
  file in `~/.config/tapster` that works once and for ten minutes. Any other restart needs a new link.
- Before the page sends its token to a server it did not just pair with, it asks that server to sign a fresh random
  value with a second key from the pairing. A program that took the port while tapster was down cannot sign it, so it
  gets nothing and the page says another program answers there.
- So the page opens at once, your browser keeps the last view of your hub and its projects: names and settings, never a
  secret's value.
  The page shows it while it asks GitHub again and every change waits for GitHub's answer. Choosing another hub or
  signing out clears it.
- Files you drop, such as the `.p12` and the `.p8`, stay in memory until tapster stores them as secrets through the
  GitHub CLI. Apple's notary tool needs a file, so the `.p8` sits in a private temporary folder during that check only.
- For a project's setup, tapster fetches the latest commit of its default branch into a private folder under
  `~/.tapster/cache`. It only reads there and runs no git hooks or filters. The changes go to GitHub as a pull request, so
  your own clone stays as it is. tapster removes the copy two minutes after its last use, when you open another
  project and when it stops. The next start removes what a crash left behind.
  To suggest a version, tapster fetches the default branch's commits and file names there and removes them once it has read them.
  To list the projects you can add, it fetches the few build files that identify a Mac app the same way and keeps the
  result in `projects.json`: the names of your repositories, what kind of project each is and for a Mac app its bundle
  id, path, build command and update feed with its public key.
  Your GitHub sign-in is never written to that folder.
- Before it writes to the hub's `main`, tapster runs the hub's own check: if someone else changed `main` since your last
  push, it stops, because a write from you would mark their commits as reviewed.

## The service

- `tapster setup` gets its link from the service over a Unix socket, `~/.config/tapster/service.sock`. The socket and its
  folder are open to your user only, so other users on the computer cannot ask for a link. The service never prints a
  link or writes one to its log.
- **What a program on your computer cannot do:** a website, another user or a program that only reaches the network
  cannot use the page. Apart from the page's own session token, no answer holds a token or a secret's value. The one key it shows is a Sparkle key
  you ask it to read from your keychain, so you can keep a copy in your password manager. macOS asks you first.
- **What it can do:** a program that runs as you can ask the socket for a link, as `tapster setup` does. It could just
  as well run `gh auth token` itself, so the service opens no door that was closed before. A program that serves
  another port cannot read the page's token, even when your browser opens it. `tapster service uninstall` ends all of
  it.
- The GitHub token comes from `gh auth token` for each request and stays in memory for at most a minute. An App key that
  GitHub hands over and a Cloudflare token stay in memory for an hour at most. Your other keys stay in memory only for
  the request that sends them to GitHub or Cloudflare.
- Writing a key, merging into the hub's `main`, tagging a release and updating tapster or the hub each wait for a
  confirm click on the page.
- An update runs your install's own upgrade. Before it restarts, the service checks that the new `tapster --version`
  reports the expected version and, on macOS, that the new binary's signature is valid and carries the Apple Team ID
  the running one had when the service started. If a check fails, the running version stays. If the new binary is
  already in place, tapster also turns the service off so the unchecked binary does not start by itself.

## How tapster checks itself

On every change, tapster's own CI runs each stage with known fake credentials: the success path, GitHub errors, a broken
certificate, the certificate of a single app and a rejected signature. It searches every log line for the fake values,
in plain text and encoded. A second run uses them as real secrets and fails if a tapster step prints anything the runner
had to hide.

[`tapster doctor`](/reference/commands/#tapster-doctor) checks the settings this page depends on.
