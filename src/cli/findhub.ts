import { readGit } from "../clone";
import { TapsterError } from "../errors";
import type { GitHub } from "../github";
import { checkHub } from "../web/api/access";
import { hubChoices } from "../web/api/hub";
import { currentRepo } from "./gh";

// The hub a command works on: the one it names, the one this folder remembers or is a clone of, or the account's only one.
export async function findHub(gh: GitHub, cwd: string, given: string | null, pass = "Pass --hub with one of"): Promise<{ gh: GitHub; hub: string; login: string }> {
  const login = (await gh.json<{ login: string }>("GET", "/user")).login;
  if (given) return { gh, hub: checkHub(given, login), login };
  const mine = (name: string | null) => (name && name.split("/")[0]!.toLowerCase() === login.toLowerCase() && /\/homebrew-/.test(name) ? name : null);
  const saved = mine((await readGit(cwd, ["config", "--get", "tapster.hub"])).stdout.trim());
  if (saved) return { gh, hub: checkHub(saved, login), login };
  const here = mine(await currentRepo(cwd).catch(() => null));
  if (here) return { gh, hub: checkHub(here, login), login };
  const hubs = await hubChoices(gh, login);
  const ours = hubs.filter((h) => h.tapster);
  const only = ours.length === 1 ? ours[0] : hubs.length === 1 ? hubs[0] : null;
  if (only) return { gh, hub: only.name, login };
  throw new TapsterError("there is no single hub to read", hubs.length ? `${pass}: ${hubs.map((h) => h.name).join(", ")}.` : "The account has no repository named homebrew-...; create one with bunx @doguyilmaz/tapster setup.");
}
