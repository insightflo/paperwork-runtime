export const DEFAULT_WARN_REMAINING_TURNS = 3;
export const DEFAULT_REPEAT_TOOL_LIMIT = 3;

export interface AgentTurnBudgetInput {
  currentTurn: number;
  maxTurns: number;
  consecutiveSameToolCount?: number;
  warnRemainingTurns?: number;
  repeatToolLimit?: number;
}

export interface AgentTurnBudgetDecision {
  action: "continue" | "warn_wrap_up" | "force_stop";
  remainingTurns: number;
  reason: string;
}

function sanitizeWithMinimum(value: number, minimum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.max(minimum, value);
}

function sanitizeOptionalWithMinimum(
  value: number | undefined,
  minimum: number,
  defaultValue: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return defaultValue;
  return Math.max(minimum, value);
}

export function evaluateAgentTurnBudget(input: AgentTurnBudgetInput): AgentTurnBudgetDecision {
  const currentTurn = sanitizeWithMinimum(input.currentTurn, 0);
  const maxTurns = sanitizeWithMinimum(input.maxTurns, 1);
  const repeatToolLimit = sanitizeOptionalWithMinimum(input.repeatToolLimit, 1, DEFAULT_REPEAT_TOOL_LIMIT);
  const warnRemainingTurns = sanitizeOptionalWithMinimum(input.warnRemainingTurns, 0, DEFAULT_WARN_REMAINING_TURNS);
  const consecutiveSameToolCount = input.consecutiveSameToolCount ?? 0;
  const remainingTurns = Math.max(0, maxTurns - currentTurn);

  if (currentTurn >= maxTurns) {
    return { action: "force_stop", remainingTurns: 0, reason: "max_turns_reached" };
  }

  if (consecutiveSameToolCount >= repeatToolLimit) {
    return { action: "warn_wrap_up", remainingTurns, reason: "repeated_tool_loop_detected" };
  }

  if (remainingTurns <= warnRemainingTurns) {
    return { action: "warn_wrap_up", remainingTurns, reason: "low_remaining_turns" };
  }

  return { action: "continue", remainingTurns, reason: "within_turn_budget" };
}
