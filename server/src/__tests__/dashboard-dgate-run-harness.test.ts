import { describe, expect, it, vi } from "vitest";
import { buildControlPlaneSnapshotFromRows, dashboardDgateService } from "../services/dashboard-dgate.js";
import { RUN_HARNESS_ACTIONS } from "../services/run-harness-store.js";

const NOW = new Date("2026-12-05T12:00:00.000Z");

function emptyRowsInput() {
  return {
    now: NOW,
    agentCounts: [],
    workerRuns: [],
    runModels: [],
    activeRunCounts: { running: 0, queued: 0 },
    outcomeRows: [],
    providerRows: [],
    pendingApprovalsCount: 0,
    pendingDecisionsCount: 0,
    openBudgetIncidentsCount: 0,
    pendingWorktreeProposalsCount: 0,
    approvalRows: [],
    decisionRows: [],
    worktreeProposalRows: [],
    budgetIncidentRows: [],
    activityRows: [],
  };
}

describe("dashboard-dgate runHarness telemetry", () => {
  it("omits runHarness when harnessActivityRows is absent or empty", () => {
    const omitted = buildControlPlaneSnapshotFromRows(emptyRowsInput());
    expect(omitted.runHarness).toBeUndefined();

    const empty = buildControlPlaneSnapshotFromRows({ ...emptyRowsInput(), harnessActivityRows: [] });
    expect(empty.runHarness).toBeUndefined();
  });

  it("aggregates 24h route and fanout metrics into snapshot.runHarness", () => {
    const snapshot = buildControlPlaneSnapshotFromRows({
      ...emptyRowsInput(),
      harnessActivityRows: [
        { action: RUN_HARNESS_ACTIONS.route, details: { route: "sharp" } },
        { action: RUN_HARNESS_ACTIONS.route, details: { route: "split" } },
        { action: RUN_HARNESS_ACTIONS.route, details: { route: "forced_split" } },
        { action: RUN_HARNESS_ACTIONS.route, details: { route: "degrade_to_sharp" } },
        { action: RUN_HARNESS_ACTIONS.route, details: { route: "sharp" } },
        {
          action: RUN_HARNESS_ACTIONS.fanout,
          details: { slicesTotal: 4, slicesSucceeded: 3, slicesFailed: 1, slicesIsolated: 0 },
        },
        {
          action: RUN_HARNESS_ACTIONS.fanout,
          details: { slicesTotal: 2, slicesSucceeded: 1, slicesFailed: 0, slicesIsolated: 1 },
        },
      ],
    });

    expect(snapshot.runHarness).toEqual({
      windowHours: 24,
      routes: { sharp: 2, split: 1, forcedSplit: 1, degradeToSharp: 1, total: 5 },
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

  it("queries bounded 24h run_harness activity rows in getSnapshot", async () => {
    const responses: unknown[][] = [];
    // Index 14 (no workerRuns -> runModels skipped) is harnessActivityRows
    responses[14] = [
      { action: RUN_HARNESS_ACTIONS.route, details: { route: "forced_split" } },
      { action: RUN_HARNESS_ACTIONS.fanout, details: { slicesTotal: 3, slicesSucceeded: 3, slicesFailed: 0, slicesIsolated: 0 } },
    ];
    const selects: Array<{ limit: unknown[]; orderByCalls: number }> = [];
    const select = vi.fn(() => {
      const record = { limit: [] as unknown[], orderByCalls: 0 };
      selects.push(record);
      const rows = responses[selects.length - 1] ?? [];
      const chain: Record<string, any> = {
        from: vi.fn(() => chain),
        leftJoin: vi.fn(() => chain),
        where: vi.fn(() => chain),
        groupBy: vi.fn(() => chain),
        orderBy: vi.fn(() => { record.orderByCalls += 1; return chain; }),
        limit: vi.fn((n: unknown) => { record.limit.push(n); return chain; }),
        then: (onFulfilled: (v: unknown) => unknown, onRejected?: (r: unknown) => unknown) =>
          Promise.resolve(rows).then(onFulfilled, onRejected),
      };
      return chain;
    });

    const snapshot = await dashboardDgateService({ select } as any, { now: () => NOW }).getSnapshot("comp-1");
    expect(selects[14]).toEqual({ limit: [2000], orderByCalls: 1 });
    expect(snapshot.runHarness).toEqual({
      windowHours: 24,
      routes: { sharp: 0, split: 0, forcedSplit: 1, degradeToSharp: 0, total: 1 },
      fanouts: {
        groups: 1,
        slicesTotal: 3,
        slicesSucceeded: 3,
        slicesFailed: 0,
        slicesIsolated: 0,
        sliceSuccessRatePct: 100,
      },
    });
  });
});
