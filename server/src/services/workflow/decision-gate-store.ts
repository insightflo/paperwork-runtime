import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { workflowTransitionEvents, type Db } from "@paperclipai/db";
import type { CheckpointEvidenceEnvelope } from "./checkpoint-evidence.js";
import { getDecisionGateSharpMode, getDecisionGateSharpPromotionConfig } from "./checkpoint-model-flag.js";
import {
  evaluateDecisionGate, type DecisionGateAction, type DecisionGateProvider, type DecisionGateVerdict,
} from "./decision-gate-plugin.js";
import {
  DECISION_GATE_EVENT_SCHEMA_VERSION, decisionGateOutcomePayloadSchema, decisionGateVerdictPayloadSchema,
  foldDecisionGateHistory, isExecutableSharpActionV1, isOutcomeVerificationConsistentWithCheckpoint,
  type DecisionGateOutcomeClass, type DecisionGateOutcomePayload, type DecisionGateOutcomeVerification,
  type DecisionGatePromotionConfig, type DecisionGatePromotionState, type DecisionGateSource,
  type DecisionGateVerdictPayload, type ExecutableSharpActionV1, type IsolatedOutcomeReason,
} from "./decision-gate-promotion.js";
import {
  extractDecisionGateSignatureFromEnvelope, type DecisionGate, type DecisionGateStepKind,
  type DecisionGateWorkflowMode,
} from "./decision-gate-signature.js";
import { parseStepCheckpointAttempt, type StepCheckpointAttempt } from "./step-checkpoint-identity.js";

export const DECISION_GATE_LAYER = "decision_gate" as const;
export const DECISION_GATE_VERDICT_EVENT_TYPE = "decision_gate_verdict" as const;
export const DECISION_GATE_OUTCOME_EVENT_TYPE = "decision_gate_outcome" as const;
export const DECISION_GATE_SHARP_PROVIDER_ID = "sharp:auto-wire.v1" as const;
export const DECISION_GATE_SHARP_REASON = "sharp_auto_wire_v1" as const;
export const DECISION_GATE_HISTORY_LIMIT = 200;

export type DecisionGateCheckpointAttempt = StepCheckpointAttempt;
export type DecisionGateLedgerDb = Pick<Db, "select" | "insert"> & Partial<Pick<Db, "transaction">>;
type LedgerExec = Pick<Db, "select" | "insert">;

export interface CanonicalVerdictRow {
  id: string; companyId: string; idempotencyKey: string; created: boolean; payload: DecisionGateVerdictPayload;
}
export interface CanonicalOutcomeRow {
  id: string; companyId: string; idempotencyKey: string; created: boolean; payload: DecisionGateOutcomePayload;
}

export interface InsertDecisionGateVerdictInput {
  gate: DecisionGate; signatureKey: string; evidenceHash: string; attempt: DecisionGateCheckpointAttempt;
  action: DecisionGateAction; decisionSource: DecisionGateSource; providerId: string; sharpMode: "shadow" | "on";
  shadowSharpCandidate?: { action: ExecutableSharpActionV1; samples: number; ewma: number; agreement: boolean };
  createdAt?: Date;
}
export interface InsertDecisionGateOutcomeInput {
  companyId: string; verdictEventId: string; outcomeClass: DecisionGateOutcomeClass;
  isolatedReason?: IsolatedOutcomeReason; verification: DecisionGateOutcomeVerification; createdAt?: Date;
}
export interface EvaluateDecisionGateWithSharpInput {
  db: DecisionGateLedgerDb; gate: DecisionGate; evidence: CheckpointEvidenceEnvelope;
  provider: DecisionGateProvider; maxAttempts: number; attempt: DecisionGateCheckpointAttempt;
  stepKind: DecisionGateStepKind | null | undefined; workflowMode: DecisionGateWorkflowMode | null | undefined;
  pluginMode?: "off" | "shadow" | "on"; timeoutMs?: number; signal?: AbortSignal; config?: DecisionGatePromotionConfig;
}

export function verdictIdempotencyKey(gate: DecisionGate, attempt: DecisionGateCheckpointAttempt): string {
  const a = parseStepCheckpointAttempt(attempt);
  return `dg:v1:verdict:${gate}:${a.stepRunId}:${a.executionGeneration}:${a.iterationIndex}:${a.retryCount}`;
}
export const outcomeIdempotencyKey = (verdictEventId: string): string => `dg:v1:outcome:${verdictEventId}`;

async function withLedgerTx<T>(db: DecisionGateLedgerDb, fn: (exec: LedgerExec) => Promise<T>): Promise<T> {
  return typeof db.transaction === "function" ? db.transaction((tx) => fn(tx as unknown as LedgerExec)) : fn(db);
}

async function selectCanonicalByKey(exec: LedgerExec, companyId: string, idempotencyKey: string) {
  const [row] = await exec
    .select({ id: workflowTransitionEvents.id, payload: workflowTransitionEvents.payload })
    .from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.idempotencyKey, idempotencyKey)))
    .limit(1);
  return row ?? null;
}

export async function insertDecisionGateVerdict(
  db: DecisionGateLedgerDb,
  input: InsertDecisionGateVerdictInput,
): Promise<CanonicalVerdictRow> {
  const attempt = parseStepCheckpointAttempt(input.attempt);
  const idempotencyKey = verdictIdempotencyKey(input.gate, attempt);
  const payload = decisionGateVerdictPayloadSchema.parse({
    schemaVersion: DECISION_GATE_EVENT_SCHEMA_VERSION,
    gate: input.gate,
    signatureKey: input.signatureKey,
    evidenceHash: input.evidenceHash,
    checkpoint: attempt,
    action: input.action,
    actionParamsCanonical: null,
    decisionSource: input.decisionSource,
    providerId: input.providerId.trim().slice(0, 128) || "unknown-provider",
    sharpMode: input.sharpMode,
    ...(input.shadowSharpCandidate ? { shadowSharpCandidate: input.shadowSharpCandidate } : {}),
  });

  return withLedgerTx(db, async (exec) => {
    const inserted = await exec.insert(workflowTransitionEvents).values({
      companyId: attempt.companyId, missionId: attempt.missionId, workflowRunId: attempt.workflowRunId,
      workflowStepRunId: attempt.stepRunId, executionGeneration: attempt.executionGeneration,
      eventType: DECISION_GATE_VERDICT_EVENT_TYPE, layer: DECISION_GATE_LAYER,
      fromStatus: null, toStatus: null, decision: payload.action, verdict: null, reason: null,
      reasonCode: payload.decisionSource === "sharp" ? DECISION_GATE_SHARP_REASON : "tier2_verdict",
      correlationId: payload.signatureKey, idempotencyKey,
      payload: payload as unknown as Record<string, unknown>,
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });

    const row = await selectCanonicalByKey(exec, attempt.companyId, idempotencyKey);
    if (!row) throw new Error("decision_gate_verdict_canonical_row_missing");
    return {
      id: row.id, companyId: attempt.companyId, idempotencyKey,
      created: inserted.length > 0, payload: decisionGateVerdictPayloadSchema.parse(row.payload),
    };
  });
}

export async function insertDecisionGateOutcome(
  db: DecisionGateLedgerDb,
  input: InsertDecisionGateOutcomeInput,
): Promise<CanonicalOutcomeRow | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.verdictEventId)) return null;
  return withLedgerTx(db, async (exec) => {
    const [verdictRow] = await exec
      .select({ id: workflowTransitionEvents.id, correlationId: workflowTransitionEvents.correlationId, payload: workflowTransitionEvents.payload })
      .from(workflowTransitionEvents)
      .where(and(
        eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.id, input.verdictEventId),
        eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER), eq(workflowTransitionEvents.eventType, DECISION_GATE_VERDICT_EVENT_TYPE),
      )).limit(1);
    if (!verdictRow) return null;

    const parsedVerdict = decisionGateVerdictPayloadSchema.safeParse(verdictRow.payload);
    if (!parsedVerdict.success) return null;
    const verdict = parsedVerdict.data;
    if (verdict.checkpoint.companyId !== input.companyId || verdict.signatureKey !== verdictRow.correlationId) return null;
    if (!isOutcomeVerificationConsistentWithCheckpoint(verdict.checkpoint, input.verification)) return null;
    const payload = decisionGateOutcomePayloadSchema.parse({
      schemaVersion: DECISION_GATE_EVENT_SCHEMA_VERSION,
      gate: verdict.gate, signatureKey: verdict.signatureKey, verdictEventId: verdictRow.id,
      checkpoint: verdict.checkpoint, action: verdict.action, decisionSource: verdict.decisionSource,
      outcomeClass: input.outcomeClass,
      ...(input.isolatedReason !== undefined ? { isolatedReason: input.isolatedReason } : {}),
      verification: input.verification,
    });
    const idempotencyKey = outcomeIdempotencyKey(verdictRow.id);

    const inserted = await exec.insert(workflowTransitionEvents).values({
      companyId: verdict.checkpoint.companyId, missionId: verdict.checkpoint.missionId,
      workflowRunId: verdict.checkpoint.workflowRunId, workflowStepRunId: verdict.checkpoint.stepRunId,
      executionGeneration: verdict.checkpoint.executionGeneration,
      eventType: DECISION_GATE_OUTCOME_EVENT_TYPE, layer: DECISION_GATE_LAYER,
      fromStatus: null, toStatus: null, decision: verdict.action, verdict: payload.outcomeClass, reason: null,
      reasonCode: payload.isolatedReason ?? payload.outcomeClass, correlationId: verdict.signatureKey, idempotencyKey,
      payload: payload as unknown as Record<string, unknown>,
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });

    const row = await selectCanonicalByKey(exec, verdict.checkpoint.companyId, idempotencyKey);
    if (!row) throw new Error("decision_gate_outcome_canonical_row_missing");
    return {
      id: row.id, companyId: verdict.checkpoint.companyId, idempotencyKey,
      created: inserted.length > 0, payload: decisionGateOutcomePayloadSchema.parse(row.payload),
    };
  });
}

export async function loadDecisionGatePromotionState(
  db: Pick<Db, "select">,
  input: { companyId: string; signatureKey: string; config?: DecisionGatePromotionConfig },
): Promise<DecisionGatePromotionState> {
  const cols = { id: workflowTransitionEvents.id, eventType: workflowTransitionEvents.eventType, createdAt: workflowTransitionEvents.createdAt, payload: workflowTransitionEvents.payload };
  const rows = await db.select(cols).from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER), eq(workflowTransitionEvents.correlationId, input.signatureKey)))
    .orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id))
    .limit(DECISION_GATE_HISTORY_LIMIT);

  let ordered = rows.reverse();
  if (ordered.length === DECISION_GATE_HISTORY_LIMIT) {
    const verdictIds = new Set(ordered.filter((r) => r.eventType === DECISION_GATE_VERDICT_EVENT_TYPE).map((r) => r.id));
    const missingIds = new Set<string>();
    for (const r of ordered) {
      if (r.eventType !== DECISION_GATE_OUTCOME_EVENT_TYPE) continue;
      const parsed = decisionGateOutcomePayloadSchema.safeParse(r.payload);
      if (parsed.success && !verdictIds.has(parsed.data.verdictEventId)) missingIds.add(parsed.data.verdictEventId);
    }
    if (missingIds.size > 0) {
      const parents = await db.select(cols).from(workflowTransitionEvents)
        .where(and(
          eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER),
          eq(workflowTransitionEvents.correlationId, input.signatureKey), eq(workflowTransitionEvents.eventType, DECISION_GATE_VERDICT_EVENT_TYPE),
          inArray(workflowTransitionEvents.id, [...missingIds]),
        ))
        .orderBy(asc(workflowTransitionEvents.createdAt), asc(workflowTransitionEvents.id));
      ordered = [...parents, ...ordered];
    }
  }
  return foldDecisionGateHistory(ordered, input.config ?? getDecisionGateSharpPromotionConfig());
}

async function persistBestEffort(db: DecisionGateLedgerDb, input: InsertDecisionGateVerdictInput): Promise<void> {
  try { await insertDecisionGateVerdict(db, input); } catch { /* best-effort; never fail workflow path */ }
}

export async function evaluateDecisionGateWithSharpPromotion(
  input: EvaluateDecisionGateWithSharpInput,
): Promise<DecisionGateVerdict> {
  const pluginMode = input.pluginMode ?? "on";
  const runTier2 = () => evaluateDecisionGate({
    gate: input.gate, evidence: input.evidence, provider: input.provider, maxAttempts: input.maxAttempts,
    mode: pluginMode, timeoutMs: input.timeoutMs, signal: input.signal,
  });
  if (pluginMode === "off") return runTier2();

  const rawSharpMode = getDecisionGateSharpMode(input.attempt.missionId);
  const sharpMode = pluginMode === "shadow" && rawSharpMode === "on" ? "shadow" : rawSharpMode;
  if (sharpMode === "off" || Math.max(input.evidence.attempts.retryCount, input.attempt.retryCount) >= input.maxAttempts
    || input.attempt.companyId !== input.evidence.state.companyId) return runTier2();

  const sig = extractDecisionGateSignatureFromEnvelope({
    gate: input.gate, evidence: input.evidence, stepKind: input.stepKind, workflowMode: input.workflowMode,
  });
  if (!sig.promotable) return runTier2();

  let state: DecisionGatePromotionState;
  try {
    state = await loadDecisionGatePromotionState(input.db, {
      companyId: input.attempt.companyId, signatureKey: sig.signatureKey, config: input.config,
    });
  } catch {
    return runTier2();
  }

  const candidateAction: ExecutableSharpActionV1 | null =
    state.promotable && state.promotedAction !== null && isExecutableSharpActionV1(input.gate, state.promotedAction)
    && input.evidence.availableActions.find((entry) => entry.action === state.promotedAction)?.eligible === true
      ? state.promotedAction : null;

  const baseWrite = {
    gate: input.gate, signatureKey: sig.signatureKey,
    evidenceHash: input.evidence.evidenceHash, attempt: input.attempt,
  };

  if (sharpMode === "shadow") {
    const verdict = await runTier2();
    await persistBestEffort(input.db, {
      ...baseWrite, action: verdict.action, decisionSource: "tier2",
      providerId: verdict.providerId, sharpMode: "shadow",
      ...(candidateAction ? {
        shadowSharpCandidate: {
          action: candidateAction, samples: state.samples, ewma: state.ewma,
          agreement: verdict.action === candidateAction,
        },
      } : {}),
    });
    return verdict;
  }

  if (candidateAction) {
    try {
      const row = await insertDecisionGateVerdict(input.db, {
        ...baseWrite, action: candidateAction, decisionSource: "sharp",
        providerId: DECISION_GATE_SHARP_PROVIDER_ID, sharpMode: "on",
      });
      if (row.payload.decisionSource === "sharp" && row.payload.action === candidateAction) {
        return {
          action: candidateAction, reason: DECISION_GATE_SHARP_REASON,
          providerId: DECISION_GATE_SHARP_PROVIDER_ID, latencyMs: 0, shadow: false,
        };
      }
      return runTier2();
    } catch {
      return runTier2();
    }
  }

  const verdict = await runTier2();
  await persistBestEffort(input.db, {
    ...baseWrite, action: verdict.action, decisionSource: "tier2", providerId: verdict.providerId, sharpMode: "on",
  });
  return verdict;
}
