// A package that shares its repository's releases with other packages labels its block, so one package's note never erases another's.
const marks = (label?: string) => (label ? [`<!-- tapster ${label} -->`, `<!-- /tapster ${label} -->`] : ["<!-- tapster -->", "<!-- /tapster -->"]);
const blockOf = (label?: string) => {
  const [open, close] = marks(label);
  return new RegExp(`${open}[\\s\\S]*?${close}\\n*`, "g");
};

export const noteText = (reason: string) => `> **tapster will not publish this draft:** ${reason}`;

export function noteIn(body: string | null | undefined): string | null {
  const block = /<!-- tapster(?: [a-z0-9-]+)? -->\s*([\s\S]*?)<!-- \/tapster(?: [a-z0-9-]+)? -->/.exec(body ?? "")?.[1];
  return block ? block.replace(/^>\s*/, "").replace(/\*\*/g, "").trim() : null;
}

export function withNote(body: string | null | undefined, reason: string | null, label?: string): string {
  const text = body ?? "";
  if (reason === null) return text.replace(blockOf(label), "");
  const safe = reason.replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;").replace(/[\r\n]+/g, " ");
  const [open, close] = marks(label);
  const block = `${open}\n${noteText(label ? `${label}: ${safe}` : safe)}\n${close}\n\n`;
  // A block already there is replaced where it stands, so the blocks of packages sharing a draft keep their order between runs.
  let placed = false;
  const next = text.replace(blockOf(label), () => (placed ? "" : ((placed = true), block)));
  return placed ? next : `${block}${text}`;
}

// A release's created_at is the date of its tag or commit, which can be days old; the last upload says when the draft was worked on.
export function waitingSince(release: { created_at: string; assets: { created_at?: string }[] }): string | null {
  const times = release.assets.map((a) => a.created_at).filter((t): t is string => !!t && !Number.isNaN(Date.parse(t)));
  return times.length ? times.reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b)) : release.created_at || null;
}

export function judge(note: { kind: "waiting" | "invalid"; since: string | null }, now: number): "waiting" | "failed" {
  if (note.kind === "invalid") return "failed";
  const since = note.since ? Date.parse(note.since) : Number.NaN;
  return now - since > 3_600_000 ? "failed" : "waiting";
}

export function noteOutcome(
  note: { kind: "waiting" | "invalid"; reason: string; since: string | null },
  body: string | null | undefined,
  now: number,
  label?: string,
): { result: "waiting" | "failed" | "known"; body: string | null; reason: string } {
  const failed = judge(note, now) === "failed";
  const reason = failed && note.kind === "waiting" ? `${note.reason} for more than an hour` : note.reason;
  const next = withNote(body, failed ? reason : null, label);
  const changed = next !== (body ?? "");
  if (!failed) return { result: "waiting", body: changed ? next : null, reason };
  return changed ? { result: "failed", body: next, reason } : { result: "known", body: null, reason };
}
