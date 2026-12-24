import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperwork/db";
import { isUuidLike } from "@paperwork/shared";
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
  adapterFallbackCloseoutVerified?: boolean;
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

/** S1-11: intermediate wake reasons allowed while walking retryOfRunId up to the closeout run. */
const CLOSEOUT_CHAIN_INTERMEDIATE_WAKE_REASONS = new Set([
  "process_lost_retry", "adapter_failed_retry", "provider_403_retry", "adapter_fallback",
]);
/** S1-11: fixed ancestor-walk bound; a chain longer than this is not verified (fail closed). */
const CLOSEOUT_CHAIN_HOP_BOUND = 8;

/**
 * Verified closeout ancestry: walk retryOfRunId up to CLOSEOUT_CHAIN_HOP_BOUND hops. Every hop
 * must match company, agent, issue, context source "mission_supervision_closeout" and the same
 * context workflow run id; intermediate wake reasons are limited to the retry/fallback kinds and
 * the walk must terminate on a "mission_terminal_run_closeout" run. A cycle, a missing parent or
 * the bound being reached means not verified.
 *
 * S1-11 rework 2: the real provider 403 ladder writes its anchor only into the promoted run's
 * context (contextSnapshot.retryOfRunId) — insertQueuedHeartbeat never fills the
 * heartbeat_runs.retry_of_run_id column for those runs. So for a provider_403_retry ancestor
 * with an empty column, the next hop may come from its context anchor; for every other wake
 * reason the column stays the only source. A context anchor that disagrees with a non-empty
 * column, or that is not a valid run id (number, object, malformed text), means not verified —
 * invalid values fail closed here so no database error can reach the claim.
 */
export async function verifyInheritedCloseoutRetryWorkflowRunId(db: Db, input: {
  companyId: string;
  agentId: string;
  issueId: string | null;
  retryOfRunId: string | null;
  workflowRunId: string | null;
}): Promise<boolean> {
  if (!input.retryOfRunId || !input.workflowRunId || input.issueId === null) return false;
  const visited = new Set<string>();
  let ancestorRunId: string | null = input.retryOfRunId;
  for (let hops = 0; ancestorRunId !== null && hops < CLOSEOUT_CHAIN_HOP_BOUND; hops += 1) {
    if (visited.has(ancestorRunId)) return false;
    visited.add(ancestorRunId);
    const [ancestor] = await db.select({
      agentId: heartbeatRuns.agentId,
      issueId: heartbeatRuns.issueId,
      retryOfRunId: heartbeatRuns.retryOfRunId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, ancestorRunId),
      eq(heartbeatRuns.companyId, input.companyId),
    )).limit(1);
    if (!ancestor || ancestor.issueId === null || ancestor.agentId !== input.agentId
      || ancestor.issueId !== input.issueId) return false;
    const ancestorContext = parseObject(ancestor.contextSnapshot);
    if (ancestorContext.source !== "mission_supervision_closeout"
      || ancestorContext.workflowRunId !== input.workflowRunId) return false;
    if (ancestorContext.wakeReason === "mission_terminal_run_closeout") return true;
    if (typeof ancestorContext.wakeReason !== "string"
      || !CLOSEOUT_CHAIN_INTERMEDIATE_WAKE_REASONS.has(ancestorContext.wakeReason)) return false;
    const columnRunId: string | null = typeof ancestor.retryOfRunId === "string" && ancestor.retryOfRunId
      ? ancestor.retryOfRunId
      : null;
    if (ancestorContext.wakeReason !== "provider_403_retry") {
      ancestorRunId = columnRunId;
      continue;
    }
    const contextAnchor = ancestorContext.retryOfRunId;
    if (contextAnchor === undefined || contextAnchor === null) {
      ancestorRunId = columnRunId;
      continue;
    }
    if (typeof contextAnchor !== "string" || contextAnchor.trim() !== contextAnchor
      || !isUuidLike(contextAnchor)) return false;
    if (columnRunId !== null && columnRunId !== contextAnchor) return false;
    ancestorRunId = contextAnchor;
  }
  return false;
}

/**
 * S1-11 rework 1: a finished (succeeded) mission-supervision closeout run settles at cleanup, but
 * it must not release an issue another run owns. The legacy release path selects the issue by
 * issues.id = run.issueId and clears executionRunId/checkoutRunId without an owner check, so a
 * live owner that took the issue while the closeout adapter ran would be erased (issue to todo).
 * The decision is made on a row locked FOR UPDATE inside the release transaction, never on the
 * earlier unlocked snapshot: an owner change between read and write cannot be lost — either the
 * competing owner commits before the lock (the decision sees it and holds) or it waits for this
 * transaction and wins after the release writes. Holds only for a succeeded run whose context
 * source is the mission supervision closeout, that does not own the issue (neither owner column
 * is this run) while another run does. Failed runs (guarded elsewhere) and every other run kind
 * are out of scope.
 */
export async function shouldHoldCloseoutIssueForOtherOwner(tx: Pick<Db, "select">, run: {
  id: string;
  status: string;
  contextSnapshot: unknown;
}, issue: { id: string; companyId: string }, options: { readonly skipLocked?: boolean } = {}):
  Promise<boolean> {
  if (run.status !== "succeeded") return false;
  if (parseObject(run.contextSnapshot).source !== "mission_supervision_closeout") return false;
  const lockConfig = options.skipLocked === true ? { skipLocked: true as const } : undefined;
  const [owner] = await tx
    .select({ executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
    .from(issues)
    .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)))
    .for("update", lockConfig)
    .limit(1);
  // Recovery lane (skip locked): an unlocked row means the decision cannot be made safely — hold
  // and let the next recovery tick retry. Normal lane: a missing row makes later writes no-ops.
  if (!owner) return options.skipLocked === true;
  const isOwner = owner.executionRunId === run.id || owner.checkoutRunId === run.id;
  const ownedByOtherRun = (owner.executionRunId != null && owner.executionRunId !== run.id)
    || (owner.checkoutRunId != null && owner.checkoutRunId !== run.id);
  return !isOwner && ownedByOtherRun;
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
  // S1-11: the real adapter_fallback enqueue always writes a NULL wake workflow run id, so the
  // fallback is exempted as context-only only in that shape and only with verified ancestry. A
  // wake carrying any workflow run id stays workflow execution (queued-run-claim-stall contract).
  const adapterFallbackCloseoutVerified = input.contextSource === "mission_supervision_closeout"
    && wake !== null && wake.reason === "adapter_fallback" && wake.requestKind === "adapter_fallback"
    && wake.workflowRunId == null && typeof input.contextRunId === "string"
    ? await verifyInheritedCloseoutRetryWorkflowRunId(db, { ...identity, workflowRunId: input.contextRunId })
    : false;
  return hasWorkflowExecutionHint({ ...input, inheritedCloseoutRetryVerified, adapterFallbackCloseoutVerified });
}

export function hasWorkflowExecutionHint(input: WorkflowExecutionHintInput): boolean {
  const wake = input.wake ?? null;
  const inheritedCloseoutRetry = input.inheritedCloseoutRetryVerified === true
    && input.contextSource === "mission_supervision_closeout"
    && isCloseoutRetryWakeReason(wake?.reason);
  const adapterFallbackCloseout = input.adapterFallbackCloseoutVerified === true
    && input.contextSource === "mission_supervision_closeout"
    && wake !== null && wake.reason === "adapter_fallback" && wake.requestKind === "adapter_fallback"
    && wake.workflowRunId == null;
  const contextOnlyWake = wake !== null && wake.reason === wake.requestKind
    && (wake.reason === "mission_terminal_run_closeout" || wake.reason === "provider_403_retry" || inheritedCloseoutRetry || adapterFallbackCloseout);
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

/**
 * S1-11 settlement exception for positivelyClassifiesNonworkflowV1: a mission closeout run's own
 * wake carries the context workflow run id (heartbeat.wakeup mirrors it), which used to block
 * cleanup settlement for every closeout run and its verified retries. The exception holds only
 * when the context source is the mission supervision closeout, the wake's workflow run id equals
 * the context's, no step id or generation exists anywhere, and the same claim classification
 * verifies the run as non-workflow execution.
 */
export async function isExemptCloseoutSettlementWake(db: Db, run: {
  companyId: string;
  agentId: string;
  issueId: string | null;
  retryOfRunId: string | null;
  workflowStepRunId: string | null;
  workflowExecutionGeneration: number | null;
  contextSnapshot: unknown;
}, wake: WakeWorkflowHint | null): Promise<boolean> {
  if (!wake) return false;
  const context = parseObject(run.contextSnapshot);
  const contextRunId = typeof context.workflowRunId === "string" ? context.workflowRunId : null;
  if (context.source !== "mission_supervision_closeout" || !contextRunId) return false;
  if (wake.workflowRunId !== contextRunId) return false;
  const contextStepRunId = typeof context.workflowStepRunId === "string" ? context.workflowStepRunId : null;
  const contextGeneration = typeof context.workflowExecutionGeneration === "number" ? context.workflowExecutionGeneration : null;
  if (contextStepRunId !== null || contextGeneration !== null
    || run.workflowStepRunId !== null || run.workflowExecutionGeneration !== null
    || wake.workflowStepRunId != null || wake.workflowExecutionGeneration != null) return false;
  return !(await classifyWorkflowExecutionHint(db, {
    companyId: run.companyId, agentId: run.agentId, issueId: run.issueId, retryOfRunId: run.retryOfRunId,
  }, {
    workflowStepRunId: run.workflowStepRunId,
    workflowExecutionGeneration: run.workflowExecutionGeneration,
    contextStepRunId,
    contextRunId,
    contextGeneration,
    contextSource: context.source,
    wake,
  }));
}
