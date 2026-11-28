import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runInsideDbTransaction } from "../services/workflow/workflow-core-tx-guard.js";
import {
  applyStepAttribution,
  assertAdvisorCheckpointAllowsProgress,
  evaluateDispatchRoute,
  HARNESS_SUBCOMMANDS,
  requiredAdvisorGate,
  validateAdvisorCheckpoint,
  WorkflowHarnessAdvisorBlockedError,
  type HarnessAdvisorCheckpointRejectionReason,
  type HarnessSuccessRatePrior,
  type HarnessStepVerdictAttribution,
} from "../services/workflow/workflow-harness-rust-client.js";
import {
  createCannedBinDir,
  findCargoBin,
  resolveOrBuildWorkflowCoreBinary,
  type CannedBinDir,
} from "./helpers/workflow-harness-rust-fixture.js";

/**
 * [목적] workflow-harness-rust-client 의 strict Rust SSOT wiring 을 검증한다.
 *   - env 미설정 → resolveRustBinary 자동 해석, 상대경로·없는 bin·비정상 종료·비JSON·shape 불일치 → fail-closed reject.
 *   - WORKFLOW_CORE_RUST=0 는 더 이상 게이트가 아니며 tx 내부 스폰 금지는 유지된다.
 *   - live bin 그룹은 harness_gate 의 실제 라우팅/자문/EWMA 계약을 검증한다.
 */

const cargoBin = findCargoBin();
let rustBin = "";

const ROUTE_INPUT = { successProbability: 0.94, riskLevel: "low", consecutiveErrors: 0 } as const;
const GATE_INPUT = { planPendingApproval: false, consecutiveErrors: 0, verifierPassed: false } as const;
const PASS_CP = { schemaVersion: 1, runId: "run-1", gate: "g3_pre_closeout", verdict: { decision: "pass" } };
const PASS_DOC = { schemaVersion: 1, runId: "run-1", gate: "g3_pre_closeout", decision: "pass" };
const CHALLENGE_CP = { schemaVersion: 1, runId: "run-1", gate: "g2_second_error", verdict: { decision: "challenge", reason: "P0" } };
const PRIOR: HarnessSuccessRatePrior = { ewmaSuccess: 0, ewmaFail: 0, rawSamples: 0, consecutiveErrors: 0 };
const ATTR: HarnessStepVerdictAttribution = { runId: "run-1", stepRunId: "step-1", outcome: "ok", verdictPass: null, stallDetected: false, durationMs: 1_234 };

/** [서브커맨드, 브리지 호출] — 같은 canned 응답을 4개 서브커맨드에 먹인다. */
const CALLS: [string, () => Promise<unknown>][] = [
  ["evaluate-dispatch-route", () => evaluateDispatchRoute({ ...ROUTE_INPUT })],
  ["advisor-required-gate", () => requiredAdvisorGate({ ...GATE_INPUT })],
  ["advisor-checkpoint", () => validateAdvisorCheckpoint({ ...PASS_DOC })],
  ["apply-step-attribution", () => applyStepAttribution(PRIOR, ATTR)],
];

let fx: CannedBinDir;

beforeAll(async () => {
  fx = await createCannedBinDir("wf-harness-");
  rustBin = resolveOrBuildWorkflowCoreBinary(cargoBin);
}, 240_000);

afterAll(() => fx.cleanup());

beforeEach(async () => {
  await writeFile(fx.countFile, "", "utf8");
  vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", fx.cannedBin);
  vi.stubEnv("WF_HARNESS_SPAWN_COUNT", fx.countFile);
  vi.stubEnv("WF_HARNESS_CANNED", "{}");
});

afterEach(() => vi.unstubAllEnvs());

describe("workflow-harness-rust-client: strict Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_WORKFLOW_CORE_BIN is unset", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", "");
    expect(await evaluateDispatchRoute({ ...ROUTE_INPUT })).toEqual({
      route: "sharp", sharpThreshold: 0.7, forcedReason: null,
    });
    expect(await requiredAdvisorGate({ ...GATE_INPUT, verifierPassed: true })).toBe("g3_pre_closeout");
    expect(await fx.spawnCount()).toBe(0);
  });

  it("WORKFLOW_CORE_RUST=0 is not a fallback gate anymore", async () => {
    vi.stubEnv("WORKFLOW_CORE_RUST", "0");
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ gate: null }));
    await expect(requiredAdvisorGate({ ...GATE_INPUT })).resolves.toBeNull();
    expect(await fx.spawnCount()).toBe(1);
  });

  it("relative env path rejects every subcommand without spawning", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", "paperclip-workflow-core");
    for (const [name, run] of CALLS) {
      await expect(run(), name).rejects.toThrow(/Invalid PAPERCLIP_WORKFLOW_CORE_BIN/);
    }
    expect(await fx.spawnCount()).toBe(0);
  });

  it("inside a marked DB transaction rejects workflow_core_in_transaction without spawning", async () => {
    for (const [name, run] of CALLS) {
      await expect(runInsideDbTransaction(run), name).rejects.toThrow(/workflow_core_in_transaction/);
    }
    expect(await fx.spawnCount()).toBe(0);
  });

  it("missing binary, non-zero exit and non-JSON stdout all reject (never a default value)", async () => {
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", path.join(fx.dir, "does-not-exist"));
    await expect(CALLS[0][1]()).rejects.toThrow(/spawn_error \(evaluate-dispatch-route\)/);
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", fx.exitBin);
    await expect(CALLS[0][1]()).rejects.toThrow(/boom/);
    vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", fx.garbageBin);
    for (const [name, run] of CALLS) {
      await expect(run(), name).rejects.toThrow(`[workflow-core] bad_json (${name})`);
    }
  });

  it("wrong-shape stdout ({}) rejects on all four subcommands", async () => {
    for (const [name, run] of CALLS) await expect(run(), name).rejects.toThrow(/bad_shape/);
    expect(await fx.spawnCount()).toBe(CALLS.length);
  });

  it("advisor-checkpoint: Rust allowsProgress flag contradicting the verdict/schema is rejected, not trusted", async () => {
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ valid: true, allowsProgress: true, checkpoint: CHALLENGE_CP }));
    await expect(validateAdvisorCheckpoint(PASS_DOC)).rejects.toThrow(/workflow_core_advisor_checkpoint_bad_shape/);
    await expect(assertAdvisorCheckpointAllowsProgress(PASS_DOC)).rejects.toThrow(/workflow_core_advisor_checkpoint_bad_shape/);
    for (const bad of [
      { valid: false, allowsProgress: true, error: "missing_run_id" },
      { valid: true, allowsProgress: true, checkpoint: { schemaVersion: 2 } },
      { valid: true, allowsProgress: true, checkpoint: { ...PASS_DOC, verdict: { decision: "pass", reason: "x" } } },
      { valid: true, allowsProgress: true, checkpoint: { ...PASS_DOC, gate: "g9", verdict: { decision: "pass" } } },
      { valid: true, allowsProgress: "true", checkpoint: { ...PASS_DOC, verdict: { decision: "pass" } } },
    ]) {
      vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify(bad));
      await expect(validateAdvisorCheckpoint(PASS_DOC), JSON.stringify(bad)).rejects.toThrow(/bad_shape/);
    }
  });

  it("advisor-checkpoint: invalid document (valid:false) passes through as blocked with its reason code", async () => {
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ valid: false, allowsProgress: false, error: "unsupported_schema_version" }));
    expect(await validateAdvisorCheckpoint({ ...PASS_DOC, schemaVersion: 2 })).toEqual({
      valid: false, allowsProgress: false, error: "unsupported_schema_version",
    });
    await expect(assertAdvisorCheckpointAllowsProgress({ ...PASS_DOC, schemaVersion: 2 })).rejects.toMatchObject({
      reason: "unsupported_schema_version", checkpoint: null,
    });
    await expect(assertAdvisorCheckpointAllowsProgress({ ...PASS_DOC, schemaVersion: 2 })).rejects.toBeInstanceOf(WorkflowHarnessAdvisorBlockedError);
  });

  it("advisor-checkpoint: valid challenge is valid but blocked; pass passes the assert helper", async () => {
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ valid: true, allowsProgress: false, checkpoint: CHALLENGE_CP }));
    expect(await validateAdvisorCheckpoint(PASS_DOC)).toMatchObject({ valid: true, allowsProgress: false });
    await expect(assertAdvisorCheckpointAllowsProgress(PASS_DOC)).rejects.toMatchObject({
      name: "WorkflowHarnessAdvisorBlockedError", reason: "P0", checkpoint: { runId: "run-1" },
    });
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ valid: true, allowsProgress: true, checkpoint: PASS_CP }));
    expect(await assertAdvisorCheckpointAllowsProgress(PASS_DOC)).toEqual(PASS_CP);
  });

  it("route/attribution/gate responses violating Rust invariants are rejected", async () => {
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ route: "escalate_advisor", sharpThreshold: 0.7, forcedReason: null }));
    await expect(CALLS[0][1]()).rejects.toThrow(/workflow_core_dispatch_route_bad_shape/);
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ route: "sharp", sharpThreshold: 1.5, forcedReason: null }));
    await expect(CALLS[0][1]()).rejects.toThrow(/bad_shape/);
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ gate: "g4" }));
    await expect(CALLS[1][1]()).rejects.toThrow(/workflow_core_advisor_gate_bad_shape/);
    const update = { runId: "run-1", stepRunId: "step-1", recorded: true, weight: 1, prior: PRIOR };
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ ...update, kind: "isolated" }));
    await expect(CALLS[3][1]()).rejects.toThrow(/workflow_core_step_attribution_bad_shape/);
    vi.stubEnv("WF_HARNESS_CANNED", JSON.stringify({ ...update, kind: "success", recorded: false }));
    await expect(CALLS[3][1]()).rejects.toThrow(/bad_shape/);
  });

  it("exposes exactly the four harness_gate subcommands", () => {
    expect(HARNESS_SUBCOMMANDS).toEqual(["evaluate-dispatch-route", "advisor-required-gate", "advisor-checkpoint", "apply-step-attribution"]);
  });
});

describe("workflow-harness-rust-client: live paperclip-workflow-core (harness_gate)", () => {
  beforeEach(() => vi.stubEnv("PAPERCLIP_WORKFLOW_CORE_BIN", rustBin));

  const route = (p: number, risk: "low" | "medium" | "high", errors: number, sharpThreshold?: number | null) =>
    evaluateDispatchRoute({ successProbability: p, riskLevel: risk, consecutiveErrors: errors, sharpThreshold });
  const prior = (ewmaSuccess: number, ewmaFail: number, rawSamples: number, consecutiveErrors: number): HarnessSuccessRatePrior => ({ ewmaSuccess, ewmaFail, rawSamples, consecutiveErrors });
  const attr = (outcome: string, verdictPass: boolean | null, extra: Partial<HarnessStepVerdictAttribution> = {}): HarnessStepVerdictAttribution => ({ ...ATTR, outcome, verdictPass, ...extra });
  const SHARP_DEFAULT = { route: "sharp", sharpThreshold: 0.7, forcedReason: null };
  const SPLIT_DEFAULT = { route: "split", sharpThreshold: 0.7, forcedReason: null };
  const ESCALATE_DEFAULT = { route: "escalate_advisor", sharpThreshold: 0.7, forcedReason: "consecutive_errors>=2" };

  it("evaluate-dispatch-route: sharp only for low risk at/above θ, second consecutive error forces advisor", async () => {
    expect(await route(0.94, "low", 0)).toEqual(SHARP_DEFAULT);
    expect((await route(0.7, "low", 0)).route).toBe("sharp");
    for (const [p, risk] of [[0.6999, "low"], [1, "medium"], [1, "high"], [0.5, "low"], [1.01, "low"], [-0.01, "low"]] as const) {
      expect(await route(p, risk, 0), `${p}/${risk}`).toEqual(SPLIT_DEFAULT);
    }
    expect((await route(0.9, "low", 1)).route).toBe("sharp");
    for (const [p, risk] of [[1, "low"], [0, "high"], [1.01, "low"]] as const) {
      expect(await route(p, risk, 2), `${p}/${risk}`).toEqual(ESCALATE_DEFAULT);
    }
    expect((await route(1, "low", 3)).route).toBe("escalate_advisor");
  });

  it("evaluate-dispatch-route: dynamic threshold honored, invalid threshold falls back to 0.70", async () => {
    expect(await route(0.94, "low", 0, 0.95)).toEqual({ route: "split", sharpThreshold: 0.95, forcedReason: null });
    expect((await route(0.94, "low", 0, 0.5)).route).toBe("sharp");
    for (const bad of [0, -0.1, 1.5, null, undefined]) {
      expect(await route(0.94, "low", 0, bad), String(bad)).toEqual(SHARP_DEFAULT);
    }
  });

  it("malformed input exits non-zero and fails closed, never producing a decision", async () => {
    await expect(evaluateDispatchRoute({ ...ROUTE_INPUT, riskLevel: "critical" as never })).rejects.toThrow(/unknown variant/);
    await expect(evaluateDispatchRoute({ ...ROUTE_INPUT, successProbability: "x" as never })).rejects.toThrow(/invalid type/);
    await expect(evaluateDispatchRoute({ ...ROUTE_INPUT, consecutiveErrors: -1 })).rejects.toThrow(/invalid value/);
    await expect(validateAdvisorCheckpoint(undefined)).rejects.toThrow(/EOF while parsing/);
    await expect(applyStepAttribution(prior(1, 1, 3, -1), attr("ok", null))).rejects.toThrow(/invalid value/);
    await expect(applyStepAttribution(PRIOR, attr("ok", null, { durationMs: -1 }))).rejects.toThrow(/invalid value/);
  });

  it("advisor-required-gate: G2 > G1 > G3 precedence, none when no trigger, agrees with route escalation", async () => {
    const gate = (planPendingApproval: boolean, consecutiveErrors: number, verifierPassed: boolean) =>
      requiredAdvisorGate({ planPendingApproval, consecutiveErrors, verifierPassed });
    const cases = [
      [false, 0, false, null], [false, 1, false, null], [true, 0, false, "g1_pre_plan"], [false, 2, false, "g2_second_error"],
      [false, 0, true, "g3_pre_closeout"], [true, 2, true, "g2_second_error"], [false, 2, true, "g2_second_error"], [true, 1, true, "g1_pre_plan"],
    ] as const;
    for (const [plan, errors, verifier, expected] of cases) {
      expect(await gate(plan, errors, verifier), JSON.stringify([plan, errors, verifier])).toBe(expected);
    }
    for (const errors of [0, 1, 2, 5]) {
      const escalated = (await route(1, "low", errors)).route === "escalate_advisor";
      expect(await gate(false, errors, false) === "g2_second_error").toBe(escalated);
    }
  });

  it("advisor-checkpoint: valid pass/challenge documents normalize runId and reason", async () => {
    expect(await validateAdvisorCheckpoint({ ...PASS_DOC, runId: " run-1 " })).toEqual({ valid: true, allowsProgress: true, checkpoint: PASS_CP });
    expect(await validateAdvisorCheckpoint({ ...PASS_DOC, gate: "g2_second_error", decision: "challenge", reason: "  P0  " }))
      .toEqual({ valid: true, allowsProgress: false, checkpoint: CHALLENGE_CP });
    await expect(assertAdvisorCheckpointAllowsProgress({ ...PASS_DOC, decision: "challenge", reason: "P0" }))
      .rejects.toMatchObject({ name: "WorkflowHarnessAdvisorBlockedError", reason: "P0", checkpoint: { runId: "run-1" } });
    expect(await validateAdvisorCheckpoint({ ...PASS_DOC, decision: "challenge", reason: "   " }))
      .toMatchObject({ valid: true, allowsProgress: false, checkpoint: { verdict: { decision: "challenge", reason: "unspecified" } } });
    expect(await assertAdvisorCheckpointAllowsProgress(PASS_DOC)).toEqual(PASS_CP);
  });

  it("advisor-checkpoint: invalid documents fail closed with a reason code and never allow progress", async () => {
    const cases: [unknown, HarnessAdvisorCheckpointRejectionReason][] = [
      [{ schemaVersion: 1, runId: "r", gate: "g2_second_error", decision: "challenge" }, "invalid_advisor_verdict"],
      [{ schemaVersion: 1, runId: "r", gate: "g2_second_error", decision: "challenge", reason: 7 }, "invalid_advisor_verdict"],
      [{ schemaVersion: 1, runId: "r", gate: "g1_pre_plan", decision: "human" }, "invalid_advisor_verdict"],
      [{ schemaVersion: 1, runId: "r", gate: "g1_pre_plan" }, "invalid_advisor_verdict"],
      [{ schemaVersion: 2, runId: "r", gate: "g1_pre_plan", decision: "pass" }, "unsupported_schema_version"],
      [{ runId: "r", gate: "g1_pre_plan", decision: "pass" }, "unsupported_schema_version"],
      [{ schemaVersion: 1, runId: "  ", gate: "g1_pre_plan", decision: "pass" }, "missing_run_id"],
      [{ schemaVersion: 1, gate: "g1_pre_plan", decision: "pass" }, "missing_run_id"],
      [{ schemaVersion: 1, runId: "r", gate: "g9", decision: "pass" }, "unknown_gate"],
      [{ schemaVersion: 1, runId: "r", gate: "G1_PRE_PLAN", decision: "pass" }, "unknown_gate"],
      [{ schemaVersion: 1, runId: "r", decision: "pass" }, "unknown_gate"],
      [{ schemaVersion: 1, runId: "r", gate: "g1_pre_plan", decision: "pass", extra: 1 }, "unrecognized_key"],
      ["pass", "not_an_object"], [null, "not_an_object"], [[], "not_an_object"],
      [["advisor:pass"], "not_an_object"], [7, "not_an_object"],
    ];
    for (const [doc, error] of cases) {
      expect(await validateAdvisorCheckpoint(doc), JSON.stringify(doc)).toEqual({ valid: false, allowsProgress: false, error });
      const blocked = assertAdvisorCheckpointAllowsProgress(doc);
      await expect(blocked).rejects.toBeInstanceOf(WorkflowHarnessAdvisorBlockedError);
      await expect(blocked).rejects.toMatchObject({ reason: error, checkpoint: null });
    }
  });

  it("apply-step-attribution: success/rework/verifier-fail update the EWMA prior with the dgate constants", async () => {
    const ok = await applyStepAttribution(prior(1, 1, 3, 1), attr("ok", null));
    expect(ok).toMatchObject({ runId: "run-1", stepRunId: "step-1", kind: "success", recorded: true, weight: 1, prior: { rawSamples: 4, consecutiveErrors: 0 } });
    expect(ok.prior.ewmaSuccess).toBeCloseTo(1.92, 12);
    expect(ok.prior.ewmaFail).toBeCloseTo(0.92, 12);
    expect(await applyStepAttribution(prior(1, 1, 3, 0), attr("completed", true))).toMatchObject({ kind: "success", weight: 1 });
    expect((await applyStepAttribution(PRIOR, attr(" OK ", null))).kind).toBe("success");
    const rejected = await applyStepAttribution(prior(2, 1, 4, 0), attr("ok", false));
    expect(rejected).toMatchObject({ kind: "failed", recorded: true, weight: 2, prior: { rawSamples: 5, consecutiveErrors: 1 } });
    expect(rejected.prior.ewmaSuccess).toBeCloseTo(1.84, 12);
    expect(rejected.prior.ewmaFail).toBeCloseTo(2.92, 12);
    expect(await applyStepAttribution(PRIOR, attr("fail", false))).toMatchObject({ kind: "failed", weight: 2 });
    expect(await applyStepAttribution(PRIOR, attr("fail", null))).toMatchObject({ kind: "failed", weight: 1 });
    expect(await applyStepAttribution(PRIOR, attr("error", true))).toMatchObject({ kind: "failed", weight: 1 });
    expect(await applyStepAttribution(prior(1, 0, 1, 1), attr("rework", null))).toMatchObject({ kind: "rework", recorded: true, weight: 1, prior: { consecutiveErrors: 2 } });
    const stalled = await applyStepAttribution(prior(1, 0, 1, 0), attr("ok", true, { stallDetected: true }));
    expect(stalled).toMatchObject({ kind: "stalled", recorded: true, weight: 1, prior: { consecutiveErrors: 1 } });
    expect(stalled.prior.ewmaFail).toBeCloseTo(1, 12);
  });

  it("apply-step-attribution: environmental/unrecognized/unbound outcomes are not recorded (prior unchanged)", async () => {
    const before = prior(1, 1, 3, 2);
    const notRecorded = (kind: string) => ({ runId: "run-1", stepRunId: "step-1", kind, recorded: false, weight: 0, prior: before });
    for (const outcome of ["config_error", "interrupted", "rerouted", "skipped"]) {
      expect(await applyStepAttribution(before, attr(outcome, false)), outcome).toEqual(notRecorded("isolated"));
    }
    expect(await applyStepAttribution(before, attr("banana", null))).toEqual(notRecorded("unrecognized"));
    const unbound = await applyStepAttribution(before, attr("ok", null, { runId: " " }));
    expect(unbound).toEqual({ runId: " ", stepRunId: "step-1", kind: "success", recorded: false, weight: 0, prior: before });
    await expect(applyStepAttribution(before, attr("ok", null, { stepRunId: "" })))
      .resolves.toMatchObject({ kind: "success", recorded: false, weight: 0, prior: before });
  });
});
