/**
 * [HARNESS-R1 2026-12-14] scripts/ci-impact-plan.mjs — Layer 1 bucket + Layer 2 AST contract tests.
 *
 * 왜: CheckPlan 이 버킷·게이트·테스트 매핑을 잃으면 로컬 게이트가 CI policy 를 재현하지 못하고,
 *   reverse-consumer BFS 가 타입 해석 없이 "완료"로 보고해 파손 전파를 놓친다. 그래서 진짜 임시
 *   git 저장소 + 진짜 TypeScript AST 로 .js→.ts, barrel, dynamic import, @/ alias, @paperwork
 *   exports 해석과 fail-closed CLI exit code(10/11) 를 고정한다. vi.mock 없음.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildCheckPlan, classifyLayer1Buckets, resolveAstReverseConsumers } from "../../../scripts/ci-impact-plan.mjs";

const repoRoot = realpathSync(resolve(import.meta.dirname, "../../.."));
const scriptPath = join(repoRoot, "scripts/ci-impact-plan.mjs");
const PGLITE_SUITES = ["server/src/__tests__/terminal-cleanup-resources.test.ts", "server/src/__tests__/mission-resume-runtime-context.test.ts"];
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
/** base 커밋(README + baseFiles) → tag → files(변경 분) 커밋. */
function createRepo(baseFiles: Record<string, string>, files: Record<string, string> = {}, tag?: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "ci-impact-plan-"));
  dirs.push(cwd);
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  writeRepoFile(cwd, "README.md", "# fixture\n");
  for (const [rel, content] of Object.entries(baseFiles)) writeRepoFile(cwd, rel, content);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-m", "base"]);
  if (tag) git(cwd, ["tag", tag]);
  if (Object.keys(files).length > 0) {
    for (const [rel, content] of Object.entries(files)) writeRepoFile(cwd, rel, content);
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-m", "fixture"]);
  }
  return cwd;
}
const gateNames = (result: { fastGates: Array<{ name: string }> }) => result.fastGates.map((g) => g.name);

describe("classifyLayer1Buckets", () => {
  it("maps db_schema to the real PGlite suites + frozen migrations; docs_only yields empty checks", () => {
    const cwd = createRepo({});
    const schema = classifyLayer1Buckets(["packages/db/src/schema/issues.ts"], cwd);
    expect(schema.buckets).toEqual(["db_schema"]);
    expect(gateNames(schema)).toContain("check-frozen-migrations");
    expect(schema.impactTests.map((t) => t.path).sort()).toEqual([...PGLITE_SUITES].sort());
    const docs = classifyLayer1Buckets(["README.md", "docs/guide.mdx", "notes.txt"], cwd);
    expect(docs.buckets).toEqual(["docs_only"]);
    expect(docs.impactTests).toEqual([]);
    expect(docs.contractChecks).toEqual([]);
    expect(docs.postBuildChecks).toEqual([]);
  });

  it("ui_surface keeps source-only UI gates in fastGates with bundle-budget only in postBuildChecks; rust_engine adds cargo contract checks", () => {
    const cwd = createRepo({});
    const ui = classifyLayer1Buckets(["ui/src/components/Foo.tsx", "ui/index.html"], cwd);
    expect(ui.buckets).toEqual(["ui_surface"]);
    expect(gateNames(ui)).toEqual(["check-frontend-checklist", "check-ui-foundation"]);
    expect(ui.postBuildChecks.map((p) => p.name)).toEqual(["check-bundle-budget", "ui-gate"]);
    expect(gateNames(ui).join(" ")).not.toMatch(/bundle-budget|dist-runtime-readiness|forbidden-tokens/);
    const rust = classifyLayer1Buckets(["crates/engine/src/lib.rs", ".github/workflows/pr.yml", "scripts/ci-scope.sh"], cwd);
    // scripts/ci-scope.sh is in ci-scope.sh:81 rust_pat AND matches the harness script prefix — both buckets apply.
    expect(rust.buckets).toEqual(["harness_rules", "rust_engine"]);
    expect(rust.contractChecks.map((c) => c.name)).toEqual(["cargo-clippy", "cargo-test", "typecheck:contract", "test:contract"]);
    expect(rust.contractChecks.find((c) => c.name === "cargo-test")!.command).toEqual(["cargo", "test", "--workspace", "--locked"]);
  });

  it("RUST_RE is the exact ci-scope.sh:81 parity: root build.rs/.clippy.toml/rust-toolchain-notes.md trigger rust_engine; nested apps/foo/build.rs and apps/crates/x.rs do not", () => {
    const cwd = createRepo({});
    // rust-toolchain is an unanchored prefix branch in ci-scope.sh:81 — notes.md matches there, so it must match here too.
    const root = classifyLayer1Buckets(["build.rs", ".clippy.toml", "rust-toolchain-notes.md"], cwd);
    expect(root.buckets).toEqual(["rust_engine"]);
    expect(root.contractChecks.map((c) => c.name)).toContain("cargo-test");
    // grep -E anchors every branch with ^: nested build.rs and nested crates/ never reach the $-anchored or ^crates/ branches.
    const nested = classifyLayer1Buckets(["apps/foo/build.rs", "apps/crates/x.rs", "tools/rustfmt.toml", "apps/foo/Cargo.toml"], cwd);
    expect(nested.buckets).toEqual(["unmapped_code"]);
    expect(nested.buckets).not.toContain("rust_engine");
  });
});

describe("Layer 2 AST reverse consumers", () => {
  it("resolves .js→.ts, barrel re-export, dynamic import, ui @/ alias, and @paperwork exports into impactTests", async () => {
    // Consumers pre-exist in base; the fixture commit edits only the leaves (realistic leaf-edit diff).
    const cwd = createRepo({
      "server/src/services/index.ts": 'export { leaf } from "./leaf.js";\n',
      "server/src/routes/consumer.ts": 'import { leaf } from "../services/index.js";\nexport const consumer = leaf;\n',
      "server/src/routes/consumer.test.ts": 'import { consumer } from "./consumer.js";\n',
      "server/src/routes/lazy.ts": 'export const load = () => import("../services/leaf.js");\n',
      "server/src/__tests__/heartbeat-c5-public-activation.test.ts": 'import { foo } from "../services/foo.js";\n',
      "ui/src/components/Widget.tsx": 'import { uiLeaf } from "@/lib/leaf";\nexport const Widget = uiLeaf;\n',
      "packages/shared/package.json": `${JSON.stringify({ name: "@paperwork/shared", exports: { ".": { default: "./src/index.ts" }, "./*": { default: "./src/*.ts" } } })}\n`,
      "server/src/routes/shared.ts": 'import { sharedLeaf } from "@paperwork/shared/leaf";\nexport const shared = sharedLeaf;\n',
    }, {
      "server/src/services/leaf.ts": "export const leaf = 1;\n",
      "server/src/services/foo.ts": "export const foo = 1;\n",
      "ui/src/lib/leaf.ts": "export const uiLeaf = 1;\n",
      "packages/shared/src/leaf.ts": "export const sharedLeaf = 1;\n",
    }, "base");
    const plan = await buildCheckPlan({ cwd, baseRef: "base" });
    expect(plan.layer2Status).toBe("ok");
    expect(plan.workingTreeClean).toBe(true);
    expect(plan.astReverseConsumers).toContain("server/src/routes/consumer.ts");
    expect(plan.astReverseConsumers).toContain("server/src/routes/lazy.ts");
    expect(plan.astReverseConsumers).toContain("ui/src/components/Widget.tsx");
    expect(plan.astReverseConsumers).toContain("server/src/routes/shared.ts");
    expect(plan.impactTests.map((t) => t.path)).toContain("server/src/routes/consumer.test.ts");
    const serial = plan.impactTests.find((t) => t.path === "server/src/__tests__/heartbeat-c5-public-activation.test.ts")!;
    expect(serial.serial).toBe(true);
    expect(serial.reason).toBe("ast:reverse-consumer");
  });

  it("degrades to layer2Status unavailable without typescript; dirty tree and unmapped code are reported honestly", async () => {
    const cwd = createRepo({}, { "server/src/unmapped.ts": "export const x = 1;\n" }, "base");
    const ast = await resolveAstReverseConsumers({ cwd, changedFiles: ["server/src/unmapped.ts"], tsLoader: async () => null });
    expect(ast).toEqual({ status: "unavailable", consumers: [], testFiles: [] });
    expect(classifyLayer1Buckets(["server/src/unmapped.ts"], cwd).buckets).toEqual(["unmapped_code"]);
    writeRepoFile(cwd, "server/src/dirty.ts", "export const dirty = 1;\n");
    const plan = await buildCheckPlan({ cwd, baseRef: "base", tsLoader: async () => null });
    expect(plan.workingTreeClean).toBe(false);
    expect(plan.layer2Status).toBe("unavailable");
    expect(plan.impactTests).toEqual([]);
    expect(plan.requiresExplicitTestList).toBe(true);
  });
});

describe("ci-impact-plan CLI", () => {
  it("emits schemaVersion 1 JSON via --json/--out; bad --base exits 10 and unknown flag exits 11", () => {
    const cwd = createRepo({}, { "server/src/services/leaf.ts": "export const leaf = 1;\n" }, "base");
    const jsonRun = spawnSync(process.execPath, [scriptPath, "--cwd", cwd, "--base", "base", "--json"], { encoding: "utf8" });
    expect(jsonRun.status).toBe(0);
    expect(JSON.parse(jsonRun.stdout).schemaVersion).toBe(1);
    const outPath = join(cwd, "plan.json");
    const outRun = spawnSync(process.execPath, [scriptPath, "--cwd", cwd, "--base", "base", "--out", outPath], { encoding: "utf8" });
    expect(outRun.status).toBe(0);
    expect(JSON.parse(readFileSync(outPath, "utf8")).schemaVersion).toBe(1);
    const badBase = spawnSync(process.execPath, [scriptPath, "--cwd", cwd, "--base", "missing-ref"], { encoding: "utf8" });
    expect(badBase.status).toBe(10);
    const badFlag = spawnSync(process.execPath, [scriptPath, "--nope"], { encoding: "utf8" });
    expect(badFlag.status).toBe(11);
  });
});
