import { z } from "zod";
import type { DecisionGate } from "./decision-gate-signature.js";
import { stepCheckpointAttemptSchema, type StepCheckpointAttempt } from "./step-checkpoint-identity.js";

export const DECISION_GATE_EVENT_SCHEMA_VERSION = "dg.event.v1" as const;
export const HARD_DENIED_SHARP_ACTIONS = ["close", "escalate", "adopt_artifacts"] as const;
export const EXECUTABLE_SHARP_ACTIONS_V1 = ["continue", "rerun_step"] as const;

export type ExecutableSharpActionV1 = (typeof EXECUTABLE_SHARP_ACTIONS_V1)[number];
export type DecisionGateSource = "tier2" | "sharp";
export type DecisionGateOutcomeClass = "success" | "failure" | "isolated";
export type IsolatedOutcomeReason =
  | "shutdown_interrupted"
  | "process_lost"
  | "provider_throttle"
  | "config_error"
  | "cancelled"
  | "skipped"
  | "shadow_action_mismatch"
  | "shadow_unexecuted";

export const decisionGateActionSchema = z.enum([
  "continue", "rerun_step", "reopen_issue", "adopt_artifacts", "close", "wait", "escalate",
]);
export const decisionGateSourceSchema = z.enum(["tier2", "sharp"]);
export const isolatedOutcomeReasonSchema = z.enum([
  "shutdown_interrupted",
  "process_lost",
  "provider_throttle",
  "config_error",
  "cancelled",
  "skipped",
  "shadow_action_mismatch",
  "shadow_unexecuted",
]);

const safeNonNegInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const decisionGateVerdictPayloadSchema = z.object({
  schemaVersion: z.literal(DECISION_GATE_EVENT_SCHEMA_VERSION),
  gate: z.enum(["A", "C"]),
  signatureKey: z.string().min(1).max(128),
  evidenceHash: z.string().regex(/^[0-9a-f]{64}$/),
  checkpoint: stepCheckpointAttemptSchema,
  action: decisionGateActionSchema,
  actionParamsCanonical: z.null(),
  decisionSource: decisionGateSourceSchema,
  providerId: z.string().min(1).max(128),
  sharpMode: z.enum(["shadow", "on"]),
  shadowSharpCandidate: z.object({
    action: z.enum(EXECUTABLE_SHARP_ACTIONS_V1),
    samples: safeNonNegInt,
    ewma: z.number().min(0).max(1),
    agreement: z.boolean(),
  }).strict().optional(),
}).strict();

export const decisionGateOutcomeVerificationSchema = z.object({
  kind: z.literal("exact_attempt_terminal_state"),
  observedStatus: z.string().min(1).max(64),
  observedExecutionGeneration: safeNonNegInt,
  observedIterationIndex: safeNonNegInt,
  observedRetryCount: safeNonNegInt,
}).strict();

export const decisionGateOutcomePayloadSchema = z.object({
  schemaVersion: z.literal(DECISION_GATE_EVENT_SCHEMA_VERSION),
  gate: z.enum(["A", "C"]),
  signatureKey: z.string().min(1).max(128),
  verdictEventId: z.string().uuid(),
  checkpoint: stepCheckpointAttemptSchema,
  action: decisionGateActionSchema,
  decisionSource: decisionGateSourceSchema,
  outcomeClass: z.enum(["success", "failure", "isolated"]),
  isolatedReason: isolatedOutcomeReasonSchema.optional(),
  verification: decisionGateOutcomeVerificationSchema,
}).strict().superRefine((val, ctx) => {
  if (val.outcomeClass === "isolated" && !val.isolatedReason) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["isolatedReason"], message: "isolatedReason required" });
  }
  if (val.outcomeClass !== "isolated" && val.isolatedReason !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["isolatedReason"], message: "isolatedReason forbidden" });
  }
});

export type DecisionGateVerdictPayload = z.infer<typeof decisionGateVerdictPayloadSchema>;
export type DecisionGateOutcomePayload = z.infer<typeof decisionGateOutcomePayloadSchema>;
export type DecisionGateOutcomeVerification = z.infer<typeof decisionGateOutcomeVerificationSchema>;

export interface DecisionGatePromotionConfig {
  minSamples: number; promoteEwma: number; demoteEwma: number;
  alpha: number; cooldownTier2Wins: number; trailingWindow: number;
}

export const DEFAULT_DECISION_GATE_PROMOTION_CONFIG: DecisionGatePromotionConfig = {
  minSamples: 5, promoteEwma: 0.85, demoteEwma: 0.70, alpha: 0.20, cooldownTier2Wins: 3, trailingWindow: 5,
};

export interface DecisionGateHistoryEvent { id: string; eventType: string; createdAt?: Date | string; payload: unknown }

export interface DecisionGatePromotionState {
  samples: number; successes: number; ewma: number; consecutiveErrors: number;
  isolatedCount: number; pendingCount: number; invalidCount: number; demoted: boolean;
  cooldownTier2Successes: number; cooldownRemaining: number; trailingActions: readonly string[];
  promotedAction: ExecutableSharpActionV1 | null; promotable: boolean; reasonCode: string;
}

const HARD_DENIED_SET = new Set<string>(HARD_DENIED_SHARP_ACTIONS);
const EXECUTABLE_V1_SET = new Set<string>(EXECUTABLE_SHARP_ACTIONS_V1);

export const isHardDeniedSharpAction = (action: string): boolean => HARD_DENIED_SET.has(action);
export const isExecutableSharpActionV1 = (gate: DecisionGate, action: string): action is ExecutableSharpActionV1 =>
  (gate === "A" || gate === "C") && EXECUTABLE_V1_SET.has(action);

function sameCheckpoint(a: StepCheckpointAttempt, b: StepCheckpointAttempt): boolean {
  return a.companyId === b.companyId && a.missionId === b.missionId && a.workflowRunId === b.workflowRunId
    && a.stepRunId === b.stepRunId && a.executionGeneration === b.executionGeneration
    && a.iterationIndex === b.iterationIndex && a.retryCount === b.retryCount;
}

export function isOutcomeVerificationConsistentWithCheckpoint(
  checkpoint: StepCheckpointAttempt,
  verification: DecisionGateOutcomeVerification,
): boolean {
  return verification.observedIterationIndex === checkpoint.iterationIndex
    && verification.observedExecutionGeneration >= checkpoint.executionGeneration
    && verification.observedExecutionGeneration <= checkpoint.executionGeneration + 1
    && verification.observedRetryCount >= checkpoint.retryCount
    && verification.observedRetryCount <= checkpoint.retryCount + 1;
}

function evaluateEligibility(p: {
  gate: DecisionGate | null; samples: number; ewma: number; consecutiveErrors: number;
  pendingCount: number; invalidCount: number; cooldownRemaining: number;
  trailingKeys: readonly string[]; trailingNames: readonly string[]; config: DecisionGatePromotionConfig;
}): { promotable: boolean; promotedAction: ExecutableSharpActionV1 | null; reasonCode: string } {
  const deny = (reasonCode: string) => ({ promotable: false, promotedAction: null, reasonCode });
  if (p.invalidCount > 0) return deny("invalid_history");
  if (p.pendingCount > 0) return deny("pending_verdict");
  if (p.samples < p.config.minSamples) return deny("insufficient_samples");
  if (p.consecutiveErrors > 0) return deny("recent_failure");
  if (p.cooldownRemaining > 0) return deny("cooldown_active");
  if (p.ewma < p.config.demoteEwma) return deny("ewma_below_demote_threshold");
  if (p.ewma < p.config.promoteEwma) return deny("ewma_below_promote_threshold");
  if (p.trailingKeys.length < p.config.trailingWindow) return deny("insufficient_trailing_window");
  if (new Set(p.trailingKeys).size !== 1) return deny("non_unanimous_trailing_actions");
  const candidate = p.trailingNames[p.trailingNames.length - 1] ?? "";
  if (isHardDeniedSharpAction(candidate)) return deny("action_hard_denied");
  if (!p.gate || !isExecutableSharpActionV1(p.gate, candidate)) return deny("action_not_executable_v1");
  return { promotable: true, promotedAction: candidate, reasonCode: "promoted" };
}

export function foldDecisionGateHistory(
  events: readonly DecisionGateHistoryEvent[],
  config: DecisionGatePromotionConfig = DEFAULT_DECISION_GATE_PROMOTION_CONFIG,
): DecisionGatePromotionState {
  const verdictsById = new Map<string, DecisionGateVerdictPayload>();
  const outcomes: DecisionGateOutcomePayload[] = [];
  let invalidCount = 0;

  for (const ev of events) {
    if (!ev || typeof ev !== "object" || typeof ev.id !== "string" || !ev.id) { invalidCount += 1; continue; }
    if (ev.eventType === "decision_gate_verdict") {
      const parsed = decisionGateVerdictPayloadSchema.safeParse(ev.payload);
      if (!parsed.success || verdictsById.has(ev.id)) { invalidCount += 1; continue; }
      verdictsById.set(ev.id, parsed.data);
    } else if (ev.eventType === "decision_gate_outcome") {
      const parsed = decisionGateOutcomePayloadSchema.safeParse(ev.payload);
      if (!parsed.success) { invalidCount += 1; continue; }
      outcomes.push(parsed.data);
    } else {
      invalidCount += 1;
    }
  }

  const resolvedVerdicts = new Set<string>();
  const trailingKeys: string[] = [];
  const trailingNames: string[] = [];
  let gate: DecisionGate | null = null;
  let samples = 0, successes = 0, ewma = 0, consecutiveErrors = 0, isolatedCount = 0;
  let demoted = false, cooldownTier2Successes = 0;

  for (const outcome of outcomes) {
    const verdict = verdictsById.get(outcome.verdictEventId);
    if (!verdict || resolvedVerdicts.has(outcome.verdictEventId) || verdict.gate !== outcome.gate
      || verdict.signatureKey !== outcome.signatureKey || verdict.action !== outcome.action
      || verdict.decisionSource !== outcome.decisionSource || !sameCheckpoint(verdict.checkpoint, outcome.checkpoint)
      || !isOutcomeVerificationConsistentWithCheckpoint(verdict.checkpoint, outcome.verification)
      || (gate !== null && gate !== outcome.gate)) {
      invalidCount += 1; continue;
    }
    gate = outcome.gate;
    resolvedVerdicts.add(outcome.verdictEventId);
    if (outcome.outcomeClass === "isolated") { isolatedCount += 1; continue; }

    samples += 1;
    const x = outcome.outcomeClass === "success" ? 1 : 0;
    ewma = samples === 1 ? x : config.alpha * x + (1 - config.alpha) * ewma;
    trailingKeys.push(`${outcome.action}:${JSON.stringify(verdict.actionParamsCanonical ?? null)}`);
    trailingNames.push(outcome.action);
    if (trailingKeys.length > config.trailingWindow) { trailingKeys.shift(); trailingNames.shift(); }

    if (outcome.outcomeClass === "success") {
      successes += 1;
      consecutiveErrors = 0;
      if (demoted && cooldownTier2Successes < config.cooldownTier2Wins) {
        cooldownTier2Successes = outcome.decisionSource === "tier2" ? cooldownTier2Successes + 1 : 0;
      }
    } else {
      consecutiveErrors += 1;
      demoted = true;
      cooldownTier2Successes = 0;
    }
  }

  const pendingCount = verdictsById.size - resolvedVerdicts.size;
  const cooldownRemaining = demoted ? Math.max(0, config.cooldownTier2Wins - cooldownTier2Successes) : 0;
  const decision = evaluateEligibility({
    gate, samples, ewma, consecutiveErrors, pendingCount, invalidCount, cooldownRemaining,
    trailingKeys, trailingNames, config,
  });
  return {
    samples, successes, ewma, consecutiveErrors, isolatedCount, pendingCount, invalidCount,
    demoted, cooldownTier2Successes, cooldownRemaining, trailingActions: trailingKeys, ...decision,
  };
}
