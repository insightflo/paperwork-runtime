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
  for (const row of continuationRows) {
    if (deps.terminalContinuationInflight.has(row.id)) continue;
    const manifest = await deps.readTerminalReleaseManifest(deps.db, row.id);
    if (manifest.kind !== "found") {
      const notice = noteHeld(row.id, manifest.reason);
      if (notice.shouldWarn) {
        logger.warn({ continuationEventId: row.id, reason: manifest.reason, holds: notice.state.holds },
          "terminal release reaper left malformed continuation held");
      }
      continue;
    }
    const execution = deps.runTerminalReleaseContinuation(row.id).then(result => {
      if (result.kind === "held") {
        const notice = noteHeld(row.id, result.reason);
        if (notice.shouldWarn) {
          logger.warn({ continuationEventId: row.id, reason: result.reason, holds: notice.state.holds },
            "terminal release reaper left continuation pending");
        }
      } else {
        warningStates.delete(row.id);
      }
    }).catch(error => {
      const notice = noteHeld(row.id, "continuation_execution_error");
      if (notice.shouldWarn) {
        logger.warn({ err: error, continuationEventId: row.id, holds: notice.state.holds },
          "terminal release reaper continuation failed; durable obligation remains pending");
      }
    });
    trackHeartbeatExecution(deps.db, execution);
  }
}
