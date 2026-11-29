export const DEFAULT_MAX_CONSECUTIVE_SKIPS = 5;

export interface HeartbeatSkipInput {
  previousStateHash: string | null;
  currentStateHash: string;
  hasUserMessage: boolean;
  hasNewFailure: boolean;
  consecutiveSkips: number;
  maxConsecutiveSkips?: number;
}

export interface HeartbeatSkipDecision {
  skip: boolean;
  reason: string;
  nextConsecutiveSkips: number;
}

export function evaluateNoOpHeartbeatSkip(input: HeartbeatSkipInput): HeartbeatSkipDecision {
  const maxConsecutiveSkips = input.maxConsecutiveSkips ?? DEFAULT_MAX_CONSECUTIVE_SKIPS;

  if (input.hasUserMessage) {
    return { skip: false, reason: "user_message_present", nextConsecutiveSkips: 0 };
  }
  if (input.hasNewFailure) {
    return { skip: false, reason: "new_failure_present", nextConsecutiveSkips: 0 };
  }
  if (!input.previousStateHash) {
    return { skip: false, reason: "no_prior_baseline", nextConsecutiveSkips: 0 };
  }
  if (input.previousStateHash !== input.currentStateHash) {
    return { skip: false, reason: "state_changed", nextConsecutiveSkips: 0 };
  }
  if (input.consecutiveSkips >= maxConsecutiveSkips) {
    return { skip: false, reason: "max_consecutive_skips_reached", nextConsecutiveSkips: 0 };
  }

  return {
    skip: true,
    reason: "unchanged_state_noop",
    nextConsecutiveSkips: Math.max(0, Math.floor(input.consecutiveSkips)) + 1,
  };
}
