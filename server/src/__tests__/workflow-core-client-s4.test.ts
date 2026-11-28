import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateWorkflowConditionGroup } from "../services/workflow/control-flow/condition-evaluator.js";
import { WorkProductConditionWaitableError } from "../services/workflow/control-flow/waitable-condition-error.js";
import {
  classifyRetryBatchWithNodeFallback,
  evaluateConditionsWithNodeFallback,
  type WorkflowRetryBatchClassifyItem,
} from "../services/workflow/workflow-core-client-s4.js";
import type { WorkflowConditionGroup, WorkflowConditionSource } from "@paperclipai/shared";

/**
 * [목적] Stage 4 workflow-core-client-s4 strict Rust SSOT wiring 검증.
 *   - PAPERCLIP_WORKFLOW_CORE_BIN 미설정 → workspace Rust binary auto-resolution.
 *   - canned bin → Rust binary 가 직접 호출됨을 rust-arm marker 로 증명.
 *   - missing/relative/bad JSON/bad shape/non-zero exit → TS fallback 없이 fail-closed throw.
 *   - 시맨틱 에러(waitable/evaluation_failed)는 fallback 없이 그대로 전파.
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rustBin = path.join(repoRoot, "crates/workflow-core/target/release/paperclip-workflow-core");

let dir: string;
let okEvalBin: string;
let waitableBin: string;
let evalFailBin: string;
let wrongShapeBin: string;
let wrongIdBin: string;
let garbageBin: string;
let failingBin: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/workflow-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "wf-core-s4-"));
  okEvalBin = await writeBin("ok-eval", 'cat >/dev/null; echo \'{"outcome":true,"results":[true]}\'');
  waitableBin = await writeBin("waitable", 'cat >/dev/null; echo \'{"error":{"code":"waitable_type_mismatch","message":"Workflow IF condition failed: rust-side mismatch","sourceStepId":"rust-step","sourceTitle":"rust.json"}}\'');
  evalFailBin = await writeBin("eval-fail", 'cat >/dev/null; echo \'{"error":{"code":"evaluation_failed","message":"Workflow IF condition failed: rust boom"}}\'');
  wrongShapeBin = await writeBin("wrong-shape", 'cat >/dev/null; echo "{}"');
  wrongIdBin = await writeBin("wrong-id", 'cat >/dev/null; echo \'{"items":[{"id":"WRONG","eligible":false,"reason":"disabled"}]}\'');
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  failingBin = await writeBin("failing", "cat >/dev/null; echo 'boom' >&2; exit 1");
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", undefined);
  vi.stubEnv("WORKFLOW_CORE_RUST", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ── evaluate-conditions fixtures ─────────────────────────────────────

const wpSrc = (stepId: string, jsonPath = "$") =>
  ({ kind: "work_product_json", stepId, path: jsonPath, title: `${stepId}.json` }) as const;

function cond(over: Record<string, unknown>) {
  return { source: wpSrc("p1"), dataType: "string", operator: "equals", rightValue: "x", ...over };
}

function groupOf(conditions: Array<Record<string, unknown>>, combinator: "all" | "any" = "all") {
  return { combinator, conditions } as unknown as WorkflowConditionGroup;
}

function resolverFor(roots: ReadonlyMap<unknown, unknown>) {
  return (source: WorkflowConditionSource) => roots.get(source);
}

const srcA = wpSrc("pa", "$.status");
const srcB = wpSrc("pb", "$.n");
const conditions = [
  cond({ source: srcA, operator: "starts_with", rightValue: "sel" }),
  cond({ source: srcB, dataType: "number", operator: "greater_than", rightValue: 4 }),
];
const roots = new Map<unknown, unknown>([[srcA, { status: "selected" }], [srcB, { n: 5 }]]);

describe("evaluateConditionsWithNodeFallback", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_WORKFLOW_CORE_BIN is unset", async () => {
    const group = groupOf(conditions);
    const resolveSource = resolverFor(roots);
    expect(await evaluateConditionsWithNodeFallback({ group, resolveSource }))
      .toEqual(evaluateWorkflowConditionGroup({ group, resolveSource }));
  });

  it("explicit PAPERCLIP_WORKFLOW_CORE_BIN override works", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin);
    const group = groupOf(conditions);
    const resolveSource = resolverFor(roots);
    expect(await evaluateConditionsWithNodeFallback({ group, resolveSource }))
      .toEqual(evaluateWorkflowConditionGroup({ group, resolveSource }));
  });

  it("canned bin proves the Rust binary is invoked directly", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", okEvalBin);
    const srcC = wpSrc("pc", "$.status");
    const group = groupOf([cond({ source: srcC, operator: "starts_with", rightValue: "sel" })]);
    const resolveSource = resolverFor(new Map([[srcC, { status: "nope" }]]));
    expect(evaluateWorkflowConditionGroup({ group, resolveSource })).toEqual({ outcome: false, results: [false] });
    expect(await evaluateConditionsWithNodeFallback({ group, resolveSource })).toEqual({ outcome: true, results: [true] });
  });

  it("legacy WORKFLOW_CORE_RUST gate flags do not re-enable a TS fallback", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", okEvalBin);
    const srcC = wpSrc("pc", "$.status");
    const group = groupOf([cond({ source: srcC })]);
    const resolveSource = resolverFor(new Map([[srcC, { status: "nope" }]]));
    for (const flag of ["", "0", "yes"]) {
      vi.stubEnv("WORKFLOW_CORE_RUST", flag);
      expect(await evaluateConditionsWithNodeFallback({ group, resolveSource })).toEqual({ outcome: true, results: [true] });
    }
  });

  it("waitable_type_mismatch propagates as WorkProductConditionWaitableError without fallback", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", waitableBin);
    const srcW = wpSrc("real");
    const group = groupOf([cond({ source: srcW, dataType: "number" })]);
    await expect(evaluateConditionsWithNodeFallback({ group, resolveSource: resolverFor(new Map([[srcW, "x"]])) }))
      .rejects.toSatisfy((err) =>
        err instanceof WorkProductConditionWaitableError
        && err.sourceStepId === "rust-step"
        && err.sourceTitle === "rust.json"
        && err.message === "Workflow IF condition failed: rust-side mismatch");
  });

  it("evaluation_failed propagates as a plain Error without fallback", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", evalFailBin);
    const group = groupOf(conditions);
    const promise = evaluateConditionsWithNodeFallback({ group, resolveSource: resolverFor(roots) });
    await expect(promise).rejects.toThrowError("Workflow IF condition failed: rust boom");
    await expect(promise).rejects.toSatisfy((err) => !(err instanceof WorkProductConditionWaitableError));
  });

  it("fails closed on wrong response shape", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    const group = groupOf(conditions);
    await expect(evaluateConditionsWithNodeFallback({ group, resolveSource: resolverFor(roots) }))
      .rejects.toThrow(/\[workflow-core\] bad_shape \(evaluate-conditions\)/);
  });

  it("fails closed on non-JSON stdout", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", garbageBin);
    const group = groupOf(conditions);
    await expect(evaluateConditionsWithNodeFallback({ group, resolveSource: resolverFor(roots) }))
      .rejects.toThrow(/\[workflow-core\] bad_json \(evaluate-conditions\)/);
  });

  it("fails closed on non-zero exit and passes stderr through", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", failingBin);
    const group = groupOf(conditions);
    await expect(evaluateConditionsWithNodeFallback({ group, resolveSource: resolverFor(roots) }))
      .rejects.toThrow(/boom/);
  });

  it("fails closed on missing binary path", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", path.join(dir, "does-not-exist"));
    const group = groupOf(conditions);
    await expect(evaluateConditionsWithNodeFallback({ group, resolveSource: resolverFor(roots) }))
      .rejects.toThrow(/\[workflow-core\] spawn_error \(evaluate-conditions\)/);
  });

  it("fails closed on relative or blank non-empty env paths", async () => {
    const group = groupOf(conditions);
    for (const invalid of ["relative/paperclip-workflow-core", "   "]) {
      vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", invalid);
      await expect(evaluateConditionsWithNodeFallback({ group, resolveSource: resolverFor(roots) }))
        .rejects.toThrow(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN/);
    }
  });

  it("readRestrictedJsonPath stays in TS — path errors beat a canned Rust success", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", okEvalBin);
    const srcP = wpSrc("p9", "$.[bad");
    const group = groupOf([cond({ source: srcP })]);
    await expect(evaluateConditionsWithNodeFallback({ group, resolveSource: resolverFor(new Map([[srcP, {}]])) }))
      .rejects.toThrowError('Workflow IF condition failed: invalid JSON path "$.[bad"');
  });
});

// ── classify-retry-batch fixtures ────────────────────────────────────

function retryItem(over: Record<string, unknown>): WorkflowRetryBatchClassifyItem {
  return {
    id: "sr",
    policy: { enabled: true, maxRetries: 3, delaySeconds: 30, backoff: "linear", jitter: false },
    stepRunStatus: "failed",
    retryCount: 0,
    isControlNode: false,
    stepTypeSupported: true,
    isQaStep: false,
    qaRequestChanges: false,
    recoveryActive: false,
    ...over,
  };
}

describe("classifyRetryBatchWithNodeFallback", () => {
  const nowIso = "2026-11-20T00:00:00.000Z";
  const items: WorkflowRetryBatchClassifyItem[] = [
    retryItem({
      id: "ok",
      policy: { enabled: true, maxRetries: 3, delaySeconds: 30, backoff: "linear", jitter: true },
      jitterRandom: 0.5, // factor 0.8+0.5*0.4 = 1.0 → delay 30
      metadata: {
        toolResult: { x: 1 },
        keep: "me",
        workflowRetryAttempts: [{ retryNumber: 0, failedAt: "2026-11-19T00:00:00Z", errorSummary: "Bearer abc123token" }],
      },
      sourceRequestId: "req-1",
      sourceCompletedAt: "2026-11-19T23:59:59.000Z",
      errorSummary: "Authorization: Bearer abc",
    }),
    retryItem({ id: "control", isControlNode: true }),
    retryItem({ id: "disabled", policy: undefined, policySource: { onFailure: "abort_workflow" } }),
    retryItem({ id: "exhausted", retryCount: 3 }),
    retryItem({ id: "qa", isQaStep: true, qaRequestChanges: true }),
    retryItem({ id: "recovery", recoveryActive: true }),
    retryItem({ id: "unsupported", stepTypeSupported: false }),
    retryItem({ id: "status", stepRunStatus: "pending" }),
  ];

  it("returns [] for an empty batch without spawning", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    expect(await classifyRetryBatchWithNodeFallback({ items: [] })).toEqual([]);
  });

  it("auto-resolved live Rust arm produces the expected decisions and patches", async () => {
    const rustArm = await classifyRetryBatchWithNodeFallback({ items, nowIso });

    const ok = rustArm.find((r) => r.id === "ok");
    if (ok?.eligible !== true) throw new Error("expected eligible ok result");
    expect(ok).toMatchObject({ retryNumber: 1, maxRetries: 3, delaySeconds: 30 });
    expect(ok.retryMetadata.nextEligibleAt).toBe("2026-11-20T00:00:30.000Z");
    expect(ok.retryMetadata.lastErrorSummary).toBe("[REDACTED]");
    expect(ok.metadata).not.toHaveProperty("toolResult");
    expect(ok.metadata.keep).toBe("me");
    expect(ok.metadata.workflowRetryAttempts).toHaveLength(2);

    const reasonById = new Map(
      rustArm.filter((r) => !r.eligible).map((r) => [r.id, r.reason] as const),
    );
    expect(reasonById).toEqual(new Map([
      ["control", "control_node"],
      ["disabled", "disabled"],
      ["exhausted", "exhausted"],
      ["qa", "qa_rework"],
      ["recovery", "recovery_active"],
      ["unsupported", "unsupported_step"],
      ["status", "malformed_state"],
    ]));
  });

  it("fails closed when the helper is unavailable", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", path.join(dir, "does-not-exist"));
    await expect(classifyRetryBatchWithNodeFallback({ items: [items[0]], nowIso }))
      .rejects.toThrow(/\[workflow-core\] spawn_error \(classify-retry-batch\)/);
  });

  it("fails closed on bad shape and id-echo mismatches", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongShapeBin);
    await expect(classifyRetryBatchWithNodeFallback({ items: [items[0]], nowIso }))
      .rejects.toThrow(/\[workflow-core\] bad_shape \(classify-retry-batch\)/);
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", wrongIdBin);
    await expect(classifyRetryBatchWithNodeFallback({ items: [items[0]], nowIso }))
      .rejects.toThrow(/\[workflow-core\] bad_shape \(classify-retry-batch\)/);
  });
});
