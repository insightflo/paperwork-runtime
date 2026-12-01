import { z } from "zod";

const boundedString = (min: number, max: number) => z.string().trim().min(min).max(max);
const evidenceRefsSchema = z.array(boundedString(1, 300)).max(20);
const actionTypeSchema = boundedString(1, 120).regex(
  /^[A-Za-z0-9]+(?:[._:-][A-Za-z0-9]+)*$/,
  "action type must be a stable dotted, underscored, or hyphenated identifier",
);

export const recoveryRiskClassSchema = z.enum(["low", "high"]);
export const recoveryExecutorSchema = z.enum(["system", "owner", "operator"]);

export const recoveryCostSchema = z.object({
  runs: z.number().int().min(0).max(10_000),
  tokens: z.number().int().min(0).max(100_000_000),
  externalCalls: z.number().int().min(0).max(10_000),
}).strict();

export const recoveryOptionCauseSchema = z.object({
  summary: boundedString(1, 1_000),
  fingerprint: boundedString(3, 500),
  evidenceRefs: evidenceRefsSchema,
}).strict();

export const recoveryPreviousAttemptSchema = z.object({
  action: boundedString(1, 120),
  at: z.string().datetime(),
  failedBecause: boundedString(1, 1_000),
  evidenceRefs: evidenceRefsSchema,
}).strict();

export const recoveryActionSchema = z.object({
  type: actionTypeSchema,
  args: z.record(z.string(), z.unknown()),
}).strict();

export const recoveryOptionSchema = z.object({
  optionId: boundedString(1, 80).regex(/^opt-[A-Za-z0-9]{8}$/, "optionId must use opt-<hash8>"),
  cause: recoveryOptionCauseSchema,
  previousAttempts: z.array(recoveryPreviousAttemptSchema).max(20),
  action: recoveryActionSchema,
  preconditions: z.array(boundedString(1, 500)).max(20),
  expectedOutcome: boundedString(1, 1_000),
  risk: recoveryRiskClassSchema,
  executor: recoveryExecutorSchema,
  needsHuman: z.boolean(),
  whyThisResolvesCause: boundedString(1, 1_000),
  cost: recoveryCostSchema,
}).strict();

export type RecoveryRiskClass = z.infer<typeof recoveryRiskClassSchema>;
export type RecoveryExecutor = z.infer<typeof recoveryExecutorSchema>;
export type RecoveryCost = z.infer<typeof recoveryCostSchema>;
export type RecoveryOptionCause = z.infer<typeof recoveryOptionCauseSchema>;
export type RecoveryPreviousAttempt = z.infer<typeof recoveryPreviousAttemptSchema>;
export type RecoveryAction = z.infer<typeof recoveryActionSchema>;
export type RecoveryOption = z.infer<typeof recoveryOptionSchema>;

export function parseRecoveryOption(input: unknown) {
  return recoveryOptionSchema.safeParse(input);
}
