import { and, asc, desc, eq, gt, lt, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { TxTimeoutError, workflowTransitionEvents } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { trackHeartbeatExecution } from "./heartbeat-execution-tracker.js";

export type TerminalContinuationCursorPosition = { createdAt: string; id: string };
export type TerminalContinuationCursor = {
  readonly highWater: TerminalContinuationCursorPosition | null;
  readonly backlog: TerminalContinuationCursorPosition | null;
};
export type TerminalContinuationScanDeps = {
  readonly db: Db;
  readonly terminalContinuationInflight: ReadonlySet<string>;
  readonly getTerminalContinuationScanCursor: () => TerminalContinuationCursor | null;
  readonly setTerminalContinuationScanCursor: (cursor: TerminalContinuationCursor | null) => void;
  readonly runTerminalReleaseContinuation: (
    eventId: string,
  ) => Promise<{ kind: "complete" } | { kind: "held"; reason: string }>;
  readonly readTerminalReleaseManifest: typeof import("./heartbeat-terminal-release-continuation.js").readTerminalReleaseManifest;
  readonly TERMINAL_RELEASE_EVENT_TYPE: string;
};

export type TerminalContinuationWarningState = {
  readonly reason: string;
  readonly holds: number;
  readonly lastWarnAtMs: number;
};

const HELD_WARN_INTERVAL_MS = 10 * 60_000;
const WARNING_STATE_TTL_MS = 60 * 60_000;

/** Pure rate-limit decision for repeated terminal-continuation hold warnings. */
export function recordTerminalContinuationWarning(
  previous: TerminalContinuationWarningState | undefined,
  reason: string,
  nowMs: number,
): { state: TerminalContinuationWarningState; shouldWarn: boolean } {
  const sameReason = previous !== undefined && previous.reason === reason;
  const shouldWarn = previous === undefined || nowMs - previous.lastWarnAtMs >= HELD_WARN_INTERVAL_MS;
  return {
    state: {
      reason,
      holds: sameReason && previous ? previous.holds + 1 : 1,
      lastWarnAtMs: shouldWarn ? nowMs : previous?.lastWarnAtMs ?? nowMs,
    },
    shouldWarn,
  };
}

export function evictStaleTerminalContinuationWarningStates(
  states: Map<string, TerminalContinuationWarningState>,
  nowMs: number,
  maxAgeMs = WARNING_STATE_TTL_MS,
): void {
  for (const [eventId, state] of states) {
    if (nowMs - state.lastWarnAtMs >= maxAgeMs) states.delete(eventId);
  }
}

const warningStates = new Map<string, TerminalContinuationWarningState>();

export function resetTerminalContinuationScanStateForTests(): void {
  warningStates.clear();
}

function noteHeld(eventId: string, reason: string) {
  const decision = recordTerminalContinuationWarning(warningStates.get(eventId), reason, Date.now());
  warningStates.set(eventId, decision.state);
  return decision;
}

type TerminalContinuationSweepWarning = {
  readonly eventId: string;
  readonly reason: string;
  readonly holds: number;
  readonly kind: "malformed" | "pending" | "execution_error";
  readonly errorCategory?: string;
};

function readErrorDiagnosticCategory(error: unknown): string {
  if (error instanceof TxTimeoutError || (error instanceof Error && error.name === "TxTimeoutError")) return "TxTimeout";
  if (error instanceof HttpError) return `HttpError_${error.status}`;
  const candidate = error && typeof error === "object" ? error as { code?: unknown } : null;
  if (typeof candidate?.code === "string" && /^[0-9A-Z]{5}$/.test(candidate.code)) return "DbError";
  if (error instanceof Error && error.name === "ImportError") return "ImportError";
  return "Unknown";
}

function cursorAgeMs(position: TerminalContinuationCursorPosition | null, nowMs: number): number | null {
  if (!position) return null;
  const parsed = Date.parse(position.createdAt.replace(" ", "T"));
  return Number.isNaN(parsed) ? null : Math.max(0, nowMs - parsed);
}

/** Scan durable terminal-release continuations while rate-limiting repeated identical hold warnings. */
export async function scanTerminalReleaseContinuations(deps: TerminalContinuationScanDeps): Promise<void> {
  const sweepStartedAtMs = Date.now();
  evictStaleTerminalContinuationWarningStates(warningStates, sweepStartedAtMs);
  const storedCursor = deps.getTerminalContinuationScanCursor();
  const initialScan = storedCursor === null;
  let highWater = storedCursor?.highWater ?? null;
  let backlogCursor = storedCursor?.backlog ?? null;
  const positionOf = (row: { id: string; createdAt: string }): TerminalContinuationCursorPosition => ({
    createdAt: row.createdAt,
    id: row.id,
  });
  const scanRows = async (
    position: TerminalContinuationCursorPosition | null,
    direction: "asc" | "desc",
    limit: number,
  ) => {
    const newer = direction === "asc";
    const positionPredicate = position === null ? null : or(
      newer
        ? gt(workflowTransitionEvents.createdAt, sql`${position.createdAt}::timestamptz`)
        : lt(workflowTransitionEvents.createdAt, sql`${position.createdAt}::timestamptz`),
      and(eq(workflowTransitionEvents.createdAt, sql`${position.createdAt}::timestamptz`),
        newer
          ? gt(workflowTransitionEvents.id, position.id)
          : lt(workflowTransitionEvents.id, position.id)),
    );
    const predicate = positionPredicate
      ? and(eq(workflowTransitionEvents.eventType, deps.TERMINAL_RELEASE_EVENT_TYPE), positionPredicate)
      : eq(workflowTransitionEvents.eventType, deps.TERMINAL_RELEASE_EVENT_TYPE);
    const selection = {
      id: workflowTransitionEvents.id,
      createdAt: sql<string>`${workflowTransitionEvents.createdAt}::text`,
    };
    if (direction === "asc") {
      return deps.db.select(selection).from(workflowTransitionEvents).where(predicate)
        .orderBy(asc(workflowTransitionEvents.createdAt), asc(workflowTransitionEvents.id)).limit(limit);
    }
    return deps.db.select(selection).from(workflowTransitionEvents).where(predicate)
      .orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id)).limit(limit);
  };

  const continuationRows: Array<{ id: string; createdAt: string }> = [];
  const queuedRowIds = new Set<string>();
  const appendRows = (rows: Array<{ id: string; createdAt: string }>) => {
    for (const row of rows) {
      if (queuedRowIds.has(row.id)) continue;
      queuedRowIds.add(row.id);
      continuationRows.push(row);
    }
  };

  let highWaterScanExhausted = false;
  if (!initialScan && highWater) {
    const newRows = await scanRows(highWater, "asc", 50);
    highWaterScanExhausted = newRows.length === 50;
    if (newRows.length > 0) highWater = positionOf(newRows[newRows.length - 1]!);
    appendRows(newRows);
  }

  const remainingScanSlots = 50 - continuationRows.length;
  let backlogScanExhausted = false;
  if (remainingScanSlots > 0) {
    const backlogRows = await scanRows(backlogCursor, "desc", remainingScanSlots);
    backlogScanExhausted = backlogRows.length === remainingScanSlots;
    if (backlogRows.length === 0 && backlogCursor !== null) {
      backlogCursor = null;
    }
    if (backlogRows.length > 0) {
      if (initialScan && highWater === null) highWater = positionOf(backlogRows[0]!);
      backlogCursor = positionOf(backlogRows[backlogRows.length - 1]!);
    }
    appendRows(backlogRows);
  }

  if (continuationRows.length === 0) {
    deps.setTerminalContinuationScanCursor(null);
    return;
  }
  deps.setTerminalContinuationScanCursor({ highWater, backlog: backlogCursor });

  const executions: Promise<void>[] = [];
  const sweepWarnings: TerminalContinuationSweepWarning[] = [];
  const distinctEventIdsByReason = new Map<string, Set<string>>();
  let suppressedWarningCount = 0;
  let completedCount = 0;
  let inflightCount = 0;
  const noteSweepHeld = (
    eventId: string,
    reason: string,
    kind: TerminalContinuationSweepWarning["kind"],
    error?: unknown,
  ) => {
    const eventIds = distinctEventIdsByReason.get(reason) ?? new Set<string>();
    eventIds.add(eventId);
    distinctEventIdsByReason.set(reason, eventIds);
    const notice = noteHeld(eventId, reason);
    if (notice.shouldWarn) {
      sweepWarnings.push({
        eventId,
        reason,
        holds: notice.state.holds,
        kind,
        ...(error === undefined ? {} : { errorCategory: readErrorDiagnosticCategory(error) }),
      });
    } else {
      suppressedWarningCount += 1;
    }
  };

  for (const row of continuationRows) {
    if (deps.terminalContinuationInflight.has(row.id)) {
      inflightCount += 1;
      continue;
    }
    const manifest = await deps.readTerminalReleaseManifest(deps.db, row.id);
    if (manifest.kind !== "found") {
      noteSweepHeld(row.id, manifest.reason, "malformed");
      continue;
    }
    const execution = deps.runTerminalReleaseContinuation(row.id).then(result => {
      if (result.kind === "held") {
        noteSweepHeld(row.id, result.reason, "pending");
      } else {
        warningStates.delete(row.id);
        completedCount += 1;
      }
    }).catch(error => {
      noteSweepHeld(row.id, "continuation_execution_error", "execution_error", error);
    });
    executions.push(execution);
    trackHeartbeatExecution(deps.db, execution);
  }

  if (executions.length === 0 && sweepWarnings.length === 0) return;
  void Promise.allSettled(executions).then(() => {
    if (sweepWarnings.length === 0) return;
    const reasonCounts: Record<string, number> = {};
    let malformedCount = 0;
    let pendingCount = 0;
    let executionErrorCount = 0;
    let totalHolds = 0;
    for (const warning of sweepWarnings) {
      reasonCounts[warning.reason] = (reasonCounts[warning.reason] ?? 0) + 1;
      totalHolds += warning.holds;
      if (warning.kind === "malformed") malformedCount += 1;
      if (warning.kind === "pending") pendingCount += 1;
      if (warning.kind === "execution_error") executionErrorCount += 1;
    }
    logger.warn({
      scannedCount: continuationRows.length,
      pendingCount,
      malformedCount,
      executionErrorCount,
      completedCount,
      inflightCount,
      suppressedWarningCount,
      reasonCounts,
      distinctEventCountsByReason: Object.fromEntries(
        Array.from(distinctEventIdsByReason, ([reason, eventIds]) => [reason, eventIds.size]),
      ),
      cursorLag: {
        highWaterAgeMs: cursorAgeMs(highWater, sweepStartedAtMs),
        backlogCursorAgeMs: cursorAgeMs(backlogCursor, sweepStartedAtMs),
        highWaterScanExhausted,
        backlogScanExhausted,
      },
      totalHolds,
      sampleContinuationEventIds: sweepWarnings.slice(0, 5).map(warning => warning.eventId),
      firstErrorCategory: sweepWarnings.find(warning => warning.errorCategory)?.errorCategory ?? null,
    }, "terminal release reaper left continuation pending");
  });
}
