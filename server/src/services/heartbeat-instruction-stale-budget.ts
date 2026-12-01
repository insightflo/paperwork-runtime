export const OPERATOR_INSTRUCTION_STALE_TIMEOUT_MS_ENV = "PAPERCLIP_OPERATOR_INSTRUCTION_STALE_TIMEOUT_MS";
export const OPERATOR_INSTRUCTION_STALE_TIMEOUT_MULTIPLIER = 3;

export type OperatorInstructionReference = {
  kind: "issue_comment" | "operator_decision";
  id: string;
};

const objectRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

/** Structured operator-instruction marker persisted in the run context; prose is never inspected. */
export function readOperatorInstructionReference(contextSnapshot: unknown): OperatorInstructionReference | null {
  const context = objectRecord(contextSnapshot);
  const decisionId = nonEmptyString(context.operatorDecisionId);
  if (decisionId) return { kind: "operator_decision", id: decisionId };
  const pending = context.paperclipOperatorInstructionsUnconsumed;
  if (!Array.isArray(pending)) return null;
  for (const item of pending) {
    const id = nonEmptyString(objectRecord(item).id);
    if (id) return { kind: "issue_comment", id };
  }
  return null;
}

export function defaultOperatorInstructionStaleTimeoutMs(baseMs: number): number {
  return baseMs * OPERATOR_INSTRUCTION_STALE_TIMEOUT_MULTIPLIER;
}

/** Positive integer ms env override; missing/invalid values keep the 3x default. */
export function resolveOperatorInstructionStaleTimeoutMs(
  baseMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const fallback = defaultOperatorInstructionStaleTimeoutMs(baseMs);
  const raw = env[OPERATOR_INSTRUCTION_STALE_TIMEOUT_MS_ENV];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

export function resolveInstructionRunStaleBudget(input: {
  contextSnapshot: unknown;
  baseMs: number;
  stepAwareTimeoutMs: number;
  env?: NodeJS.ProcessEnv;
}): { timeoutMs: number; instruction: OperatorInstructionReference | null } {
  const instruction = readOperatorInstructionReference(input.contextSnapshot);
  if (!instruction) return { timeoutMs: input.stepAwareTimeoutMs, instruction: null };
  return {
    timeoutMs: Math.max(
      input.stepAwareTimeoutMs,
      resolveOperatorInstructionStaleTimeoutMs(input.baseMs, input.env),
    ),
    instruction,
  };
}
