import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hasHomebrew } from "../cli/hubpr";
import { removeTemp, tempDir } from "../cli/temp";
import { TapsterError } from "../errors";
import type { GitHub, Repo } from "../github";
import { TOOLS, runPath } from "../run";
import { privateDir } from "./service";

export type Checkout = { dir: string; head: string; project: Repo };
type Held = { dir: string; head: string; ready: Promise<void>; users: number; timer?: ReturnType<typeof setTimeout> };

const IDLE = 2 * 60_000;
const LEFTOVER = 3_600_000;

export const checkoutRoot = (home: string) => join(home, ".tapster", "cache");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A killed process cannot remove its copies, so the next one does. Another running tapster keeps its own.
function sweep(root: string): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(/^(\d+)-/.exec(name)?.[1]);
    const dir = join(root, name);
    if (pid && (!alive(pid) || Date.now() - lstatSync(dir).mtimeMs > LEFTOVER)) removeTemp(dir);
  }
}

// Read-only copies of the projects' default branches as GitHub has them. A copy goes away when its reader is done and
// nobody asks again, when another project needs one and when the process ends.
export class Checkouts {
  private readonly held = new Map<string, Held>();

  constructor(
    private readonly home: string,
    private readonly origin?: (repo: string) => string,
    private readonly idle = IDLE,
  ) {
    sweep(checkoutRoot(home));
  }

  async use<T>(gh: GitHub, repo: string, read: (c: Checkout) => Promise<T>): Promise<T> {
    const project = await gh.getRepo(repo);
    const { sha } = (await gh.json<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(project.default_branch)}`)).object;
    const key = repo.toLowerCase();
    let copy = this.held.get(key);
    if (copy?.head !== sha || !existsSync(copy.dir)) {
      for (const [k, h] of this.held) if (k === key || !h.users) this.drop(k, h);
      copy = this.open(gh, repo, sha);
      this.held.set(key, copy);
    }
    clearTimeout(copy.timer);
    copy.users++;
    try {
      await copy.ready;
      return await read({ dir: copy.dir, head: sha, project });
    } catch (e) {
      if (await copy.ready.then(() => false, () => true)) this.drop(key, copy);
      throw e;
    } finally {
      copy.users--;
      this.settle(key, copy);
    }
  }

  private settle(key: string, copy: Held): void {
    if (copy.users) return;
    if (this.held.get(key) !== copy) return removeTemp(copy.dir);
    copy.timer = setTimeout(() => this.drop(key, copy), this.idle);
    copy.timer.unref();
  }

  private drop(key: string, copy: Held): void {
    clearTimeout(copy.timer);
    if (this.held.get(key) === copy) this.held.delete(key);
    if (!copy.users) removeTemp(copy.dir);
  }

  private open(gh: GitHub, repo: string, sha: string): Held {
    const root = checkoutRoot(this.home);
    privateDir(root);
    const dir = tempDir(`${process.pid}-`, root);
    return { dir, head: sha, users: 0, ready: this.fetch(gh, repo, dir, sha) };
  }

  private async fetch(gh: GitHub, repo: string, dir: string, sha: string): Promise<void> {
    const url = this.origin?.(repo) ?? `https://github.com/${repo}.git`;
    // The user's git config could add filters and helpers, so git reads none of it. The sign-in stays in the
    // environment of this one command.
    const env = {
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: this.origin ? "file" : "https",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: gh.gitHeader(),
    };
    const git = async (...args: string[]) => {
      const done = await runPath(TOOLS.git, "git", ["-C", dir, ...args], { env, allowFail: true, timeoutMs: 100_000, maxOutput: 4 << 20 }).catch(() => null);
      if (done?.code !== 0) throw new TapsterError(`tapster could not fetch ${repo} from GitHub`, "Check the internet connection and that gh auth status shows access to the repository, then try again.");
    };
    await git("init", "-q", "--template=");
    await git("fetch", "-q", "--no-tags", "--depth=1", url, sha);
    await git("checkout", "-q", "--detach", sha);
    // An earlier tapster run removes GoReleaser's Homebrew section. The hub entry then takes its details from the history.
    const goreleaser = [".goreleaser.yaml", ".goreleaser.yml"].map((f) => join(dir, f)).find((f) => lstatSync(f, { throwIfNoEntry: false })?.isFile());
    if (goreleaser && !hasHomebrew(readFileSync(goreleaser, "utf8"))) await git("fetch", "-q", "--no-tags", "--depth=500", url, sha);
  }
}
