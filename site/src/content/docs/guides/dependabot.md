---
title: "Dependabot"
description: "Keep Dependabot's pull requests in a project the hub protects."
sidebar:
  order: 7
---

Dependabot opens each pull request from a branch named `dependabot/...`. The rules `tapster add` sets let only you
create branches. GitHub does not let personal repositories exempt Dependabot from them. So after `tapster add`,
Dependabot cannot open pull requests in that project. `tapster add` warns you when the project has a
`.github/dependabot.yml`.

## Keep Dependabot

```sh
bunx @doguyilmaz/tapster add --allow-dependabot
```

For a new package this requests the branch exception and records `protection: dependabot` in the proposed entry.
For a repository already using strict protection, first review a hub change covering every package from the repository.
Click the package in tapster setup and open **Publishing** or open a pull request from the terminal.

```sh
tapster policy example --hub octo/homebrew-tap --allow-dependabot --apply
```

After merging, run `tapster add --allow-dependabot` in the project clone to apply the exception.
The presence of a Dependabot file alone never grants an exception. To restore strict coverage, run `tapster add --strict`
and review the corresponding `tapster policy example --hub octo/homebrew-tap --strict --apply` change.
Check the result with `tapster doctor` in the hub clone.

:::danger[Careful]
Those branches are open to anything with write access to the project, the hub's App included. Someone with a stolen
App key could push code to such a branch and run the project's workflows on it. Tags and every other branch stay
protected, so they still cannot have the hub sign anything. Use this only where you want Dependabot.
:::
