#!/usr/bin/env node
// check-bot-10r-isolation-gate.mjs (BOT10R-00) — Hard zero-impact isolation gate for Bot-10R.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const MAX_SMALL_LINES = 300, MAX_FILES_PER_COMMIT = 5, DEFAULT_MAIN_BYTES = 524288;
const FORBIDDEN_PATTERNS = [
  "crates/**", "Cargo.toml", "Cargo.lock", "packages/db/src/migrations/**", "packages/db/src/schema/**",
  "server/src/services/bot-governance.ts", "scripts/deploy-a1/**", ".github/**",
];
const TRACK_ALLOWLISTS = {
  wave0: ["ui/src/pages/EnterpriseBots.tsx", "ui/src/components/enterprise-bots/**", "ui/src/pages/EnterpriseBots.test.tsx"],
  "track-a": ["ui/src/pages/PersonalEndpoints.*", "ui/src/components/Endpoint*", "ui/src/lib/qr-svg.*", "ui/src/__tests__/*endpoint*"],
  "track-b": [
    "ui/src/pages/EnterpriseBots.*", "ui/src/components/enterprise-bots/**", "ui/src/api/enterprise-bots*.ts",
    "ui/src/__tests__/ui-r6*", "ui/src/__tests__/ui-r7*", "ui/src/__tests__/ui-r10*",
  ],
  "track-c": [
    "server/src/services/bot-snapshot-helpers.ts", "server/src/services/bot-terminal-channel.ts", "server/src/routes/enterprise-bots.ts",
    "server/src/__tests__/*bot*", "server/src/__tests__/*enterprise*", "server/src/__tests__/*channel*", "packages/shared/**",
    "ui/src/App.tsx", "ui/src/components/command-palette-items.ts", "ui/src/components/MobileBottomNav.tsx", "ui/src/pages/ChannelConfig.*",
  ],
};
const SELECTORS = ["bot-control-plane-endpoints", "bot-control-plane-external-channels", "data-pairing-code", 'aria-label="페어링 코드 발급"'];
const IP_MARKERS = [["AGPL", "-3.0"], ["Poly", "Form"], ["athas", "dev"], ["1bye/", "rake"], ["GPL", "-3.0"]].map((p) => p.join(""));
const LEGACY_STRINGS = [["bash scripts/install-", "paperwork-bot.sh"], ["paperwork.", "example.com"]].map((p) => p.join(""));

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

export function countLines(text) {
  return !text ? 0 : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
}
const norm = (p) => p.replace(/\\/g, "/");
const extOf = (p) => extname(p).toLowerCase();
const isCodeFile = (p) => CODE_EXTENSIONS.has(extOf(p));
const isUiTs = (p) => norm(p).startsWith("ui/") && (extOf(p) === ".ts" || extOf(p) === ".tsx");
const isUiTsx = (p) => norm(p).startsWith("ui/") && extOf(p) === ".tsx";
const isTestFixture = (p) => /(^|\/)(__tests__|fixtures?)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/i.test(norm(p));

export function evaluateScope(entries, track = "all", commitCounts = []) {
  const violations = [];
  for (const entry of entries) {
    const filePath = norm(entry.path);
    const forbidden = FORBIDDEN_RES.find(({ re }) => re.test(filePath));
    if (forbidden) violations.push({ path: filePath, detail: `forbidden path matched ${forbidden.pattern}` });
    else if (track !== "all" && !TRACK_RES[track].some(({ re }) => re.test(filePath))) violations.push({ path: filePath, detail: `outside --track ${track} allowlist` });
  }
  return violations.concat(evaluateCommitCounts(commitCounts));
}

export function evaluateLineCaps(entries) {
  const violations = [];
  for (const { path, currentLines: cur, baseLines: base } of entries) {
    const filePath = norm(path);
    if (cur == null || !isCodeFile(filePath)) continue;
    const name = filePath.split("/").pop();
    if (name === "EnterpriseBots.tsx") {
      if (base != null && cur >= base) violations.push({ path: filePath, detail: `EnterpriseBots.tsx must shrink (${base}L -> ${cur}L)` });
      else if (base == null && cur >= MAX_SMALL_LINES) violations.push({ path: filePath, detail: `new EnterpriseBots.tsx is ${cur}L (must be <${MAX_SMALL_LINES}L)` });
    } else if (name === "ApprovalQueueDrawer.tsx" && cur > 297) violations.push({ path: filePath, detail: `ApprovalQueueDrawer.tsx is ${cur}L (> 297L cap)` });
    else if ((base == null || base <= MAX_SMALL_LINES) && cur >= MAX_SMALL_LINES) violations.push({ path: filePath, detail: `${cur}L violates <${MAX_SMALL_LINES}L cap` });
    else if (base > MAX_SMALL_LINES && cur > base) violations.push({ path: filePath, detail: `legacy file grew ${base}L -> ${cur}L` });
  }
  return violations;
}

export function evaluateSecurity(entries) {
  const violations = [];
  for (const entry of entries) {
    const filePath = norm(entry.path);
    const uiNonTest = isUiTs(filePath) && !isTestFixture(filePath);
    for (const [index, line] of (entry.addedLines || []).entries()) {
      const where = `${filePath}:added+${index + 1}`;
      if (uiNonTest && /#[0-9a-fA-F]{3,8}\b/.test(line)) violations.push({ path: filePath, detail: `raw #hex color at ${where}` });
      if (uiNonTest && line.includes("slate-")) violations.push({ path: filePath, detail: `slate-* class at ${where}` });
      if (isUiTsx(filePath) && line.includes("h-screen")) violations.push({ path: filePath, detail: `h-screen at ${where}` });
      const marker = IP_MARKERS.find((item) => line.includes(item));
      if (marker) violations.push({ path: filePath, detail: `forbidden clean-room IP marker ${marker} at ${where}` });
      for (const legacy of LEGACY_STRINGS) if (line.includes(legacy)) violations.push({ path: filePath, detail: `forbidden legacy string at ${where}` });
    }
  }
  return violations;
}

export function evaluateSelectors(entries) {
  const violations = [];
  for (const entry of entries) {
    if (!entry.baseText) continue;
    for (const selector of SELECTORS) {
      if (entry.baseText.includes(selector) && !(entry.currentText || "").includes(selector)) violations.push({ path: norm(entry.path), detail: `selector removed or renamed: ${selector}` });
    }
  }
  return violations;
}

export function evaluateCommitCounts(counts) {
  return counts.filter((c) => c.count > MAX_FILES_PER_COMMIT).map((c) => ({ path: c.rev, detail: `commit touches ${c.count} files (> ${MAX_FILES_PER_COMMIT})` }));
}

export function evaluateBundleBudget(files, maxMainBytes = DEFAULT_MAIN_BYTES) {
  const mains = files.filter((f) => /^index-.*\.js$/.test(f.name));
  if (mains.length === 0) return [{ path: "ui/dist/assets", detail: "main index-*.js bundle not found" }];
  return mains.filter((f) => f.size > maxMainBytes).map((f) => ({ path: `ui/dist/assets/${f.name}`, detail: `${f.size} bytes > ${maxMainBytes} byte budget` }));
}

function gitText(repoDir, args, allowFail = false) {
  try { return execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  catch (err) { if (allowFail) return null; throw new Error(`git ${args.join(" ")} failed in ${repoDir}: ${err.message}`); }
}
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
const outputLines = (text) => (text ? text.split("\n").map((l) => l.trim()).filter(Boolean) : []);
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
  return (listed ? listed.split("\n") : ["HEAD"]).map((rev) => ({
    rev, count: outputLines((gitText(repoDir, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", rev], true) || "").trim()).length,
  }));
}
function runBundleChecks(repoDir, maxMainBytes) {
  const violations = [];
  try { execFileSync(process.execPath, [resolve(repoDir, "scripts/check-bundle-budget.mjs")], { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  catch (err) { violations.push({ path: "scripts/check-bundle-budget.mjs", detail: `bundle budget checker failed: ${(err.stderr || err.message).trim()}` }); }
  const assetsDir = resolve(repoDir, "ui/dist/assets");
  if (!existsSync(assetsDir)) violations.push({ path: "ui/dist/assets", detail: "assets directory not found" });
  else violations.push(...evaluateBundleBudget(readdirSync(assetsDir).filter((n) => /^index-.*\.js$/.test(n)).map((n) => ({ name: n, size: statSync(resolve(assetsDir, n)).size })), maxMainBytes));
  return violations;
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
  if (!["all", "track-a", "track-b", "track-c", "wave0"].includes(opts.track)) throw new Error(`Invalid --track "${opts.track}".`);
  if (!Number.isInteger(opts.maxMainBytes) || opts.maxMainBytes <= 0) throw new Error("--max-main-bytes must be a positive integer");
  return opts;
}

export function runSelfTest({ log = console.log, error = console.error } = {}) {
  const cases = [
    [10, "forbidden crates path", evaluateScope([{ path: "crates/x.rs" }]).length === 1],
    [10, "track allowlist and clean scope", evaluateScope([{ path: "packages/shared/src/x.ts" }], "track-b").length === 1 && evaluateScope([{ path: "ui/src/pages/PersonalEndpoints.tsx" }], "track-a").length === 0],
    [10, "commit file cap", evaluateCommitCounts([{ rev: "abc", count: 6 }]).length === 1],
    [11, "new/small cap", evaluateLineCaps([{ path: "ui/src/pages/X.tsx", currentLines: 300, baseLines: 10 }]).length === 1],
    [11, "legacy no-growth", evaluateLineCaps([{ path: "server/src/routes/enterprise-bots.ts", currentLines: 421, baseLines: 420 }]).length === 1],
    [11, "special shrink caps", evaluateLineCaps([{ path: "ui/src/pages/EnterpriseBots.tsx", currentLines: 500, baseLines: 500 }, { path: "ui/src/components/ApprovalQueueDrawer.tsx", currentLines: 298, baseLines: 299 }]).length === 2],
    [12, "added-line security hits", evaluateSecurity([{ path: "ui/src/pages/X.tsx", addedLines: ['const c = "#fff";', `const a = "slate-500 h-screen ${IP_MARKERS[0]}";`] }]).length === 4],
    [12, "test fixture hex exemption", evaluateSecurity([{ path: "ui/src/__tests__/x.test.tsx", addedLines: ['expect(x).toContain("#fff")', 'expect(y).toContain("slate-500")'] }]).length === 0],
    [13, "selector removal", evaluateSelectors([{ path: "ui/src/pages/X.tsx", baseText: "data-pairing-code", currentText: "" }]).length === 1],
    [13, "selector preserved", evaluateSelectors([{ path: "ui/src/pages/X.tsx", baseText: "data-pairing-code", currentText: "data-pairing-code" }]).length === 0],
    [14, "bundle over budget", evaluateBundleBudget([{ name: "index-a.js", size: DEFAULT_MAIN_BYTES + 1 }]).length === 1],
    [14, "bundle missing or clean", evaluateBundleBudget([]).length === 1 && evaluateBundleBudget([{ name: "index-a.js", size: 10 }]).length === 0],
  ];
  let failed = 0;
  for (const [code, label, ok] of cases) { if (ok) log(`  ✓ exit ${code}: ${label}`); else { failed += 1; error(`  ✗ exit ${code}: ${label}`); } }
  if (failed) { error(`\nSelf-test FAILED (${failed} case(s)).`); return 1; }
  log("\nSelf-test PASSED: exit 10/11/12/13/14 checks verified.");
  return 0;
}
function report(code, label, violations) {
  console.error(`ERROR: Bot-10R isolation gate FAILED exit ${code} (${label}, ${violations.length} violation(s)):`);
  for (const v of violations) console.error(`  ${v.path} — ${v.detail}`);
  process.exit(code);
}
function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) process.exit(runSelfTest());
  const repo = repoRoot(opts.repo), entries = collectRepoEntries(repo, opts.base);
  const commitCounts = opts.checkCommits ? collectCommitCounts(repo, opts.base) : [];
  for (const [code, label, violations] of [
    [10, "scope/forbidden path", evaluateScope(entries, opts.track, commitCounts)],
    [11, "line-cap/legacy growth", evaluateLineCaps(entries)],
    [12, "security/IP/token hygiene", evaluateSecurity(entries)],
    [13, "critical selector/contract", evaluateSelectors(entries)],
  ]) if (violations.length) report(code, label, violations);
  if (opts.checkBundle) { const bv = runBundleChecks(repo, opts.maxMainBytes); if (bv.length) report(14, "bundle budget", bv); }
  console.log(`  ✓  Bot-10R isolation gate OK (${entries.length} changed file(s), track=${opts.track}, base=${opts.base}).`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
