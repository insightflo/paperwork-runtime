import { describe, expect, it, vi } from "vitest";
import {
  buildConcurrencyAlertPayload,
  compactConcurrencyAlertSummary,
} from "../services/heartbeat-alert-payload.js";
import {
  buildDispatchSettleComment,
  compactDispatchFailureExcerpt,
} from "../services/heartbeat-dispatch-settle.js";
import {
  compactWakeupFailureError,
  failWakeupForFailedHeartbeat,
} from "../services/heartbeat-wakeup-failure.js";

function savingsPercent(original: string, compacted: string): number {
  return ((original.length - compacted.length) / original.length) * 100;
}

describe("P0 hot-path compaction wiring v4", () => {
  it("leaves small dispatch failure excerpts unchanged", () => {
    const small = [
      "Error: adapter quota exhausted",
      "    at dispatch (/app/server/src/services/heartbeat.ts:100:5)",
      "receipt=rcp-small-1 marker=[keep-me]",
    ].join("\n");

    expect(compactDispatchFailureExcerpt(small)).toBe(small);
  });

  it("compacts oversized dispatch failure excerpts deterministically", () => {
    const frames = Array.from({ length: 28 }, (_, index) =>
      `    at dependencyFrame${index} (/app/node_modules/pkg/index.js:${index + 1}:1)`);
    const oversized = [
      "Error: dispatch failed",
      ...frames,
      "receipt=rcp-dispatch-final",
    ].join("\n");

    const first = compactDispatchFailureExcerpt(oversized);
    const second = compactDispatchFailureExcerpt(oversized);

    expect(first).toBe(second);
    expect(first.length).toBe(81);
    expect(first).toContain("Error: dispatch failed");
    expect(first).toContain("receipt=rcp-dispatch-final");
    expect(first).toContain("28 stack frames omitted");
    expect(first).not.toContain("node_modules");
    expect(savingsPercent(oversized, first)).toBeGreaterThan(90);
  });

  it("uses the compacted excerpt in the dispatch settlement comment", () => {
    const oversized = `Error: dispatch failed\n${"x".repeat(1800)}`;

    const comment = buildDispatchSettleComment({
      run: {
        id: "run-1",
        status: "failed",
        error: oversized,
        stderrExcerpt: null,
        stdoutExcerpt: null,
      } as never,
      stepRunId: "step-1",
      errorSummary: "dispatch failed",
    });

    expect(comment).toContain("### Failure excerpt");
    expect(comment).toContain("...[truncated]");
    expect(comment).toContain("`run-1`");
    expect(comment).not.toContain("x".repeat(1800));
  });

  it("leaves normal alert summaries and payload identity fields unchanged", () => {
    const summary = "receipt=rcp-alert-1 marker=[keep-me] {\"safe\":true} target=target-1";
    const input = {
      companyId: "company-1",
      kind: "queue_starvation" as const,
      severity: "critical" as const,
      targetId: "agent/shared workspace?&=한글",
      targetLabel: "대상 1",
      summary,
      occurredAtIso: "2026-11-28T12:34:56.000Z",
    };

    const payload = buildConcurrencyAlertPayload(input);

    expect(payload.body).toBe(summary);
    expect(payload.dedupKey).toBe(`company-1:queue_starvation:${input.targetId}`);
    expect(payload.deepLink).toBe(`/agents/${encodeURIComponent(input.targetId)}`);
    expect(payload.occurredAtIso).toBe(input.occurredAtIso);
  });

  it("collapses oversized repetitive alert summaries without changing payload identity fields", () => {
    const repeatedLine = "queue starvation probe shard=7 retry budget exhausted";
    const repetitiveSummary = Array(90).fill(repeatedLine).join("\n");
    const input = {
      companyId: "company-1",
      kind: "wait_deadlock" as const,
      severity: "warning" as const,
      targetId: "target-1",
      targetLabel: "대상 1",
      summary: repetitiveSummary,
      occurredAtIso: "2026-11-28T12:34:56.000Z",
    };

    const payload = buildConcurrencyAlertPayload(input);

    expect(payload.body).toBe(repeatedLine);
    expect(payload.dedupKey).toBe("company-1:wait_deadlock:target-1");
    expect(payload.deepLink).toBe("/agents/target-1");
    expect(savingsPercent(repetitiveSummary, payload.body)).toBeGreaterThan(98);
  });

  it("truncates oversized non-repetitive alert summaries while preserving head and tail", () => {
    const oversized = Array.from({ length: 90 }, (_, index) =>
      `alert-line-${String(index).padStart(2, "0")}-${"x".repeat(64)}`).join("\n");

    const compacted = compactConcurrencyAlertSummary(oversized);

    expect(compacted.length).toBe(2400);
    expect(compacted).toContain("alert-line-00");
    expect(compacted).toContain("alert-line-89");
    expect(compacted).toContain("[truncated ");
    expect(savingsPercent(oversized, compacted)).toBeGreaterThan(60);
  });

  it("leaves small wakeup failure errors and null values unchanged", () => {
    const small = "Error: adapter failed receipt=rcp-wake-1 marker=[keep-me]";

    expect(compactWakeupFailureError(small)).toBe(small);
    expect(compactWakeupFailureError(null)).toBeNull();
  });

  it("compacts oversized wakeup failure errors deterministically", () => {
    const internalFrames = Array.from({ length: 65 }, (_, index) =>
      `    at internalFrame${index} (node:internal/process/task_queues:${index + 1}:5)`);
    const appFrames = Array.from({ length: 10 }, (_, index) =>
      `    at appFrame${index} (/app/src/runtime.ts:${index + 1}:5)`);
    const oversized = [
      "Error: adapter failed",
      ...internalFrames,
      ...appFrames,
    ].join("\n");

    const first = compactWakeupFailureError(oversized);
    const second = compactWakeupFailureError(oversized);

    expect(first).toBe(second);
    expect(first?.length).toBe(397);
    expect(first).toContain("Error: adapter failed");
    expect(first).not.toContain("node:internal");
    expect(first).toContain("67 stack frames omitted");
    expect(first).not.toContain("...[truncated]");
    expect(savingsPercent(oversized, first ?? "")).toBeGreaterThan(90);
  });

  it("writes compacted failure text through the wakeup failure boundary", async () => {
    const oversized = `Error: wake failed\n${"z".repeat(4300)}`;
    const where = vi.fn().mockResolvedValue(undefined);
    const set = vi.fn().mockReturnValue({ where });
    const update = vi.fn().mockReturnValue({ set });

    await failWakeupForFailedHeartbeat({ update } as never, {
      id: "run-1",
      companyId: "company-1",
      wakeupRequestId: "wake-1",
      status: "failed",
      error: oversized,
    } as never);

    const patch = (set.mock.calls[0]?.[0] ?? {}) as { error?: string };
    expect(update).toHaveBeenCalledTimes(1);
    expect(patch.error).toBe(compactWakeupFailureError(oversized));
    expect(patch.error?.length).toBe(2400);
    expect(patch.error?.length).toBeLessThan(oversized.length);
  });
});
