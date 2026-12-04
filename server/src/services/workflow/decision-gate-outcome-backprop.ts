import { and, asc, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { heartbeatRuns, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { decisionGateVerdictPayloadSchema, type DecisionGateOutcomeClass, type DecisionGateOutcomeVerification, type DecisionGateVerdictPayload, type IsolatedOutcomeReason } from "./decision-gate-promotion.js";
import { DECISION_GATE_LAYER, DECISION_GATE_VERDICT_EVENT_TYPE, insertDecisionGateOutcome, type DecisionGateLedgerDb } from "./decision-gate-store.js";
import { deriveDecisionGateSpanId, deriveStepSpanId, enqueueObservabilityScore, isLangfuseEnabled, resolveTraceId } from "../../lib/observability/index.js";

const CHECKPOINT_REOPEN_EVENTS = ["workflow_checkpoint_rerun_step", "workflow_checkpoint_continue"] as const;
const WORKFLOW_RETRY_SCHEDULED_EVENT = "workflow_step_retry_scheduled" as const;
const IN_FLIGHT_STATUSES = new Set(["pending", "running", "queued"]);
const PROVIDER_THROTTLE_CODES = new Set([
  "provider_throttle", "provider_throttled", "rate_limit", "provider_overloaded", "provider_quota_exhausted",
]);
const CONFIG_ERROR_CODES = new Set(["config_error", "invalid_config", "missing_config"]);

const checkpointReopenMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  action: z.enum(["continue", "rerun_step"]),
  at: z.string().datetime(),
}).strict();

export interface DecisionGateReopenEvidence { action: "continue" | "rerun_step" | "wait"; at: Date }
export type DecisionGateOutcomeClassification =
  | { kind: "pending" }
  | { kind: "settle"; outcomeClass: DecisionGateOutcomeClass; isolatedReason?: IsolatedOutcomeReason; verification: DecisionGateOutcomeVerification };

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

function classifyFailedErrorCode(errorCode: string | null | undefined): IsolatedOutcomeReason | null {
  const code = nonEmpty(errorCode)?.toLowerCase();
  if (!code) return null;
  if (code === "shutdown_interrupted") return "shutdown_interrupted";
  if (code === "process_lost") return "process_lost";
  if (PROVIDER_THROTTLE_CODES.has(code)) return "provider_throttle";
  if (CONFIG_ERROR_CODES.has(code)) return "config_error";
  return null;
}

export function extractReopenEvidenceFromMetadata(metadata: unknown): DecisionGateReopenEvidence | null {
  const parsed = checkpointReopenMetadataSchema.safeParse(asRecord(metadata).checkpointReopen);
  if (!parsed.success) return null;
  const at = new Date(parsed.data.at);
  return Number.isFinite(at.getTime()) ? { action: parsed.data.action, at } : null;
}

function extractStepMachineErrorCode(metadata: unknown, heartbeatErrorCode: string | null): string | null {
  const rec = asRecord(metadata);
  const toolResult = asRecord(rec.toolResult);
  return nonEmpty(heartbeatErrorCode)
    ?? nonEmpty(asRecord(toolResult.failure).code)
    ?? nonEmpty(asRecord(toolResult.data).reasonCode)
    ?? nonEmpty(asRecord(rec.toolInvocation).dispatchError);
}

function makeVerification(
  cp: DecisionGateVerdictPayload["checkpoint"],
  observedStatus: string,
  observedExecutionGeneration = cp.executionGeneration,
  observedRetryCount = cp.retryCount,
): DecisionGateOutcomeVerification {
  return {
    kind: "exact_attempt_terminal_state",
    observedStatus: observedStatus || "unknown",
    observedExecutionGeneration,
    observedIterationIndex: cp.iterationIndex,
    observedRetryCount,
  };
}

export function classifyDecisionGateTerminalOutcome(input: {
  verdict: DecisionGateVerdictPayload;
  verdictCreatedAt: Date;
  run: { status: string };
  stepRun: { status: string; executionGeneration: number; iterationIndex: number; retryCount: number };
  reopenEvidence: DecisionGateReopenEvidence | null;
  errorCode: string | null;
}): DecisionGateOutcomeClassification {
  const { verdict, verdictCreatedAt, run, stepRun, reopenEvidence, errorCode } = input;
  const cp = verdict.checkpoint;
  const baseVer = makeVerification(cp, stepRun.status);

  if (stepRun.iterationIndex !== cp.iterationIndex) {
    return { kind: "settle", outcomeClass: "isolated", isolatedReason: "shadow_unexecuted", verification: baseVer };
  }

  const reopenAfterVerdict = reopenEvidence !== null && reopenEvidence.at.getTime() >= verdictCreatedAt.getTime();
  const genInRange = stepRun.executionGeneration >= cp.executionGeneration && stepRun.executionGeneration <= cp.executionGeneration + 1;
  const retryMatched = stepRun.retryCount === cp.retryCount + 1
    || (verdict.action === "continue" && stepRun.retryCount === cp.retryCount);

  if (reopenAfterVerdict && reopenEvidence.action === verdict.action) {
    if (!genInRange || !retryMatched) {
      if (stepRun.executionGeneration > cp.executionGeneration + 1 || stepRun.retryCount > cp.retryCount + 1) {
        return { kind: "settle", outcomeClass: "isolated", isolatedReason: "shadow_unexecuted", verification: baseVer };
      }
      return { kind: "pending" };
    }
    if (IN_FLIGHT_STATUSES.has(stepRun.status)) return { kind: "pending" };

    const ver = makeVerification(cp, stepRun.status, stepRun.executionGeneration, stepRun.retryCount);
    if (stepRun.status === "completed") return { kind: "settle", outcomeClass: "success", verification: ver };
    if (stepRun.status === "skipped") return { kind: "settle", outcomeClass: "isolated", isolatedReason: "skipped", verification: ver };
    if (stepRun.status === "cancelled" || run.status === "cancelled") {
      return { kind: "settle", outcomeClass: "isolated", isolatedReason: "cancelled", verification: ver };
    }
    if (stepRun.status === "failed") {
      const isolatedReason = classifyFailedErrorCode(errorCode);
      return isolatedReason
        ? { kind: "settle", outcomeClass: "isolated", isolatedReason, verification: ver }
        : { kind: "settle", outcomeClass: "failure", verification: ver };
    }
    return { kind: "pending" };
  }

  if (reopenAfterVerdict && reopenEvidence.action !== verdict.action) {
    const moved = stepRun.retryCount > cp.retryCount || stepRun.executionGeneration > cp.executionGeneration || stepRun.status !== "failed";
    const runTerminal = run.status === "failed" || run.status === "completed" || run.status === "cancelled";
    return moved || runTerminal
      ? { kind: "settle", outcomeClass: "isolated", isolatedReason: "shadow_action_mismatch", verification: baseVer }
      : { kind: "pending" };
  }

  if (run.status === "cancelled") {
    return { kind: "settle", outcomeClass: "isolated", isolatedReason: "cancelled", verification: baseVer };
  }
  if (run.status === "failed" || run.status === "completed") {
    return verdict.decisionSource === "tier2"
      ? { kind: "settle", outcomeClass: "isolated", isolatedReason: "shadow_unexecuted", verification: baseVer }
      : { kind: "settle", outcomeClass: "failure", verification: baseVer };
  }
  return { kind: "pending" };
}

type TxLike = Pick<Db, "select" | "insert"> & Partial<Pick<Db, "transaction">>;

async function resolveDurableReopenFallback(
  tx: TxLike, companyId: string, workflowRunId: string, stepRunId: string,
): Promise<DecisionGateReopenEvidence | null> {
  const rows = await tx.select({
    layer: workflowTransitionEvents.layer, eventType: workflowTransitionEvents.eventType,
    workflowStepRunId: workflowTransitionEvents.workflowStepRunId,
    payload: workflowTransitionEvents.payload, createdAt: workflowTransitionEvents.createdAt,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.workflowRunId, workflowRunId),
    or(
      and(eq(workflowTransitionEvents.layer, "checkpoint_model"), inArray(workflowTransitionEvents.eventType, [...CHECKPOINT_REOPEN_EVENTS])),
      and(eq(workflowTransitionEvents.layer, "workflow_retry"), eq(workflowTransitionEvents.eventType, WORKFLOW_RETRY_SCHEDULED_EVENT)),
    ),
  )).orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id)).limit(20);

  for (const row of rows) {
    if (row.layer === "workflow_retry" && row.eventType === WORKFLOW_RETRY_SCHEDULED_EVENT && row.workflowStepRunId === stepRunId) {
      return { action: "wait", at: row.createdAt };
    }
    if (row.eventType === "workflow_checkpoint_rerun_step" && row.workflowStepRunId === stepRunId) {
      return { action: "rerun_step", at: row.createdAt };
    }
    if (row.eventType === "workflow_checkpoint_continue") {
      const ids = asRecord(row.payload).reopenedStepRunIds;
      if (Array.isArray(ids) && ids.includes(stepRunId)) return { action: "continue", at: row.createdAt };
    }
  }
  return null;
}

function selectLatestReopenEvidence(
  meta: DecisionGateReopenEvidence | null,
  durable: DecisionGateReopenEvidence | null,
): DecisionGateReopenEvidence | null {
  if (!meta) return durable;
  if (!durable) return meta;
  return durable.at.getTime() > meta.at.getTime() ? durable : meta;
}

const pendingOutcomeNotExistsSql = sql`NOT EXISTS (
  SELECT 1 FROM workflow_transition_events o
  WHERE o.company_id = ${workflowTransitionEvents.companyId}
    AND o.idempotency_key = ('dg:v1:outcome:' || ${workflowTransitionEvents.id}::text)
)`;

export async function recordDecisionGateOutcome(
  db: Db,
  input: { companyId: string; workflowRunId: string; stepRunId: string; now?: Date },
): Promise<number> {
  const runBody = async (tx: TxLike): Promise<number> => {
    const pending = await tx.select({
      id: workflowTransitionEvents.id, createdAt: workflowTransitionEvents.createdAt, payload: workflowTransitionEvents.payload,
    }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, input.companyId),
      eq(workflowTransitionEvents.workflowRunId, input.workflowRunId),
      eq(workflowTransitionEvents.eventType, DECISION_GATE_VERDICT_EVENT_TYPE),
      eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER),
      eq(workflowTransitionEvents.workflowStepRunId, input.stepRunId),
      pendingOutcomeNotExistsSql,
    )).orderBy(asc(workflowTransitionEvents.createdAt), asc(workflowTransitionEvents.id)).limit(20);
    if (pending.length === 0) return 0;

    const [[run], [stepRun]] = await Promise.all([
      tx.select({ id: workflowRuns.id, status: workflowRuns.status, rootRunId: workflowRuns.rootRunId, missionId: workflowRuns.missionId }).from(workflowRuns)
        .where(and(eq(workflowRuns.id, input.workflowRunId), eq(workflowRuns.companyId, input.companyId))).limit(1),
      tx.select({
        id: workflowStepRuns.id, status: workflowStepRuns.status, executionGeneration: workflowStepRuns.executionGeneration,
        iterationIndex: workflowStepRuns.iterationIndex, retryCount: workflowStepRuns.retryCount, metadata: workflowStepRuns.metadata,
      }).from(workflowStepRuns)
        .where(and(eq(workflowStepRuns.id, input.stepRunId), eq(workflowStepRuns.workflowRunId, input.workflowRunId))).limit(1),
    ]);
    if (!run || !stepRun) return 0;

    const reopenEvidence = selectLatestReopenEvidence(
      extractReopenEvidenceFromMetadata(stepRun.metadata),
      await resolveDurableReopenFallback(tx, input.companyId, input.workflowRunId, input.stepRunId),
    );

    const [hb] = await tx.select({ errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.workflowStepRunId, stepRun.id),
      eq(heartbeatRuns.workflowExecutionGeneration, stepRun.executionGeneration),
      ...(reopenEvidence ? [gte(heartbeatRuns.createdAt, reopenEvidence.at)] : []),
    )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
    const errorCode = extractStepMachineErrorCode(stepRun.metadata, hb?.errorCode ?? null);

    let settled = 0;
    for (const row of pending) {
      const parsed = decisionGateVerdictPayloadSchema.safeParse(row.payload);
      if (!parsed.success) continue;
      const classification = classifyDecisionGateTerminalOutcome({
        verdict: parsed.data, verdictCreatedAt: row.createdAt, run, stepRun, reopenEvidence, errorCode,
      });
      if (classification.kind !== "settle") continue;

      const inserted = await insertDecisionGateOutcome(tx as unknown as DecisionGateLedgerDb, {
        companyId: input.companyId, verdictEventId: row.id, outcomeClass: classification.outcomeClass,
        ...(classification.isolatedReason !== undefined ? { isolatedReason: classification.isolatedReason } : {}),
        verification: classification.verification,
        ...(input.now ? { createdAt: input.now } : {}),
      });
      if (inserted?.created) {
        settled += 1;
        if (isLangfuseEnabled()) {
          const cp = parsed.data.checkpoint;
          enqueueObservabilityScore({
            id: `dg-outcome:${row.id}`,
            traceId: resolveTraceId({ rootRunId: run.rootRunId, workflowRunId: input.workflowRunId, missionId: run.missionId, fallbackId: input.workflowRunId }),
            observationId: parsed.data.decisionSource === "tier2"
              ? deriveDecisionGateSpanId(parsed.data.gate, cp.stepRunId, cp.executionGeneration, cp.retryCount)
              : deriveStepSpanId(cp.stepRunId),
            name: "decision_gate_outcome",
            value: classification.outcomeClass,
            dataType: "CATEGORICAL",
            ...(classification.isolatedReason ? { comment: classification.isolatedReason } : {}),
          });
        }
      }
    }
    return settled;
  };

  try {
    return typeof db.transaction === "function"
      ? await db.transaction((tx) => runBody(tx as unknown as TxLike))
      : await runBody(db as unknown as TxLike);
  } catch (err) {
    logger.warn({ err, ...input }, "Decision gate outcome backprop failed (savepoint isolated)");
    return 0;
  }
}

export async function reconcilePendingDecisionGateOutcomes(
  db: Db,
  options?: { limit?: number; now?: Date },
): Promise<number> {
  const limit = Math.max(1, Math.min(200, Math.trunc(options?.limit ?? 100)));
  const rows = await db.select({ companyId: workflowTransitionEvents.companyId, workflowRunId: workflowTransitionEvents.workflowRunId, workflowStepRunId: workflowTransitionEvents.workflowStepRunId })
    .from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.eventType, DECISION_GATE_VERDICT_EVENT_TYPE), eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER), pendingOutcomeNotExistsSql))
    .orderBy(asc(workflowTransitionEvents.createdAt), asc(workflowTransitionEvents.id)).limit(limit);
  const seen = new Set<string>();
  let total = 0;
  for (const row of rows) {
    if (!row.workflowRunId || !row.workflowStepRunId) continue;
    const key = `${row.companyId}:${row.workflowRunId}:${row.workflowStepRunId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    total += await recordDecisionGateOutcome(db, { companyId: row.companyId, workflowRunId: row.workflowRunId, stepRunId: row.workflowStepRunId, now: options?.now });
  }
  return total;
}
