// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workflowTransitionEvents } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import {
  resetTerminalContinuationScanStateForTests,
  scanTerminalReleaseContinuations,
  type TerminalContinuationCursor,
  type TerminalContinuationScanDeps,
} from "../services/heartbeat-terminal-continuation-scan.js";

const drizzleMocks = vi.hoisted(() => ({
  and: vi.fn((...args: unknown[]) => ({ operator: "and", args })),
  or: vi.fn((...args: unknown[]) => ({ operator: "or", args })),
  eq: vi.fn((left: unknown, right: unknown) => ({ operator: "eq", left, right })),
  gt: vi.fn((left: unknown, right: unknown) => ({ operator: "gt", left, right })),
  lt: vi.fn((left: unknown, right: unknown) => ({ operator: "lt", left, right })),
  asc: vi.fn((column: unknown) => ({ direction: "asc", column })),
  desc: vi.fn((column: unknown) => ({ direction: "desc", column })),
}));

vi.mock("drizzle-orm", async () => {
  const actual = await vi.importActual<typeof import("drizzle-orm")>("drizzle-orm");
  return {
    ...actual,
    and: drizzleMocks.and,
    or: drizzleMocks.or,
    eq: drizzleMocks.eq,
    gt: drizzleMocks.gt,
    lt: drizzleMocks.lt,
    asc: drizzleMocks.asc,
    desc: drizzleMocks.desc,
  };
});

type ScanRow = { id: string; createdAt: string };

function createHarness(initialBatches: ScanRow[][]) {
  let cursor: TerminalContinuationCursor | null = null;
  const batches = [...initialBatches];
  const limit = vi.fn(async (maxRows: number) => (batches.shift() ?? []).slice(0, maxRows));
  const orderBy = vi.fn((..._orderings: unknown[]) => ({ limit }));
  const where = vi.fn(() => ({ orderBy }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  const runTerminalReleaseContinuation = vi.fn(async (_eventId: string) => ({ kind: "complete" as const }));
  const deps = {
    db: { select },
    terminalContinuationInflight: new Set<string>(),
    getTerminalContinuationScanCursor: () => cursor,
    setTerminalContinuationScanCursor: (value: TerminalContinuationCursor | null) => { cursor = value; },
    runTerminalReleaseContinuation,
    readTerminalReleaseManifest: vi.fn(async () => ({ kind: "found" })),
    TERMINAL_RELEASE_EVENT_TYPE: "test-terminal-release",
  } as unknown as TerminalContinuationScanDeps;
  return {
    deps,
    limit,
    orderBy,
    runTerminalReleaseContinuation,
    queueRows: (...nextBatches: ScanRow[][]) => { batches.push(...nextBatches); },
    readCursor: () => cursor,
  };
}

function row(idSuffix: number, createdAt: string): ScanRow {
  return {
    id: `${String(idSuffix).padStart(8, "0")}-0000-4000-8000-000000000000`,
    createdAt,
  };
}

beforeEach(() => {
  resetTerminalContinuationScanStateForTests();
  vi.clearAllMocks();
});

describe("terminal continuation scan starvation ordering", () => {
  it("uses newest-first ordering so old held rows cannot hide newer continuations", async () => {
    const newest = row(99, "2026-11-29 15:34:50.709294+00");
    const olderRows = Array.from({ length: 50 }, (_, index) =>
      row(index + 1, `2026-11-06 22:${String(49 - index).padStart(2, "0")}:00+00`));
    const oldest = olderRows[olderRows.length - 1]!;
    const harness = createHarness([[newest, ...olderRows]]);

    await scanTerminalReleaseContinuations(harness.deps);

    const orderings = (harness.orderBy.mock.calls[0] ?? []) as Array<{ direction?: string }>;
    expect(orderings).toHaveLength(2);
    expect(orderings.every(ordering => ordering.direction === "desc")).toBe(true);
    expect(harness.limit).toHaveBeenCalledWith(50);
    expect(harness.runTerminalReleaseContinuation).toHaveBeenCalledTimes(50);
    expect(harness.runTerminalReleaseContinuation.mock.calls[0]?.[0]).toBe(newest.id);
    expect(harness.runTerminalReleaseContinuation.mock.calls.some(([eventId]) => eventId === oldest.id)).toBe(false);
  });

  it("scans a newly arrived continuation before continuing the older backlog", async () => {
    const existing = row(1, "2026-11-29 15:00:00+00");
    const arrived = row(2, "2026-11-29 15:04:00+00");
    const backlog = row(3, "2026-11-07 12:00:00+00");
    const harness = createHarness([[existing]]);

    await scanTerminalReleaseContinuations(harness.deps);
    harness.queueRows([arrived], [backlog]);
    await scanTerminalReleaseContinuations(harness.deps);

    expect(harness.runTerminalReleaseContinuation.mock.calls.map(([eventId]) => eventId)).toEqual([
      existing.id,
      arrived.id,
      backlog.id,
    ]);
    expect(harness.readCursor()?.highWater).toEqual({ createdAt: arrived.createdAt, id: arrived.id });
  });

  it("pages the backlog strictly behind the current newest-first cursor", async () => {
    const newer = row(101, "2026-11-29 15:34:50.709294+00");
    const cursorRow = row(100, "2026-11-29 15:34:50.709294+00");
    const harness = createHarness([[newer, cursorRow]]);

    await scanTerminalReleaseContinuations(harness.deps);
    expect(harness.readCursor()?.backlog).toEqual({ createdAt: cursorRow.createdAt, id: cursorRow.id });

    await scanTerminalReleaseContinuations(harness.deps);

    expect(drizzleMocks.lt).toHaveBeenCalledTimes(2);
    expect(drizzleMocks.lt.mock.calls.some(([left, right]) =>
      left === workflowTransitionEvents.id && right === cursorRow.id)).toBe(true);
  });
  it("logs per-reason distinct event counts and cursor lag in the sweep summary", async () => {
    const createdAt = new Date(Date.now() - 60_000).toISOString();
    const first = row(201, createdAt);
    const second = row(202, createdAt);
    const harness = createHarness([[first]]);
    harness.runTerminalReleaseContinuation.mockImplementation(async () => ({ kind: "held" as const, reason: "legacy_terminal_hold" }));
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await scanTerminalReleaseContinuations(harness.deps);
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(1), { timeout: 1000 });
    harness.queueRows([first, second]);
    await scanTerminalReleaseContinuations(harness.deps);
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(2), { timeout: 1000 });

    const payload = warnSpy.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({
      scannedCount: 2,
      pendingCount: 1,
      suppressedWarningCount: 1,
      reasonCounts: { legacy_terminal_hold: 1 },
      distinctEventCountsByReason: { legacy_terminal_hold: 2 },
    });
    expect(payload.cursorLag).toMatchObject({
      highWaterScanExhausted: false,
      backlogScanExhausted: false,
    });
    expect(typeof (payload.cursorLag as Record<string, unknown>).highWaterAgeMs).toBe("number");
  });

  it("redacts execution exception text to a fixed diagnostic category", async () => {
    const sentinel = "starvation-scan-sentinel-secret";
    const harness = createHarness([[row(301, new Date().toISOString())]]);
    harness.runTerminalReleaseContinuation.mockImplementation(async (): Promise<{ kind: "complete" }> => {
      throw new Error(`database password-like detail ${sentinel}`);
    });
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await scanTerminalReleaseContinuations(harness.deps);
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(1), { timeout: 1000 });

    const payload = warnSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).toMatchObject({ executionErrorCount: 1, firstErrorCategory: "Unknown" });
    const serializedPayload = JSON.stringify(payload);
    expect(serializedPayload).not.toContain(sentinel);
    expect(serializedPayload).toContain("Unknown");
  });

});
