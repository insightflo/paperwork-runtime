// P0-13: stdout/stderr/dispatch summary 는 진단 텍스트일 뿐 retry 권한이 아니다.
// retry/admission 분류는 versioned producer failure code 또는 내구 dispatch/attempt 사실만 사용한다.
import { describe, expect, it } from "vitest";
import type { workflowStepRuns } from "@paperclipai/db";
import { classifyToolStepFailure, decideToolStepRetryEligibility } from "../services/missions/tool-step-failure.js";

const step = { id: "collect", type: "tool", toolNames: ["collect-feed"] };
function stepRun(metadata: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  return {
    id: "step-run", workflowRunId: "run", stepId: "collect", status: "failed", retryCount: 0,
    executionGeneration: 0, completedAt: new Date("2026-01-01T00:00:00Z"), lastDispatchRequestId: "req",
    lastDispatchErrorSummary: null, metadata, ...patch,
  } as typeof workflowStepRuns.$inferSelect;
}
const typedFailure = (code: string, retryability: "transient" | "permanent") => ({
  schemaVersion: 1, code, retryability,
});

describe("tool step failure typed retry authority", () => {
  it("does not retry when a permanent typed failure merely has timeout text in stderr", () => {
    const row = stepRun({ toolResult: {
      success: false, exitCode: 2, stderr: "provider timeout while reading input",
      failure: typedFailure("input_contract", "permanent"),
    } });
    const decision = decideToolStepRetryEligibility(step, row);
    expect(decision.classification.className).toBe("input_contract");
    expect(decision.automaticRetry).toBe(false);
    expect(decision.retryCeiling).toBe(0);
  });

  it("allows a bounded retry for a versioned transient timeout code even when stderr mentions auth tokens", () => {
    const row = stepRun({ toolResult: {
      success: false, exitCode: 75, stderr: "token timeout diagnostic noise",
      failure: typedFailure("timeout", "transient"),
    } });
    const decision = decideToolStepRetryEligibility({ ...step, maxRetries: 1 }, row);
    expect(decision.classification.className).toBe("timeout");
    expect(decision.automaticRetry).toBe(true);
    expect(decision.retryCeiling).toBe(1);
  });

  it("keeps output-only timeout text diagnostic and does not authorize automatic retry", () => {
    const row = stepRun({ toolResult: { success: false, exitCode: 1, stderr: "operation timed out" } });
    const decision = decideToolStepRetryEligibility(step, row);
    expect(decision.automaticRetry).toBe(false);
    expect(decision.retryCeiling).toBe(0);
  });

  it("defaults an unrecognized dispatch error to no automatic retry", () => {
    const row = stepRun({ toolInvocation: { dispatchError: "totally unrecognized infrastructure fault" } });
    const decision = decideToolStepRetryEligibility({ ...step, onFailure: "retry", maxRetries: 2 }, row);
    expect(decision.classification.className).toBe("dispatch_failure");
    expect(decision.automaticRetry).toBe(false);
    expect(decision.retryCeiling).toBe(0);
  });

  it("preserves an explicit zero retry cap even for a typed transient failure", () => {
    const row = stepRun({ toolResult: { success: false, failure: typedFailure("timeout", "transient") } });
    const decision = decideToolStepRetryEligibility({ ...step, maxRetries: 0 }, row);
    expect(decision.automaticRetry).toBe(true);
    expect(decision.retryCeiling).toBe(0);
  });

  it("ignores malformed or inconsistent producer failure objects", () => {
    const row = stepRun({ toolResult: {
      success: false, exitCode: 1,
      failure: { schemaVersion: 1, code: "timeout", retryability: "permanent" },
    } });
    const decision = decideToolStepRetryEligibility(step, row);
    expect(decision.classification.className).toBe("tool_bug_or_unknown");
    expect(decision.automaticRetry).toBe(false);
  });
});
