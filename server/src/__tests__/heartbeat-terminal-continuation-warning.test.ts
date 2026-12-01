// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../middleware/logger.js";
import {
  evictStaleTerminalContinuationWarningStates,
  recordTerminalContinuationWarning,
  resetTerminalContinuationScanStateForTests,
  scanTerminalReleaseContinuations,
  type TerminalContinuationCursor,
  type TerminalContinuationScanDeps,
  type TerminalContinuationWarningState,
} from "../services/heartbeat-terminal-continuation-scan.js";

const REASON = "terminal_successor_original_scope_or_actual_invalid";
const EVENT_ID = "11111111-1111-4111-8111-111111111111";
const SUMMARY_MESSAGE = "terminal release reaper left continuation pending";

function scanDeps(
  result: { kind: "complete" } | { kind: "held"; reason: string },
  rows = [{ id: EVENT_ID, createdAt: "2026-01-01T00:00:00.000Z" }],
) {
  const query = {
    from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => rows }) }) }),
  };
  const db = { select: () => query };
  let cursor: TerminalContinuationCursor | null = null;
  const runTerminalReleaseContinuation = vi.fn(async () => result);
  const deps = {
    db,
    terminalContinuationInflight: new Set<string>(),
    getTerminalContinuationScanCursor: () => cursor,
    setTerminalContinuationScanCursor: (value: TerminalContinuationCursor | null) => { cursor = value; },
    runTerminalReleaseContinuation,
    readTerminalReleaseManifest: vi.fn(async () => ({ kind: "found" })),
    TERMINAL_RELEASE_EVENT_TYPE: "test-terminal-release",
  } as unknown as TerminalContinuationScanDeps;
  return { deps, runTerminalReleaseContinuation };
}

const flushMicrotasks = async () => {
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
};

beforeEach(() => resetTerminalContinuationScanStateForTests());
afterEach(() => vi.restoreAllMocks());

describe("terminal continuation reaper warning rate limit", () => {
  it("suppresses repeated identical holds until the warning interval elapses", () => {
    const first = recordTerminalContinuationWarning(undefined, REASON, 1_000);
    expect(first).toEqual({
      shouldWarn: true,
      state: { reason: REASON, holds: 1, lastWarnAtMs: 1_000 },
    });

    const repeat = recordTerminalContinuationWarning(first.state, REASON, 2_000);
    expect(repeat).toEqual({
      shouldWarn: false,
      state: { reason: REASON, holds: 2, lastWarnAtMs: 1_000 },
    });

    const dueState: TerminalContinuationWarningState = { ...repeat.state, holds: 30 };
    const due = recordTerminalContinuationWarning(dueState, REASON, 601_000);
    expect(due).toEqual({
      shouldWarn: true,
      state: { reason: REASON, holds: 31, lastWarnAtMs: 601_000 },
    });
  });

  it("keeps the per-event warning cap even when the durable hold reason changes", () => {
    const first = recordTerminalContinuationWarning(undefined, REASON, 10_000);
    const changed = recordTerminalContinuationWarning(
      first.state,
      "terminal_continuation_source_or_authority_changed",
      11_000,
    );
    expect(changed).toEqual({
      shouldWarn: false,
      state: {
        reason: "terminal_continuation_source_or_authority_changed",
        holds: 1,
        lastWarnAtMs: 10_000,
      },
    });

    const later = recordTerminalContinuationWarning(changed.state, changed.state.reason, 610_000);
    expect(later.shouldWarn).toBe(true);
    expect(later.state).toMatchObject({ reason: changed.state.reason, holds: 2, lastWarnAtMs: 610_000 });
  });

  it("aggregates many pending holds in one sweep while still re-evaluating every event", async () => {
    const warnSpy = vi.spyOn(logger, "warn");
    const rows = [
      { id: EVENT_ID, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "22222222-2222-4222-8222-222222222222", createdAt: "2026-01-01T00:00:01.000Z" },
      { id: "33333333-3333-4333-8333-333333333333", createdAt: "2026-01-01T00:00:02.000Z" },
    ];
    const { deps, runTerminalReleaseContinuation } = scanDeps({ kind: "held", reason: REASON }, rows);

    await scanTerminalReleaseContinuations(deps);
    await flushMicrotasks();

    expect(runTerminalReleaseContinuation).toHaveBeenCalledTimes(3);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scannedCount: 3,
        pendingCount: 3,
        malformedCount: 0,
        executionErrorCount: 0,
        completedCount: 0,
        inflightCount: 0,
        suppressedWarningCount: 0,
        reasonCounts: { [REASON]: 3 },
        totalHolds: 3,
        sampleContinuationEventIds: rows.map(row => row.id),
      }),
      SUMMARY_MESSAGE,
    );
  });

  it("scan keeps the C5 re-evaluation contract but does not re-warn an unchanged hold", async () => {
    const warnSpy = vi.spyOn(logger, "warn");
    const { deps, runTerminalReleaseContinuation } = scanDeps({ kind: "held", reason: REASON });
    await scanTerminalReleaseContinuations(deps);
    await flushMicrotasks();
    expect(runTerminalReleaseContinuation).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ pendingCount: 1, suppressedWarningCount: 0 }),
      SUMMARY_MESSAGE,
    );

    await scanTerminalReleaseContinuations(deps);
    await flushMicrotasks();
    expect(runTerminalReleaseContinuation).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("rate-limits repeated continuation execution errors in the sweep summary", async () => {
    const warnSpy = vi.spyOn(logger, "warn");
    const { deps } = scanDeps({ kind: "complete" });
    const sentinel = "continuation-sentinel-secret";
    const failingContinuation = vi.fn(async (): Promise<{ kind: "complete" }> => {
      throw new Error(`continuation boom ${sentinel}`);
    });
    deps.runTerminalReleaseContinuation = failingContinuation;

    await scanTerminalReleaseContinuations(deps);
    await flushMicrotasks();
    await scanTerminalReleaseContinuations(deps);
    await flushMicrotasks();

    expect(failingContinuation).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        executionErrorCount: 1,
        sampleContinuationEventIds: [EVENT_ID],
        firstErrorCategory: "Unknown",
      }),
      SUMMARY_MESSAGE,
    );
    const serializedPayload = JSON.stringify(warnSpy.mock.calls[0]?.[0]);
    expect(serializedPayload).not.toContain(sentinel);
    expect(serializedPayload).toContain("Unknown");
  });

  it("evicts stale warning states without dropping fresh entries", () => {
    const states = new Map<string, TerminalContinuationWarningState>([
      ["stale", { reason: REASON, holds: 4, lastWarnAtMs: 1_000 }],
      ["fresh", { reason: REASON, holds: 2, lastWarnAtMs: 2_000 }],
    ]);

    evictStaleTerminalContinuationWarningStates(states, 3_601_000);

    expect(states.has("stale")).toBe(false);
    expect(states.has("fresh")).toBe(true);
  });
});
