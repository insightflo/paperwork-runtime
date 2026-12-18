import { describe, expect, it } from "vitest";
import { buildHeartbeatRunMeterLine } from "../services/heartbeat-run-meter.js";
import { prepareHeartbeatAdapterExecution } from "../services/heartbeat-execution-prepare.js";

const baseRuntime = {
  sessionId: null,
  sessionParams: null,
  sessionDisplayId: null,
  taskKey: null,
};

const baseAgent = {
  id: "agent-1",
  companyId: "company-1",
  name: "Worker",
  adapterType: "pi_local",
  adapterConfig: {},
};

describe("buildHeartbeatRunMeterLine", () => {
  it("returns empty string by default when no meter metrics are present", () => {
    expect(buildHeartbeatRunMeterLine({ runtime: baseRuntime, context: {} })).toBe("");
  });

  it("formats attempt, tokens, cache ratio, cost/budget, and elapsed seconds into one compact line", () => {
    const line = buildHeartbeatRunMeterLine({
      runtime: baseRuntime,
      context: {
        runMeter: {
          attempt: 2,
          maxAttempts: 5,
          inputTokens: 40_000,
          cachedInputTokens: 31_200,
          outputTokens: 8_200,
          costUsd: 0.42,
          budgetUsd: 5,
          elapsedSeconds: 142.4,
        },
      },
    });
    expect(line).toBe("[run-meter] attempt=2/5 tokens=48.2k cache=78% cost=$0.42/$5.00 elapsed=142s");
  });

  it("renders cost=unpriced when costPricingStatus is zero or unknown instead of misleading $0.00", () => {
    const zeroLine = buildHeartbeatRunMeterLine({
      runtime: baseRuntime,
      context: {
        runMeter: {
          inputTokens: 130_000,
          outputTokens: 1_800,
          costUsd: 0,
          costPricingStatus: "zero",
        },
      },
    });
    expect(zeroLine).toBe("[run-meter] tokens=131.8k cost=unpriced");

    const unknownLine = buildHeartbeatRunMeterLine({
      runtime: baseRuntime,
      context: { runMeter: { costPricingStatus: "unknown", elapsedSeconds: 12 } },
    });
    expect(unknownLine).toBe("[run-meter] cost=unpriced elapsed=12s");
  });

  it("honors runMeterEnabled=false and explicit runMeterEnabled=true session fallback", () => {
    expect(
      buildHeartbeatRunMeterLine({
        runtime: baseRuntime,
        context: { runMeter: { attempt: 1, elapsedSeconds: 5 } },
        config: { runMeterEnabled: false },
      }),
    ).toBe("");

    expect(
      buildHeartbeatRunMeterLine({
        runtime: { ...baseRuntime, sessionId: "sess-1" },
        context: {},
        config: { runMeterEnabled: true },
      }),
    ).toBe("[run-meter] session=resumed");
  });

  it("injects run-meter into prepareHeartbeatAdapterExecution and respects excludedContextSectionIds", async () => {
    const prepared = await prepareHeartbeatAdapterExecution({
      adapterType: "pi_local",
      runId: "run-1",
      agent: baseAgent,
      runtime: baseRuntime,
      config: { cwd: process.cwd() },
      context: {
        runMeter: { attempt: 3, maxAttempts: 4, costPricingStatus: "zero", elapsedSeconds: 61 },
      },
    });
    expect(prepared.prompt).toContain("[run-meter] attempt=3/4 cost=unpriced elapsed=61s");
    expect(prepared.promptMetrics.runMeterChars).toBeGreaterThan(0);

    const excluded = await prepareHeartbeatAdapterExecution({
      adapterType: "pi_local",
      runId: "run-1",
      agent: baseAgent,
      runtime: baseRuntime,
      config: { cwd: process.cwd() },
      context: {
        runMeter: { attempt: 3, maxAttempts: 4, costPricingStatus: "zero", elapsedSeconds: 61 },
      },
      excludedContextSectionIds: ["run_meter"],
    });
    expect(excluded.prompt).not.toContain("[run-meter]");
    expect(excluded.promptMetrics.runMeterChars).toBeUndefined();
  });
});
