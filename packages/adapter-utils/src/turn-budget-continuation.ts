export const TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY = "turnBudgetContinuationCheckpoint" as const;
export const TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE = "turn_budget_continuation_checkpoint_invalid" as const;

export type TurnBudgetContinuationCheckpoint = {
  version: 1;
  adapterType: string;
  sessionId: string;
  sessionParams: Record<string, unknown> | null;
  displayId: string | null;
  cwd: string | null;
};

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function makeTurnBudgetContinuationCheckpoint(input: {
  adapterType: unknown;
  sessionId: unknown;
  sessionParams?: unknown;
  displayId?: unknown;
  cwd?: unknown;
}): TurnBudgetContinuationCheckpoint | null {
  const sessionId = readNonEmptyString(input.sessionId);
  const adapterType = readNonEmptyString(input.adapterType);
  if (!sessionId || !adapterType) return null;
  return {
    version: 1,
    adapterType,
    sessionId,
    sessionParams: readRecord(input.sessionParams),
    displayId: readNonEmptyString(input.displayId),
    cwd: readNonEmptyString(input.cwd),
  };
}

export function readTurnBudgetContinuationCheckpoint(
  context: Record<string, unknown> | null | undefined,
): TurnBudgetContinuationCheckpoint | null {
  const raw = readRecord(context?.[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]);
  if (!raw) return null;
  return makeTurnBudgetContinuationCheckpoint({
    adapterType: raw.adapterType,
    sessionId: raw.sessionId,
    sessionParams: raw.sessionParams,
    displayId: raw.displayId,
    cwd: raw.cwd,
  });
}
