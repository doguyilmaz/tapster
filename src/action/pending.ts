import { createHmac, timingSafeEqual } from "node:crypto";
import { GitHubError, TapsterError } from "../errors";
import type { GitHub } from "../github";
import { readHubFile } from "../hubcommit";
import { type State, parseState, serializeState } from "../state";

// A temporary, parentless branch survives a stopped runner without putting an
// intermediate package state on main. Never merge its tree or trust branch writers.
const prefix = "heads/tapster-pending";
const path = "pending.json";
type Ref = { ref: string; object: { sha: string } };
type Checkpoint = { sha: string; state: State };

export async function pendingIds(gh: GitHub, hub: string): Promise<Set<number>> {
  const refs = await gh.json<Ref[]>("GET", `/repos/${hub}/git/matching-refs/${prefix}`);
  return new Set(refs.flatMap(({ ref }) => {
    const match = /^refs\/heads\/tapster-pending\/(\d+)$/.exec(ref);
    return match ? [Number(match[1])] : [];
  }));
}

export function journal(gh: GitHub, hub: string, repo: string, id: number, pem: string) {
  const base = `/repos/${hub}/git`;
  const ref = `${prefix}/${id}`;
  const mac = (data: string) => createHmac("sha256", pem)
    .update(JSON.stringify(["tapster.pending.v1", hub.toLowerCase(), repo.toLowerCase(), id, data])).digest();
  async function head() {
    try {
      return (await gh.json<Ref>("GET", `${base}/ref/${ref}`)).object.sha;
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }
  return {
    async read(): Promise<Checkpoint | null> {
      const sha = await head();
      if (!sha) return null;
      const content = await readHubFile(gh, hub, path, sha);
      let envelope: { mac?: unknown; data?: unknown } | null;
      try {
        envelope = JSON.parse(content ?? "null");
      } catch {
        envelope = null;
      }
      const { mac: signature, data } = envelope ?? {};
      if (typeof data !== "string" || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature) ||
          !timingSafeEqual(mac(data), Buffer.from(signature, "hex"))) {
        throw new TapsterError(`cannot authenticate ${ref}`, "Check the pending release and any GitHub App key rotation before retrying.");
      }
      return { sha, state: parseState(data) };
    },
    async save(state: State, previous: Checkpoint | null) {
      const data = serializeState(state);
      const content = JSON.stringify({ mac: mac(data).toString("hex"), data });
      const tree = await gh.json<{ sha: string }>("POST", `${base}/trees`, { tree: [{ path, mode: "100644", type: "blob", content }] });
      const { sha } = await gh.json<{ sha: string }>("POST", `${base}/commits`, {
        message: `Prepare release ${id}`, tree: tree.sha, parents: previous ? [previous.sha] : [],
      });
      if (previous) await gh.json("PATCH", `${base}/refs/${ref}`, { sha, force: false });
      else await gh.json("POST", `${base}/refs`, { ref: `refs/${ref}`, sha });
      return { sha, state };
    },
    async clear(sha: string) {
      if (await head() === sha) await gh.json("DELETE", `${base}/refs/${ref}`);
    },
  };
}
