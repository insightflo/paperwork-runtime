/**
 * [HARNESS-R2 2026-12-14] ci-evidence-bundle/scanner integration contract tests.
 * Real temporary git repositories + real CLI processes without module mocks: exit codes, revocable
 * drift invalidation, added-line leak scanning, redaction, streak escalation, verify, self-test.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { redactSecretText, scanUnifiedDiffText } from "../../../scripts/ci-evidence-scan.mjs";

const repoRoot = realpathSync(resolve(import.meta.dirname, "../../.."));
const bundlePath = join(repoRoot, "scripts/ci-evidence-bundle.mjs");
/** Shallow CI checkouts (actions/checkout fetch-depth:1) have no origin/main; resolve the best usable base up front. */
const realBaseRef = spawnSync("git", ["rev-parse", "--verify", "origin/main^{commit}"], { cwd: repoRoot, stdio: "ignore" }).status === 0 ? "origin/main" : "HEAD";
const dirs: string[] = [];
const sidecars: string[] = [];
const secrets = {
  aws: "AKIA" + "0123456789ABCDEF",
  github: "ghp_" + "a".repeat(24),
  paperwork: "pcp_bot_" + "x".repeat(20),
  pem: "-----BEGIN " + "PRIVATE" + " KEY-----",
  local: "/" + "Users/" + "jdoe/secret.txt",
  ops: "_op" + "s/" + "token.txt",
  npm: "_auth" + "Token=" + "abcdef123456",
};

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  for (const file of sidecars) rmSync(file, { force: true });
});

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}
function writeRepoFile(cwd: string, rel: string, content: string) {
  const abs = join(cwd, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}
function initRepo(files: Record<string, string> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ci-evidence-bundle-"));
  dirs.push(cwd);
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  writeRepoFile(cwd, "README.md", "# fixture\n");
  for (const [rel, content] of Object.entries(files)) writeRepoFile(cwd, rel, content);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "base"]);
  const baseSha = git(cwd, ["rev-parse", "HEAD"]).trim();
  git(cwd, ["tag", "base", baseSha]);
  return { cwd, baseSha };
}
function commitFiles(cwd: string, files: Record<string, string>, message = "change") {
  for (const [rel, content] of Object.entries(files)) writeRepoFile(cwd, rel, content);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]).trim();
}
function passPlan(cwd: string, baseSha: string, overrides: Record<string, unknown> = {}) {
  const pass = ["node", "-e", "process.exit(0)"];
  return {
    schemaVersion: 1, baseRef: "base", baseSha, headSha: git(cwd, ["rev-parse", "HEAD"]).trim(), workingTreeClean: true,
    changedFiles: [], impactBuckets: [], layer2Status: "ok", requiresExplicitTestList: false,
    fastGates: [{ name: "pass-gate", command: pass, reason: "test" }], impactTests: [],
    contractChecks: [{ name: "pass-contract", command: pass, reason: "test" }], postBuildChecks: [], ...overrides,
  };
}
function writeSidecar(cwd: string, name: string, value: unknown) {
  const file = join(dirname(cwd), `${basename(cwd)}-${name}`);
  writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
  sidecars.push(file);
  return file;
}
function runCli(args: string[]) {
  return spawnSync(process.execPath, [bundlePath, ...args], { encoding: "utf8", env: process.env });
}
function runEvidence(cwd: string, plan: unknown, args: string[] = [], outRel = "tmp/bundle.json") {
  const planFile = writeSidecar(cwd, `plan-${sidecars.length}.json`, plan);
  const res = runCli(["--cwd", cwd, "--plan", planFile, "--out", outRel, ...args]);
  const out = join(cwd, outRel);
  const bundle = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null;
  return { res, out, bundle, combined: `${res.stdout}\n${res.stderr}` };
}
function verify(cwd: string, outRel = "tmp/bundle.json") {
  const res = runCli(["--cwd", cwd, "--verify", outRel]);
  return { res, parsed: JSON.parse(res.stdout) };
}
function expectNoSecret(text: string) {
  for (const value of Object.values(secrets)) expect(text).not.toContain(value);
}

describe("ci-evidence-bundle", () => {
  it("happy path writes a PASS bundle and --verify accepts it offline with an unignored output", () => {
    const fixture = initRepo();
    commitFiles(fixture.cwd, { "feature.txt": "ok\n" });
    const outRel = "evidence/bundle.json";
    const { res, bundle } = runEvidence(fixture.cwd, passPlan(fixture.cwd, fixture.baseSha), [], outRel);
    expect(res.status).toBe(0);
    expect(bundle.verdict).toBe("pass");
    expect(bundle.workingTreeClean).toBe(true);
    expect(bundle.diffFingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(bundle.checks.map((check: { status: string }) => check.status)).toEqual(["pass", "pass"]);
    const verified = verify(fixture.cwd, outRel);
    expect(verified.res.status).toBe(0);
    expect(verified.parsed.valid).toBe(true);
    expect(git(repoRoot, ["rev-parse", "--verify", `${realBaseRef}^{commit}`])).toMatch(/^[0-9a-f]{40}/u);
  });

  it("revokes pass-looking checks when the tree drifts and rejects stale verify", () => {
    const drift = initRepo();
    const driftPlan = passPlan(drift.cwd, drift.baseSha, {
      fastGates: [{ name: "drift-gate", command: ["node", "-e", "require('fs').writeFileSync('drift.txt','x')"], reason: "test" }],
    });
    const drifted = runEvidence(drift.cwd, driftPlan);
    expect(drifted.res.status).toBe(2);
    expect(drifted.bundle.verdict).toBe("revoked");
    expect(drifted.bundle.failureClass).toBe("stale_verdict");
    expect(drifted.bundle.revokedReason).toBe("working_tree_or_head_drifted_during_run");

    const fixture = initRepo();
    commitFiles(fixture.cwd, { "feature.txt": "ok\n" });
    const passed = runEvidence(fixture.cwd, passPlan(fixture.cwd, fixture.baseSha));
    expect(passed.res.status).toBe(0);
    commitFiles(fixture.cwd, { "later.txt": "new head\n" });
    const verified = verify(fixture.cwd);
    expect(verified.res.status).toBe(2);
    expect(verified.parsed.reason).toBe("stale_verdict");
  });

  it("fails closed before checks when the working tree starts dirty", () => {
    const fixture = initRepo();
    writeRepoFile(fixture.cwd, "README.md", "dirty\n");
    const { res, bundle } = runEvidence(fixture.cwd, passPlan(fixture.cwd, fixture.baseSha));
    expect(res.status).toBe(2);
    expect(bundle.verdict).toBe("revoked");
    expect(bundle.revokedReason).toBe("dirty_working_tree_before_run");
    expect(bundle.checks).toEqual([]);
  });

  it("blocks added-line leaks including ++ prefix lines without exposing secret bytes", () => {
    const fixture = initRepo();
    const lines = [secrets.aws, secrets.github, secrets.paperwork, secrets.pem, secrets.local, secrets.ops, secrets.npm, `++ ${secrets.aws}`];
    commitFiles(fixture.cwd, { "leak.txt": `${lines.join("\n")}\n` });
    const { res, bundle } = runEvidence(fixture.cwd, passPlan(fixture.cwd, fixture.baseSha));
    expect(res.status).toBe(2);
    expect(bundle.verdict).toBe("blocked");
    expect(bundle.leakScan.findingsCount).toBeGreaterThanOrEqual(7);
    expectNoSecret(`${res.stdout}\n${res.stderr}\n${readFileSync(join(fixture.cwd, "tmp/bundle.json"), "utf8")}`);

    const clean = initRepo({ "secret.txt": `${secrets.aws}\n${secrets.github}\n` });
    commitFiles(clean.cwd, { "secret.txt": "/Users/dev/project\n" }, "remove secrets");
    const passed = runEvidence(clean.cwd, passPlan(clean.cwd, clean.baseSha));
    expect(passed.res.status).toBe(0);
    expect(passed.bundle.leakScan.findingsCount).toBe(0);

    const diff = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -0,0 +1,2 @@", `+${secrets.aws}`, `+++ ${secrets.aws}`].join("\n");
    expect(scanUnifiedDiffText(diff)).toHaveLength(2);
    expect(redactSecretText(secrets.aws)).not.toContain(secrets.aws);
    const trickyLocal = "/" + "Users/" + "devil/secret.txt";
    expect(redactSecretText(trickyLocal)).not.toContain(trickyLocal);
  });

  it("redacts failing command output before the 2000-byte tail cut", () => {
    const fixture = initRepo();
    const script = `console.log("${"x".repeat(2100)}${secrets.aws}");console.error("${secrets.local}");process.exit(1)`;
    const plan = passPlan(fixture.cwd, fixture.baseSha, {
      fastGates: [{ name: "secret-output-gate", command: ["node", "-e", script], reason: "test" }], contractChecks: [],
    });
    const { res, bundle } = runEvidence(fixture.cwd, plan);
    expect(res.status).toBe(2);
    expect(bundle.checks[0].outputTail.length).toBeLessThanOrEqual(2000);
    expect(bundle.checks[0].outputTail).toContain("[REDACTED:");
    expectNoSecret(readFileSync(join(fixture.cwd, "tmp/bundle.json"), "utf8"));
  });

  it("blocks gate failure, escalates the same signature twice, and isolates env_flake timeout", () => {
    const fixture = initRepo();
    const failPlan = passPlan(fixture.cwd, fixture.baseSha, {
      fastGates: [{ name: "failing-gate", command: ["node", "-e", "process.exit(7)"], reason: "test" }], contractChecks: [],
    });
    const first = runEvidence(fixture.cwd, failPlan, [], ".herdr/verify/bundle-first.json");
    expect(first.res.status).toBe(2);
    expect(first.bundle.verdict).toBe("blocked");
    expect(first.bundle.sameSignatureStreak).toBe(1);
    expect(first.bundle.failureSignature).toMatch(/^[0-9a-f]{64}$/u);
    const second = runEvidence(fixture.cwd, failPlan, ["--previous-bundle", first.out], ".herdr/verify/bundle-second.json");
    expect(second.res.status).toBe(3);
    expect(second.bundle.verdict).toBe("escalate");
    expect(second.bundle.sameSignatureStreak).toBe(2);

    const timeoutPlan = passPlan(fixture.cwd, fixture.baseSha, {
      fastGates: [{ name: "timeout-gate", command: ["node", "-e", "setTimeout(()=>{},1000)"], reason: "test" }], contractChecks: [],
    });
    const timeoutFirst = runEvidence(fixture.cwd, timeoutPlan, ["--timeout-ms", "150"], ".herdr/verify/timeout-one.json");
    expect(timeoutFirst.res.status).toBe(2);
    expect(timeoutFirst.bundle.checks[0].timedOut).toBe(true);
    expect(timeoutFirst.bundle.failureClass).toBe("env_flake");
    const timeoutSecond = runEvidence(fixture.cwd, timeoutPlan, ["--timeout-ms", "150", "--previous-bundle", timeoutFirst.out], ".herdr/verify/timeout-two.json");
    expect(timeoutSecond.res.status).toBe(2);
    expect(timeoutSecond.bundle.sameSignatureStreak).toBe(0);
  });

  it("returns PENDING without an explicit test and PASS when --extra-test satisfies it", () => {
    const fixture = initRepo({ "package.json": '{"name":"fixture","type":"module"}\n', "dummy.test.ts": "// fixture test\n" });
    writeRepoFile(fixture.cwd, "node_modules/.bin/vitest", "#!/usr/bin/env node\nprocess.exit(0);\n");
    chmodSync(join(fixture.cwd, "node_modules/.bin/vitest"), 0o755);
    git(fixture.cwd, ["add", "-A"]);
    git(fixture.cwd, ["commit", "-m", "test runtime"]);
    const plan = passPlan(fixture.cwd, fixture.baseSha, { fastGates: [], contractChecks: [], requiresExplicitTestList: true });
    const pending = runEvidence(fixture.cwd, plan, [], ".herdr/verify/pending.json");
    expect(pending.res.status).toBe(1);
    expect(pending.bundle.verdict).toBe("pending");
    const passed = runEvidence(fixture.cwd, plan, ["--extra-test", "dummy.test.ts"], ".herdr/verify/bundle-extra.json");
    expect(passed.res.status).toBe(0);
    expect(passed.bundle.verdict).toBe("pass");
  });

  it("uses explicit argument and harness error exits 11 and 10", () => {
    const fixture = initRepo();
    const planFile = writeSidecar(fixture.cwd, "valid-plan.json", passPlan(fixture.cwd, fixture.baseSha));
    expect(runCli(["--unknown-flag"]).status).toBe(11);
    expect(runCli(["--timeout-ms", "0"]).status).toBe(11);
    expect(runCli(["--plan", "--json"]).status).toBe(11);
    expect(runCli(["--cwd", fixture.cwd, "--plan", planFile, "--extra-test", "../outside.test.ts"]).status).toBe(11);
    const badPlan = writeSidecar(fixture.cwd, "bad-plan.json", "{not-json");
    expect(runCli(["--cwd", fixture.cwd, "--plan", badPlan]).status).toBe(10);
    expect(runCli(["--cwd", fixture.cwd, "--base", "missing-ref", "--out", "tmp/missing.json"]).status).toBe(10);
  });

  it("--self-test passes", () => {
    const res = runCli(["--self-test"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("self-test: OK");
  });
});
