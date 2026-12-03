import { z } from "zod";
import type { agentWakeupRequests } from "@paperclipai/db";
import { conflict } from "../../errors.js";
import { stepCheckpointAttemptSchema, stepCheckpointMismatches } from "../workflow/step-checkpoint-identity.js";

export const WORKFLOW_ATTEMPT_PROOF_KEY = "__paperclipWorkflowProducerAttempt";
export const workflowAttemptProofSchema = z.object({
  schemaVersion: z.literal(1),
  ...stepCheckpointAttemptSchema.shape,
  agentId: z.string().uuid(),
  issueId: z.string().uuid().nullable(),
  wakeupRequestId: z.string().uuid(),
  parentHeartbeatRunId: z.string().uuid().nullable(),
}).strict();

/** Reserved server field: no caller payload or deferred/context hint is authority. */
export function withoutWorkflowAttemptProof(payload: Record<string, unknown> | null) {
  if (!payload) return null;
  const clean = { ...payload };
  delete clean[WORKFLOW_ATTEMPT_PROOF_KEY];
  const context = clean._paperclipWakeContext;
  if (context && typeof context === "object" && !Array.isArray(context)) {
    const nested = { ...context } as Record<string, unknown>;
    delete nested[WORKFLOW_ATTEMPT_PROOF_KEY];
    clean._paperclipWakeContext = nested;
  }
  return clean;
}

/** A later merge preserves the first admission, including malformed/missing legacy evidence. */
export function preserveWorkflowAttemptProof(original: Record<string, unknown> | null, incoming: Record<string, unknown> | null) {
  const clean = withoutWorkflowAttemptProof(incoming);
  return original && Object.hasOwn(original, WORKFLOW_ATTEMPT_PROOF_KEY)
    ? { ...clean, [WORKFLOW_ATTEMPT_PROOF_KEY]: original[WORKFLOW_ATTEMPT_PROOF_KEY] } : clean;
}

export function readWorkflowAttemptProof(wake: typeof agentWakeupRequests.$inferSelect) {
  const parsed = workflowAttemptProofSchema.safeParse(wake.payload?.[WORKFLOW_ATTEMPT_PROOF_KEY]);
  const reject = () => { throw conflict("workproduct_producer_attempt_unproven"); };
  if (!parsed.success) return reject();
  const p = parsed.data;
  const proofCheckpoint = {
    companyId: p.companyId, missionId: p.missionId, workflowRunId: p.workflowRunId,
    stepRunId: p.stepRunId, executionGeneration: p.executionGeneration,
  };
  const wakeCheckpoint = {
    companyId: wake.companyId, missionId: wake.missionId, workflowRunId: wake.workflowRunId,
    stepRunId: wake.workflowStepRunId, executionGeneration: wake.workflowExecutionGeneration,
  };
  if (stepCheckpointMismatches(proofCheckpoint, wakeCheckpoint, "exact_checkpoint").length > 0
    || p.agentId !== wake.agentId || p.issueId !== wake.issueId
    || p.wakeupRequestId !== wake.id) return reject();
  return p;
}
