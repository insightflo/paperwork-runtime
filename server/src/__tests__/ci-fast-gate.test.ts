/**
 * [HARNESS-R1 2026-12-14] scripts/ci-fast-gate.mjs — fail-closed exit-code + built-in check tests.
 *
 * 왜: 로컬 FAST 게이트가 pr.yml policy 명령형(특히 check-repo-rules 의 space-separated --base)
 *   을 어기면 CI 에서만 실패가 늦게 발견되고, 신규 서비스 파일이 프로덕션 호출자 없이
 *   방치되거나 죽은 scripts/* 참조가 조용히 남는다. 진짜 임시 git 저장소에서 exit code
 *   0/2/10/11/12 와 두 내장 검사의 양·음 방향을 고정한다. vi.mock 없음.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildFastGatePlan, checkDiffNewZeroCallerServices, checkScriptReferencesIntegrity } from "../../../scripts/ci-fast-gate.mjs";

const repoRoot = realpathSync(resolve(import.meta.dirname, "../../.."));
const scriptPath = join(repoRoot, "scripts/ci-fast-gate.mjs");
/** Shallow CI checkouts (actions/checkout fetch-depth:1) have no origin/main; resolve the best usable base up front. */
const realBaseRef = spawnSync("git", ["rev-parse", "--verify", "origin/main^{commit}"], { cwd: repoRoot, stdio: "ignore" }).status === 0 ? "origin/main" : "HEAD";
const dirs: string[] = [];

afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}
function writeRepoFile(cwd: string, rel: string, content: string) {
  const abs = join(cwd, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}
/** preBase 커밋 → base 커밋(package.json + scripts/stub.mjs + stubs) → tag → files 커밋. */
function createRepo(files: Record<string, string>, opts: { tag?: string; stubs?: string[]; preBase?: Record<string, string> } = {}): string {
  const cwd = mkdtempSync(join(tmpdir(), "ci-fast-gate-"));
  dirs.push(cwd);
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  if (opts.preBase) {
    for (const [rel, content] of Object.entries(opts.preBase)) writeRepoFile(cwd, rel, content);
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "pre-base"]);
  }
  for (const name of ["scripts/stub.mjs", ...(opts.stubs ?? [])]) writeRepoFile(cwd, name, "process.exit(0);\n");
  writeRepoFile(cwd, "package.json", `${JSON.stringify({ name: "fixture", scripts: { stub: "node scripts/stub.mjs" } }, null, 2)}\n`);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "base"]);
  if (opts.tag) git(cwd, ["tag", opts.tag]);
  if (Object.keys(files).length > 0) {
    for (const [rel, content] of Object.entries(files)) writeRepoFile(cwd, rel, content);
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "fixture"]);
  }
  return cwd;
}
const runCli = (args: string[], cwd: string) => spawnSync(process.execPath, [scriptPath, ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const gateIds = (plan: { gates: Array<{ id: string }> }) => plan.gates.map((g) => g.id);

describe("buildFastGatePlan dry-run", () => {
  it("uses space-separated --base for repo-rules, omits heavy gates on docs_only, and adds only source-only UI gates", () => {
    const real = runCli(["--base", realBaseRef, "--dry-run"], repoRoot);
    expect(real.status).toBe(12);
    const realPlan = JSON.parse(real.stdout).plan;
    const repoRules = realPlan.gates.find((g: { id: string }) => g.id === "repo-rules-base");
    expect(repoRules.command).toEqual(["node", "scripts/check-repo-rules.mjs", "--base", realBaseRef]);
    expect(JSON.stringify(realPlan.gates)).not.toContain("--base=");
    const docs = createRepo({ "README.md": "# docs only\n" }, { tag: "base" });
    const docsRun = runCli(["--cwd", docs, "--base", "base", "--dry-run"], repoRoot);
    expect(docsRun.status).toBe(12);
    const docsPlan = JSON.parse(docsRun.stdout).plan;
    expect(docsPlan.docsOnly).toBe(true);
    expect(gateIds(docsPlan)).toEqual(["frozen-migrations", "public-repo-hygiene", "repo-rules-selftest", "repo-rules-base", "script-ref-integrity"]);
    const ui = createRepo({ "ui/src/components/Foo.tsx": "export const Foo = 1;\n" }, { tag: "base" });
    const uiRun = runCli(["--cwd", ui, "--base", "base", "--dry-run"], repoRoot);
    expect(uiRun.status).toBe(12);
    const uiPlan = JSON.parse(uiRun.stdout).plan;
    expect(uiPlan.docsOnly).toBe(false);
    expect(gateIds(uiPlan)).toEqual([
      "frozen-migrations", "public-repo-hygiene", "repo-rules-selftest", "repo-rules-base", "script-ref-integrity",
      "write-chokepoint-selftest", "write-chokepoint", "diff-new-zero-caller", "frontend-checklist", "ui-foundation", "typecheck",
    ]);
    expect(gateIds(uiPlan).join(" ")).not.toMatch(/bundle-budget|dist-runtime-readiness|forbidden-tokens|dockerfile-deps-stage/);
    const dockerRoot = createRepo({ Dockerfile: "FROM node\n" }, { tag: "base" });
    const dockerNested = createRepo({ "ui/package.json": "{}\n" }, { tag: "base" });
    const rootRun = runCli(["--cwd", dockerRoot, "--base", "base", "--no-typecheck", "--dry-run"], repoRoot);
    const nestedRun = runCli(["--cwd", dockerNested, "--base", "base", "--no-typecheck", "--dry-run"], repoRoot);
    expect(gateIds(JSON.parse(rootRun.stdout).plan)).toContain("dockerfile-deps-stage");
    expect(gateIds(JSON.parse(nestedRun.stdout).plan)).not.toContain("dockerfile-deps-stage");
  });

  it("plans the frozen-migrations and repo-rules gates against the requested base ref", () => {
    const plan = buildFastGatePlan({ cwd: repoRoot, baseRef: realBaseRef, typecheckMode: "off" });
    expect(plan.gates.find((g) => g.id === "frozen-migrations")!.command).toEqual(["node", "scripts/check-frozen-migrations.mjs", "--base", realBaseRef]);
    expect(plan.gates.find((g) => g.id === "repo-rules-base")!.command).toEqual(["node", "scripts/check-repo-rules.mjs", "--base", realBaseRef]);
    expect(plan.docsOnly).toBe(false);
  });
});

describe("checkDiffNewZeroCallerServices", () => {
  it("blocks new zero-caller services (test-only importers, untracked included), passes with a production importer, exempts support files and pre-existing legacy", async () => {
    const cwd = createRepo({}, { tag: "base", preBase: { "server/src/services/legacy.ts": "export const legacy = 1;\n" } });
    const baseSha = git(cwd, ["rev-parse", "base"]).trim();
    writeRepoFile(cwd, "server/src/services/orphan-x.ts", "export const orphanX = 1;\n");
    writeRepoFile(cwd, "server/src/__tests__/orphan-x.test.ts", 'import { orphanX } from "../services/orphan-x.js";\n');
    writeRepoFile(cwd, "server/src/services/types.ts", "export type T = 1;\n");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "add services"]);
    const blocked = await checkDiffNewZeroCallerServices({ cwd, baseSha });
    expect(blocked.ok).toBe(false);
    expect(blocked.orphans).toEqual(["server/src/services/orphan-x.ts"]);
    // legacy.ts was committed BEFORE base with zero callers anywhere — the diff-scoped check must not flag it.
    expect(blocked.orphans).not.toContain("server/src/services/legacy.ts");
    writeRepoFile(cwd, "server/src/routes/x.ts", 'import { orphanX } from "../services/orphan-x.js";\n');
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "wire route"]);
    const passed = await checkDiffNewZeroCallerServices({ cwd, baseSha });
    expect(passed.ok).toBe(true);
    expect(passed.orphans).toEqual([]);
    writeRepoFile(cwd, "server/src/services/untracked-orphan.ts", "export const uo = 1;\n");
    const withUntracked = await checkDiffNewZeroCallerServices({ cwd, baseSha });
    expect(withUntracked.orphans).toEqual(["server/src/services/untracked-orphan.ts"]);
  });

  it("TS AST rejects commented/string pseudo-imports that would spoof a caller under the regex fallback", async () => {
    const cwd = createRepo({}, { tag: "base" });
    const baseSha = git(cwd, ["rev-parse", "base"]).trim();
    writeRepoFile(cwd, "server/src/services/spoofed.ts", "export const spoofed = 1;\n");
    writeRepoFile(cwd, "server/src/routes/fake.ts", 'export const s = 1;\n// import { spoofed } from "../services/spoofed.js";\nconst note = \'import { spoofed } from "../services/spoofed.js"\';\n');
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "pseudo import"]);
    const spoofed = await checkDiffNewZeroCallerServices({ cwd, baseSha });
    expect(spoofed.specifierMode).toBe("ts-ast");
    expect(spoofed.ok).toBe(false);
    expect(spoofed.orphans).toEqual(["server/src/services/spoofed.ts"]);
    writeRepoFile(cwd, "server/src/routes/real.ts", 'import { spoofed } from "../services/spoofed.js";\n');
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "real import"]);
    const real = await checkDiffNewZeroCallerServices({ cwd, baseSha });
    expect(real.ok).toBe(true);
  });
});

describe("checkScriptReferencesIntegrity", () => {
  it("passes on the real repo and blocks missing scripts/* references in package.json / pr.yml", () => {
    const real = checkScriptReferencesIntegrity({ cwd: repoRoot });
    expect(real.ok).toBe(true);
    expect(real.missing).toEqual([]);
    expect(real.checkedCount).toBeGreaterThan(10);
    const cwd = createRepo({});
    writeRepoFile(cwd, "package.json", `${JSON.stringify({ name: "fixture", scripts: { good: "node scripts/stub.mjs", bad: "node scripts/ghost.mjs" } }, null, 2)}\n`);
    writeRepoFile(cwd, ".github/workflows/pr.yml", "jobs:\n  policy:\n    steps:\n      - run: bash scripts/ghost2.sh\n");
    const blocked = checkScriptReferencesIntegrity({ cwd });
    expect(blocked.ok).toBe(false);
    expect(blocked.kind).toBe("static_convention_check");
    expect(blocked.checkedCount).toBe(3);
    expect(blocked.missing).toEqual(["scripts/ghost.mjs", "scripts/ghost2.sh"]);
  });
});

describe("ci-fast-gate CLI exit codes", () => {
  it("--self-test exits 0; unknown flag exits 11; bad --base exits 10; a failing gate exits 2", () => {
    const self = runCli(["--self-test"], repoRoot);
    expect(self.status).toBe(0);
    expect(self.stdout).toContain("self-test: OK");
    const badFlag = runCli(["--nope"], repoRoot);
    expect(badFlag.status).toBe(11);
    const stubs = ["scripts/check-frozen-migrations.mjs", "scripts/check-public-repo-hygiene.mjs", "scripts/check-repo-rules.mjs"];
    const cwd = createRepo({}, { tag: "base", stubs });
    writeRepoFile(cwd, "package.json", `${JSON.stringify({ name: "fixture", scripts: { bad: "node scripts/ghost.mjs" } }, null, 2)}\n`);
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "ghost ref"]);
    const blocked = runCli(["--cwd", cwd, "--base", "base", "--no-typecheck"], repoRoot);
    expect(blocked.status).toBe(2);
    expect(blocked.stdout).toContain("script-ref-integrity");
    const badBase = runCli(["--cwd", cwd, "--base", "missing-ref"], repoRoot);
    expect(badBase.status).toBe(10);
  });
});

describe("real repo smoke", () => {
  it("runs the full gate (minus typecheck) on HEAD with exit 0 and keeps ui-foundation clean", { timeout: 240_000 }, () => {
    const run = runCli(["--base", realBaseRef, "--no-typecheck", "--json"], repoRoot);
    expect(run.status).toBe(0);
    const report = JSON.parse(run.stdout);
    expect(report.ok).toBe(true);
    expect(report.results.every((r: { status: string }) => r.status === "pass")).toBe(true);
    const foundation = spawnSync(process.execPath, [join(repoRoot, "scripts/check-ui-foundation.mjs")], { cwd: repoRoot, encoding: "utf8" });
    expect(foundation.status).toBe(0);
  });

  it("shallow-CI mode: --base HEAD (no origin/main ref) plans a non-docs gate and exits 0", { timeout: 240_000 }, () => {
    const plan = buildFastGatePlan({ cwd: repoRoot, baseRef: "HEAD", typecheckMode: "off" });
    expect(plan.docsOnly).toBe(false);
    const run = runCli(["--base", "HEAD", "--no-typecheck", "--json"], repoRoot);
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout).ok).toBe(true);
  });
});
