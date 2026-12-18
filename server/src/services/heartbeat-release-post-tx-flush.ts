import type { Db, heartbeatRuns } from "@paperwork/db";
import { insertMissingEvidenceOperatorCard, type MissingEvidenceCardEntry } from "./missions/missing-evidence-card.js";
import { isMissionTerminalOperatorDecisionRejection } from "./missions/operator-decision-mission-scope.js";
import { handleDelegatedArtifactHandback } from "./delegated-artifact-handback.js";
import {
  flushWorkProductRegistrationRetries,
  type WorkProductRegistrationRetryEntry,
} from "./heartbeat-wp-registration-retry.js";
import type { createRequestChangesOwnerAction } from "./heartbeat-request-changes-owner-action.js";
import type { WakeupOptions } from "./heartbeat-wake-context.js";

type ReleasePostTransactionLogger = typeof import("../middleware/logger.js").logger;
type EnsureMissionOwnerActionForRequestChanges = ReturnType<typeof createRequestChangesOwnerAction>;
type HeartbeatRun = typeof heartbeatRuns.$inferSelect;

type PostTransactionUnblockCompletion = { issueId: string; companyId: string; agentId: string | null };
type PostTransactionDelegatedArtifactHandback = {
  childIssueId: string;
  childWorkProductId: string;
  sourceRunId: string;
};

export const MISSING_EVIDENCE_REDISPATCH_BUDGET = 2;
export const MISSING_EVIDENCE_REQUIRED_ACTION = "register the required work product via the official Workflow API and call workflow/complete";

export function createReleasePostTransactionQueues() {
  const postTransactionWorkflowIssueSyncIssueIds = new Set<string>();
  const queuePostTransactionWorkflowIssueSync = (issueId: string | null | undefined) => {
    if (issueId) postTransactionWorkflowIssueSyncIssueIds.add(issueId);
  };
  // [GAZ-315] mission_main_executor_unblock 은 raw tx.update(done) auto-complete 로 닫히면
  //   assertCanCompleteOwnerActionWithHandback 가 우회된다. checkout 필드는 tx 내에서 정리하되
  //   done 전환은 post-tx completeUnblockActionWithSourceHandback(issueService.update → guard) 에게
  //   넘긴다. owner-recovery happy path 는 유지된다(report 기록 → guard 통과 → done).
  const postTransactionUnblockCompletions: PostTransactionUnblockCompletion[] = [];
  const queuePostTransactionUnblockCompletion = (entry: PostTransactionUnblockCompletion) => {
    postTransactionUnblockCompletions.push(entry);
  };
  const postTransactionDelegatedArtifactHandbacks: PostTransactionDelegatedArtifactHandback[] = [];
  // [slice-4 closeout evidence gate] post-tx bounded re-dispatch / exception card for runs that
  //   succeeded without the completion evidence their issue contract requires. Budget-capped:
  //   attempts 1..MISSING_EVIDENCE_REDISPATCH_BUDGET re-dispatch (when no live wake coverage),
  //   beyond that a single operator_decisions exception card (requestKey missing-evidence:<issueId>).
  const postTransactionMissingEvidenceRedispatches: MissingEvidenceCardEntry[] = [];
  const postTransactionWorkProductRegistrationRetries: WorkProductRegistrationRetryEntry[] = [];

  return {
    postTransactionWorkflowIssueSyncIssueIds,
    queuePostTransactionWorkflowIssueSync,
    postTransactionUnblockCompletions,
    queuePostTransactionUnblockCompletion,
    postTransactionDelegatedArtifactHandbacks,
    postTransactionMissingEvidenceRedispatches,
    postTransactionWorkProductRegistrationRetries,
  };
}

export type ReleasePostTransactionQueues = ReturnType<typeof createReleasePostTransactionQueues>;

export type ReleasePostTransactionFlushDeps = {
  db: Db;
  logger: ReleasePostTransactionLogger;
  enqueueWakeup: (agentId: string, opts?: WakeupOptions) => Promise<unknown>;
  startNextQueuedRunForAgent: (agentId: string) => Promise<unknown>;
  publishQueuedRun: (run: HeartbeatRun) => void;
  deliverStoredQaCorrectionWake: (
    wakeupRequestId: string,
    transactionProfile: "public_callback" | "recovery_skip_locked",
    resumeQueue: boolean,
  ) => Promise<void>;
  ensureMissionOwnerActionForRequestChanges: EnsureMissionOwnerActionForRequestChanges;
};

export async function flushReleasePostTransactionFollowUps(
  deps: ReleasePostTransactionFlushDeps,
  input: {
    transactionResult: unknown;
    queues: ReleasePostTransactionQueues;
    skipLocked?: boolean;
    resumeQueue?: boolean;
  },
): Promise<void> {
  const {
    db,
    logger,
    enqueueWakeup,
    startNextQueuedRunForAgent,
    publishQueuedRun,
    deliverStoredQaCorrectionWake,
    ensureMissionOwnerActionForRequestChanges,
  } = deps;
  const {
    postTransactionWorkflowIssueSyncIssueIds,
    postTransactionUnblockCompletions,
    postTransactionDelegatedArtifactHandbacks,
    postTransactionMissingEvidenceRedispatches,
    postTransactionWorkProductRegistrationRetries,
  } = input.queues;
  const { transactionResult } = input;

  const transactionObject =
    !!transactionResult && typeof transactionResult === "object" ? transactionResult : null;
  const transactionRecord = transactionObject as Record<string, unknown> | null;
  type PostTransactionRequestChangesOwnerAction =
    Parameters<typeof ensureMissionOwnerActionForRequestChanges>[0];
  const hasPostTransactionRequestChangesOwnerAction =
    !!transactionObject && "postTransactionRequestChangesOwnerAction" in transactionObject;
  const postTransactionRequestChangesOwnerAction = hasPostTransactionRequestChangesOwnerAction
    ? transactionRecord?.postTransactionRequestChangesOwnerAction as PostTransactionRequestChangesOwnerAction
    : null;
  // [structured plan-decision authority] comment-driven postTransactionMissionOwnerPlanDecision
  //   / recordMissionOwnerPlanDecisionAfterComment was intentionally removed (655e889). Do not
  //   restore NL comment parsing as plan-decision control-plane authority.
  const hasPromotedRunField = !!transactionObject && "promotedRun" in transactionObject;
  let promotedRun = (
    hasPromotedRunField || hasPostTransactionRequestChangesOwnerAction
      ? transactionRecord?.promotedRun
      : transactionResult
  ) as typeof heartbeatRuns.$inferSelect | null | undefined;

  if (postTransactionRequestChangesOwnerAction) {
    await ensureMissionOwnerActionForRequestChanges(postTransactionRequestChangesOwnerAction);
  }

  if (postTransactionWorkflowIssueSyncIssueIds.size > 0) {
    const { workflowService } = await import("./workflow/engine.js");
    for (const issueId of postTransactionWorkflowIssueSyncIssueIds) {
      await workflowService.syncRunStatusForIssue(db, issueId, "heartbeat_promotion");
    }
  }

  // [GAZ-315] flush deferred unblock closeout through the guarded handback route. This writes the
  //   validated report (+ native dispatch / Oversight handoff as applicable) and sets done via
  //   issueService.update → assertCanCompleteOwnerActionWithHandback fires. Happy path preserved.
  if (postTransactionUnblockCompletions.length > 0) {
    const { completeUnblockActionWithSourceHandback } = await import("./missions/owner-action-completion.js");
    for (const entry of postTransactionUnblockCompletions) {
      await completeUnblockActionWithSourceHandback(db, {
        unblockIssueId: entry.issueId,
        companyId: entry.companyId,
        actor: { agentId: entry.agentId },
        workflowSyncSource: "heartbeat_promotion",
      }).catch((err: unknown) => {
        logger.warn({ err, issueId: entry.issueId }, "failed to close mission_main_executor_unblock via handback guard");
      });
    }
  }

  // [slice-4 closeout evidence gate] Bounded post-tx follow-up for successful runs that registered
  //   none of the required completion evidence. Within budget: re-dispatch once via enqueueWakeup
  //   when no live wake coverage exists for the issue. Beyond budget: raise ONE operator_decisions
  //   exception card (idempotent requestKey); card failure must never break closeout.
  if (postTransactionWorkProductRegistrationRetries.length > 0) {
    await flushWorkProductRegistrationRetries(db, enqueueWakeup, postTransactionWorkProductRegistrationRetries);
  }

  if (postTransactionMissingEvidenceRedispatches.length > 0) {
    const { hasLiveWakeCoverage } = await import("./missions/qa-rework-cap-oversight-wake.js");
    for (const entry of postTransactionMissingEvidenceRedispatches) {
      try {
        if (entry.attempt > MISSING_EVIDENCE_REDISPATCH_BUDGET) {
          const outcome = await insertMissingEvidenceOperatorCard(db, entry);
          if (outcome === "replayed") {
            logger.info({ issueId: entry.issueId }, "missing-evidence exception card already exists; skipped");
          }
        } else {
          const covered = await hasLiveWakeCoverage(db, entry.companyId, entry.issueId);
          if (!covered) {
            await enqueueWakeup(entry.agentId, {
              reason: "missing_evidence_redispatch",
              triggerDetail: "closeout evidence missing after successful run",
              contextSnapshot: {
                issueId: entry.issueId,
                ...(entry.missionId ? { missionId: entry.missionId } : {}),
                requiredAction: entry.requiredAction,
                attempt: entry.attempt,
              },
              source: "on_demand",
              requestedByActorType: "system",
              requestedByActorId: "heartbeat",
              idempotencyKey: `missing-evidence-redispatch:${entry.issueId}:${entry.attempt}`,
            });
          }
        }
      } catch (err) {
        if (!isMissionTerminalOperatorDecisionRejection(err)) {
          logger.warn({ err, ...entry }, "missing-evidence closeout follow-up failed");
        }
      }
    }
  }

  for (const delegatedHandback of postTransactionDelegatedArtifactHandbacks) {
    await handleDelegatedArtifactHandback({
      db,
      heartbeat: { wakeup: enqueueWakeup },
      childIssueId: delegatedHandback.childIssueId,
      childWorkProductId: delegatedHandback.childWorkProductId,
      sourceRunId: delegatedHandback.sourceRunId,
      requestedByActorType: "system",
      requestedByActorId: "heartbeat",
    }).catch((err: unknown) => {
      logger.warn(
        {
          err,
          childIssueId: delegatedHandback.childIssueId,
          childWorkProductId: delegatedHandback.childWorkProductId,
        },
        "failed to hand back delegated artifact to parent workflow issue",
      );
    });
  }

  if (transactionObject && "correctionCandidate" in transactionObject) {
    return deliverStoredQaCorrectionWake(
      (transactionRecord!.correctionCandidate as { wakeupRequestId: string }).wakeupRequestId,
      input.skipLocked === true ? "recovery_skip_locked" : "public_callback",
      input.resumeQueue !== false,
    );
  }
  if (transactionObject && "operatorDeferredAgentId" in transactionObject) {
    if (input.resumeQueue !== false) await startNextQueuedRunForAgent(String(transactionRecord!.operatorDeferredAgentId));
    return;
  }
  if (!promotedRun) return;
  publishQueuedRun(promotedRun);

  if (input.resumeQueue !== false) await startNextQueuedRunForAgent(promotedRun.agentId);
}
