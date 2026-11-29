export type OverflowAction =
  | "none"
  | "trim_tool_outputs"
  | "prune_old_turns"
  | "compact_session"
  | "reject_oversize";

export interface OverflowPlanInput {
  currentTokens: number;
  maxContextTokens: number;
  toolOutputTokens: number;
  prunableTurnTokens: number;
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
