// Portions adapted from get-bb/bb (apps/server/src/services/threads/lifecycle/run.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperwork/db";
import {
  HEARTBEAT_RUN_LIFECYCLE,
  heartbeatRunMoveTarget,
  isTerminalHeartbeatRunLifecycleStatus,
  transitionHeartbeatRun,
  type HeartbeatRunEffect,
  type HeartbeatRunMove,
  type HeartbeatRunRefusal,
} from "@paperwork/shared/lifecycle/heartbeat-run-lifecycle";
import type { HeartbeatRunStatus } from "@paperwork/shared";
import { publishHeartbeatRunStatus } from "./heartbeat-agent-cancellation.js";
import { notifyHeartbeatRunTerminalObservability, setHeartbeatRunStatus } from "./heartbeat-queue-lifecycle.js";
import { TERMINAL_HEARTBEAT_RUN_STATUS_VALUES } from "./heartbeat-run-status.js";
import { publishLiveEvent } from "./live-events.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type RunPatch = Partial<typeof heartbeatRuns.$inferInsert>;

export interface HeartbeatLifecycleDeps {
  /** Row-locking read inside the transaction. */
  loadRun: (tx: Db, runId: string) => Promise<HeartbeatRunRow | null>;
  /** The ONLY heartbeat_runs status writer (check-run-status-write-chokepoint). */
  setStatus: typeof setHeartbeatRunStatus;
  now: () => Date;
}

export const defaultHeartbeatLifecycleDeps: HeartbeatLifecycleDeps = {
  loadRun: async (tx, runId) =>
    (await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).for("update"))[0] ?? null,
  setStatus: setHeartbeatRunStatus,
  now: () => new Date(),
};

export interface HeartbeatLifecycleTransitionArgs {
  runId: string;
  move: HeartbeatRunMove;
  /** Extra columns written together with the status (e.g. error, errorCode). */
  patch?: RunPatch;
  /** Epoch ms after which `claim.start` is refused. Absent means no deadline. */
  deadlineAtMs?: number | null;
}

export interface HeartbeatLifecycleResult {
  outcome: "applied" | "replayed" | "refused" | "not_found";
  run: HeartbeatRunRow | null;
  refusal: HeartbeatRunRefusal | null;
  /** Execute with `flushHeartbeatLifecycleEffects` only AFTER the transaction has committed. */
  postCommit: HeartbeatRunEffect[];
}

/**
 * Runs the pure lifecycle table inside one transaction. The status is written exclusively through
 * `setHeartbeatRunStatus` with a CAS fence on the status we read; live events and wakeups are
 * deferred to the returned `postCommit` list so a rolled-back write never announces anything.
 */
export async function runHeartbeatLifecycleTransition(
  db: Db,
  args: HeartbeatLifecycleTransitionArgs,
  deps: HeartbeatLifecycleDeps = defaultHeartbeatLifecycleDeps,
): Promise<HeartbeatLifecycleResult> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const run = await deps.loadRun(tx, args.runId);
    if (!run) return { outcome: "not_found", run: null, refusal: null, postCommit: [] };
    const status = run.status as HeartbeatRunStatus;
    const now = deps.now();
    // Idempotent replay: the run already sits in the terminal state this move produces.
    if (isTerminalHeartbeatRunLifecycleStatus(status) && heartbeatRunMoveTarget(args.move) === status) {
      return { outcome: "replayed", run, refusal: null, postCommit: [] };
    }
    const result = transitionHeartbeatRun(
      {
        status,
        hasClaimLease: run.executorOwnerId != null && run.executorOwnerLeaseToken != null,
        withinDeadline: args.deadlineAtMs == null || now.getTime() <= args.deadlineAtMs,
      },
      { move: args.move },
    );
    if (result.refusal) return { outcome: "refused", run, refusal: result.refusal, postCommit: [] };
    const next = result.nextState.status;
    const patch: RunPatch = {
      ...(args.move === "claim.start" ? { startedAt: now } : {}),
      ...(isTerminalHeartbeatRunLifecycleStatus(next) ? { finishedAt: now } : {}),
      ...args.patch,
    };
    const updated = await deps.setStatus(tx, run.id, next, patch, {
      expectedStatuses: [status],
      deferLiveEvent: true,
      deferObservability: true,
    });
    if (!updated) {
      const refusal: HeartbeatRunRefusal = { code: "stale_write", status, move: args.move };
      return { outcome: "refused", run, refusal, postCommit: [] };
    }
    return { outcome: "applied", run: updated, refusal: null, postCommit: result.effects };
  });
}

export interface HeartbeatLifecycleFlushDeps {
  publish?: typeof publishLiveEvent;
  requeueWakeup?: (run: HeartbeatRunRow, reason: "orphan_reaped") => Promise<void> | void;
}

/** Post-commit effect executor. Never throws into the caller: effects are best-effort notifications. */
export async function flushHeartbeatLifecycleEffects(
  result: HeartbeatLifecycleResult,
  deps: HeartbeatLifecycleFlushDeps = {},
): Promise<void> {
  const { run } = result;
  if (!run || result.outcome !== "applied") return;
  for (const effect of result.postCommit) {
    if (effect.kind === "publish_live_event") {
      publishHeartbeatRunStatus(deps.publish ?? publishLiveEvent, run);
      if (isTerminalHeartbeatRunLifecycleStatus(effect.status)) notifyHeartbeatRunTerminalObservability(run);
    } else {
      await deps.requeueWakeup?.(run, effect.reason);
    }
  }
}

export interface FinalizationObservedFacts {
  /** Statuses the finalization layer treats as terminal. */
  terminalStatuses: readonly string[];
  /** Statuses the finalization layer treats as still in flight. */
  inFlightStatuses: readonly string[];
  /** Outcome `ensureFinalization` falls back to when the run carries none. */
  defaultTerminalOutcome: string;
}

const byName = (a: string, b: string) => a.localeCompare(b);

/**
 * Reconciles `HEARTBEAT_RUN_LIFECYCLE` with what `heartbeat-finalization/` assumes, so neither side can
 * drift silently. Throws with every divergence listed.
 */
export function assertFinalizationTableParity(
  observed: Partial<FinalizationObservedFacts> = {},
): void {
  const lifecycleTerminal = Object.keys(HEARTBEAT_RUN_LIFECYCLE)
    .filter((s) => isTerminalHeartbeatRunLifecycleStatus(s as HeartbeatRunStatus));
  const lifecycleActive = Object.keys(HEARTBEAT_RUN_LIFECYCLE).filter((s) => !lifecycleTerminal.includes(s));
  const terminal = observed.terminalStatuses ?? TERMINAL_HEARTBEAT_RUN_STATUS_VALUES;
  const problems: string[] = [];
  const compare = (label: string, expected: readonly string[], actual: readonly string[]) => {
    if (JSON.stringify([...expected].sort(byName)) !== JSON.stringify([...actual].sort(byName))) {
      problems.push(`${label}: lifecycle=[${[...expected].sort(byName)}] finalization=[${[...actual].sort(byName)}]`);
    }
  };
  compare("terminal statuses", lifecycleTerminal, terminal);
  compare("TERMINAL_HEARTBEAT_RUN_STATUS_VALUES", lifecycleTerminal, TERMINAL_HEARTBEAT_RUN_STATUS_VALUES);
  if (observed.inFlightStatuses) compare("in-flight statuses", lifecycleActive, observed.inFlightStatuses);
  if (observed.defaultTerminalOutcome !== undefined && !lifecycleTerminal.includes(observed.defaultTerminalOutcome)) {
    problems.push(`default terminal outcome "${observed.defaultTerminalOutcome}" is not a lifecycle terminal state`);
  }
  if (problems.length) throw new Error(`heartbeat lifecycle/finalization parity drift: ${problems.join("; ")}`);
}
