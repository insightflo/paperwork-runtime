import { and, eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { parseObject } from "../../../adapters/utils.js";

type WakeWorkflowHint = {
  reason?: unknown;
  requestKind?: unknown;
  workflowRunId?: unknown;
  workflowStepRunId?: unknown;
  workflowExecutionGeneration?: number | null;
};

type WorkflowExecutionHintInput = {
  workflowStepRunId?: unknown;
  workflowExecutionGeneration?: number | null;
  contextStepRunId?: unknown;
  contextRunId?: unknown;
  contextGeneration?: number | null;
  contextSource?: unknown;
  inheritedCloseoutRetryVerified?: boolean;
  wake?: WakeWorkflowHint | null;
  wakeRef?: unknown;
};

/**
 * Wake reasons that re-execute the same closeout run authority (process loss, transient adapter
 * failure, turn-budget continuation all enqueue with these kinds). The reason string alone never
 * grants the context-only exception — classifyWorkflowExecutionHint still requires the parent-run
 * verification in verifyInheritedCloseoutRetryWorkflowRunId.
 */
export function isCloseoutRetryWakeReason(reason: unknown): boolean {
  return reason === "process_lost_retry" || reason === "adapter_failed_retry";
}

export async function verifyInheritedCloseoutRetryWorkflowRunId(db: Db, input: {
  companyId: string;
  agentId: string;
  issueId: string | null;
  retryOfRunId: string | null;
  workflowRunId: string | null;
}): Promise<boolean> {
  if (!input.retryOfRunId || !input.workflowRunId || input.issueId === null) return false;
  const [parent] = await db.select({
    agentId: heartbeatRuns.agentId,
    issueId: heartbeatRuns.issueId,
    contextSnapshot: heartbeatRuns.contextSnapshot,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, input.retryOfRunId),
    eq(heartbeatRuns.companyId, input.companyId),
  )).limit(1);
  if (!parent || parent.issueId === null || parent.agentId !== input.agentId || parent.issueId !== input.issueId) return false;
  const parentContext = parseObject(parent.contextSnapshot);
  return parentContext.source === "mission_supervision_closeout"
    && parentContext.wakeReason === "mission_terminal_run_closeout"
    && parentContext.workflowRunId === input.workflowRunId;
}

export async function classifyWorkflowExecutionHint(db: Db, identity: {
  companyId: string;
  agentId: string;
  issueId: string | null;
  retryOfRunId: string | null;
}, input: WorkflowExecutionHintInput): Promise<boolean> {
  const wake = input.wake ?? null;
  const inheritedCloseoutRetryVerified = input.contextSource === "mission_supervision_closeout"
    && wake !== null && isCloseoutRetryWakeReason(wake.reason) && wake.requestKind === wake.reason
    && typeof input.contextRunId === "string" && wake.workflowRunId === input.contextRunId
    ? await verifyInheritedCloseoutRetryWorkflowRunId(db, { ...identity, workflowRunId: input.contextRunId })
    : false;
  return hasWorkflowExecutionHint({ ...input, inheritedCloseoutRetryVerified });
}

export function hasWorkflowExecutionHint(input: WorkflowExecutionHintInput): boolean {
  const wake = input.wake ?? null;
  const inheritedCloseoutRetry = input.inheritedCloseoutRetryVerified === true
    && input.contextSource === "mission_supervision_closeout"
    && isCloseoutRetryWakeReason(wake?.reason);
  const contextOnlyWake = wake !== null && wake.reason === wake.requestKind
    && (wake.reason === "mission_terminal_run_closeout" || wake.reason === "provider_403_retry" || inheritedCloseoutRetry);
  const contextOnly = contextOnlyWake
    && !input.workflowStepRunId && input.workflowExecutionGeneration == null
    && !input.contextStepRunId && input.contextGeneration == null
    && !wake.workflowStepRunId && wake.workflowExecutionGeneration == null
    && !input.wakeRef;
  const contextRunId = contextOnly ? null : input.contextRunId;
  const wakeRunId = contextOnly ? null : wake?.workflowRunId;
  return Boolean(input.workflowStepRunId || input.workflowExecutionGeneration !== null && input.workflowExecutionGeneration !== undefined
    || input.contextStepRunId || contextRunId || input.contextGeneration !== null && input.contextGeneration !== undefined
    || wakeRunId || wake?.workflowStepRunId
    || wake?.workflowExecutionGeneration !== null && wake?.workflowExecutionGeneration !== undefined
    || input.wakeRef);
}
