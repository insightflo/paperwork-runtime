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

export async function verifyInheritedCloseoutRetryWorkflowRunId(db: Db, input: {
  companyId: string;
  agentId: string;
  issueId: string | null;
  retryOfRunId: string | null;
  workflowRunId: string | null;
}): Promise<boolean> {
  if (!input.retryOfRunId || !input.workflowRunId) return false;
  const [parent] = await db.select({
    agentId: heartbeatRuns.agentId,
    issueId: heartbeatRuns.issueId,
    contextSnapshot: heartbeatRuns.contextSnapshot,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, input.retryOfRunId),
    eq(heartbeatRuns.companyId, input.companyId),
  )).limit(1);
  if (!parent || parent.agentId !== input.agentId || parent.issueId !== input.issueId) return false;
  const parentContext = parseObject(parent.contextSnapshot);
  return parentContext.source === "mission_supervision_closeout"
    && parentContext.wakeReason === "mission_terminal_run_closeout"
    && parentContext.workflowRunId === input.workflowRunId;
}

export function hasWorkflowExecutionHint(input: {
  workflowStepRunId?: unknown;
  workflowExecutionGeneration?: number | null;
  contextStepRunId?: unknown;
  contextRunId?: unknown;
  contextGeneration?: number | null;
  contextSource?: unknown;
  inheritedCloseoutRetryVerified?: boolean;
  wake?: WakeWorkflowHint | null;
  wakeRef?: unknown;
}): boolean {
  const wake = input.wake ?? null;
  const inheritedCloseoutRetry = input.inheritedCloseoutRetryVerified === true
    && input.contextSource === "mission_supervision_closeout"
    && wake?.reason === "process_lost_retry";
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
