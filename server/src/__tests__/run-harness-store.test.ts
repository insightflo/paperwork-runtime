import { describe, expect, it, vi } from "vitest";
import {
  aggregateRunHarness24hSummary,
  loadAgentHarnessOutcomes,
  recordRunHarnessFanout,
  recordRunHarnessRoute,
  recordRunHarnessTerminalOutcome,
  RUN_HARNESS_ACTIONS,
  RUN_HARNESS_SCHEMA_VERSION,
} from "../services/run-harness-store.js";

function createMockActivityDb(selectRowsQueue: unknown[][] = []) {
  const inserted: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const limitCalls: number[] = [];

  const select = vi.fn(() => {
    const rows = selectRowsQueue.shift() ?? [];
    const chain: Record<string, any> = {
      from: vi.fn(() => chain),
      where: vi.fn(() => chain),
      orderBy: vi.fn(() => chain),
      limit: vi.fn((n: number) => {
        limitCalls.push(n);
        return chain;
      }),
      then: (onFulfilled: (v: unknown) => unknown, onRejected?: (r: unknown) => unknown) =>
        Promise.resolve(rows).then(onFulfilled, onRejected),
    };
    return chain;
  });

  const insert = vi.fn((table: unknown) => ({
    values: vi.fn(async (values: Record<string, unknown>) => {
      inserted.push({ table, values });
      return [];
    }),
  }));

  return {
    db: { select, insert } as any,
    inserted,
    limitCalls,
    select,
    insert,
  };
}

describe("run-harness-store", () => {
  it("loads last-50 14d outcomes in chronological oldest->newest order", async () => {
    // DB query orders DESC (newest first), loader reverses back to oldest -> newest
    const { db, limitCalls } = createMockActivityDb([
      [
        { details: { outcomeClass: "failure", verifierRejected: true }, createdAt: new Date("2026-12-05T12:00:00Z") },
        { details: { outcomeClass: "isolated", isolatedReason: "provider_overloaded" }, createdAt: new Date("2026-12-04T12:00:00Z") },
        { details: { outcomeClass: "success", verifierRejected: false }, createdAt: new Date("2026-12-03T12:00:00Z") },
      ],
    ]);

    const outcomes = await loadAgentHarnessOutcomes(db, {
      companyId: "comp-1",
      agentId: "agent-1",
      now: new Date("2026-12-05T13:00:00Z"),
    });

    expect(limitCalls).toEqual([50]);
    expect(outcomes).toEqual([
      { success: true, verifierRejected: false },
      { success: false, isolated: true },
      { success: false, verifierRejected: true },
    ]);
  });

  it("writes versioned route and fanout events to activity_log", async () => {
    const { db, inserted } = createMockActivityDb();

    await recordRunHarnessRoute(db, {
      companyId: "comp-1",
      agentId: "agent-1",
      runId: "run-1",
      subtaskCount: 3,
      targetCount: 3,
      decision: {
        decisionId: "dec-1",
        route: "split",
        reason: "cold_start_multi_target_split",
        recommendedConcurrency: 3,
        maxSlices: 3,
        metrics: {
          posteriorP: 0.5,
          effectiveN: 0,
          isolatedCount: 0,
          consecutiveErrors: 0,
          pacingReason: "ok",
          remainingHeadroomPct: 100,
        },
      },
    });

    await recordRunHarnessFanout(db, {
      companyId: "comp-1",
      agentId: "agent-1",
      runId: "run-1",
      summary: {
        groupId: "grp-1",
        route: "split",
        slices: [
          { id: "s1", status: "succeeded", errorCode: null, durationMs: 120 },
          { id: "s2", status: "isolated", errorCode: "provider_overloaded", durationMs: 80 },
          { id: "s3", status: "failed", errorCode: "adapter_failed", durationMs: 200 },
        ],
      },
    });

    expect(inserted).toHaveLength(2);
    expect(inserted[0]!.values).toMatchObject({
      companyId: "comp-1",
      actorType: "system",
      actorId: "run_harness:agent-1",
      action: RUN_HARNESS_ACTIONS.route,
      entityType: "heartbeat_run",
      entityId: "run-1",
      runId: "run-1",
      agentId: "agent-1",
    });
    expect(inserted[0]!.values.details).toMatchObject({
      schemaVersion: RUN_HARNESS_SCHEMA_VERSION,
      route: "split",
    });
    expect(inserted[1]!.values.details).toMatchObject({
      schemaVersion: RUN_HARNESS_SCHEMA_VERSION,
      groupId: "grp-1",
      slicesTotal: 3,
      slicesSucceeded: 1,
      slicesFailed: 1,
      slicesIsolated: 1,
    });
  });

  it("records terminal outcome idempotently and classifies isolated vs verifier-rejected failures", async () => {
    const { db, inserted } = createMockActivityDb([
      [{ id: "existing-row" }], // duplicate check hits existing row
      [], // new run
      [], // isolated error code
      [], // qa rejected
    ]);

    const dup = await recordRunHarnessTerminalOutcome(db, {
      id: "run-dup",
      companyId: "comp-1",
      agentId: "agent-1",
      status: "succeeded",
      errorCode: null,
      resultJson: null,
      contextSnapshot: null,
    });
    expect(dup).toEqual({ recorded: false, duplicate: true });

    const ok = await recordRunHarnessTerminalOutcome(db, {
      id: "run-ok",
      companyId: "comp-1",
      agentId: "agent-1",
      status: "succeeded",
      errorCode: null,
      resultJson: null,
      contextSnapshot: null,
    });
    expect(ok).toEqual({ recorded: true, duplicate: false, outcomeClass: "success" });

    const iso = await recordRunHarnessTerminalOutcome(db, {
      id: "run-iso",
      companyId: "comp-1",
      agentId: "agent-1",
      status: "failed",
      errorCode: "provider_overloaded",
      resultJson: null,
      contextSnapshot: null,
    });
    expect(iso).toEqual({ recorded: true, duplicate: false, outcomeClass: "isolated" });

    const qa = await recordRunHarnessTerminalOutcome(db, {
      id: "run-qa",
      companyId: "comp-1",
      agentId: "agent-1",
      status: "failed",
      errorCode: "qa_verdict_rejected",
      resultJson: null,
      contextSnapshot: null,
    });
    expect(qa).toEqual({ recorded: true, duplicate: false, outcomeClass: "failure" });

    expect(inserted).toHaveLength(3);
    expect(inserted[2]!.values.details).toMatchObject({
      outcomeClass: "failure",
      verifierRejected: true,
    });
  });

  it("aggregates 24h route and fanout counters cleanly", () => {
    const summary = aggregateRunHarness24hSummary([
      { action: RUN_HARNESS_ACTIONS.route, details: { route: "sharp" } },
      { action: RUN_HARNESS_ACTIONS.route, details: { route: "split" } },
      { action: RUN_HARNESS_ACTIONS.route, details: { route: "forced_split" } },
      { action: RUN_HARNESS_ACTIONS.route, details: { route: "degrade_to_sharp" } },
      {
        action: RUN_HARNESS_ACTIONS.fanout,
        details: { slicesTotal: 4, slicesSucceeded: 3, slicesFailed: 0, slicesIsolated: 1 },
      },
      {
        action: RUN_HARNESS_ACTIONS.fanout,
        details: { slicesTotal: 2, slicesSucceeded: 1, slicesFailed: 1, slicesIsolated: 0 },
      },
    ]);

    expect(summary).toEqual({
      windowHours: 24,
      routes: { sharp: 1, split: 1, forcedSplit: 1, degradeToSharp: 1, total: 4 },
      fanouts: {
        groups: 2,
        slicesTotal: 6,
        slicesSucceeded: 4,
        slicesFailed: 1,
        slicesIsolated: 1,
        sliceSuccessRatePct: 80,
      },
    });
  });
});
