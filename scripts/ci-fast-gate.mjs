#!/usr/bin/env node
// [HARNESS-R1 2026-12-14] Unified local FAST gate — mirrors .github/workflows/pr.yml policy
// locally: always-on repo gates + conditional chokepoint/dockerfile/UI gates + typecheck, plus
// two built-in static checks (diff-scoped new zero-caller services, script-reference integrity).
// Fail-closed exit codes: 0 PASS, 2 BLOCKED, 10 HARNESS_ERROR, 11 ARG_ERROR, 12 DRY_RUN.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ROOT, SOURCE_EXTS, git, zlist, parseGitStatus, collectChangedFiles, classifyLayer1Buckets,
  discoverWorkspace, walkFiles, resolveSpecifier, extractSpecifiersFromText, astSpecifiers, defaultTsLoader,
} from "./ci-impact-plan.mjs";

const SCRIPT_REF_RE = /scripts\/[A-Za-z0-9._/-]+\.(?:m?js|cjs|sh|ts)/g;
const DOCKER_TRIGGERS = new Set(["Dockerfile", "pnpm-workspace.yaml", "package.json"]);
const argError = (message) => Object.assign(new Error(message), { exitCode: 11 });
const harnessError = (message) => Object.assign(new Error(message), { exitCode: 10 });

const isExemptServiceFile = (file) => {
  const base = path.posix.basename(file);
  return base === "index.ts" || base === "types.ts" || /\.(?:test\.tsx?|d\.ts)$/u.test(base) || /-types\.ts$/u.test(base);
};
const isCandidateService = (file) => /^server\/src\/services\/.+\.ts$/u.test(file) && !isExemptServiceFile(file);
function fileImportsTarget(cwd, sourceRel, targetRel, workspace, ts) {
  let text;
  try { text = readFileSync(path.join(cwd, sourceRel), "utf8"); } catch { return false; }
  // TS AST is authoritative: commented/string pseudo-imports cannot spoof a caller. Regex is a
  // fallback only for environments where the typescript package is unavailable.
  const specifiers = ts ? astSpecifiers(ts, sourceRel, text) : extractSpecifiersFromText(text);
  return specifiers.some((specifier) => resolveSpecifier(cwd, sourceRel, specifier, workspace) === targetRel);
}
/** Diff-scoped lint: newly added (A/untracked) server/src/services/*.ts must have >=1 production caller. */
export async function checkDiffNewZeroCallerServices({ cwd, baseSha }) {
  const added = zlist(git(cwd, ["diff", "--diff-filter=A", "--name-only", "-z", `${baseSha}...HEAD`]));
  const untracked = parseGitStatus(git(cwd, ["status", "--porcelain", "-z"])).filter((row) => row.status === "??").map((row) => row.path);
  const candidates = [...new Set([...added, ...untracked])].filter(isCandidateService).sort();
  if (candidates.length === 0) return { ok: true, checkedCount: 0, orphans: [], specifierMode: "ts-ast" };
  let ts = null;
  try { ts = await defaultTsLoader(); } catch { ts = null; }
  const specifierMode = ts ? "ts-ast" : "regex-fallback";
  const { roots, packages } = discoverWorkspace(cwd);
  const scannerFiles = walkFiles(cwd, roots.filter((root) => root !== "ui/src")).filter(
    (file) => !file.includes("/__tests__/") && !file.includes(".test.") && candidates.indexOf(file) === -1,
  );
  const orphans = candidates.filter((file) => !scannerFiles.some((source) => fileImportsTarget(cwd, source, file, packages, ts)));
  return { ok: orphans.length === 0, checkedCount: candidates.length, orphans, specifierMode };
}
/** Static convention check: every scripts/*.{m?js,cjs,sh,ts} referenced from package.json / pr.yml exists. */
export function checkScriptReferencesIntegrity({ cwd }) {
  const refs = new Set();
  const collect = (text) => { for (const match of text.matchAll(SCRIPT_REF_RE)) refs.add(match[0]); };
  const manifestPath = path.join(cwd, "package.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    for (const command of Object.values(manifest.scripts ?? {})) collect(String(command));
  }
  const workflowPath = path.join(cwd, ".github/workflows/pr.yml");
  if (existsSync(workflowPath)) collect(readFileSync(workflowPath, "utf8"));
  const missing = [...refs].sort().filter((ref) => !existsSync(path.join(cwd, ref)));
  return { ok: missing.length === 0, kind: "static_convention_check", checkedCount: refs.size, missing };
}
export function buildFastGatePlan({ cwd = ROOT, baseRef = "origin/main", typecheckMode = "auto" } = {}) {
  const info = collectChangedFiles(cwd, baseRef);
  const layer1 = classifyLayer1Buckets(info.changedFiles, cwd);
  const docsOnly = layer1.buckets.includes("docs_only");
  const gates = [];
  const spawnGate = (id, command) => gates.push({ id, kind: "spawn", command });
  const builtinGate = (id, description) => gates.push({ id, kind: "builtin", description });
  spawnGate("frozen-migrations", ["node", "scripts/check-frozen-migrations.mjs", "--base", baseRef]);
  spawnGate("public-repo-hygiene", ["node", "scripts/check-public-repo-hygiene.mjs"]);
  spawnGate("repo-rules-selftest", ["node", "scripts/check-repo-rules.mjs", "--self-test"]);
  spawnGate("repo-rules-base", ["node", "scripts/check-repo-rules.mjs", "--base", baseRef]);
  builtinGate("script-ref-integrity", "package.json + .github/workflows/pr.yml scripts/* references exist on disk");
  if (!docsOnly) {
    spawnGate("write-chokepoint-selftest", ["node", "scripts/check-run-status-write-chokepoint.mjs", "--self-test"]);
    spawnGate("write-chokepoint", ["node", "scripts/check-run-status-write-chokepoint.mjs"]);
    builtinGate("diff-new-zero-caller", "new server/src/services/*.ts files have >=1 production caller");
  }
  // Root-exact match: a nested ui/package.json or docs/Dockerfile must not trigger the deps-stage gate.
  if (info.changedFiles.some((file) => DOCKER_TRIGGERS.has(file))) {
    spawnGate("dockerfile-deps-stage", ["bash", "scripts/check-dockerfile-deps-stage.sh"]);
  }
  if (layer1.buckets.includes("ui_surface")) {
    spawnGate("frontend-checklist", ["node", "scripts/check-frontend-checklist.mjs", "--strict"]);
    spawnGate("ui-foundation", ["node", "scripts/check-ui-foundation.mjs"]);
  }
  if (!docsOnly && typecheckMode !== "off") {
    const hasModules = existsSync(path.join(cwd, "node_modules"));
    if (!hasModules && typecheckMode === "required") throw harnessError("--include-typecheck requires node_modules (run pnpm install first)");
    // Skipped is reported honestly as skipped — never as pass.
    gates.push(hasModules ? { id: "typecheck", kind: "spawn", command: ["node", "scripts/ci-typecheck.mjs"] } : { id: "typecheck", kind: "skipped", reason: "node_modules_missing" });
  }
  return {
    baseRef, baseSha: info.baseSha, headSha: info.headSha, workingTreeClean: info.workingTreeClean,
    changedFiles: info.changedFiles, docsOnly, buckets: layer1.buckets, typecheckMode, gates,
  };
}
export async function runFastGate(plan, { cwd, json = false } = {}) {
  const results = [];
  for (const gate of plan.gates) {
    if (gate.kind === "skipped") { results.push({ id: gate.id, status: "skipped", reason: gate.reason }); continue; }
    if (gate.kind === "builtin") {
      const outcome = gate.id === "script-ref-integrity" ? checkScriptReferencesIntegrity({ cwd }) : await checkDiffNewZeroCallerServices({ cwd, baseSha: plan.baseSha });
      results.push({ id: gate.id, status: outcome.ok ? "pass" : "fail", ...outcome });
      if (!outcome.ok) return { ok: false, failed: [gate.id], results };
      continue;
    }
    const run = spawnSync(gate.command[0], gate.command.slice(1), { cwd, encoding: "utf8", stdio: ["ignore", json ? "pipe" : "inherit", "inherit"], maxBuffer: 64 * 1024 * 1024 });
    if (run.error) throw harnessError(`spawn failed: ${gate.command.join(" ")}`);
    results.push({ id: gate.id, status: run.status === 0 ? "pass" : "fail", exitCode: run.status });
    if (run.status !== 0) {
      if (json && run.stdout) process.stderr.write(run.stdout);
      return { ok: false, failed: [gate.id], results };
    }
  }
  return { ok: true, failed: [], results };
}
async function selfTest() {
  const dir = mkdtempSync(path.join(tmpdir(), "ci-fast-gate-selftest-"));
  const must = (condition, message) => { if (!condition) throw harnessError(`self-test failed: ${message}`); };
  const write = (rel, content) => { mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); writeFileSync(path.join(dir, rel), content); };
  try {
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "selftest@example.com"]);
    git(dir, ["config", "user.name", "Selftest"]);
    write("scripts/real.mjs", "process.exit(0);\n");
    write("package.json", `${JSON.stringify({ name: "selftest", scripts: { ok: "node scripts/real.mjs" } }, null, 2)}\n`);
    git(dir, ["add", "-A"]); git(dir, ["commit", "-m", "base"]);
    write("server/src/services/orphan-x.ts", "export const orphanX = 1;\n");
    write("server/src/services/used.ts", "export const used = 1;\n");
    write("server/src/services/types.ts", "export type T = 1;\n");
    write("server/src/__tests__/orphan-x.test.ts", 'import { orphanX } from "../services/orphan-x.js";\n');
    write("server/src/routes/user.ts", 'import { used } from "../services/used.js";\n');
    git(dir, ["add", "-A"]); git(dir, ["commit", "-m", "add services"]);
    const baseSha = git(dir, ["rev-parse", "HEAD^"]).trim();
    const blocked = await checkDiffNewZeroCallerServices({ cwd: dir, baseSha });
    must(!blocked.ok && blocked.orphans.length === 1 && blocked.orphans[0] === "server/src/services/orphan-x.ts", `zero-caller blocked case: ${JSON.stringify(blocked)}`);
    write("server/src/routes/orphan-x-route.ts", 'import { orphanX } from "../services/orphan-x.js";\n');
    const unblocked = await checkDiffNewZeroCallerServices({ cwd: dir, baseSha });
    must(unblocked.ok, `zero-caller pass case: ${JSON.stringify(unblocked)}`);
    const refsOk = checkScriptReferencesIntegrity({ cwd: dir });
    must(refsOk.ok && refsOk.checkedCount === 1, `script-ref pass case: ${JSON.stringify(refsOk)}`);
    write("package.json", `${JSON.stringify({ name: "selftest", scripts: { ok: "node scripts/real.mjs", bad: "node scripts/ghost.mjs" } }, null, 2)}\n`);
    const refsBad = checkScriptReferencesIntegrity({ cwd: dir });
    must(!refsBad.ok && refsBad.missing.length === 1 && refsBad.missing[0] === "scripts/ghost.mjs", `script-ref blocked case: ${JSON.stringify(refsBad)}`);
    console.log("ci-fast-gate self-test: OK (2 checks, positive + negative cases)");
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function parseArgs(argv) {
  const opts = { base: "origin/main", cwd: ROOT, json: false, dryRun: false, noTypecheck: false, includeTypecheck: false, selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--no-typecheck") opts.noTypecheck = true;
    else if (arg === "--include-typecheck") opts.includeTypecheck = true;
    else if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--base" || arg === "--cwd") {
      if (i + 1 >= argv.length) throw argError(`${arg} requires a value`);
      if (arg === "--base") opts.base = argv[++i];
      else opts.cwd = path.resolve(argv[++i]);
    } else throw argError(`unknown flag: ${arg}`);
  }
  if (opts.noTypecheck && opts.includeTypecheck) throw argError("--no-typecheck and --include-typecheck are mutually exclusive");
  return opts;
}
async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.selfTest) return await selfTest();
    const typecheckMode = opts.noTypecheck ? "off" : opts.includeTypecheck ? "required" : "auto";
    const plan = buildFastGatePlan({ cwd: opts.cwd, baseRef: opts.base, typecheckMode });
    if (opts.dryRun) {
      process.stdout.write(`${JSON.stringify({ schemaVersion: 1, mode: "dry-run", plan }, null, 2)}\n`);
      return 12;
    }
    const run = await runFastGate(plan, { cwd: opts.cwd, json: opts.json });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ schemaVersion: 1, baseRef: opts.base, ok: run.ok, failed: run.failed, results: run.results }, null, 2)}\n`);
    } else {
      console.log(`ci-fast-gate: ${run.ok ? "PASS" : `BLOCKED (failed: ${run.failed.join(", ")})`} — ${run.results.length} gate(s) executed`);
      for (const result of run.results) if (result.status === "skipped") console.log(`  skipped: ${result.id} (${result.reason})`);
    }
    return run.ok ? 0 : 2;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return error?.exitCode ?? 10;
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main().then((code) => { process.exitCode = code; });
