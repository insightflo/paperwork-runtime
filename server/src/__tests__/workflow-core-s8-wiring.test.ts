import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureRustReleaseBinary } from "./helpers/ensure-rust-bin.js";
import type { Db } from "@paperwork/db";
import { PgTransaction } from "drizzle-orm/pg-core";
import { forwardReachable } from "../services/workflow/resume/graph.js";
import type { ResumeNode } from "../services/workflow/resume/types.js";
import { normalizeWorkflowStepMachineChecks } from "../services/workflow/step-contract.js";
import {
  findWorkflowDefinitionStepWarnings,
  summarizeDefinitionStepWarnings,
  validateWorkflowDefinitionSteps,
  type WorkflowDefinitionStepWarning,
} from "../services/workflow/definition-step-validation.js";
import { evaluateStepMachineChecks } from "../services/workflow/step-machine-checks.js";
import {
  forwardReachableWithNodeFallback,
  normalizeWorkflowStepMachineChecksWithNodeFallback,
} from "../services/workflow/workflow-core-client-s8a.js";
import {
  findWorkflowDefinitionStepWarningsWithNodeFallback,
  summarizeDefinitionStepWarningsWithNodeFallback,
  validateWorkflowDefinitionStepsWithNodeFallback,
} from "../services/workflow/workflow-core-client-s8c.js";
import { createWorkflowDefinition, updateWorkflowDefinition } from "../services/workflow/workflow-store.js";

/**
 * [목적] Stage 8A/8C 프로덕션 와이어링(step-machine-checks.ts, workflow-store.ts)의
 *   strict Rust SSOT 계약 검증.
 *   - bin 미설정 → workspace Rust binary auto-resolution.
 *   - canned bin → Rust marker 응답이 호출자까지 그대로 도달.
 *   - missing/garbage/non-zero/wrong-shape bin → TS fallback 없이 fail-closed throw.
 *   - legacy WORKFLOW_CORE_RUST 게이트와 PgTransaction 분기는 TS 실행 경로를 복원하지 않는다.
 *     workflow-store 의 create/update 는 PgTransaction 안에서도 validation 이 Rust 를 스폰함을
 *     스폰 카운터와 canned 승인 marker 로 증명한다.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
let rustBin = "";
let dir: string;
let countFile: string;
let cannedBin: string;
let garbageBin: string;
let wrongShapeBin: string;
let failingBin: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

async function spawnCount(): Promise<number> {
  try {
    return (await readFile(countFile, "utf8")).split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

const CANNED_SCRIPT = `[ -n "$WF_CORE_SPAWN_COUNT" ] && echo spawn >> "$WF_CORE_SPAWN_COUNT"
cat >/dev/null
case "$1" in
  forward-reachable) echo '{"reachable":["rust-arm"]}' ;;
  normalize-step-machine-checks) echo '{"machineChecks":[{"kind":"file_exists","path":"rust-arm"}]}' ;;
  validate-definition-steps) echo '{"ok":true}' ;;
  definition-step-warnings) echo '{"warnings":[{"kind":"workproduct_selector_missing","stepId":"rust-step","referencedStepId":"rust-arm","message":"rust-arm"}]}' ;;
  summarize-step-warnings) echo '{"summary":[{"kind":"workproduct_selector_missing","stepId":"rust-step","referencedStepId":"rust-arm"}]}' ;;
esac`;

beforeAll(async () => {
  rustBin = await ensureRustReleaseBinary({ repoRoot: repoRoot, crateDir: "workflow-core", binaryName: "paperwork-workflow-core" });
  dir = await mkdtemp(path.join(tmpdir(), "wf-core-s8-wiring-"));
  countFile = path.join(dir, "spawn-count");
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  wrongShapeBin = await writeBin("wrong-shape", 'cat >/dev/null; echo "{}"');
  failingBin = await writeBin("failing", "cat >/dev/null; exit 1");
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("WF_CORE_SPAWN_COUNT", countFile);
  vi.stubEnv("WORKFLOW_CORE_RUST", ""); // legacy 게이트는 strict SSOT 에서 무시된다.
  vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", undefined); // 기본: workspace binary auto-resolution
  vi.stubEnv("PAPERCLIP_FS_SCAN_BIN", ""); // evaluateStepMachineChecks 는 Node 스캔 경로 유지
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const GRAPH: ResumeNode[] = [
  { id: "a", dependencies: [], conditionalDependencies: [] },
  { id: "b", dependencies: ["a"], conditionalDependencies: [] },
];
const CHECKS = [
  { kind: "file_exists", path: "p" },
  { kind: "file_glob", dir: "d", glob: "*.txt", minCount: 1 },
];
const DEF_STEPS = [
  { id: "a", dependencies: ["a-root"], toolArgs: {} },
  { id: "b", dependencies: ["a"], toolArgs: { out: "{$steps.a.workProductPath}" } },
];
const DEF_WARNINGS: WorkflowDefinitionStepWarning[] = [
  { kind: "workproduct_selector_missing", stepId: "b", referencedStepId: "a", message: "missing selector" },
];

/** [서브커맨드, 브리지 호출, 공개 strict service 호출, canned 응답] — canned marker 는 Rust 스폰을 증명한다. */
const CASES: [string, () => Promise<unknown>, () => unknown, unknown][] = [
  ["forward-reachable",
    () => forwardReachableWithNodeFallback(GRAPH, "a"),
    () => forwardReachable(GRAPH, "a"),
    ["rust-arm"]],
  ["normalize-step-machine-checks",
    () => normalizeWorkflowStepMachineChecksWithNodeFallback(CHECKS),
    () => normalizeWorkflowStepMachineChecks(CHECKS),
    [{ kind: "file_exists", path: "rust-arm" }]],
  ["validate-definition-steps",
    () => validateWorkflowDefinitionStepsWithNodeFallback(DEF_STEPS),
    () => validateWorkflowDefinitionSteps(DEF_STEPS),
    undefined],
  ["definition-step-warnings",
    () => findWorkflowDefinitionStepWarningsWithNodeFallback(DEF_STEPS),
    () => findWorkflowDefinitionStepWarnings(DEF_STEPS),
    [{ kind: "workproduct_selector_missing", stepId: "rust-step", referencedStepId: "rust-arm", message: "rust-arm" }]],
  ["summarize-step-warnings",
    () => summarizeDefinitionStepWarningsWithNodeFallback(DEF_WARNINGS),
    () => summarizeDefinitionStepWarnings(DEF_WARNINGS),
    [{ kind: "workproduct_selector_missing", stepId: "rust-step", referencedStepId: "rust-arm" }]],
];

async function expectAllCasesToReject(pattern: RegExp): Promise<void> {
  for (const [name, run] of CASES) {
    await expect(run(), name).rejects.toThrow(pattern);
  }
}

describe("workflow-core s8 strict Rust SSOT wiring", () => {
  it("bin unset: auto-resolved workspace Rust binary matches the public strict services", async () => {
    for (const [name, run, service] of CASES) {
      expect(await run(), name).toEqual(service());
    }
  });

  it("canned bin: Rust arm executes (marker responses reach the caller)", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
    for (const [name, run, , canned] of CASES) {
      expect(await run(), name).toEqual(canned);
    }
  });

  it("missing bin: every subcommand fails closed instead of using a TS result", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", path.join(dir, "does-not-exist"));
    await expectAllCasesToReject(/spawn_error/);
  });

  it("garbage bin (non-JSON stdout): every subcommand fails closed with bad_json", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", garbageBin);
    await expectAllCasesToReject(/bad_json/);
  });

  it("wrong-shape bin: every subcommand fails closed with bad_shape", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    await expectAllCasesToReject(/bad_shape/);
  });

  it("failing bin (exit 1): every subcommand fails closed with exit_1", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", failingBin);
    await expectAllCasesToReject(/exit_1/);
  });

  it("WORKFLOW_CORE_RUST=0: legacy gate is ignored and Rust still executes", async () => {
    vi.stubEnv("WORKFLOW_CORE_RUST", "0");
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
    for (const [name, run, , canned] of CASES) {
      expect(await run(), name).toEqual(canned);
    }
  });

  it("release binary: bridge output matches the public strict services 1:1", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    for (const [name, run, service] of CASES) {
      expect(await run(), name).toEqual(service());
    }
  });

  describe("production wiring proof (evaluateStepMachineChecks)", () => {
    const run = (bin: string) => {
      vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", bin);
      return evaluateStepMachineChecks({
        checks: CHECKS,
        resolvePath: () => null, // 어떤 경로도 해석 못하게 해 check.path 마커를 결과에 그대로 남긴다
        workspaceCwd: tmpdir(),
      });
    };

    it("routes machineChecks normalization through the Rust bridge when bin is configured", async () => {
      const { results } = await run(cannedBin);
      // canned Rust 응답의 rust-arm path 가 그대로 평가 결과에 흐른다 — TS 직행이면 p/d 여야 한다.
      expect(results.map((result) => result.path)).toEqual(["rust-arm"]);
    });

    it("release Rust normalization preserves the valid input checks", async () => {
      const { results } = await run(rustBin);
      expect(results.map((result) => result.path)).toEqual(["p", "d"]);
    });

    it("rejects instead of evaluating fallback data when the bin is missing", async () => {
      await expect(run(path.join(dir, "does-not-exist"))).rejects.toThrow(/spawn_error/);
    });

    it("rejects instead of evaluating fallback data when the bin emits garbage", async () => {
      await expect(run(garbageBin)).rejects.toThrow(/bad_json/);
    });
  });

  describe("workflow-store PgTransaction strict Rust behavior", () => {
    // TS 시절에는 중복 id 가 순수 TS 검증 실패 marker 였다. strict SSOT 에서는 canned Rust 의
    //   {ok:true} 가 중복 id 도 통과시키므로, Rust validation 이 실제로 실행됐음을 증명한다.
    const DUP_STEPS = [
      { id: "dup", dependencies: [], toolArgs: {} },
      { id: "dup", dependencies: [], toolArgs: {} },
    ];
    const crudDb = () => ({
      insert: () => ({ values: () => Promise.resolve() }),
      update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
      // [S7-1 C1b] stage B1 부터 updateWorkflowDefinition 은 같은 트랜잭션에서 행을
      //   `.for("no key update")` 로 잠가 읽고, 트랜잭션 밖 호출은 db.transaction 으로 래핑한다.
      //   이 mock 이 그 체인을 제공하지 않아 B1 이후 2건이 실패했다(브랜치 자체 회귀) — 체인을
      //   보태 기존 단언(toBeNull + Rust 스폰 +1)을 그대로 통과시킨다.
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => Promise.resolve([]),
            limit: () => Promise.resolve([]),
          }),
        }),
      }),
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(crudDb()),
    });
    // is(db, PgTransaction) 이 true 를 돌려주는 최소 객체에 store 가 쓰는 체인만 붙인다.
    const txDb = () => Object.assign(Object.create(PgTransaction.prototype), crudDb()) as unknown as Db;
    const nonTxDb = () => crudDb() as unknown as Db;

    it("updateWorkflowDefinition still invokes strict Rust validation inside a PgTransaction", async () => {
      vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
      const before = await spawnCount();
      await expect(updateWorkflowDefinition(txDb(), "wf-1", { steps: DUP_STEPS as never })).resolves.toBeNull();
      expect(await spawnCount()).toBe(before + 1);
    });

    it("updateWorkflowDefinition uses the same strict Rust bridge outside a transaction", async () => {
      vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
      const before = await spawnCount();
      await expect(updateWorkflowDefinition(nonTxDb(), "wf-1", { steps: DUP_STEPS as never })).resolves.toBeNull();
      expect(await spawnCount()).toBe(before + 1);
    });

    it("createWorkflowDefinition still invokes strict Rust validation inside a PgTransaction", async () => {
      vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", cannedBin);
      const before = await spawnCount();
      await expect(createWorkflowDefinition(txDb(), { companyId: "c-1", name: "wf", steps: DUP_STEPS as never }))
        .resolves.toBeNull();
      expect(await spawnCount()).toBe(before + 1);
    });
  });
});
