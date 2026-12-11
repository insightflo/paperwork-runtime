// Portions adapted from get-bb/bb (packages/domain/src/thread-lifecycle.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

/** Personal endpoint (local bot) task states. */
export type EndpointTaskStatus = "pending" | "completed" | "failed";

export const ENDPOINT_TASK_STATUSES = ["pending", "completed", "failed"] as const;

export type EndpointTaskMove = "task.complete" | "task.fail" | "task.cancel";

interface EndpointTaskLifecyclePredicates {
  deviceNotRevoked?: true;
  folderPolicyAllowed?: true;
  notAcked?: true;
}

export const ENDPOINT_TASK_LIFECYCLE_PREDICATES: Record<
  EndpointTaskMove,
  EndpointTaskLifecyclePredicates
> = {
  "task.complete": { deviceNotRevoked: true, folderPolicyAllowed: true, notAcked: true },
  "task.fail": { deviceNotRevoked: true, notAcked: true },
  "task.cancel": { notAcked: true },
};

/** Terminal states (`completed`, `failed`) have empty rows: strict absorption. */
export const ENDPOINT_TASK_LIFECYCLE: Record<
  EndpointTaskStatus,
  Partial<Record<EndpointTaskMove, EndpointTaskStatus>>
> = {
  pending: {
    "task.complete": "completed",
    "task.fail": "failed",
    "task.cancel": "failed",
  },
  completed: {},
  failed: {},
};

export const ENDPOINT_TASK_INITIAL_STATUS: EndpointTaskStatus = "pending";

export interface EndpointTaskLifecycleState {
  status: EndpointTaskStatus;
  deviceNotRevoked: boolean;
  folderPolicyAllowed: boolean;
  notAcked: boolean;
}

export type EndpointTaskEffect = { kind: "persist_task_result"; status: EndpointTaskStatus };

export type EndpointTaskRefusal =
  | { code: "terminal_absorbed"; status: EndpointTaskStatus; move: EndpointTaskMove }
  | { code: "illegal_move"; status: EndpointTaskStatus; move: EndpointTaskMove }
  | {
      code: "predicate_failed";
      status: EndpointTaskStatus;
      move: EndpointTaskMove;
      predicate: keyof EndpointTaskLifecyclePredicates;
    };

export interface EndpointTaskTransitionResult {
  nextState: EndpointTaskLifecycleState;
  effects: EndpointTaskEffect[];
  refusal: EndpointTaskRefusal | null;
}

export function isTerminalEndpointTaskStatus(status: EndpointTaskStatus): boolean {
  return Object.keys(ENDPOINT_TASK_LIFECYCLE[status]).length === 0;
}

export function nextEndpointTaskStatus(
  status: EndpointTaskStatus,
  move: EndpointTaskMove,
): EndpointTaskStatus | undefined {
  return ENDPOINT_TASK_LIFECYCLE[status][move];
}

/** Pure transition: no I/O. A terminal task can never move again. */
export function transitionEndpointTask(
  state: EndpointTaskLifecycleState,
  input: { move: EndpointTaskMove },
): EndpointTaskTransitionResult {
  const { move } = input;
  const refuse = (refusal: EndpointTaskRefusal): EndpointTaskTransitionResult => ({
    nextState: state,
    effects: [],
    refusal,
  });
  if (isTerminalEndpointTaskStatus(state.status)) {
    return refuse({ code: "terminal_absorbed", status: state.status, move });
  }
  const target = nextEndpointTaskStatus(state.status, move);
  if (target === undefined) return refuse({ code: "illegal_move", status: state.status, move });
  const required = ENDPOINT_TASK_LIFECYCLE_PREDICATES[move];
  for (const predicate of ["deviceNotRevoked", "folderPolicyAllowed", "notAcked"] as const) {
    if (required[predicate] && !state[predicate]) {
      return refuse({ code: "predicate_failed", status: state.status, move, predicate });
    }
  }
  return {
    nextState: { ...state, status: target, notAcked: false },
    effects: [{ kind: "persist_task_result", status: target }],
    refusal: null,
  };
}
