#!/usr/bin/env node
// check-bot2-benchmark-gate.mjs (BOT2-00) — Hard zero-impact isolation gate for BOT2 benchmark wave.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".rs"]);
const MAX_SMALL_LINES = 300, MAX_FILES_PER_COMMIT = 5, DEFAULT_MAIN_BYTES = 524288;
const FORBIDDEN_PATTERNS = [
  "crates/**", "Cargo.toml", "Cargo.lock", "apps/paperwork-bot-desktop/src-tauri/Cargo.*",
  "packages/db/src/migrations/**", "server/**", "package.json", "pnpm-lock.yaml", "ui/src/App.tsx", "ui/src/index.css",
];
const TRACK_ALLOWLISTS = {
  phase0: [
    "scripts/check-bot2-benchmark-gate.mjs", "ui/src/lib/bot-copy.ts", "ui/src/lib/bot-copy.test.ts",
    "ui/src/components/enterprise-bots/BotControlPlaneTabs.tsx", "ui/src/components/enterprise-bots/BotControlPlaneTabs.test.tsx",
  ],
  "track-1": [
    "ui/src/pages/PersonalEndpoints.*", "ui/src/components/Endpoint*",
    "ui/src/components/__tests__/Endpoint*", "ui/src/lib/qr-svg.*", "ui/src/__tests__/*endpoint*",
  ],
  "track-2": ["ui/src/pages/EnterpriseBots.*", "ui/src/components/enterprise-bots/**", "ui/src/__tests__/*enterprise*bot*"],
  "track-3": [
    "ui/src/pages/ChannelConfig.*", "ui/src/components/TelegramConnectionActions*",
    "ui/src/components/ChannelDebugSandbox*", "ui/src/components/Voice*", "apps/paperwork-bot-desktop/**",
  ],
};
const LEGACY_CAPS = {
  "ui/src/pages/EnterpriseBots.tsx": 444,
  "ui/src/pages/ChannelConfig.tsx": 386,
  "apps/paperwork-bot-desktop/src-tauri/src/main.rs": 319,
};
const ANCHORS = [
  "endpoint-pairing-card", "enterprise-bots-page", "bot-control-plane-endpoints",
  "bot-control-plane-external-channels", "voice-call-drawer", "voice-realtime-config-card", "data-pairing-code",
];
const IP_MARKERS = [["AGPL", "-3.0"], ["Poly", "Form"], ["GPL", "-3.0"]].map((p) => p.join(""));
const UX_LEAKS = [["bot_channel_", "owner_approval"], ["token", "MintOk"], ["device.", "guide"], ["(Rust ", "네이티브)"]].map((p) => p.join(""));
const INNER_HTML = ["inner", "HTML"].join("");
const DESKTOP_HTML = "apps/paperwork-bot-desktop/ui/index.html";

export function compileGlob(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === "*" && pattern[i + 1] === "*") { out += ".*"; i += 1; }
    else if (pattern[i] === "*") out += i === pattern.length - 1 ? ".*" : "[^/]*";
    else out += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`);
}
const compileAll = (patterns) => patterns.map((pattern) => ({ pattern, re: compileGlob(pattern) }));
const FORBIDDEN_RES = compileAll(FORBIDDEN_PATTERNS);
const TRACK_RES = Object.fromEntries(Object.entries(TRACK_ALLOWLISTS).map(([t, ps]) => [t, compileAll(ps)]));

export const countLines = (text) => (!text ? 0 : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length);
const norm = (p) => p.replace(/\\/g, "/");
const isCodeFile = (p) => CODE_EXTENSIONS.has(extname(p).toLowerCase());
const isProdSurface = (p) => norm(p).startsWith("ui/") || norm(p).startsWith("apps/paperwork-bot-desktop/");
const isTestFixture = (p) => /(^|\/)(__tests__|fixtures?)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/i.test(norm(p));
const isDesktopCssVar = (p, line) => norm(p) === DESKTOP_HTML && /--[a-z0-9-]+\s*:\s*#[0-9a-fA-F]{3,8}\b/.test(line);

export function evaluateScope(entries, track = "all") {
  const violations = [];
  for (const entry of entries) {
    const filePath = norm(entry.path);
    const forbidden = FORBIDDEN_RES.find(({ re }) => re.test(filePath));
    if (forbidden) violations.push({ path: filePath, detail: `frozen path matched ${forbidden.pattern}` });
    else if (track !== "all" && !TRACK_RES[track].some(({ re }) => re.test(filePath))) violations.push({ path: filePath, detail: `outside --track ${track} allowlist` });
  }
  return violations;
}

export function evaluateCommitCounts(counts) {
  return counts.filter((c) => c.count > MAX_FILES_PER_COMMIT).map((c) => ({ path: c.rev, detail: `commit touches ${c.count} files (> ${MAX_FILES_PER_COMMIT})` }));
}

export function evaluateLineCaps(entries, commitCounts = []) {
  const violations = [];
  for (const { path, currentLines: cur, baseLines: base } of entries) {
    const filePath = norm(path);
    if (cur == null || !isCodeFile(filePath)) continue;
    const legacyCap = LEGACY_CAPS[filePath];
    if (legacyCap != null) { if (cur > legacyCap) violations.push({ path: filePath, detail: `legacy file ${cur}L exceeds ${legacyCap}L cap` }); }
    else if ((base == null || base < MAX_SMALL_LINES) && cur >= MAX_SMALL_LINES) violations.push({ path: filePath, detail: `${cur}L violates <${MAX_SMALL_LINES}L cap` });
    else if (base != null && base >= MAX_SMALL_LINES && cur > base) violations.push({ path: filePath, detail: `legacy file grew ${base}L -> ${cur}L` });
  }
  return violations.concat(evaluateCommitCounts(commitCounts));
}

export function evaluateSecurity(entries) {
  const violations = [];
  for (const entry of entries) {
    const filePath = norm(entry.path);
    const prodNonTest = isProdSurface(filePath) && !isTestFixture(filePath);
    for (const [index, line] of (entry.addedLines || []).entries()) {
      const where = `${filePath}:added+${index + 1}`;
      const ipHit = IP_MARKERS.find((m) => line.includes(m));
      if (ipHit) violations.push({ path: filePath, detail: `forbidden IP license marker ${ipHit} at ${where}` });
      if (!prodNonTest) continue;
      if (/#[0-9a-fA-F]{3,8}\b/.test(line) && !isDesktopCssVar(filePath, line)) violations.push({ path: filePath, detail: `raw #hex color at ${where}` });
      if (line.includes("slate-")) violations.push({ path: filePath, detail: `slate-* class at ${where}` });
      if (line.includes("h-screen")) violations.push({ path: filePath, detail: `h-screen at ${where}` });
      if (line.includes(INNER_HTML)) violations.push({ path: filePath, detail: `forbidden ${INNER_HTML} at ${where}` });
      for (const leak of UX_LEAKS) if (line.includes(leak)) violations.push({ path: filePath, detail: `raw UX symbol leak (${leak}) at ${where}` });
    }
  }
  return violations;
}

export function evaluateAnchors(entries) {
  const violations = [];
  for (const entry of entries) {
    if (!entry.baseText) continue;
    for (const anchor of ANCHORS) {
      if (entry.baseText.includes(anchor) && !(entry.currentText || "").includes(anchor)) violations.push({ path: norm(entry.path), detail: `core anchor removed or renamed: ${anchor}` });
    }
  }
  return violations;
}

export function evaluateBundleBudget(files, maxMainBytes = DEFAULT_MAIN_BYTES) {
  const mains = files.filter((f) => /^index-.*\.js$/.test(f.name));
  if (mains.length === 0) return [{ path: "ui/dist/assets", detail: "main index-*.js bundle not found" }];
  const largest = mains.reduce((a, b) => (b.size > a.size ? b : a));
  return largest.size > maxMainBytes ? [{ path: `ui/dist/assets/${largest.name}`, detail: `${largest.size} bytes > ${maxMainBytes} byte budget` }] : [];
}

function gitText(repoDir, args, allowFail = false) {
  try { return execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  catch (err) { if (allowFail) return null; throw new Error(`git ${args.join(" ")} failed in ${repoDir}: ${err.message}`); }
}
const outputLines = (text) => (text ? text.split("\n").map((l) => l.trim()).filter(Boolean) : []);
function repoRoot(cwd) {
  const root = gitText(cwd, ["rev-parse", "--show-toplevel"], true);
  if (!root) throw new Error(`not a git worktree: ${cwd}`);
  return root.trim();
}
function parseAddedLines(patch, into = new Map()) {
  let filePath = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) filePath = line === "+++ /dev/null" ? null : line.slice(4).trim().replace(/^b\//, "");
    else if (filePath && line.startsWith("+") && !line.startsWith("+++")) (into.get(filePath) || into.set(filePath, []).get(filePath)).push(line.slice(1));
  }
  return into;
}
function collectRepoEntries(repoDir, baseRef) {
  const gitOut = (args) => (gitText(repoDir, args, true) || "").trim();
  const untrackedText = gitOut(["ls-files", "--others", "--exclude-standard"]);
  const paths = [...new Set([
    gitOut(["diff", "--name-only", `${baseRef}...HEAD`]), gitOut(["diff", "--name-only"]),
    gitOut(["diff", "--name-only", "--cached"]), untrackedText,
  ].flatMap(outputLines))].sort();
  const mergeBase = gitOut(["merge-base", baseRef, "HEAD"]) || baseRef;
  const added = new Map();
  for (const args of [
    ["diff", "--no-color", "--unified=0", `${baseRef}...HEAD`, "--"],
    ["diff", "--no-color", "--unified=0", "--"], ["diff", "--cached", "--no-color", "--unified=0", "--"],
  ]) parseAddedLines(gitText(repoDir, args, true) || "", added);
  const untracked = new Set(outputLines(untrackedText));
  return paths.map((filePath) => {
    const absPath = resolve(repoDir, filePath);
    const currentText = existsSync(absPath) ? readFileSync(absPath, "utf8") : null;
    const baseText = gitText(repoDir, ["show", `${mergeBase}:${filePath}`], true);
    let addedLines = added.get(filePath) || [];
    if (untracked.has(filePath) && currentText != null && addedLines.length === 0) {
      addedLines = currentText.replace(/\r\n/g, "\n").split("\n").filter((l, i, a) => i < a.length - 1 || l !== "");
    }
    return { path: filePath, currentText, baseText, addedLines, currentLines: currentText == null ? null : countLines(currentText), baseLines: baseText == null ? null : countLines(baseText) };
  });
}
function collectCommitCounts(repoDir, baseRef) {
  const listed = (gitText(repoDir, ["rev-list", `${baseRef}..HEAD`], true) || "").trim();
  return listed ? listed.split("\n").map((rev) => ({
    rev, count: outputLines((gitText(repoDir, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", rev], true) || "").trim()).length,
  })) : [];
}
function runBundleChecks(repoDir, maxMainBytes) {
  const assetsDir = resolve(repoDir, "ui/dist/assets");
  if (!existsSync(assetsDir)) return [{ path: "ui/dist/assets", detail: "assets directory not found" }];
  return evaluateBundleBudget(readdirSync(assetsDir).filter((n) => /^index-.*\.js$/.test(n)).map((n) => ({ name: n, size: statSync(resolve(assetsDir, n)).size })), maxMainBytes);
}
function parseArgs(argv) {
  const opts = { base: "origin/main", track: "all", repo: process.cwd(), selfTest: false, checkBundle: false, checkCommits: false, maxMainBytes: DEFAULT_MAIN_BYTES };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--check-bundle") opts.checkBundle = true;
    else if (arg === "--check-commits") opts.checkCommits = true;
    else if (arg === "--base" && argv[i + 1]) opts.base = argv[++i];
    else if (arg === "--track" && argv[i + 1]) opts.track = argv[++i];
    else if (arg === "--repo" && argv[i + 1]) opts.repo = resolve(argv[++i]);
    else if (arg === "--max-main-bytes" && argv[i + 1]) opts.maxMainBytes = Number(argv[++i]);
    else throw new Error(`Unknown or incomplete option: ${arg}`);
  }
  if (!["all", "phase0", "track-1", "track-2", "track-3"].includes(opts.track)) throw new Error(`Invalid --track "${opts.track}".`);
  if (!Number.isInteger(opts.maxMainBytes) || opts.maxMainBytes <= 0) throw new Error("--max-main-bytes must be a positive integer");
  return opts;
}

export function runSelfTest({ log = console.log, error = console.error } = {}) {
  const cases = [
    [10, "frozen crates and server paths", evaluateScope([{ path: "crates/x.rs" }, { path: "server/src/a.ts" }]).length === 2],
    [10, "frozen desktop Cargo and App.tsx", evaluateScope([{ path: "apps/paperwork-bot-desktop/src-tauri/Cargo.toml" }, { path: "ui/src/App.tsx" }]).length === 2],
    [10, "track allowlist violation and clean phase0", evaluateScope([{ path: "ui/src/pages/ChannelConfig.tsx" }], "track-1").length === 1 && evaluateScope([{ path: "ui/src/lib/bot-copy.ts" }], "phase0").length === 0],
    [11, "commit granularity >5 files", evaluateLineCaps([], [{ rev: "abc", count: 6 }]).length === 1 && evaluateLineCaps([], [{ rev: "ok", count: 5 }]).length === 0],
    [11, "new/small file >=300L cap", evaluateLineCaps([{ path: "ui/src/lib/bot-copy.ts", currentLines: 300, baseLines: null }]).length === 1],
    [11, "legacy file caps (444/386/319)", evaluateLineCaps([{ path: "ui/src/pages/EnterpriseBots.tsx", currentLines: 445, baseLines: 444 }, { path: "ui/src/pages/ChannelConfig.tsx", currentLines: 387, baseLines: 386 }, { path: "apps/paperwork-bot-desktop/src-tauri/src/main.rs", currentLines: 320, baseLines: 319 }]).length === 3],
    [12, "hex/slate/h-screen/innerHTML/IP/UX hits", evaluateSecurity([{ path: "ui/src/pages/PersonalEndpoints.tsx", addedLines: ['const c = "#1F5142";', 'const s = "slate-500 h-screen";', `el.${INNER_HTML} = x;`, `const m = "${IP_MARKERS[0]} ${UX_LEAKS[0]} ${UX_LEAKS[2]}";`] }]).length === 7],
    [12, "desktop index.html CSS vars & test exemption", evaluateSecurity([{ path: DESKTOP_HTML, addedLines: ["  --bg: #FBF9F5;"] }, { path: "ui/src/lib/bot-copy.test.ts", addedLines: [`expect(x).not.toContain("${UX_LEAKS[1]}")`] }]).length === 0],
    [13, "core anchor removed", evaluateAnchors([{ path: "ui/src/pages/EnterpriseBots.tsx", baseText: 'data-testid="enterprise-bots-page"', currentText: "" }]).length === 1],
    [13, "core anchor preserved", evaluateAnchors([{ path: "ui/src/components/VoiceCallDrawer.tsx", baseText: 'data-testid="voice-call-drawer"', currentText: 'data-testid="voice-call-drawer"' }]).length === 0],
    [14, "bundle over budget", evaluateBundleBudget([{ name: "index-a.js", size: DEFAULT_MAIN_BYTES + 1 }]).length === 1],
    [14, "bundle missing or within budget", evaluateBundleBudget([]).length === 1 && evaluateBundleBudget([{ name: "index-a.js", size: DEFAULT_MAIN_BYTES }]).length === 0],
  ];
  let failed = 0;
  for (const [code, label, ok] of cases) { if (ok) log(`  ✓ exit ${code}: ${label}`); else { failed += 1; error(`  ✗ exit ${code}: ${label}`); } }
  if (failed) { error(`\nSelf-test FAILED (${failed} case(s)).`); return 1; }
  log("\nSelf-test PASSED: exit 10/11/12/13/14 checks verified.");
  return 0;
}
function report(code, label, violations) {
  console.error(`ERROR: BOT2 benchmark gate FAILED exit ${code} (${label}, ${violations.length} violation(s)):`);
  for (const v of violations) console.error(`  ${v.path} — ${v.detail}`);
  process.exit(code);
}
function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) process.exit(runSelfTest());
  const repo = repoRoot(opts.repo), entries = collectRepoEntries(repo, opts.base);
  const commitCounts = opts.checkCommits ? collectCommitCounts(repo, opts.base) : [];
  for (const [code, label, violations] of [
    [10, "scope/frozen path", evaluateScope(entries, opts.track)],
    [11, "line-cap/commit granularity", evaluateLineCaps(entries, commitCounts)],
    [12, "hygiene/security/raw-symbol leak", evaluateSecurity(entries)],
    [13, "core anchor preservation", evaluateAnchors(entries)],
  ]) if (violations.length) report(code, label, violations);
  if (opts.checkBundle) { const bv = runBundleChecks(repo, opts.maxMainBytes); if (bv.length) report(14, "bundle budget", bv); }
  console.log(`  ✓  BOT2 benchmark gate OK (${entries.length} changed file(s), track=${opts.track}, base=${opts.base}).`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
