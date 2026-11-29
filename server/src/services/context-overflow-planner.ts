export type OverflowAction =
  | "none"
  | "trim_tool_outputs"
  | "prune_old_turns"
  | "compact_session"
  | "reject_oversize";

export interface OverflowPlanInput {
  currentTokens: number;
  maxContextTokens: number;
  /** trim 으로 제거 가능한 토큰. 아래 두 풀과 겹치는 토큰을 포함해서는 안 된다. */
  toolOutputTokens: number;
  /** prune 으로 제거 가능한 토큰. toolOutputTokens 를 중복 포함하면 estimatedTokensAfter 가 과소 계산된다. */
  prunableTurnTokens: number;
  /** compact 로 제거 가능한 토큰. 앞의 두 풀과 겹치지 않아야 한다. */
  compactableTokens: number;
}

export interface OverflowPlanResult {
  overflowTokens: number;
  actions: OverflowAction[];
  estimatedTokensAfter: number;
  fitsAfterPlan: boolean;
}

function sanitizeTokenCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function planContextOverflowRecovery(input: OverflowPlanInput): OverflowPlanResult {
  const currentTokens = sanitizeTokenCount(input.currentTokens);
  const maxContextTokens = sanitizeTokenCount(input.maxContextTokens);
  const toolOutputTokens = sanitizeTokenCount(input.toolOutputTokens);
  const prunableTurnTokens = sanitizeTokenCount(input.prunableTurnTokens);
  const compactableTokens = sanitizeTokenCount(input.compactableTokens);

  const overflowTokens = Math.max(0, currentTokens - maxContextTokens);
  if (overflowTokens === 0) {
    return {
      overflowTokens: 0,
      actions: ["none"],
      estimatedTokensAfter: currentTokens,
      fitsAfterPlan: true,
    };
  }

  const actions: OverflowAction[] = [];
  let remaining = currentTokens;

  if (toolOutputTokens > 0) {
    actions.push("trim_tool_outputs");
    remaining -= toolOutputTokens;
  }

  if (remaining > maxContextTokens && prunableTurnTokens > 0) {
    actions.push("prune_old_turns");
    remaining -= prunableTurnTokens;
  }

  if (remaining > maxContextTokens && compactableTokens > 0) {
    actions.push("compact_session");
    remaining -= compactableTokens;
  }

  const estimatedTokensAfter = Math.max(0, remaining);
  const fitsAfterPlan = estimatedTokensAfter <= maxContextTokens;
  if (!fitsAfterPlan) {
    actions.push("reject_oversize");
  }

  return {
    overflowTokens,
    actions,
    estimatedTokensAfter,
    fitsAfterPlan,
  };
}
