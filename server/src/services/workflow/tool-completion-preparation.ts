import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { and, eq, type SQL } from "drizzle-orm";
import { missions, workflowQaRebindClaims, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db } from "@paperwork/db";
import type { WorkflowStep } from "./dag-engine.js";
import type { PersistedWorkflowStep } from "./execution-steps.js";
import type { WorkflowToolResultInput, WorkflowToolResultAcceptanceHooks } from "./workflow-tool-result-acceptance.js";
import { isStructuralGateStep } from "./control-flow/structural-gate.js";
import { planStructuralCompletion } from "./control-flow/structural-completion.js";
import { applyMachineContractTruth } from "./tool-result-truth.js";
import { verifyArtifactStepCompletion } from "./artifact-step-result.js";
import { readWorkflowToolArtifactPath } from "./tool-artifact-path.js";
import { readArtifactDigest } from "./artifact-files.js";
import { stripRetryTrackingOnSuccess } from "./retry-launch-dispatch.js";
import { isQaRebindConsumer, persistQaRebindCandidate } from "./qa-rebind-candidate.js";
import { readQaRebindContext } from "./qa-rebind-evidence.js";
import { settleToolQueueMetadata } from "./tool-queue-settle.js";
import { readCollectTargetNotFound } from "./collect-target-fallback.js";
import { readToolStepProducerFailure, type ToolStepProducerFailure } from "../missions/tool-step-producer-failure.js";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readPrecheckPermanentFailure(input: WorkflowToolResultInput): ToolStepProducerFailure | undefined {
  if (input.failure !== undefined || input.success || !isPlainRecord(input.data)) return undefined;
  if (input.data.reasonCode !== "collect_url_precheck_failed") return undefined;
  const pause = input.data.checkpointPause;
  if (!isPlainRecord(pause) || pause.schemaVersion !== "workflow.checkpoint-pause.v1" || pause.reasonCode !== "collect_url_precheck_failed") {
    return undefined;
  }
  const parsed = readToolStepProducerFailure(input.data.failure);
  return parsed !== null && parsed.code === "input_contract" && parsed.retryability === "permanent" ? parsed : undefined;
}

type CompletionRow = { run: typeof workflowRuns.$inferSelect; stepRun: typeof workflowStepRuns.$inferSelect };
export type ToolCompletionPreparationHooks = Pick<WorkflowToolResultAcceptanceHooks,
  "normalizeRecord" | "getMetadataRecord" | "readMetadataString" | "buildWorkflowStepRunMetadata">;

export function withMachineToolTruth(input: WorkflowToolResultInput, step: WorkflowStep | undefined): WorkflowToolResultInput {
  return { ...input, ...applyMachineContractTruth({
    success: input.success, data: input.data, error: input.error, exitCode: input.exitCode,
    isStructuralGate: isStructuralGateStep(step),
  }) };
}

/** Shared preparation preserves the legacy artifact, result and retention semantics. */
export async function prepareToolCompletion(
  row: CompletionRow, step: WorkflowStep | undefined, input: WorkflowToolResultInput,
  hooks: ToolCompletionPreparationHooks,
) {
  const { normalizeRecord, getMetadataRecord, readMetadataString, buildWorkflowStepRunMetadata } = hooks;
  const now = new Date();
  const existingMetadata = row.stepRun.metadata && typeof row.stepRun.metadata === "object" && !Array.isArray(row.stepRun.metadata)
    ? row.stepRun.metadata : {};
  const toolRequestId = input.requestId ?? row.stepRun.lastDispatchRequestId ?? null;
  const artifactCompletion = await verifyArtifactStepCompletion(row, (step as PersistedWorkflowStep | undefined)?.toolArtifactContract, input);
  const toolArtifactReceipt = artifactCompletion?.receipt ?? null;
  const artifactDataRecord = normalizeRecord(input.data);
  const relativeArtifactCandidate = [
    typeof input.artifactPath === "string" ? input.artifactPath.trim() : "",
    readMetadataString(artifactDataRecord.rawPath) ?? "",
    readMetadataString(artifactDataRecord.artifactPath) ?? "",
  ].find((candidate) => candidate.length > 0 && !path.isAbsolute(candidate));
  if (relativeArtifactCandidate) throw new Error(`workflow_tool_result_rejected: artifact path is not absolute (${relativeArtifactCandidate})`);
  const artifactPath = toolArtifactReceipt ? null : readWorkflowToolArtifactPath({ artifactPath: input.artifactPath, data: input.data });
  const producedArtifactSha256 = artifactPath && input.success ? await readArtifactDigest(artifactPath) : null;
  const deleteAfterUse = step?.executionControls?.deleteAfterUse === true
    || getMetadataRecord(existingMetadata, "executionControls").deleteAfterUse === true;
  const hoistedFailure = input.failure === undefined ? readPrecheckPermanentFailure(input) : undefined;
  const effectiveFailure = input.failure !== undefined ? input.failure : hoistedFailure;
  const baseToolResult = {
    requestId: input.requestId ?? row.stepRun.lastDispatchRequestId ?? null,
    toolName: input.toolName ?? null, success: input.success, stdout: input.stdout ?? null,
    ...(input.data === undefined ? {} : { data: toolArtifactReceipt ? { ...artifactDataRecord, artifactPath: undefined, rawPath: undefined } : input.data }),
    ...(artifactPath ? { artifactPath, ...(producedArtifactSha256 ? { artifactSha256: producedArtifactSha256 } : {}) } : {}),
    stderr: input.stderr ?? null, exitCode: input.exitCode ?? null, error: input.error ?? null, completedAt: now.toISOString(),
    ...(effectiveFailure === undefined ? {} : { failure: effectiveFailure }),
  };
  const toolResult = input.allowTerminalRecovery === true ? { ...baseToolResult, recoveredBy: "owner-action" } : baseToolResult;
  let resultMetadata: Record<string, unknown> = deleteAfterUse
    ? { ...(step ? buildWorkflowStepRunMetadata(step, existingMetadata) : normalizeRecord(existingMetadata)),
      retentionDeleted: { deleteAfterUse: true, toolName: input.toolName ?? null, success: input.success,
        exitCode: input.exitCode ?? null, deletedAt: now.toISOString() } }
    : { ...existingMetadata, toolResult, ...(toolArtifactReceipt ? { toolArtifactReceipt } : {}) };
  resultMetadata = settleToolQueueMetadata(resultMetadata, now.toISOString());
  const completionPlan = planStructuralCompletion({ step, success: input.success, data: input.data });
  if (deleteAfterUse) {
    delete resultMetadata.toolInvocation; delete resultMetadata.toolResult; delete resultMetadata.cacheHit;
    if (input.allowTerminalRecovery === true && completionPlan.effectiveSuccess) {
      resultMetadata.toolInvocation = { requestId: toolRequestId };
      resultMetadata.toolResult = {
        requestId: toolRequestId,
        success: true,
        completedAt: now.toISOString(),
        recoveredBy: "owner-action",
        ...(artifactPath ? { artifactPath } : {}),
      };
    }
  }
  if (completionPlan.effectiveSuccess) resultMetadata = stripRetryTrackingOnSuccess(resultMetadata) ?? resultMetadata;
  return { now, existingMetadata, toolRequestId, artifactCompletion, toolArtifactReceipt, resultMetadata, completionPlan };
}

/** Both callers use the same mutation and failure-observation behavior with their own CAS. */
export async function writePreparedToolCompletion(
  writer: Db, row: CompletionRow, step: WorkflowStep | undefined, input: WorkflowToolResultInput,
  prepared: Awaited<ReturnType<typeof prepareToolCompletion>>, condition: SQL | undefined,
  options: { requireFailureObservation?: boolean } = {},
) {
  const { now, existingMetadata, resultMetadata, completionPlan } = prepared;
  const { effectiveSuccess, structuralGateRejected, structuralContractFailure } = completionPlan;
  const nextStatus = effectiveSuccess ? "completed" : "failed";
  const [updated] = await writer.update(workflowStepRuns).set({
    status: nextStatus, startedAt: row.stepRun.startedAt ?? now, completedAt: now,
    dispatchReadyAt: effectiveSuccess && !row.stepRun.dispatchReadyAt ? now : undefined,
    lastDispatchErrorAt: effectiveSuccess ? null : now,
    lastDispatchErrorSummary: effectiveSuccess ? null
      : structuralGateRejected ? "structural_gate_request_changes"
      : structuralContractFailure ? "structural_gate_contract_failure" : (input.error ?? input.stderr ?? null),
    metadata: resultMetadata,
  }).where(and(eq(workflowStepRuns.id, row.stepRun.id), condition)).returning({
    id: workflowStepRuns.id, transitionVersion: workflowStepRuns.statusTransitionVersion,
    status: workflowStepRuns.status, metadata: workflowStepRuns.metadata,
    requestId: workflowStepRuns.lastDispatchRequestId, generation: workflowStepRuns.executionGeneration,
    acceptedAt: workflowStepRuns.lastDispatchAcceptedAt,
  });
  const collectNotFound = updated && nextStatus === "failed" ? readCollectTargetNotFound(input.data) : null;
  if (updated && collectNotFound && row.run.missionId) {
    await writer.insert(workflowTransitionEvents).values({
      companyId: row.run.companyId,
      missionId: row.run.missionId,
      workflowRunId: row.run.id,
      workflowStepRunId: updated.id,
      eventType: "collect_target_not_found",
      layer: "workflow_tool_completion",
      fromStatus: row.stepRun.status,
      toStatus: collectNotFound.userCorrectable ? "failed" : "cancelled",
      decision: collectNotFound.userCorrectable ? "user_correctable" : "self_cancel",
      reason: `collect target 404 after deterministic fallbacks; inputField=${collectNotFound.inputField}`,
      reasonCode: "collect_target_not_found",
      idempotencyKey: `collect-target-not-found:${updated.id}`,
      payload: { ...collectNotFound },
    }).onConflictDoNothing();
    if (!collectNotFound.userCorrectable) {
      await writer.update(missions).set({ status: "cancelled", completedAt: now, updatedAt: now })
        .where(and(eq(missions.id, row.run.missionId), eq(missions.companyId, row.run.companyId)));
    }
  }
  if (updated && nextStatus === "failed" && isQaRebindConsumer(row.stepRun.issueId, step, existingMetadata)) {
    const scope = { companyId: row.run.companyId, workflowRunId: row.run.id, consumerStepRunId: updated.id };
    await persistQaRebindCandidate(writer, scope);
    if (options.requireFailureObservation) {
      const context = await readQaRebindContext(writer, scope);
      if (!context) throw new Error("retained_failure_observation_scope_missing");
      // The existing observer intentionally emits nothing without an eligible historical role.
      if (context.step.issueId === null && context.step.status === "failed" &&
          (context.role === "publication" || context.role === "publication-verify")) {
        const [observed] = await writer.select().from(workflowQaRebindClaims).where(and(
          eq(workflowQaRebindClaims.companyId, scope.companyId), eq(workflowQaRebindClaims.workflowRunId, scope.workflowRunId),
          eq(workflowQaRebindClaims.consumerStepRunId, updated.id), eq(workflowQaRebindClaims.consumerStepId, context.step.stepId),
          eq(workflowQaRebindClaims.bundleDigest, context.bundleDigest)));
        if (!observed || !isDeepStrictEqual(observed.expectedDigests, context.expectedDigests)) {
          throw new Error("retained_failure_observation_missing");
        }
      }
    }
  }
  return updated;
}
