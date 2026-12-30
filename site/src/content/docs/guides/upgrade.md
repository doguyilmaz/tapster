---
title: "Upgrade tapster"
description: "Move your hub to a newer tapster release."
sidebar:
  order: 10
---

Your hub's workflow pins the exact tapster commit that wrote it. A new tapster release changes nothing in your hub until
you move it there yourself. To hear about new releases, open
[tapster on GitHub](https://github.com/doguyilmaz/tapster) and choose **Watch**, **Custom**, **Releases**.

With the [tapster service](/guides/service/), the setup page offers each new release and then the hub's update, each
with one click. The steps below do the same from a terminal.

## Move the hub

In a clone of your hub:

```sh
git pull
bunx @doguyilmaz/tapster@<version> init --workflow
git add .github/workflows
git diff --staged
```

`init --workflow` rewrites `.github/workflows/tapster.yml` for that version and pins it by commit. In a public hub it
also writes `tapster-auto.yml`, which [automatic releases](/guides/auto-tag/#keep-the-workflow-current) run from. Read
the diff, then commit and push it:

```sh
git commit -m "Move the hub to tapster <version>"
git push
```

:::note
Add `--every <minutes>` to change how often the hub looks for drafts in the same step.
:::

## If the hub has a doorbell

The doorbell runs its own copy of tapster's Worker. Move it to the same version and schedule. tapster asks for a new
private key of the doorbell App and a Cloudflare token:

```sh
bunx @doguyilmaz/tapster@<version> init --rotate doorbell
```

## Check it

```sh
bunx @doguyilmaz/tapster@<version> doctor
```

:::tip[You should see]{icon="approve-check-circle"}
Every check reports `ok`.
:::

## Coming from a version before 1.0

Since 1.0 the hub refuses a project until its branches and tags are protected. Run `tapster add` once in a clone of each
project. It only adds what is missing and keeps what an earlier `--auto-tag` or `--allow-dependabot` opened.
