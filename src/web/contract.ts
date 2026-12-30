import type { ReleaseNote } from "../release";

export type { ReleaseNote };

export type Problem = { reason: string; fix: string };

export type SessionView = { version: string; dev: boolean; service: boolean; platform: string; here: { hub: string | null; repo: string | null; path: string } };

// auto: whether the service installs new releases by itself; absent where it cannot. failed: it tried latest and could not.
// update: "here" when this setup can update itself (the service of an installed tapster), "command" when the user runs the command.
export type TapsterView = { installed?: string; running: string; latest: string | null; update: "here" | "command"; command: string | null; auto?: boolean; failed?: boolean };

export type AccountView = { state: "no-gh" } | { state: "signed-out" } | { state: "ok"; login: string; missing: string[] };

export type HubChoice = { name: string; private: boolean; tapster: boolean; url: string };

export type Check = { label: string; ok: boolean };

export type OtherWorkflow = { file: string; actions: string[] };

// Bump on any change to HubView: the page keeps the last one in localStorage and paints it before GitHub answers.
export const HUB_VIEW_VERSION = 3;

export type HubView = {
  name: string;
  url: string;
  private: boolean;
  empty: boolean;
  protect: { done: boolean; environment: boolean; checks: Check[]; others: OtherWorkflow[] };
  app: { id: string | null; slug: string | null; key: boolean; held: boolean; install: string | null };
  apple: { needed: boolean | null; certificate: { team: string; expires: string } | null; certificateStored: boolean; notary: boolean };
  files: { config: boolean; state: boolean; readme: boolean; workflow: "missing" | "current" | "older" | "newer" | "other"; pinned: string | null; update: "needed" | "optional" | null; every: number | null };
  // sparkle: the label of the app's Sparkle key, null for a Mac app without one and absent for other packages.
  packages: { name: string; repo: string; kind: string; macos?: boolean; certificate?: string | null; sparkle?: string | null }[];
  invalid: { name: string; reason: string }[];
  issue: { url: string; number: number; updated: string; body: string } | null;
  extras: { doorbell: DoorbellView; linux: LinuxView; sparkle: SparkleView[]; certificates: CertificateView[] };
};

// A certificate that packages name with certificate: <label>. stored: its .p12, password and team are in the hub.
// notary (once stored): own when the label has its three notary secrets, hub when the hub's key is of the same team,
// needed when tapster needs a key of the label's team. wired: false when the hub workflow on main does not pass it.
export type CertificateView = { label: string; packages: string[]; stored: boolean; team: string | null; expires: string | null; notary: "own" | "hub" | "needed" | null; wired: boolean };

// What POST /api/hub/certificate answers. A labeled certificate also says whether the hub workflow on main changed and
// how it is notarized; removed: tapster deleted the label's own notary key, either because the hub's key of the same team
// serves it or, with notary needed, because the key may belong to the team the certificate left.
export type StoredCertificate = { team: string; expires: string; name: string; workflow?: "committed" | "unchanged"; notary?: "own" | "hub" | "needed"; removed?: boolean };

export type DoorbellView = {
  on: boolean;
  origin: string | null;
  app: { id: string; slug: string } | null;
  install: string | null;
  key: boolean;
  tokenPage: string;
} & BellCloud;

export type BellCloud = { cloudflare: { account: string; subdomain: string } | null; accounts: { id: string; name: string }[] | null };

export type BellInstallView = { id: number | null; others: string[] };

export type DoorbellDone = { origin: string; rung: string[]; missed: string[] };

export type LinuxTool = { name: string; repo: string; kind: "go" | "bun"; archives: string[]; on: boolean };

// account: where this computer's keychain holds the key tapster.yml pins, when the hub lacks it.
export type SparkleView = { label: string; stored: boolean; account: string | null };
export type LinuxView = { wanted: boolean; stored: boolean; previous?: boolean; gpg: boolean; keystore: "keychain" | "keyring" | null; maintainer: string | null; tools: LinuxTool[]; left: { name: string; why: string }[] };

export type LinuxChange = { before: string; after: string };

export type InstallView = { checked: boolean; id: number | null; onHub: boolean; repos: string[] };

export type AppStart = { action: string; manifest: string; permissions: string[]; name: string };

export type FilePlan = { path: string; content: string; before: string | null; change: "create" | "update" | "same" | "remove" };

export type HubCode = { from: string; to: string; changed: string[]; compare: string };
export type FilesView = { approval?: string; files: FilePlan[]; kept: string[]; pin: string; notes: string[]; foreign: string[]; readme: boolean; hubCode: HubCode | null };

export type ProjectKind = "go" | "bun" | "app";

export type OwnProject = {
  repo: string;
  kind: ProjectKind | null;
  why: string | null;
  inHub: boolean;
  proposed: string | null;
  // adds: the package tapster would propose for an app of this repository that the hub does not list yet.
  adds?: string | null;
};

export type RepositoriesView = { projects: OwnProject[]; truncated: boolean; unread: number };

export type InspectView = {
  policy?: "on" | "off" | "dependabot";
  auto?: "daily" | "push" | "off" | null;
  repo: string;
  name: string;
  kind: ProjectKind;
  defaultBranch: string;
  workflows: string[];
  workflow: string | null;
  releaseFlow: "missing" | "ours" | "other";
  dependabot: boolean;
  private: boolean;
  protected: boolean;
  inHub: boolean;
  proposed: string | null;
  apple: boolean;
  macos: boolean | null;
  ready: boolean;
  setup: SetupPull | null;
  // shares: the packages the hub lists for this repository already, when the project adds another one beside them.
  shares?: string[];
};

// The open pull request that brings tapster's release files to the project's default branch.
export type SetupPull = { url: string; number: number; head: string };

export type AddOptionsView = { strict?: boolean; workflow: string; autoTag: boolean; auto?: "daily" | "push" | "off" | null; certificate?: string; dependabot: boolean; force: boolean };

export type AddView = { lines: string[]; pr: string | null; head: string | null; entry: string | null; installUrl: string; setup: SetupPull | null };

export type DiffView = { snapshot: string; files: { path: string; before: string | null; after: string; change: "create" | "update" | "same" }[] };

// skip, parent and changesRelease are set only when the commit's message carries a skip marker. parent.tag stays
// undefined until tapster has read the tags.
export type CommitView = {
  sha: string;
  subject: string;
  date: string;
  url: string;
  skip?: string;
  parent?: { sha: string; subject: string; url: string; skip: string | null; tag?: string | null } | null;
  changesRelease?: boolean;
};

export type ReachView = {
  reaches: boolean | null;
  how: "key" | "run" | "release" | null;
  at: string | null;
  since: string | null;
  reason: string | null;
  run: string | null;
  running: boolean;
};

export type ProjectStatus = {
  name: string;
  repo: string;
  url: string;
  kind: string;
  private?: boolean;
  defaultBranch: string;
  setup: { ok: boolean; problems: string[]; triggers: string[] };
  protection: { ok: boolean; dependabot?: boolean; off: boolean; problems: string[] };
  entry: { state: "merged" | "proposed" | "missing"; pr: string | null; proposal: { head: string; entry: string } | null; blocked: string | null };
  app: ReachView & { installUrl: string };
  paused?: boolean;
  release: {
    failure?: ReleaseFailure | null;
    // The highest tag's release workflow ended without opening a draft.
    failedBuild?: { tag: string; url: string; conclusion: string } | null;
    unavailable?: boolean;
    unverified?: boolean;
    multiple?: boolean;
    latest: { tag: string; url: string; byHub: boolean } | null;
    // The newest published releases first. at: when GitHub published them.
    history: { tag: string; url: string; at: string }[];
    // What changed for users since the highest tag, when tapster could read those commits.
    notes?: ReleaseNote[];
    // waiting: the other packages of the repository whose files the draft still lacks; the hub holds it for them.
    draft: { id?: number; tag: string; url: string; note: string | null; waiting?: string[] } | null;
    highest: string | null;
    next: string;
    autoTag: boolean;
    auto?: "daily" | "push" | "off" | null;
    // tapster-auto.yml still carries its own copy of the release code or differs from what this tapster writes.
    autoOutdated?: boolean;
    changes?: { since: string; commits: number } | null;
    atHead: string | null;
    decision?: string;
    estimate?: boolean;
    // The commits since the highest tag change only documentation, automation or ignored paths.
    nothing?: boolean;
    suggest: { kind: "patch" | "minor" | "major"; reason: string } | null;
    head: CommitView | null;
  };
  secrets: { names: string[]; published: boolean };
  unreadable: string | null;
  config?: ConfigView | null;
  // shares: the other packages the hub publishes from the same repository; they share its releases.
  shares?: string[];
};

// entry: this project's lines in main's tapster.yml. update: the same lines with what tapster derived from the project
// added (null when nothing is missing). pending: an update waiting in the hub's pull request from tapster-update-<name>.
export type ConfigView = {
  entry: string;
  update: string | null;
  identityChange?: string;
  from: string[];
  manual: string[];
  pending: { pr: string; head: string | null; entry: string | null; blocked: string | null } | null;
};

export type EntryCheck = { identityChange?: string; before: string; problem: Problem | null; same: boolean };

// Bump on any change to ProjectStatus: the page keeps the last list in localStorage and paints it before GitHub answers.
export const STATUS_VIEW_VERSION = 8;

// Data URIs by lowercase repository name; null when the repository holds no usable logo.
export type LogosView = { logos: Record<string, string | null> };

export type StatusView = { projects: ProjectStatus[] };

export type ReleaseFailure = { reason: string; step: string; url: string; head: string; run: number };
export type FollowView = {
  unverified?: boolean;
  multiple?: boolean;
  failure?: ReleaseFailure | null;
  draftId?: number;
  run: { status: string; conclusion: string | null; url: string } | null;
  draft: { url: string; note: string | null } | null;
  published: { url: string; byHub: boolean } | null;
  hub: string;
  hubRun: { status: string; conclusion: string | null; url: string } | null;
};

export type AutoRunView = { id: number; url: string; status: string; conclusion: string | null };

export type HealthView = {
  checks: { name: string; ok: boolean; fix: string; note?: string }[];
  note: string | null;
  runs: { id: number; url: string; event: string; status: string; conclusion: string | null; created: string }[];
};
