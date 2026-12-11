// Portions adapted from get-bb/bb (packages/domain/src/thread-lifecycle.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import type { HeartbeatRunStatus } from "../constants.js";

/** Every status move a heartbeat run can take. The table below is the only authority. */
export type HeartbeatRunMove =
  | "claim.start"
  | "run.succeed"
  | "run.fail"
  | "run.cancel"
  | "run.timeout"
  | "reaper.orphan_fail";

interface HeartbeatRunLifecyclePredicates {
  notTerminal?: true;
  hasClaimLease?: true;
  withinDeadline?: true;
}

/** Guards checked against the loaded row; a failing guard refuses the move. */
export const HEARTBEAT_RUN_LIFECYCLE_PREDICATES: Record<
  HeartbeatRunMove,
  HeartbeatRunLifecyclePredicates
> = {
  "claim.start": { notTerminal: true, hasClaimLease: true, withinDeadline: true },
  "run.succeed": { notTerminal: true },
  "run.fail": { notTerminal: true },
  "run.cancel": { notTerminal: true },
  "run.timeout": { notTerminal: true },
  "reaper.orphan_fail": { notTerminal: true },
};

/** Terminal states have empty rows: strict absorption. An absent edge means "not available". */
export const HEARTBEAT_RUN_LIFECYCLE: Record<
  HeartbeatRunStatus,
  Partial<Record<HeartbeatRunMove, HeartbeatRunStatus>>
> = {
  queued: {
    "claim.start": "running",
    "run.fail": "failed",
    "run.cancel": "cancelled",
    "run.timeout": "timed_out",
    "reaper.orphan_fail": "failed",
  },
  running: {
    "run.succeed": "succeeded",
    "run.fail": "failed",
    "run.cancel": "cancelled",
    "run.timeout": "timed_out",
    "reaper.orphan_fail": "failed",
  },
  succeeded: {},
  failed: {},
  cancelled: {},
  timed_out: {},
};

export const HEARTBEAT_RUN_INITIAL_STATUS: HeartbeatRunStatus = "queued";

export interface HeartbeatRunLifecycleState {
  status: HeartbeatRunStatus;
  hasClaimLease: boolean;
  withinDeadline: boolean;
}

export type HeartbeatRunEffect =
  | { kind: "publish_live_event"; status: HeartbeatRunStatus }
  | { kind: "requeue_wakeup"; reason: "orphan_reaped" };

export type HeartbeatRunRefusal =
  | { code: "terminal_absorbed"; status: HeartbeatRunStatus; move: HeartbeatRunMove }
  | { code: "illegal_move"; status: HeartbeatRunStatus; move: HeartbeatRunMove }
  | {
      code: "predicate_failed";
      status: HeartbeatRunStatus;
      move: HeartbeatRunMove;
      predicate: keyof HeartbeatRunLifecyclePredicates;
    }
  | { code: "stale_write"; status: HeartbeatRunStatus; move: HeartbeatRunMove };

export interface HeartbeatRunTransitionResult {
  nextState: HeartbeatRunLifecycleState;
  effects: HeartbeatRunEffect[];
  refusal: HeartbeatRunRefusal | null;
}

export function isTerminalHeartbeatRunLifecycleStatus(status: HeartbeatRunStatus): boolean {
  return Object.keys(HEARTBEAT_RUN_LIFECYCLE[status]).length === 0;
}

export function nextHeartbeatRunStatus(
  status: HeartbeatRunStatus,
  move: HeartbeatRunMove,
): HeartbeatRunStatus | undefined {
  return HEARTBEAT_RUN_LIFECYCLE[status][move];
}

/** The status a move produces from any non-terminal source (used for idempotent terminal replay). */
export function heartbeatRunMoveTarget(move: HeartbeatRunMove): HeartbeatRunStatus | undefined {
  for (const row of Object.values(HEARTBEAT_RUN_LIFECYCLE)) {
    if (row[move] !== undefined) return row[move];
  }
  return undefined;
}

function failedPredicate(
  state: HeartbeatRunLifecycleState,
  move: HeartbeatRunMove,
): keyof HeartbeatRunLifecyclePredicates | null {
  const required = HEARTBEAT_RUN_LIFECYCLE_PREDICATES[move];
  if (required.notTerminal && isTerminalHeartbeatRunLifecycleStatus(state.status)) return "notTerminal";
  if (required.hasClaimLease && !state.hasClaimLease) return "hasClaimLease";
  if (required.withinDeadline && !state.withinDeadline) return "withinDeadline";
  return null;
}

/** Pure transition: no I/O. Effects are descriptions to run only AFTER the status write commits. */
export function transitionHeartbeatRun(
  state: HeartbeatRunLifecycleState,
  input: { move: HeartbeatRunMove },
): HeartbeatRunTransitionResult {
  const { move } = input;
  const refuse = (refusal: HeartbeatRunRefusal): HeartbeatRunTransitionResult => ({
    nextState: state,
    effects: [],
    refusal,
  });
  if (isTerminalHeartbeatRunLifecycleStatus(state.status)) {
    return refuse({ code: "terminal_absorbed", status: state.status, move });
  }
  const target = nextHeartbeatRunStatus(state.status, move);
  if (target === undefined) return refuse({ code: "illegal_move", status: state.status, move });
  const predicate = failedPredicate(state, move);
  if (predicate) return refuse({ code: "predicate_failed", status: state.status, move, predicate });
  const effects: HeartbeatRunEffect[] = [{ kind: "publish_live_event", status: target }];
  if (move === "reaper.orphan_fail") effects.push({ kind: "requeue_wakeup", reason: "orphan_reaped" });
  return { nextState: { ...state, status: target }, effects, refusal: null };
}
