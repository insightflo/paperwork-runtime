#!/usr/bin/env node
// [HARNESS-R2 2026-12-14] revocable evidence-bundle runner: CheckPlan execution, leak scan,
// pre/post diff fingerprints, same-signature escalation, offline verify. Fail-closed exits 0/1/2/3/10/11.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, buildCheckPlan } from "./ci-impact-plan.mjs";
import {
  classifyFailure, computeDiffSnapshot, computeFailureSignature, redactSecretText,
  scanAddedLineLeaks, scanUnifiedDiffText, sha256Hex,
} from "./ci-evidence-scan.mjs";

export const EXIT_PASS = 0; export const EXIT_PENDING = 1; export const EXIT_BLOCKED = 2;
export const EXIT_ESCALATE = 3; export const EXIT_HARNESS_ERROR = 10; export const EXIT_ARG_ERROR = 11;
const KIND = "paperwork-evidence-bundle";
const argError = (message) => Object.assign(new Error(message), { exitCode: EXIT_ARG_ERROR });
const harnessError = (message) => Object.assign(new Error(message), { exitCode: EXIT_HARNESS_ERROR });
const posix = (rel) => rel.split(path.sep).join("/");

function insideCwd(cwd, file) {
  const abs = path.resolve(cwd, file); const rel = path.relative(path.resolve(cwd), abs);
  const inside = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  return { abs, excludedRel: inside ? posix(rel) : null };
}

function parseArgs(argv) {
  const opts = { base: "origin/main", cwd: ROOT, plan: null, out: "tmp/ci-evidence-bundle.json", previousBundle: null, extraTests: [], timeoutMs: 300000, verify: null, json: false, selfTest: false };
  const values = { "--base": "base", "--cwd": "cwd", "--plan": "plan", "--out": "out", "--previous-bundle": "previousBundle", "--timeout-ms": "timeoutMs", "--verify": "verify" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--extra-test") {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw argError("--extra-test requires a value");
      opts.extraTests.push(argv[++i]);
    } else if (values[arg]) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw argError(`${arg} requires a value`);
      opts[values[arg]] = argv[++i];
    } else throw argError(`unknown flag: ${arg}`);
  }
  if (!/^\d+$/u.test(String(opts.timeoutMs)) || Number(opts.timeoutMs) <= 0) throw argError("--timeout-ms must be a positive integer");
  opts.timeoutMs = Number(opts.timeoutMs);
  opts.cwd = path.resolve(opts.cwd);
  if (opts.verify && (opts.plan || opts.extraTests.length > 0)) throw argError("--verify conflicts with --plan and --extra-test");
  return opts;
}

function readJsonFile(file, label) {
  let text;
  try { text = readFileSync(file, "utf8"); } catch (error) { throw harnessError(`${label} unreadable: ${error.message}`); }
  try { return JSON.parse(text); } catch (error) { throw harnessError(`${label} invalid JSON: ${error.message}`); }
}

function readPreviousBundle(file) {
  const previous = readJsonFile(file, "--previous-bundle");
  if (!previous || previous.schemaVersion !== 1) throw harnessError("--previous-bundle schemaVersion must be 1");
  return previous;
}

function validatePlan(plan) {
  if (!plan || plan.schemaVersion !== 1) throw harnessError("CheckPlan schemaVersion must be 1");
  if (typeof plan.baseSha !== "string" || !/^[0-9a-f]{40}$/u.test(plan.baseSha)) throw harnessError("CheckPlan baseSha must be a 40-hex SHA");
  for (const key of ["fastGates", "impactTests", "contractChecks", "postBuildChecks"]) if (!Array.isArray(plan[key])) throw harnessError(`CheckPlan ${key} must be an array`);
  for (const item of [...plan.fastGates, ...plan.contractChecks, ...plan.postBuildChecks]) {
    if (typeof item?.name !== "string" || item.name.trim() === "" || !Array.isArray(item.command) || item.command.length === 0 || !item.command.every((part) => typeof part === "string")) throw harnessError("CheckPlan gate/check entries require non-empty name and command");
  }
  for (const item of plan.impactTests) if (typeof item?.path !== "string" || item.path.trim() === "") throw harnessError("CheckPlan impactTests require non-empty path");
  return plan;
}

function normalizeExtraTests(cwd, extraTests) {
  return extraTests.map((input) => {
    if (path.isAbsolute(input)) throw argError(`--extra-test must be repo-relative: ${input}`);
    const abs = path.resolve(cwd, input); const rel = path.relative(path.resolve(cwd), abs);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) throw argError(`--extra-test escapes repository: ${input}`);
    let isFile = false;
    try { isFile = statSync(abs).isFile(); } catch { isFile = false; }
    if (!isFile) throw argError(`--extra-test does not exist: ${input}`);
    return { path: posix(rel), reason: "explicit --extra-test" };
  });
}

function testCommand(test) {
  if (test.path.startsWith("server/")) return ["pnpm", "--filter", "@paperwork/server", "exec", "vitest", "run", test.path.slice("server/".length)];
  if (test.path.startsWith("ui/")) return ["pnpm", "--filter", "@paperwork/ui", "exec", "vitest", "run", test.path.slice("ui/".length)];
  return ["pnpm", "exec", "vitest", "run", test.path];
}

function collectChecks(plan, extraTests) {
  const simple = (stage, items) => items.map((item) => ({ stage, id: item.name, command: item.command, serial: false }));
  const tests = (stage, items) => items.map((item) => ({ stage, id: item.path, command: testCommand(item), serial: item.serial === true }));
  return [...simple("fastGate", plan.fastGates), ...tests("impactTest", plan.impactTests), ...tests("extraTest", extraTests), ...simple("contractCheck", plan.contractChecks), ...simple("postBuildCheck", plan.postBuildChecks)];
}

function runCheck(check, cwd, timeoutMs) {
  const env = check.serial ? { ...process.env, PAPERCLIP_TEST_DISABLE_SHARED_PG: "1" } : process.env;
  const started = Date.now();
  const run = spawnSync(check.command[0], check.command.slice(1), { cwd, env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  if (run.error && run.error.code !== "ETIMEDOUT") throw harnessError(`spawn failed for ${check.id}: ${run.error.message}`);
  const timedOut = run.error?.code === "ETIMEDOUT";
  const exitCode = typeof run.status === "number" ? run.status : null;
  const outputTail = redactSecretText(`${run.stdout ?? ""}\n${run.stderr ?? ""}`).slice(-2000);
  const ok = !timedOut && !run.signal && exitCode === 0;
  return { stage: check.stage, id: check.id, command: check.command.map((part) => redactSecretText(part)), exitCode, signal: run.signal ?? null, timedOut,
    durationMs: Date.now() - started, status: ok ? "pass" : "fail", failureClass: ok ? null : classifyFailure({ stage: check.stage, checkId: check.id, timedOut }), outputTail };
}

const revocationSignature = (reason) => computeFailureSignature({ failureClass: "stale_verdict", checkId: "revocation", target: reason });
const leakSignature = (finding) => computeFailureSignature({ failureClass: "lint_rule", checkId: "leak-scan", target: `${finding.ruleId}:${finding.file}` });
function atomicWriteJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`); renameSync(tmp, file);
}

function finishFailure({ verdict, exitCode, failureClass, failureSignature, previous }) {
  if (!failureSignature) return { verdict, exitCode, sameSignatureStreak: 0 };
  if (failureClass === "env_flake") return { verdict, exitCode, sameSignatureStreak: 0 };
  let streak = 1;
  if (previous?.failureSignature === failureSignature) streak = (Number.isInteger(previous.sameSignatureStreak) && previous.sameSignatureStreak >= 1 ? previous.sameSignatureStreak : 1) + 1;
  if (streak >= 2) return { verdict: "escalate", exitCode: EXIT_ESCALATE, sameSignatureStreak: streak };
  return { verdict, exitCode, sameSignatureStreak: streak };
}

async function runEvidenceBundle(opts) {
  const outInfo = insideCwd(opts.cwd, opts.out);
  const previous = opts.previousBundle ? readPreviousBundle(path.resolve(opts.cwd, opts.previousBundle)) : null;
  const plan = validatePlan(opts.plan ? readJsonFile(path.resolve(opts.cwd, opts.plan), "--plan") : await buildCheckPlan({ cwd: opts.cwd, baseRef: opts.base }));
  const extraTests = normalizeExtraTests(opts.cwd, opts.extraTests);
  const pre = computeDiffSnapshot({ cwd: opts.cwd, baseSha: plan.baseSha, excludedRel: outInfo.excludedRel });
  let verdict = "pass"; let exitCode = EXIT_PASS; let revokedReason = null; let failureClass = null; let failureSignature = null;
  let leakScan = { scannedFiles: 0, findingsCount: 0, findings: [] }; const checks = []; let post = null;
  const revoke = (reason) => {
    verdict = "revoked"; exitCode = EXIT_BLOCKED; revokedReason = reason; failureClass = "stale_verdict"; failureSignature = revocationSignature(reason);
  };
  if (opts.plan && plan.headSha !== pre.headSha) revoke("plan_head_sha_mismatch");
  else if (!pre.workingTreeClean) revoke("dirty_working_tree_before_run");
  else {
    leakScan = scanAddedLineLeaks({ cwd: opts.cwd, baseSha: plan.baseSha, excludedRel: outInfo.excludedRel });
    if (leakScan.findingsCount > 0) {
      verdict = "blocked"; exitCode = EXIT_BLOCKED; failureClass = "lint_rule"; failureSignature = leakSignature(leakScan.findings[0]);
    } else {
      for (const check of collectChecks(plan, extraTests)) {
        const result = runCheck(check, opts.cwd, opts.timeoutMs);
        checks.push(result);
        if (result.status === "fail") {
          verdict = "blocked"; exitCode = EXIT_BLOCKED; failureClass = result.failureClass;
          failureSignature = computeFailureSignature({ failureClass, checkId: check.id, target: check.id });
          break;
        }
      }
      post = computeDiffSnapshot({ cwd: opts.cwd, baseSha: plan.baseSha, excludedRel: outInfo.excludedRel });
      if (post.headSha !== pre.headSha || post.diffFingerprint !== pre.diffFingerprint || !post.workingTreeClean) revoke("working_tree_or_head_drifted_during_run");
    }
  }
  if (verdict === "pass" && plan.requiresExplicitTestList === true && extraTests.length === 0) { verdict = "pending"; exitCode = EXIT_PENDING; }
  const streaked = finishFailure({ verdict, exitCode, failureClass, failureSignature, previous });
  verdict = streaked.verdict; exitCode = streaked.exitCode; const state = post ?? pre;
  const bundle = {
    schemaVersion: 1, kind: KIND, generatedAt: new Date().toISOString(), baseRef: plan.baseRef ?? opts.base, baseSha: plan.baseSha,
    headSha: state.headSha, diffFingerprint: state.diffFingerprint, workingTreeClean: state.workingTreeClean,
    verdict, exitCode, revokedReason, failureClass, failureSignature, sameSignatureStreak: streaked.sameSignatureStreak,
    planSummary: { changedFiles: plan.changedFiles ?? [], impactBuckets: plan.impactBuckets ?? [], layer2Status: plan.layer2Status ?? "unknown",
      requiresExplicitTestList: plan.requiresExplicitTestList === true, extraTests: extraTests.map((item) => item.path) },
    leakScan, checks,
  };
  atomicWriteJson(outInfo.abs, bundle);
  if (opts.json) process.stdout.write(`${JSON.stringify(bundle, null, 2)}\n`);
  else console.log(redactSecretText(`evidence-bundle: ${verdict} exit=${exitCode} out=${posix(path.relative(opts.cwd, outInfo.abs)) || outInfo.abs}`));
  return exitCode;
}

function verifyEvidenceBundle(opts) {
  const target = insideCwd(opts.cwd, opts.verify);
  let raw; let bundle;
  try { raw = readFileSync(target.abs); } catch (error) { throw harnessError(`--verify unreadable: ${error.message}`); }
  try { bundle = JSON.parse(raw.toString("utf8")); } catch (error) { throw harnessError(`--verify invalid JSON: ${error.message}`); }
  if (!bundle || bundle.schemaVersion !== 1 || bundle.kind !== KIND) throw harnessError("--verify bundle schemaVersion/kind mismatch");
  if (typeof bundle.baseSha !== "string" || !/^[0-9a-f]{40}$/u.test(bundle.baseSha)) throw harnessError("--verify bundle baseSha invalid");
  const bundleSha256 = sha256Hex(raw);
  let result; let exitCode = EXIT_BLOCKED;
  if (bundle.verdict !== "pass" || bundle.workingTreeClean !== true) result = { valid: false, reason: "bundle_not_pass", bundleSha256 };
  else {
    const live = computeDiffSnapshot({ cwd: opts.cwd, baseSha: bundle.baseSha, excludedRel: target.excludedRel });
    if (live.headSha !== bundle.headSha || live.diffFingerprint !== bundle.diffFingerprint || !live.workingTreeClean) {
      result = { valid: false, reason: "stale_verdict", bundleSha256, liveHeadSha: live.headSha, liveDiffFingerprint: live.diffFingerprint };
    } else {
      result = { valid: true, bundleSha256, headSha: live.headSha, diffFingerprint: live.diffFingerprint };
      exitCode = EXIT_PASS;
    }
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return exitCode;
}

function selfTest() {
  const aws = "AK" + "IA" + "0123456789ABCDEF";
  const diff = ["diff --git a/x.txt b/x.txt", "--- a/x.txt", "+++ b/x.txt", "@@ -0,0 +1,2 @@", `+${aws}`, `+++ ${aws}`].join("\n");
  const findings = scanUnifiedDiffText(diff);
  if (findings.length !== 2 || !findings.every((finding) => finding.ruleId === "aws-access-key")) throw new Error("scanUnifiedDiffText inHunk plus-prefix regression");
  if (!redactSecretText(`token ${aws}`).includes("[REDACTED:aws-access-key]")) throw new Error("redactSecretText failed");
  if (classifyFailure({ stage: "impactTest", checkId: "x" }) !== "test_fail") throw new Error("classifyFailure test_fail");
  if (classifyFailure({ stage: "fastGate", checkId: "x", timedOut: true }) !== "env_flake") throw new Error("classifyFailure env_flake");
  const a = computeFailureSignature({ failureClass: "lint_rule", checkId: " A\\B ", target: " C\\D " });
  const b = computeFailureSignature({ failureClass: "lint_rule", checkId: "a/b", target: "c/d" });
  if (a !== b) throw new Error("failure signature normalization failed");
  console.log("ci-evidence-bundle self-test: OK");
  return EXIT_PASS;
}

async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.selfTest) return selfTest();
    if (opts.verify) return verifyEvidenceBundle(opts);
    return await runEvidenceBundle(opts);
  } catch (error) {
    console.error(redactSecretText(error instanceof Error ? error.message : String(error)));
    return error?.exitCode ?? EXIT_HARNESS_ERROR;
  }
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => { console.error(`interrupted: ${signal}`); process.exit(EXIT_HARNESS_ERROR); });
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main().then((code) => { process.exitCode = code; });
