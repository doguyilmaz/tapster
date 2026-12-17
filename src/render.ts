import { basename } from "node:path";
import { type AppPackage, type CliPackage, type PackageConfig, type Platform, isApp } from "./config";
import { TapsterError } from "./errors";

export function rubyString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "#") out += "\\#";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += `\\u{${c.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
}

function list(items: readonly string[], indent = "  "): string {
  if (items.length === 1) return rubyString(items[0]!);
  const values = items.map(rubyString).sort((a, b) => {
    const left = a.toLowerCase();
    const right = b.toLowerCase();
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return ["[", ...values.map((value) => `${indent}  ${value},`), `${indent}]`].join("\n");
}

export type Download = { platform: Platform; url: string; sha256: string };
export type RenderInput = { pkg: CliPackage; version: string; downloads: Download[]; description: string; homepage: string; license: string | null };

export const downloadUrl = (repo: string, tag: string, asset: string) => `https://github.com/${repo}/releases/download/${tag}/${asset}`;

const tidyDesc = (s: string) => s.trim().replace(/\.+$/, "");

const LOWERCASE_STARTS = ["iOS", "iPhone", "macOS"];

export function descProblems(desc: string, name: string): string[] {
  const problems: string[] = [];
  if (desc === "") return ["it is empty"];
  if (/^\s/.test(desc) || /\s$/.test(desc)) problems.push("it has leading or trailing spaces");
  if (/command ?line/i.test(desc)) problems.push('it should say "command-line"');
  if (/^(?:the|an?)(?=\s)/i.test(desc)) problems.push("it starts with an article");
  if (/^[a-z]/.test(desc) && !LOWERCASE_STARTS.includes(desc.split(/\s+/)[0]!)) problems.push("it starts with a lowercase letter");
  if (new RegExp(`^${name.replaceAll("-", "").split("").join("[\\s\\-]?")}\\b`, "i").test(desc)) problems.push("it starts with the package name");
  const platform = /\b(macOS|Mac(?: ?OS(?: ?X)?)?|OS ?X)(?! virtual machines?)\b/i.exec(desc);
  if (platform && platform[1] !== "MAC") problems.push("it names the platform");
  if (/\.$/.test(desc) && !desc.endsWith("etc.")) problems.push("it ends with a full stop");
  if (/\p{So}/u.test(desc)) problems.push("it contains a symbol or emoji");
  if ([...desc].length > 80) problems.push("it is longer than 80 characters");
  return problems;
}

const SAFE = /^[A-Za-z0-9._\/-]+$/;

function caskUrl(pkg: PackageConfig, d: Download): string {
  const template = pkg.assets[d.platform];
  if (!template || !SAFE.test(pkg.repo) || !SAFE.test(template.replaceAll("{version}", ""))) throw new TapsterError(`${pkg.name}: no safe asset name for ${d.platform}`, "Check assets in tapster.yml.");
  return `"https://github.com/${pkg.repo}/releases/download/v#{version}/${template.replaceAll("{version}", "#{version}")}"`;
}

function block(lines: string[], indent: string, pkg: PackageConfig, d: Download) {
  lines.push(`${indent}sha256 ${rubyString(d.sha256)}`, `${indent}url ${caskUrl(pkg, d)}`);
}

function os(lines: string[], name: "macos" | "linux", pkg: PackageConfig, downloads: Download[], artifacts: string[] = []) {
  const pick = (p: string) => downloads.find((d) => d.platform === `${name === "macos" ? "darwin" : "linux"}-${p}`);
  const universal = name === "macos" ? downloads.find((d) => d.platform === "darwin-universal") : undefined;
  const arm = pick("arm64");
  const intel = pick("amd64");
  if (!universal && !arm && !intel) return;
  lines.push(`  on_${name} do`);
  if (universal) lines.push(`    sha256 ${rubyString(universal.sha256)}`, "", `    url ${caskUrl(pkg, universal)}`);
  else {
    if (arm) {
      lines.push("    on_arm do");
      block(lines, "      ", pkg, arm);
      lines.push("    end");
    }
    if (intel) {
      lines.push("    on_intel do");
      block(lines, "      ", pkg, intel);
      lines.push("    end");
    }
  }
  if (artifacts.length) lines.push("", ...artifacts.map((a) => a.replace(/^(?=.)/gm, "  ")));
  lines.push("  end");
}

export const hasCask = (pkg: PackageConfig) => isApp(pkg) || Object.keys(pkg.assets).some((k) => k.startsWith("darwin-") || k.startsWith("linux-"));

export function renderCask(i: RenderInput): string | null {
  const { pkg } = i;
  if (!hasCask(pkg)) return null;
  const { app } = pkg;
  const quit = pkg.cask.uninstall?.quit ?? [];
  const fromApp = app?.binaries ?? [];
  const taken = new Set(fromApp.map((b) => basename(b)));
  const appLines = app ? [`  app ${rubyString(app.name)}`, ...fromApp.map((b) => appBinary(app.name, b))] : [];
  const own = pkg.binaries.filter((b) => !taken.has(basename(b))).map((b) => `  binary ${rubyString(b)}`);
  // With Linux builds, the macOS-only app and its uninstall go into on_macos and Linux links the bare binaries instead.
  const split = app !== undefined && i.downloads.some((d) => d.platform.startsWith("linux-"));
  const lines = [`cask ${rubyString(pkg.name)} do`, `  version ${rubyString(i.version)}`, ""];
  const uninstall = split ? uninstallStanza(pkg.cask, quit) : null;
  os(lines, "macos", pkg, i.downloads, split ? [...appLines, ...(uninstall ? ["", uninstall] : [])] : []);
  os(lines, "linux", pkg, i.downloads, split ? pkg.binaries.filter((b) => taken.has(basename(b))).map((b) => `  binary ${rubyString(b)}`) : []);
  lines.push("", `  name ${rubyString(pkg.name)}`, `  desc ${rubyString(tidyDesc(i.description))}`, `  homepage ${rubyString(i.homepage)}`, "", "  livecheck do", '    skip "tapster"', "  end");
  const top = !app || split ? own : ["  depends_on :macos", "", appLines[0]!, ...own, ...appLines.slice(1)];
  const c = pkg.completions;
  if (c?.bash) top.push(`  bash_completion ${rubyString(c.bash)}`);
  if (c?.zsh) top.push(`  zsh_completion ${rubyString(c.zsh)}`);
  if (c?.fish) top.push(`  fish_completion ${rubyString(c.fish)}`);
  if (top.length) lines.push("", ...top);
  tail(lines, pkg.cask, quit, !split);
  return lines.join("\n");
}

const appBinary = (app: string, b: string) => `  binary "#{appdir}/${rubyString(`${app}/${b}`).slice(1)}`;

function uninstallStanza(cask: CliPackage["cask"], quit: string[]): string | null {
  const launch = cask.uninstall?.launchctl ?? [];
  if (!launch.length) return quit.length ? `  uninstall quit: ${list(quit)}` : null;
  const start = `  uninstall launchctl: ${list(launch)}`;
  if (!quit.length) return start;
  if (launch.length > 1) return `${start}, quit: ${list(quit)}`;
  return `${start},\n            quit:      ${list(quit, "            ")}`;
}

function tail(lines: string[], cask: CliPackage["cask"], quit: string[], withUninstall = true): void {
  const post = cask.postflight;
  if (post) {
    lines.push("", "  postflight_steps do", `    run ${rubyString(`bin/${post.binary}`)},`, "        base:         :homebrew_prefix,");
    if (post.args.length) lines.push(`        args:         [${post.args.map(rubyString).join(", ")}],`);
    lines.push("        must_succeed: false", "  end");
  }
  const uninstall = withUninstall ? uninstallStanza(cask, quit) : null;
  if (uninstall) lines.push("", uninstall);
  if (cask.zap?.trash.length) lines.push("", `  zap trash: ${list(cask.zap.trash)}`);
  if (cask.caveats) lines.push("", `  caveats ${rubyString(cask.caveats)}`);
  lines.push("end", "");
}

const MACOS_SYMBOLS = ["big_sur", "monterey", "ventura", "sonoma", "sequoia", "tahoe"];
const ARCH: Partial<Record<Platform, string>> = { "darwin-arm64": ":arm64", "darwin-amd64": ":x86_64" };

export type AppRenderInput = { pkg: AppPackage; version: string; sha256: string; macos: string; description: string; homepage: string };

export function renderAppCask(i: AppRenderInput): string {
  const { pkg } = i;
  if (!MACOS_SYMBOLS.includes(i.macos)) throw new TapsterError(`${pkg.name}: the macOS floor ${i.macos} is not one tapster renders`, "Check LSMinimumSystemVersion.");
  if (!SAFE.test(pkg.repo) || !SAFE.test(pkg.dmg.name.replaceAll("{version}", ""))) throw new TapsterError(`${pkg.name}: no safe DMG name`, "Check dmg.name in tapster.yml.");
  const platform = Object.keys(pkg.assets)[0] as Platform;
  const lines = [
    `cask ${rubyString(pkg.name)} do`,
    `  version ${rubyString(i.version)}`,
    `  sha256 ${rubyString(i.sha256)}`,
    "",
    `  url "https://github.com/${pkg.repo}/releases/download/v#{version}/${pkg.dmg.name.replaceAll("{version}", "#{version}")}"`,
    `  name ${rubyString(pkg.app.replace(/\.app$/, ""))}`,
    `  desc ${rubyString(tidyDesc(i.description))}`,
    `  homepage ${rubyString(i.homepage)}`,
    "",
    "  livecheck do",
    '    skip "tapster"',
    "  end",
    "",
  ];
  if (pkg.cask.auto_updates ?? pkg.sparkle !== undefined) lines.push("  auto_updates true");
  if (ARCH[platform]) lines.push(`  depends_on arch: ${ARCH[platform]}`);
  lines.push(`  depends_on macos: :${i.macos}`, "", `  app ${rubyString(pkg.app)}`);
  for (const b of pkg.cask.binaries ?? []) lines.push(appBinary(pkg.app, b));
  tail(lines, pkg.cask, pkg.cask.uninstall?.quit ?? [pkg.bundle_id]);
  return lines.join("\n");
}

export function renderScoop(i: RenderInput): string | null {
  const arch: Record<string, { url: string; hash: string }> = {};
  for (const d of i.downloads) {
    if (d.platform === "windows-amd64") arch["64bit"] = { url: d.url, hash: d.sha256 };
    if (d.platform === "windows-arm64") arch.arm64 = { url: d.url, hash: d.sha256 };
  }
  if (!i.pkg.scoop || Object.keys(arch).length === 0) return null;
  const bins = i.pkg.binaries.map((b) => (b.endsWith(".exe") ? b : `${b}.exe`));
  const manifest = {
    version: i.version,
    description: tidyDesc(i.description),
    homepage: i.homepage,
    ...(i.license ? { license: i.license } : {}),
    architecture: arch,
    bin: bins.length === 1 ? bins[0] : bins,
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export const caskPath = (name: string) => `Casks/${basename(name)}.rb`;
export const scoopPath = (name: string) => `bucket/${basename(name)}.json`;
