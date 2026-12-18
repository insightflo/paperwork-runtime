import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import { workflowTransitionEvents, type Db } from "@paperwork/db";

export type TerminalQualityRead = { kind: "not_applicable" } | { kind: "ready" } | { kind: "held"; reason: string };

export async function readExactTerminalQualityCompletion(db: Db, source: {
  companyId: string; missionId: string; workflowRunId: string; dispatchAuthorityVersion: number;
  workflowStepRunId: string; stepId: string; issueId: string; executionGeneration: number;
  retryCount: number; iterationIndex: number;
}): Promise<TerminalQualityRead> {
  const { QA_REMEDIATION_PREPARATION_EVENT_TYPE, QA_REMEDIATION_PREPARATION_SCHEMA_VERSION_V3,
    parseQaRemediationPreparation, qaRemediationPreparationKey } = await import("./workflow/control-flow/qa-remediation-preparation-contract.js");
  const rows = await db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, source.companyId),
    eq(workflowTransitionEvents.workflowRunId, source.workflowRunId),
    eq(workflowTransitionEvents.workflowStepRunId, source.workflowStepRunId),
    eq(workflowTransitionEvents.eventType, QA_REMEDIATION_PREPARATION_EVENT_TYPE),
  ));
  if (rows.length === 0) return { kind: "not_applicable" };
  const candidates: Array<{ row: typeof workflowTransitionEvents.$inferSelect;
    preparation: ReturnType<typeof parseQaRemediationPreparation> }> = [];
  for (const row of rows) {
    let preparation: ReturnType<typeof parseQaRemediationPreparation>;
    try { preparation = parseQaRemediationPreparation(row.payload); }
    catch { return { kind: "held", reason: "quality_reservation_malformed" }; }
    if (row.id !== preparation.preparationId || row.companyId !== preparation.companyId
      || row.missionId !== preparation.missionId || row.workflowRunId !== preparation.workflowRunId
      || row.workflowStepRunId !== preparation.producer.stepRunId || row.issueId !== preparation.producer.issueId
      || row.executionGeneration !== preparation.producer.executionGeneration
      || row.idempotencyKey !== qaRemediationPreparationKey(preparation)) {
      return { kind: "held", reason: "quality_reservation_row_binding_mismatch" };
    }
    if (preparation.companyId === source.companyId && preparation.missionId === source.missionId
      && preparation.workflowRunId === source.workflowRunId
      && preparation.dispatchAuthorityVersion === source.dispatchAuthorityVersion
      && preparation.producer.stepRunId === source.workflowStepRunId && preparation.producer.stepId === source.stepId
      && preparation.producer.issueId === source.issueId
      && preparation.producer.executionGeneration === source.executionGeneration
      && preparation.producer.retryCount === source.retryCount
      && preparation.producer.iterationIndex === source.iterationIndex) candidates.push({ row, preparation });
  }
  if (candidates.length === 0) return { kind: "not_applicable" };
  if (candidates.length !== 1) return { kind: "held", reason: "quality_reservation_exact_source_ambiguous" };
  const { row, preparation } = candidates[0]!;
  if (preparation.schemaVersion !== QA_REMEDIATION_PREPARATION_SCHEMA_VERSION_V3) return { kind: "not_applicable" };

  const { classifyQualityActionHistory } = await import("./workflow/control-flow/qa-remediation-quality-history.js");
  const classified = await db.transaction(tx => classifyQualityActionHistory(tx, {
    companyId: preparation.companyId, missionId: preparation.missionId, workflowRunId: preparation.workflowRunId,
    producerStepRunId: preparation.producer.stepRunId,
    qaStepRunIds: preparation.verdicts.map(verdict => verdict.qa.stepRunId),
    qualityActionId: preparation.qualityBinding.actionId,
  }));
  if (!classified || "detail" in classified || classified.row.id !== row.id
    || !isDeepStrictEqual(classified.preparation, preparation)) {
    return { kind: "held", reason: "quality_reservation_exact_readback_failed" };
  }

  const { qaRemediationCompletionKey, validateQaRemediationCompletionEvidence } =
    await import("./workflow/control-flow/qa-remediation-completion-evidence.js");
  const { QA_REMEDIATION_COMPLETION_EVENT_TYPE } = await import("./workflow/control-flow/qa-remediation-completion.js");
  const completions = await db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, source.companyId),
    eq(workflowTransitionEvents.workflowRunId, source.workflowRunId),
    eq(workflowTransitionEvents.workflowStepRunId, source.workflowStepRunId),
    eq(workflowTransitionEvents.eventType, QA_REMEDIATION_COMPLETION_EVENT_TYPE),
    eq(workflowTransitionEvents.idempotencyKey, qaRemediationCompletionKey(preparation)),
  ));
  if (completions.length !== 1) return { kind: "held", reason: "quality_completion_missing_or_ambiguous" };
  const completion = await validateQaRemediationCompletionEvidence(db, completions[0]!, preparation);
  if (!completion.ok || completion.completion.schemaVersion !== "workflow.qa-remediation.complete.v3"
    || !completion.completion.qualityUseEvidenceRefId || completion.completion.wakes.length === 0) {
    return { kind: "held", reason: completion.ok ? "quality_completion_not_v3" : `quality_completion_${completion.reason}` };
  }
  return { kind: "ready" };
}

export function safeTypedQualityHold(error: unknown): { outcome: string; reason?: string } | null {
  if (!error || typeof error !== "object" || !("result" in error)) return null;
  const result = (error as { result?: unknown }).result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const fields = result as Record<string, unknown>;
  const safe = (value: unknown) => typeof value === "string" && /^[a-z0-9_:-]{1,96}$/.test(value) ? value : undefined;
  const outcome = safe(fields.outcome), reason = safe(fields.reason);
  return outcome ? { outcome, ...(reason ? { reason } : {}) } : null;
}
