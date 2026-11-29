import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { workflowTransitionEvents } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { trackHeartbeatExecution } from "./heartbeat-execution-tracker.js";

export type TerminalContinuationCursor = { createdAt: string; id: string };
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
  readonly errorMessage?: string;
};

function readErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 240);
}

/** Scan durable terminal-release continuations while rate-limiting repeated identical hold warnings. */
export async function scanTerminalReleaseContinuations(deps: TerminalContinuationScanDeps): Promise<void> {
  evictStaleTerminalContinuationWarningStates(warningStates, Date.now());
  const continuationCursor = deps.getTerminalContinuationScanCursor();
  const continuationPredicate = continuationCursor
    ? and(eq(workflowTransitionEvents.eventType, deps.TERMINAL_RELEASE_EVENT_TYPE), or(
        gt(workflowTransitionEvents.createdAt, sql`${continuationCursor.createdAt}::timestamptz`),
        and(eq(workflowTransitionEvents.createdAt, sql`${continuationCursor.createdAt}::timestamptz`),
          gt(workflowTransitionEvents.id, continuationCursor.id)),
      ))
    : eq(workflowTransitionEvents.eventType, deps.TERMINAL_RELEASE_EVENT_TYPE);
  const continuationRows = await deps.db.select({
    id: workflowTransitionEvents.id,
    createdAt: sql<string>`${workflowTransitionEvents.createdAt}::text`,
  })
    .from(workflowTransitionEvents).where(continuationPredicate)
    .orderBy(asc(workflowTransitionEvents.createdAt), asc(workflowTransitionEvents.id)).limit(50);
  if (continuationRows.length === 0) {
    deps.setTerminalContinuationScanCursor(null);
    return;
  }
  const last = continuationRows[continuationRows.length - 1]!;
  deps.setTerminalContinuationScanCursor({ createdAt: last.createdAt, id: last.id });

  const executions: Promise<void>[] = [];
  const sweepWarnings: TerminalContinuationSweepWarning[] = [];
  let suppressedWarningCount = 0;
  let completedCount = 0;
  let inflightCount = 0;
  const noteSweepHeld = (
    eventId: string,
    reason: string,
    kind: TerminalContinuationSweepWarning["kind"],
    error?: unknown,
  ) => {
    const notice = noteHeld(eventId, reason);
    if (notice.shouldWarn) {
      sweepWarnings.push({
        eventId,
        reason,
        holds: notice.state.holds,
        kind,
        ...(error === undefined ? {} : { errorMessage: readErrorMessage(error) }),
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
      totalHolds,
      sampleContinuationEventIds: sweepWarnings.slice(0, 5).map(warning => warning.eventId),
      firstErrorMessage: sweepWarnings.find(warning => warning.errorMessage)?.errorMessage ?? null,
    }, "terminal release reaper left continuation pending");
  });
}
