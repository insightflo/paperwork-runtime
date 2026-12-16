import { describe, expect, it } from "vitest";
import {
  assessRunStall,
  assessTrackedRunStall,
  clearRunActivityState,
  getRunActivityState,
  recordRunActivitySignal,
} from "../services/heartbeat-stall-classifier.js";

const MINUTE_MS = 60_000;

describe("assessRunStall", () => {
  it("returns active when output is newer than the idle threshold", () => {
    const assessment = assessRunStall({
      startedAtMs: 0,
      lastOutputAtMs: 4 * MINUTE_MS,
      nowMs: 5 * MINUTE_MS,
    });

    expect(assessment).toEqual({
      verdict: "active",
      idleMs: MINUTE_MS,
      effectiveThresholdMs: 5 * MINUTE_MS,
      reason: expect.stringContaining("idle threshold"),
    });
  });

  it("returns active at the millisecond before the idle threshold boundary", () => {
    const assessment = assessRunStall({
      startedAtMs: 0,
      lastOutputAtMs: 0,
      nowMs: 5 * MINUTE_MS - 1,
    });

    expect(assessment.verdict).toBe("active");
    expect(assessment.idleMs).toBe(5 * MINUTE_MS - 1);
  });

  it("returns slow_tool_grace for an active tool call between the idle and tool grace thresholds", () => {
    const assessment = assessRunStall({
      startedAtMs: 0,
      lastOutputAtMs: 2 * MINUTE_MS,
      nowMs: 12 * MINUTE_MS,
      activeToolCall: true,
    });

    expect(assessment).toEqual({
      verdict: "slow_tool_grace",
      idleMs: 10 * MINUTE_MS,
      effectiveThresholdMs: 15 * MINUTE_MS,
      reason: expect.stringContaining("active tool call"),
    });
  });

  it("returns stalled without an active tool call at the idle threshold", () => {
    const assessment = assessRunStall({
      startedAtMs: 0,
      lastOutputAtMs: 0,
      nowMs: 5 * MINUTE_MS,
    });

    expect(assessment.verdict).toBe("stalled");
    expect(assessment.idleMs).toBe(5 * MINUTE_MS);
    expect(assessment.effectiveThresholdMs).toBe(5 * MINUTE_MS);
  });

  it("returns stalled for an active tool call at the tool grace threshold", () => {
    const assessment = assessRunStall({
      startedAtMs: 0,
      lastOutputAtMs: 0,
      nowMs: 15 * MINUTE_MS,
      activeToolCall: true,
    });

    expect(assessment.verdict).toBe("stalled");
    expect(assessment.idleMs).toBe(15 * MINUTE_MS);
    expect(assessment.effectiveThresholdMs).toBe(15 * MINUTE_MS);
  });

  it("uses the later of startedAtMs and lastOutputAtMs as the activity timestamp", () => {
    const assessment = assessRunStall({
      startedAtMs: 10 * MINUTE_MS,
      lastOutputAtMs: 0,
      nowMs: 11 * MINUTE_MS,
    });

    expect(assessment.verdict).toBe("active");
    expect(assessment.idleMs).toBe(MINUTE_MS);
  });

  it("clamps negative idle time from clock skew to zero", () => {
    const assessment = assessRunStall({
      startedAtMs: 10 * MINUTE_MS,
      lastOutputAtMs: 12 * MINUTE_MS,
      nowMs: 11 * MINUTE_MS,
    });

    expect(assessment.verdict).toBe("active");
    expect(assessment.idleMs).toBe(0);
  });

  it("honors custom idle and tool grace thresholds", () => {
    const grace = assessRunStall({
      startedAtMs: 0,
      lastOutputAtMs: 0,
      nowMs: 2_000,
      activeToolCall: true,
      idleThresholdMs: 1_000,
      toolGraceThresholdMs: 3_000,
    });
    const stalled = assessRunStall({
      startedAtMs: 0,
      lastOutputAtMs: 0,
      nowMs: 3_000,
      activeToolCall: true,
      idleThresholdMs: 1_000,
      toolGraceThresholdMs: 3_000,
    });

    expect(grace.verdict).toBe("slow_tool_grace");
    expect(grace.effectiveThresholdMs).toBe(3_000);
    expect(stalled.verdict).toBe("stalled");
    expect(stalled.effectiveThresholdMs).toBe(3_000);
  });
});

describe("run activity registry and assessTrackedRunStall", () => {
  const assessAt = (runId: string, nowMs: number, baseTimeoutMs: number, optInIdleThresholdMs?: number) =>
    assessTrackedRunStall({ runId, updatedAt: new Date(0), nowMs, baseTimeoutMs, optInIdleThresholdMs });

  it("uses in-memory activity inside the DB throttle window as liveness evidence", () => {
    const runId = "stall-throttle-window";
    const nowMs = 10 * MINUTE_MS;
    recordRunActivitySignal(runId, undefined, nowMs - 1_000);

    const assessment = assessAt(runId, nowMs, 5 * MINUTE_MS);

    expect(assessment.shouldReap).toBe(false);
    expect(assessment.classification.state).toBe("active");
    expect(assessment.lastEventAtMs).toBe(nowMs - 1_000);
    clearRunActivityState(runId);
  });

  it("keeps active tool state across signal-less activity until an end signal arrives", () => {
    const runId = "stall-signal-transitions";
    recordRunActivitySignal(runId, "tool_execution_start", 1_000);
    recordRunActivitySignal(runId, undefined, 2_000);
    expect(getRunActivityState(runId)).toEqual({
      lastActivityAtMs: 2_000, activeToolCall: true, observedToolSignal: true,
    });

    recordRunActivitySignal(runId, "tool_execution_end", 3_000);

    expect(getRunActivityState(runId)).toEqual({
      lastActivityAtMs: 3_000, activeToolCall: false, observedToolSignal: true,
    });
    clearRunActivityState(runId);
  });

  it("grants tool grace beyond the base timeout and reaps when that grace expires", () => {
    const runId = "stall-tool-grace";
    const baseTimeoutMs = 5 * MINUTE_MS;
    recordRunActivitySignal(runId, { activeToolCall: true, kind: "tool_start" }, 0);

    const inGrace = assessAt(runId, baseTimeoutMs + 1, baseTimeoutMs);
    const expired = assessAt(runId, baseTimeoutMs + 5 * MINUTE_MS, baseTimeoutMs);

    expect(inGrace).toMatchObject({ shouldReap: false, activeToolCall: true, lastEventAtMs: 0 });
    expect(inGrace.classification.state).toBe("slow_tool_grace");
    expect(inGrace.classification.effectiveThresholdMs).toBe(baseTimeoutMs + 5 * MINUTE_MS);
    expect(expired.shouldReap).toBe(true);
    expect(expired.classification.state).toBe("stalled");
    clearRunActivityState(runId);
  });

  it("never shortens the timeout for runs without observed tool signals", () => {
    const runId = "stall-non-pi-output-only";
    const baseTimeoutMs = 15 * MINUTE_MS;
    recordRunActivitySignal(runId, "stdout_chunk", 0);

    const beforeBase = assessAt(runId, 5 * MINUTE_MS, baseTimeoutMs, 5 * MINUTE_MS);
    const atBase = assessAt(runId, baseTimeoutMs, baseTimeoutMs, 5 * MINUTE_MS);

    expect(getRunActivityState(runId)?.observedToolSignal).toBe(false);
    expect(beforeBase.shouldReap).toBe(false);
    expect(beforeBase.classification.effectiveThresholdMs).toBe(baseTimeoutMs);
    expect(atBase.shouldReap).toBe(true);
    clearRunActivityState(runId);
  });

  it("applies an explicit shorter opt-in idle threshold only after observing tool signals", () => {
    const baseTimeoutMs = 15 * MINUTE_MS;
    const nowMs = 5 * MINUTE_MS;
    const observedRunId = "stall-opt-in-observed";
    const plainRunId = "stall-opt-in-unobserved";
    const defaultRunId = "stall-opt-in-not-provided";
    recordRunActivitySignal(observedRunId, "tool_execution_end", 0);
    recordRunActivitySignal(plainRunId, "stdout_chunk", 0);
    recordRunActivitySignal(defaultRunId, "tool_execution_end", 0);

    const observed = assessAt(observedRunId, nowMs, baseTimeoutMs, nowMs);
    const unobserved = assessAt(plainRunId, nowMs, baseTimeoutMs, nowMs);
    const notProvided = assessAt(defaultRunId, nowMs, baseTimeoutMs);

    expect(observed.shouldReap).toBe(true);
    expect(observed.classification.effectiveThresholdMs).toBe(nowMs);
    expect(unobserved.shouldReap).toBe(false);
    expect(unobserved.classification.effectiveThresholdMs).toBe(baseTimeoutMs);
    expect(notProvided.shouldReap).toBe(false);
    expect(notProvided.classification.effectiveThresholdMs).toBe(baseTimeoutMs);
    clearRunActivityState(observedRunId);
    clearRunActivityState(plainRunId);
    clearRunActivityState(defaultRunId);
  });

  it("clamps the opt-in idle threshold to the base timeout", () => {
    const runId = "stall-opt-in-clamped";
    const baseTimeoutMs = 15 * MINUTE_MS;
    recordRunActivitySignal(runId, "tool_execution_end", 0);

    const beforeBase = assessAt(runId, baseTimeoutMs - 1, baseTimeoutMs, baseTimeoutMs * 2);
    const atBase = assessAt(runId, baseTimeoutMs, baseTimeoutMs, baseTimeoutMs * 2);

    expect(beforeBase.shouldReap).toBe(false);
    expect(beforeBase.classification.effectiveThresholdMs).toBe(baseTimeoutMs);
    expect(atBase.shouldReap).toBe(true);
    clearRunActivityState(runId);
  });

  it("clearRunActivityState removes tracked state so later assessment falls back to DB time", () => {
    const runId = "stall-clear-state";
    const baseTimeoutMs = 5 * MINUTE_MS;
    recordRunActivitySignal(runId, { activeToolCall: true }, 4 * MINUTE_MS);
    expect(getRunActivityState(runId)).toBeDefined();

    clearRunActivityState(runId);

    expect(getRunActivityState(runId)).toBeUndefined();
    const assessment = assessAt(runId, baseTimeoutMs, baseTimeoutMs);
    expect(assessment.shouldReap).toBe(true);
    expect(assessment.activeToolCall).toBe(false);
    expect(assessment.lastEventAtMs).toBe(0);
  });
});
