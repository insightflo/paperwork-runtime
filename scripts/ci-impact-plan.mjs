#!/usr/bin/env node
// [HARNESS-R1 2026-12-14] 2-layer impact CheckPlan generator (schemaVersion 1).
// Layer 1: path-bucket classification (db_schema, db_migration, server_routes, workflow_control,
//   ui_surface, rust_engine, harness_rules, docs_only, unmapped_code). Layer 2: non-executing
//   TS AST reverse-consumer BFS; typescript is lazy-loaded, absence → layer2Status "unavailable".
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE_EXTS = [".ts", ".tsx", ".mts"];
export const TEST_EXTS = [".test.ts", ".test.tsx"];
const PGLITE_SUITES = ["server/src/__tests__/terminal-cleanup-resources.test.ts", "server/src/__tests__/mission-resume-runtime-context.test.ts"];
// server/vitest.config.ts serialOnlySuites — matched by exact repo-relative path.
const SERIAL_SUITES = new Set([
  "server/src/__tests__/heartbeat-c5-public-activation.test.ts", "server/src/__tests__/qa-remediation-admission-root.test.ts",
  "server/src/__tests__/mission-owner-authority-flow.integration.test.ts", "server/src/__tests__/mission-owner-delegate-fix.integration.test.ts",
  "server/src/__tests__/plugin-runtime-drain.test.ts",
]);
const DOC_RE = /\.(md|mdx|txt)$|^docs?\/.*\.(md|mdx|txt|png|svg|jpg|jpeg|webp)$/i;
// Exact ci-scope.sh:81 rust_pat literal (grep -E, line-anchored ^): every branch is ^ + branch, so $-anchored names match only at repo root and crates/ only at top level; the unanchored rust-toolchain branch matches rust-toolchain* suffix files.
const RUST_RE = /^(crates\/|Cargo\.toml$|Cargo\.lock$|\.cargo\/|rust-toolchain|clippy\.toml$|\.clippy\.toml$|rustfmt\.toml$|\.rustfmt\.toml$|build\.rs$|scripts\/build-rust-workspace\.sh$|\.github\/workflows\/pr\.yml$|scripts\/ci-scope\.sh$)/;
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);

export function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}
export const zlist = (text) => text.split("\0").filter(Boolean);
export function parseGitStatus(raw) {
  const rows = []; const parts = zlist(raw);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].length < 4) continue;
    const status = parts[i].slice(0, 2);
    rows.push({ status, path: parts[i].slice(3) });
    if ((status.includes("R") || status.includes("C")) && i + 1 < parts.length) rows.push({ status, path: parts[++i] });
  }
  return rows;
}
export function collectChangedFiles(cwd, baseRef) {
  git(cwd, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  let baseSha;
  try { baseSha = git(cwd, ["merge-base", baseRef, "HEAD"]).trim(); } catch { baseSha = git(cwd, ["rev-parse", baseRef]).trim(); }
  const headSha = git(cwd, ["rev-parse", "HEAD"]).trim();
  const committed = zlist(git(cwd, ["diff", "--name-only", "-z", `${baseSha}...HEAD`]));
  const status = parseGitStatus(git(cwd, ["status", "--porcelain", "-z"]));
  return { baseSha, headSha, changedFiles: [...new Set([...committed, ...status.map((row) => row.path)])].sort(), workingTreeClean: status.length === 0 };
}
function sortedEntries(cwd, rel) {
  const abs = path.join(cwd, rel);
  if (!existsSync(abs)) return [];
  return readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}
/** Discovers source scan roots (server/ui/cli + packages/<pkg>/src) and @paperwork/* export maps. */
export function discoverWorkspace(cwd) {
  const roots = ["server/src", "ui/src", "cli/src"];
  const packages = new Map();
  const visit = (rel, depth) => {
    for (const entry of sortedEntries(cwd, rel)) {
      if (SKIP_DIRS.has(entry.name) || !entry.isDirectory()) continue;
      const child = `${rel}/${entry.name}`;
      try {
        const manifest = JSON.parse(readFileSync(path.join(cwd, child, "package.json"), "utf8"));
        if (manifest.name?.startsWith("@paperwork/")) packages.set(manifest.name, { dir: child, exports: manifest.exports });
      } catch {}
      if (child.endsWith("/src")) roots.push(child);
      if (depth < 2) visit(child, depth + 1);
    }
  };
  visit("packages", 0);
  return { roots, packages };
}
export function walkFiles(cwd, roots, extensions = SOURCE_EXTS) {
  const out = [];
  const visit = (rel) => {
    for (const entry of sortedEntries(cwd, rel)) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) visit(child);
      else if (extensions.some((ext) => entry.name.endsWith(ext))) out.push(child);
    }
  };
  for (const root of roots) visit(root);
  return out.sort();
}
function candidatePaths(rel) {
  const clean = rel.replace(/\.(?:js|mjs|cjs)$/u, "");
  if (/\.(?:ts|tsx|mts)$/u.test(clean)) return [clean];
  return [...SOURCE_EXTS.map((ext) => `${clean}${ext}`), `${clean}/index.ts`, `${clean}/index.tsx`];
}
function pickExport(value) {
  if (typeof value === "string") return value;
  return value && typeof value === "object" ? pickExport(value.default ?? value.import ?? value.types) : null;
}
/** Resolve an import/export/dynamic-import specifier to a repo-relative TS path (or null). */
export function resolveSpecifier(cwd, sourceRel, specifier, workspace) {
  let target = null;
  if (specifier.startsWith("./") || specifier.startsWith("../")) target = path.posix.normalize(path.posix.join(path.posix.dirname(sourceRel), specifier));
  else if (specifier.startsWith("@/") && sourceRel.startsWith("ui/src/")) target = path.posix.normalize(`ui/src/${specifier.slice(2)}`);
  else if (specifier.startsWith("@paperwork/")) {
    const parts = specifier.split("/");
    const pkg = (workspace ?? discoverWorkspace(cwd).packages).get(parts.slice(0, 2).join("/"));
    if (!pkg?.exports) return null;
    const sub = parts.slice(2).join("/").replace(/\.(?:js|mjs|cjs)$/u, "");
    let resolved = pickExport(pkg.exports[sub ? `./${sub}` : "."]);
    if (!resolved && pkg.exports["./*"]) resolved = pickExport(pkg.exports["./*"])?.replaceAll("*", sub);
    if (!resolved) return null;
    target = path.posix.normalize(path.posix.join(pkg.dir, resolved.replace(/^\.\//u, "")));
  } else return null;
  if (target === ".." || target.startsWith("../") || path.posix.isAbsolute(target)) return null;
  const candidates = candidatePaths(target);
  return candidates.find((candidate) => existsSync(path.join(cwd, candidate))) ?? candidates[0] ?? null;
}
/** Regex specifier extraction (import/export from + dynamic import) — no TS dependency. */
export function extractSpecifiersFromText(text) {
  const re = /(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/gu;
  return [...text.matchAll(re)].map((match) => match[1] ?? match[2]);
}
export function astSpecifiers(ts, filePath, content) {
  const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, false);
  const out = [];
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) out.push(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) out.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}
export async function defaultTsLoader() {
  try { const mod = await import("typescript"); return mod.default ?? mod; } catch { return null; }
}
export async function resolveAstReverseConsumers({ cwd, changedFiles, tsLoader = defaultTsLoader, maxDepth = 2 }) {
  let ts = null;
  try { ts = await tsLoader(); } catch { ts = null; }
  if (!ts) return { status: "unavailable", consumers: [], testFiles: [] };
  const { roots, packages } = discoverWorkspace(cwd);
  const reverse = new Map();
  for (const file of walkFiles(cwd, roots)) {
    let content;
    try { content = readFileSync(path.join(cwd, file), "utf8"); } catch { continue; }
    for (const specifier of astSpecifiers(ts, file, content)) {
      const target = resolveSpecifier(cwd, file, specifier, packages);
      if (target) reverse.set(target, [...(reverse.get(target) ?? []), file]);
    }
  }
  const isBarrel = (file) => file === "index.ts" || file.endsWith("/index.ts");
  const seeds = changedFiles.filter((file) => !file.startsWith(".herdr/") && SOURCE_EXTS.some((ext) => file.endsWith(ext)));
  const depth = new Map(seeds.map((file) => [file, 0]));
  const queue = [...seeds]; const found = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    const currentDepth = depth.get(current) ?? 0;
    for (const importer of reverse.get(current) ?? []) {
      const nextDepth = isBarrel(current) ? currentDepth : currentDepth + 1;
      if (nextDepth > maxDepth || (depth.get(importer) ?? Infinity) <= nextDepth) continue;
      depth.set(importer, nextDepth);
      queue.push(importer);
      found.add(importer);
    }
  }
  const all = [...found].sort();
  const isTest = (file) => TEST_EXTS.some((ext) => file.endsWith(ext));
  return { status: "ok", consumers: all.filter((file) => !isTest(file)).slice(0, 100), testFiles: all.filter(isTest) };
}
const isDocFile = (file) => DOC_RE.test(file);
export function classifyLayer1Buckets(changedFiles, cwd = process.cwd()) {
  const files = [...changedFiles].sort();
  if (files.length > 0 && files.every(isDocFile)) {
    return { buckets: ["docs_only"], fastGates: [], impactTests: [], contractChecks: [], postBuildChecks: [] };
  }
  const buckets = new Set(); const fastGates = []; const impactTests = []; const contractChecks = []; const postBuildChecks = [];
  const seen = new Set();
  const push = (target, key, item) => { if (!seen.has(key)) { seen.add(key); target.push(item); } };
  const gate = (name, command, reason) => push(fastGates, `g:${name}`, { name, command, reason });
  const test = (file, reason) => push(impactTests, `t:${file}`, SERIAL_SUITES.has(file) ? { path: file, reason, serial: true } : { path: file, reason });
  const contract = (name, command, reason) => push(contractChecks, `c:${name}`, { name, command, reason });
  const post = (name, command, reason) => push(postBuildChecks, `p:${name}`, { name, command, reason });
  const dbGates = (r, withTypecheck) => {
    gate("check-frozen-migrations", ["node", "scripts/check-frozen-migrations.mjs"], r);
    if (withTypecheck) gate("@paperwork/db:typecheck", ["pnpm", "--filter", "@paperwork/db", "typecheck"], r);
    gate("@paperwork/db:build", ["pnpm", "--filter", "@paperwork/db", "build"], r);
  };
  const serverGates = (r) => {
    gate("check-run-status-write-chokepoint", ["node", "scripts/check-run-status-write-chokepoint.mjs"], r);
    gate("@paperwork/server:typecheck", ["pnpm", "--filter", "@paperwork/server", "typecheck"], r);
    gate("@paperwork/server:build", ["pnpm", "--filter", "@paperwork/server", "build"], r);
  };
  const allTests = walkFiles(cwd, ["server/src/__tests__"], TEST_EXTS);
  const schemaTests = allTests.filter((file) => /schema/i.test(file));
  for (const file of files) {
    const base = path.posix.basename(file);
    const stem = base.replace(/\.[^.]+$/u, ""); let mapped = false;
    if (/^packages\/db\/src\/schema\//u.test(file)) {
      mapped = true; buckets.add("db_schema"); dbGates("db_schema", true); for (const t of [...PGLITE_SUITES, ...schemaTests]) test(t, "db_schema");
    }
    if (/^packages\/db\/src\/migrations\//u.test(file)) {
      mapped = true; buckets.add("db_migration"); dbGates("db_migration", false); for (const t of schemaTests) test(t, "db_migration");
    }
    if (/^server\/src\/routes\//u.test(file)) {
      mapped = true; buckets.add("server_routes"); serverGates("server_routes");
      for (const t of allTests.filter((c) => path.posix.basename(c).includes(stem))) test(t, "server_routes");
    }
    if (/^server\/src\/services\/(workflow|missions)\//u.test(file)) {
      mapped = true; buckets.add("workflow_control"); serverGates("workflow_control");
      if (/(?:-rust-client|engine|retry-policy|verdict)/u.test(base)) contract("test:contract", ["pnpm", "test:contract"], "workflow_control");
    }
    if (/^ui\/(?:src\/|index\.html$|public\/)/u.test(file)) {
      mapped = true; buckets.add("ui_surface");
      gate("check-frontend-checklist", ["node", "scripts/check-frontend-checklist.mjs", "--strict"], "ui_surface");
      gate("check-ui-foundation", ["node", "scripts/check-ui-foundation.mjs"], "ui_surface");
      post("check-bundle-budget", ["node", "scripts/check-bundle-budget.mjs"], "ui_surface");
      post("ui-gate", ["node", "scripts/ui-gate.mjs"], "ui_surface");
    }
    if (RUST_RE.test(file)) {
      mapped = true; buckets.add("rust_engine");
      contract("cargo-clippy", ["cargo", "clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"], "rust_engine"); contract("cargo-test", ["cargo", "test", "--workspace", "--locked"], "rust_engine");
      contract("typecheck:contract", ["pnpm", "typecheck:contract"], "rust_engine"); contract("test:contract", ["pnpm", "test:contract"], "rust_engine");
    }
    if (/^scripts\/(?:check-|ci-|repo-rules-)/u.test(file)) {
      mapped = true; buckets.add("harness_rules"); gate("check-repo-rules:self-test", ["node", "scripts/check-repo-rules.mjs", "--self-test"], "harness_rules");
      for (const t of allTests.filter((c) => path.posix.basename(c) === `${stem}.test.ts`)) test(t, "harness_rules");
    }
    if (!mapped && !isDocFile(file)) buckets.add("unmapped_code");
  }
  return { buckets: [...buckets].sort(), fastGates, impactTests: impactTests.sort((a, b) => a.path.localeCompare(b.path)), contractChecks, postBuildChecks };
}
export async function buildCheckPlan({ cwd = ROOT, baseRef = "origin/main", tsLoader, maxDepth = 2 } = {}) {
  const info = collectChangedFiles(cwd, baseRef);
  const layer1 = classifyLayer1Buckets(info.changedFiles, cwd);
  const ast = await resolveAstReverseConsumers({ cwd, changedFiles: info.changedFiles, tsLoader, maxDepth });
  const testMap = new Map(layer1.impactTests.map((item) => [item.path, item]));
  for (const file of ast.testFiles) {
    if (!testMap.has(file)) testMap.set(file, SERIAL_SUITES.has(file) ? { path: file, reason: "ast:reverse-consumer", serial: true } : { path: file, reason: "ast:reverse-consumer" });
  }
  const impactTests = [...testMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  return {
    schemaVersion: 1, baseRef, baseSha: info.baseSha, headSha: info.headSha, workingTreeClean: info.workingTreeClean,
    changedFiles: info.changedFiles, impactBuckets: layer1.buckets, layer2Status: ast.status, astReverseConsumers: ast.consumers,
    fastGates: layer1.fastGates, impactTests, contractChecks: layer1.contractChecks, postBuildChecks: layer1.postBuildChecks,
    requiresExplicitTestList: !layer1.buckets.includes("docs_only") && info.changedFiles.length > 0 && impactTests.length === 0 && layer1.contractChecks.length === 0,
  };
}
function parseArgs(argv) {
  const opts = { base: "origin/main", cwd: ROOT, json: false, out: null };
  const keyFor = { "--base": "base", "--cwd": "cwd", "--out": "out" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (keyFor[arg]) {
      if (i + 1 >= argv.length) throw Object.assign(new Error(`${arg} requires a value`), { exitCode: 11 });
      opts[keyFor[arg]] = arg === "--base" ? argv[++i] : path.resolve(argv[++i]);
    } else throw Object.assign(new Error(`unknown flag: ${arg}`), { exitCode: 11 });
  }
  return opts;
}
async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const plan = await buildCheckPlan({ cwd: opts.cwd, baseRef: opts.base });
    const text = `${JSON.stringify(plan, null, 2)}\n`;
    if (opts.out) { mkdirSync(path.dirname(opts.out), { recursive: true }); writeFileSync(opts.out, text); }
    if (opts.json || !opts.out) process.stdout.write(text);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return error?.exitCode ?? 10;
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main().then((code) => { process.exitCode = code; });
