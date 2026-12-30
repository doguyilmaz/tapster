#!/usr/bin/env bun
import { TapsterError } from "../errors";
import { manage, manageHelp, managementCommands } from "./manage";
import { add } from "./add";
import { doctor } from "./doctor";
import { findHub } from "./findhub";
import { userGitHub } from "./gh";
import { init } from "./init";
import { migrateSparkle } from "./migrate-sparkle";
import { sparkle, sparkleHelp } from "./sparkle";
import { TAPSTER } from "../version";
import { PORT, realDeps, setup } from "../web/start";
import { askYes } from "./prompt";
import { type ReleaseDeps, parsed, release, releaseHelp, statusCommand, statusHelp } from "./release";
import { mcp } from "../mcp/server";
import { service } from "./service";
import { upgrade } from "./upgrade";

const usage = `tapster: publish your projects' releases from one Homebrew tap

  tapster             open the setup in your browser: the hub, your projects and their health
  tapster setup       same as tapster; kept for existing commands and scripts
  tapster service     keep tapster setup running on this computer: install, uninstall, status, logs
  tapster init        set up this hub clone; run it again to finish or repair the setup
  tapster pause, resume, remove, disconnect, policy  review a hub change for a package
  tapster add         prepare this project clone and propose it to the hub
  tapster status      show every project and its next version
  tapster release     release this project's latest commit
  tapster migrate-sparkle  move an existing app's signing key from GitHub Actions to the hub
  tapster sparkle     back up, verify, restore and rotate Sparkle signing keys
  tapster doctor      check the hub's setup and name the fix for each finding
  tapster mcp         serve tapster's tools to an AI assistant over MCP (stdio)
  tapster upgrade     say how to upgrade this tapster
  tapster --version   show this tapster and the commit it pins hubs to
  tapster --help      show this help

Options for tapster (also accepted by tapster setup):
  --no-open           print the link instead of opening the browser
  --port <port>       listen on this port instead of ${PORT}
  --tapster <commit>  pin the hub workflow to this commit (for a tapster built from a checkout)

Run tapster <command> --help for the options: Sparkle and Linux keys, the doorbell, rotations and more.`;

const help: Record<string, string> = {
  sparkle: sparkleHelp,
  status: statusHelp,
  release: releaseHelp,
  "migrate-sparkle": `tapster migrate-sparkle <owner/homebrew-tap> <package> [--prepare]

  Run in the app clone. Use --prepare to write the owner-only migration workflow.
  Review and merge the workflow, then repeat without --prepare. The source
  SPARKLE_PRIVATE_KEY stays in place. Migration stops if it finds an existing hub key.`,
  setup: `tapster setup: set up the hub and add your projects in your browser

  tapster [--no-open] [--port <port>] [--tapster <commit>]
  tapster setup [--no-open] [--port <port>] [--tapster <commit>]
    --no-open    print the link instead of opening the browser
    --port       listen on this port instead of ${PORT}
    --tapster    pin the hub workflow to this commit (for a tapster built from a checkout)

  tapster setup --service
    what the tapster service runs: no browser, no printed link, no stop after two hours of no use

  Running tapster without a command opens the same page. tapster setup stays available for existing scripts.
  The page runs on this computer only and works until you stop tapster with Ctrl+C.
  When the tapster service runs, tapster opens its page instead.`,
  service: `tapster service: keep tapster setup running on this computer

  tapster service install     start it now and at every login (a LaunchAgent on macOS, a systemd user unit on Linux)
  tapster service uninstall   stop it and remove it; tapster itself stays installed
  tapster service restart     load the installed version after an upgrade
  tapster service status      say whether it runs, which version and where
  tapster service logs        show its recent log

  It needs tapster installed with Homebrew, Bun or npm. Then tapster opens its page, and the page offers
  each new tapster release with one click.`,
  init: `tapster init: set up the hub in this clone; every step can run again and skips what is done

  tapster init [--every <minutes>] [--tapster <commit>]
  tapster init --rotate app|certificate|notary|doorbell|linux
  tapster init --rotate linux --finish   stop signing with the previous Linux key
  tapster init --sparkle <label> [--account <account>]
                               store a Sparkle key from your keychain in the hub
  tapster init --sparkle <label> --new
                               make a Sparkle key, keep it in your keychain and store it in the hub
  tapster init --certificate <label>
                               store the certificate for the packages with certificate: <label>
  tapster init --certificate <label> --notary
                               store the notarization key of that certificate's team
  tapster init --doorbell      deploy the Worker that starts the hub when a project releases
  tapster init --linux         make the key for the apt and dnf repositories
  tapster init --workflow [--every <minutes>] [--tapster <commit>]
                               rewrite the hub workflow, pinned to this tapster

  The doorbell asks for a Cloudflare API token with a hidden prompt. Set CLOUDFLARE_API_TOKEN to skip it.
  When the token reaches several accounts, tapster asks which one. CLOUDFLARE_ACCOUNT_ID answers that in advance.`,
  add: `tapster add: prepare this project clone and propose it to the hub

  tapster add [--hub owner/repo] [--workflow file.yml] [--auto [daily|push|off]] [--auto-tag] [--certificate label] [--strict|--allow-dependabot] [--force]
    --hub               the hub that publishes this project (remembered in git config)
    --workflow          the workflow that runs GoReleaser, if not release.yml
    --certificate       an app-specific Developer ID certificate label for a new hub entry
    --auto-tag          let the project's release workflow push tags with a deploy key
    --auto [daily|push|off]  pick versions and tag automatically (daily by default); off disables it
    --strict            restore coverage of every branch, including Dependabot branches
    --allow-dependabot  leave branches named dependabot/... open so Dependabot can open pull requests
    --force             replace an existing release workflow`,
  doctor: `tapster doctor: check the hub's setup on GitHub and name the command that fixes each finding

  tapster doctor [--hub owner/repo]
    --hub    the hub to check, if you have more than one; tapster finds it from any folder otherwise`,
  mcp: `tapster mcp: serve tapster's tools to an AI assistant over MCP, on stdin and stdout

  claude mcp add tapster -- bunx @doguyilmaz/tapster mcp

  The tools read the hub, its runs, a project's releases and the projects on this computer. One of them starts a hub run.
  They use your GitHub CLI sign-in and never touch your keys.`,
  upgrade: `tapster upgrade: say how to upgrade this tapster

  It tells how this tapster was installed and upgrades it: Homebrew, a global Bun or npm install.
  For bunx or a checkout it prints the command instead.`,
};

const releaseDeps = (): ReleaseDeps => ({
  ...realDeps(null),
  say: (line) => console.log(line),
  confirm: process.stdin.isTTY && process.stdout.isTTY ? askYes : null,
});

const argv = process.argv.slice(2);
const [cmd, ...args] = argv;
try {
  if (cmd === "--version" || cmd === "-v") {
    console.log(`tapster ${TAPSTER.version} (${TAPSTER.sha ? TAPSTER.sha.slice(0, 12) : "built from a checkout; init --workflow needs --tapster <commit>"})`);
  } else if (cmd === "help" || cmd === "--help" || cmd === "-h") console.log(usage);
  else if (cmd && help[cmd] && (args[0] === "--help" || args[0] === "-h")) console.log(help[cmd]);
  else if (!cmd || cmd === "setup" || cmd.startsWith("-")) await setup(cmd === "setup" ? args : argv);
  else if (cmd === "service") await service(args);
  else if (cmd === "mcp") await mcp(args);
  else if (cmd === "init") await init(args);
  else if (cmd === "migrate-sparkle") await migrateSparkle(args);
  else if (cmd === "sparkle") await sparkle(args);
  else if (managementCommands.some((key) => key === cmd)) {
    if (args.includes("--help") || args.includes("-h")) console.log(manageHelp);
    else await manage(cmd, args);
  }
  else if (cmd === "add") await add(args);
  else if (cmd === "status") await statusCommand(args, releaseDeps());
  else if (cmd === "release") await release(args, releaseDeps());
  else if (cmd === "doctor") {
    const { values } = parsed("doctor", args, { hub: { type: "string" } });
    const { gh, hub } = await findHub(await userGitHub(), process.cwd(), values.hub ?? null);
    process.exitCode = await doctor(gh, hub);
  } else if (cmd === "upgrade") await upgrade(args);
  else {
    console.error(`tapster: unknown command "${cmd}"`);
    console.log(usage);
    process.exitCode = 1;
  }
} catch (e) {
  console.error(e instanceof TapsterError ? `tapster: ${e.reason}\n  ${e.fix}` : "tapster: unexpected error");
  process.exitCode = 1;
}
