import { and, eq, inArray } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperwork/db";
import { isUuidLike } from "@paperwork/shared";
import { lifecycleInFlightClause } from "../../heartbeat-finalization/lifecycle-active.js";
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
 * S1-11 rework 1 + S1-12: a finished (succeeded) run settles at cleanup, but it must not release
 * an issue another run owns. The legacy release path selects the issue by issues.id = run.issueId
 * and clears executionRunId/checkoutRunId without an owner check, so an owner that took the issue
 * while this run's adapter ran (pause-child transfer, review checkout, adopted checkout) would be
 * erased and the issue auto-completed out from under it. The decision is made on a row locked
 * FOR UPDATE inside the release transaction, never on the earlier unlocked snapshot: an owner
 * change between read and write cannot be lost — either the competing owner commits before the
 * lock (the decision sees it and holds) or it waits for this transaction and wins after the
 * release writes. The name stays `shouldHoldCloseoutIssueForOtherOwner` (kept by the plan's gate
 * notes) even though S1-12 widened it past the closeout source. Failed, cancelled and timed-out
 * runs stay with the CMP-328 guard in heartbeat.ts.
 *
 * Which succeeded runs hold (the run itself always settles normally; a held release returns before
 * any gate, comment, activity, auto-completion or wake promotion and touches nothing):
 * - context source `mission_supervision_closeout` (S1-11, unchanged): holds for ANY other owner,
 *   live or not;
 * - every other succeeded run (S1-12): holds only while the other owner is LIVE by the repository's
 *   shared in-flight rule (`lifecycleInFlightClause`: queued or running, plus — under the
 * finalization V1 flag — a terminal-but-unsettled v1 run). The owner's row is read with a plain
 * SELECT, no lock: the release transaction already takes heartbeat_runs KEY SHARE before issues
 * FOR UPDATE, and a lock on the owner's run row here could reverse that order.
 *
 * Liveness windows that stay open, by design of this scope:
 * - If the owner ends between the plain liveness read and this transaction's commit, the hold
 *   decision already made stands: the owner's own release then waits for this transaction's
 *   issues FOR UPDATE row (this transaction commits without touching the issue) and performs the
 *   release and deferred-wake promotion afterwards — nothing is lost.
 * - With the V1 flag off, or for a non-v1 owner, an owner that is already terminal while its own
 *   release is still pending reads as not LIVE — this release then clears the columns exactly as
 *   today, and that owner's later terminalSource v1 release re-throws
 *   `terminal_release_exact_issue_owner_unproven` on every retry (pre-existing residual window;
 *   the v1 in-flight rule closes it only for v1 owners while the flag is on).
 * - A missing owner row behaves as today (not LIVE, no hold): otherwise a leftover lock would stop
 *   the auto-completion of the issue. (Both owner columns carry FK references with onDelete: set
 *   null, so in practice a deleted owner row leaves the columns null and the guard is bypassed by
 *   the owner check instead.)
 */
export async function shouldHoldCloseoutIssueForOtherOwner(tx: Pick<Db, "select">, run: {
  id: string;
  status: string;
  contextSnapshot: unknown;
}, issue: { id: string; companyId: string }, options: { readonly skipLocked?: boolean } = {}):
  Promise<boolean> {
  if (run.status !== "succeeded") return false;
  const isCloseoutSource = parseObject(run.contextSnapshot).source === "mission_supervision_closeout";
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
  if (isOwner) return false;
  const otherOwnerRunIds = [...new Set([owner.executionRunId, owner.checkoutRunId]
    .filter((ownerRunId): ownerRunId is string => ownerRunId != null))];
  if (otherOwnerRunIds.length === 0) return false;
  // S1-11 (unchanged): the mission supervision closeout source holds for any other owner.
  if (isCloseoutSource) return true;
  // S1-12: every other succeeded run holds only while the other owner is LIVE by the shared
  // in-flight rule. Plain read, no heartbeat_runs lock (see the doc comment above).
  const inFlight = await lifecycleInFlightClause(tx);
  const [liveOwner] = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, issue.companyId),
      inArray(heartbeatRuns.id, otherOwnerRunIds),
      inFlight,
    ))
    .limit(1);
  return liveOwner != null;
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
