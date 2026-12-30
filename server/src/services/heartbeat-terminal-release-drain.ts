import { and, eq, isNotNull } from "drizzle-orm";
import { withTxTimeout, type Db } from "@paperwork/db";
import { agentWakeupRequests, heartbeatRuns, issues, operatorDecisions } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import { selectDeferredWakeupRequest, failFollowupWake } from "./heartbeat-followup-queue.js";
import { deferredWakeTerminalIssueRejectionError, isStoredOperatorDecisionWake } from "./heartbeat-stored-recovery-admission.js";
import { promoteDeferredWakeupRequest, type HeartbeatFollowupPromotionDeps } from "./heartbeat-followup-promotion.js";
import { readQaCorrectionWakeRef } from "./work-products/qa-correction-producer-attempt.js";
import { insertMissingEvidenceOperatorCard, missingEvidenceCardRequestHash, missingEvidenceRequestKey } from "./missions/missing-evidence-card.js";
import { isMissionTerminalOperatorDecisionRejection } from "./missions/operator-decision-mission-scope.js";
import {
  acknowledgeTerminalReleaseObligation,
  readReadyTerminalReleaseContinuation,
  readTerminalReleaseAcknowledgment,
  readTerminalReleaseManifest,
  type TerminalFollowup,
} from "./heartbeat-terminal-release-continuation.js";
import { readTerminalContinuationSource, settleTerminalContinuationFromQaSuccessor } from "./heartbeat-terminal-successor-settlement.js";
import { drainTerminalWorkProductRegistrationRetryObligations } from "./heartbeat-wp-registration-retry.js";
import {
  drainWorkflowVerdictRerequestObligation,
  WORKFLOW_VERDICT_REREQUEST_REQUIRED_ACTION,
} from "./heartbeat-release-post-tx-flush.js";
import { readExactTerminalQualityCompletion, safeTypedQualityHold } from "./heartbeat-terminal-quality-read.js";
import type { WakeupOptions } from "./heartbeat-wake-context.js";

export type HeartbeatTerminalReleaseDrainDeps = {
  db: Db;
  terminalContinuationInflight: Set<string>;
  deferredWakeContextKey: string;
  followupPromotionDeps: HeartbeatFollowupPromotionDeps;
  startNextQueuedRunForAgent: (agentId: string) => Promise<unknown>;
  enqueueWakeup: (agentId: string, opts?: WakeupOptions) => Promise<unknown>;
  connectCorrectionDelivery: (candidate: { wakeupRequestId: string }, transactionProfile: "public_callback" | "recovery_skip_locked") => Promise<{ run: unknown }>;
};

export function createHeartbeatTerminalReleaseDrain(deps: HeartbeatTerminalReleaseDrainDeps) {
  const {
    db, terminalContinuationInflight, deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    followupPromotionDeps, startNextQueuedRunForAgent, enqueueWakeup, connectCorrectionDelivery,
  } = deps;

  async function promoteTerminalIssueWake(eventId: string, action: Extract<TerminalFollowup, { kind: "promote_issue_wakes" }>) {
    const initial = await readTerminalContinuationSource(eventId, db);
    if (initial.kind !== "ready" || initial.manifest.source.issueId !== action.issueId
      || initial.manifest.source.companyId !== action.companyId) {
      return { kind: "held" as const, reason: initial.kind === "held" ? initial.reason : "terminal_issue_promotion_scope_mismatch" };
    }
    const existingPromotions = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, action.companyId), eq(agentWakeupRequests.issueId, action.issueId),
      eq(agentWakeupRequests.reason, "issue_execution_promoted"), isNotNull(agentWakeupRequests.runId),
    ));
    for (const wake of existingPromotions) {
      const [linked] = await db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId, issueId: heartbeatRuns.issueId, wakeupRequestId: heartbeatRuns.wakeupRequestId })
        .from(heartbeatRuns).where(eq(heartbeatRuns.id, wake.runId!));
      if (linked && linked.companyId === action.companyId && linked.issueId === action.issueId
        && linked.wakeupRequestId === wake.id && linked.agentId === wake.agentId) return { kind: "ready" as const };
    }
    const result = await withTxTimeout(db, async tx => {
      const [issue] = await tx.select().from(issues).where(and(
        eq(issues.id, action.issueId), eq(issues.companyId, action.companyId),
      )).for("update");
      if (!issue || issue.missionId !== initial.manifest.source.missionId
        || (issue.executionRunId !== null && issue.executionRunId !== initial.manifest.source.heartbeatRunId)
        || (issue.checkoutRunId !== null && issue.checkoutRunId !== initial.manifest.source.heartbeatRunId)) {
        return { kind: "held" as const, reason: "terminal_issue_promotion_owner_or_scope_changed" };
      }
      const candidate = await selectDeferredWakeupRequest(tx, issue);
      if (!candidate) {
        const remaining = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, action.companyId), eq(agentWakeupRequests.issueId, action.issueId),
          eq(agentWakeupRequests.status, "deferred_issue_execution"),
        )).limit(1);
        return remaining.length ? { kind: "held" as const, reason: "terminal_issue_deferred_wake_not_selected" }
          : { kind: "ready" as const };
      }
      const { request, agent } = candidate;
      if (isStoredOperatorDecisionWake(request, DEFERRED_WAKE_CONTEXT_KEY)) {
        return { kind: "operator" as const, wakeupRequestId: request.id };
      }
      if (readQaCorrectionWakeRef(request)) return { kind: "correction" as const, wakeupRequestId: request.id };
      if (!agent || agent.companyId !== action.companyId || agent.status === "paused"
        || agent.status === "terminated" || agent.status === "pending_approval") {
        await failFollowupWake(tx, request.id, "Deferred wake could not be promoted: agent is not invokable");
        return { kind: "failed" as const, wakeupRequestId: request.id };
      }
      // [S1-51] 이슈가 이미 terminal 이면 deferred wake 를 승격하지 않는다(하나의 wake 가
      //   promote_issue_wakes 의무당 처리되며, allowed done-exception(workflow_resume·plan rework)
      //   은 그대로 통과한다. 실패는 기존 agent-not-invokable 경로와 동일한 failed 귀결이다.
      const rejection = deferredWakeTerminalIssueRejectionError({ request, issue,
        issueRunStartStatuses: followupPromotionDeps.issueRunStartStatuses });
      if (rejection) {
        await failFollowupWake(tx, request.id, rejection);
        return { kind: "failed" as const, wakeupRequestId: request.id };
      }
      const promoted = await promoteDeferredWakeupRequest(followupPromotionDeps, tx, { deferred: request, deferredAgent: agent, issue });
      return { kind: "promoted" as const, wakeupRequestId: request.id, runId: promoted.id };
    }, { label: "heartbeat:terminal-issue-promotion" });
    if (result.kind === "held") return result;
    if (result.kind === "correction") {
      const delivery = await connectCorrectionDelivery({ wakeupRequestId: result.wakeupRequestId }, "public_callback");
      if (!delivery.run) return { kind: "held" as const, reason: "terminal_correction_delivery_not_durable" };
    }
    const wakeupRequestId = "wakeupRequestId" in result ? result.wakeupRequestId : null;
    if (wakeupRequestId) {
      const [wake] = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.id, wakeupRequestId), eq(agentWakeupRequests.companyId, action.companyId),
      ));
      if (!wake || wake.issueId !== action.issueId) return { kind: "held" as const, reason: "terminal_issue_wake_reread_failed" };
      if (result.kind === "operator" && (wake.status !== "deferred_issue_execution" || wake.runId !== null)) {
        return { kind: "held" as const, reason: "terminal_operator_wake_changed" };
      }
      if (result.kind === "failed" && wake.status !== "failed") return { kind: "held" as const, reason: "terminal_failed_wake_not_durable" };
      if (result.kind === "promoted" || result.kind === "correction") {
        const [linked] = await db.select().from(heartbeatRuns).where(and(
          eq(heartbeatRuns.id, wake.runId ?? ""), eq(heartbeatRuns.companyId, action.companyId),
        ));
        if (!linked || linked.wakeupRequestId !== wake.id || linked.issueId !== action.issueId || wake.runId !== linked.id) {
          return { kind: "held" as const, reason: "terminal_issue_promotion_link_not_durable" };
        }
      }
    }
    return { kind: "ready" as const };
  }

  async function runTerminalReleaseContinuation(eventId: string): Promise<{ kind: "complete" } | { kind: "held"; reason: string }> {
    if (terminalContinuationInflight.has(eventId)) {
      const source = await readTerminalContinuationSource(eventId, db).catch(() => null);
      if (source?.kind === "held" && source.reason === "terminal_continuation_replacement_owner_changed") return source;
      return { kind: "held", reason: "terminal_continuation_already_inflight" };
    }
    terminalContinuationInflight.add(eventId);
    try {
      return await drainTerminalReleaseContinuation(db, eventId);
    } finally {
      terminalContinuationInflight.delete(eventId);
    }
  }

  async function drainTerminalReleaseContinuation(db: Db, eventId: string): Promise<{ kind: "complete" } | { kind: "held"; reason: string }> {
    const loaded = await readTerminalReleaseManifest(db, eventId);
    if (loaded.kind !== "found") return loaded;
    const ready = await readReadyTerminalReleaseContinuation(db, eventId);
    if (ready.kind !== "ready") return ready;
    // [S1-6] 등록 재시도 의무는 엄격한 continuation-source 확인보다 먼저 처리한다 — 그 확인은
    //   step 이 completed 일 때만 통과하는데, 산출물 미등록 step 은 running/failed 이기 때문이다.
    const retryDrain = await drainTerminalWorkProductRegistrationRetryObligations(
      { db, enqueueWakeup }, eventId, loaded.manifest);
    if (retryDrain.kind === "held") return retryDrain;
    let sourceRead = await readTerminalContinuationSource(eventId, db);
    if (sourceRead.kind !== "ready") {
      if (sourceRead.kind === "held" && sourceRead.reason === "terminal_continuation_source_or_authority_changed") {
        return settleTerminalContinuationFromQaSuccessor(db, eventId);
      }
      return sourceRead;
    }
    for (const obligation of loaded.manifest.obligations) {
      const prior = await readTerminalReleaseAcknowledgment(db, eventId, obligation.effectKey);
      if (prior.kind === "acknowledged") continue;
      if (prior.kind === "held") return prior;
      sourceRead = await readTerminalContinuationSource(eventId, db);
      if (sourceRead.kind !== "ready") {
        if (sourceRead.kind === "held" && sourceRead.reason === "terminal_continuation_source_or_authority_changed") {
          return settleTerminalContinuationFromQaSuccessor(db, eventId);
        }
        return sourceRead;
      }
      const { action } = obligation;
      let effect: { kind: "ready" } | { kind: "held"; reason: string } = { kind: "ready" };
      if (action.kind === "promote_issue_wakes") {
        effect = await promoteTerminalIssueWake(eventId, action);
      } else if (action.kind === "promote_agent_queue") {
        if (action.companyId !== sourceRead.manifest.source.companyId || action.agentId !== sourceRead.manifest.source.agentId) {
          effect = { kind: "held", reason: "terminal_queue_promotion_scope_mismatch" };
        } else {
          await startNextQueuedRunForAgent(action.agentId);
          const queuedRuns = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, action.companyId), eq(heartbeatRuns.agentId, action.agentId),
            eq(heartbeatRuns.status, "queued"),
          )).limit(1);
          const queuedWakes = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
            eq(agentWakeupRequests.companyId, action.companyId), eq(agentWakeupRequests.agentId, action.agentId),
            eq(agentWakeupRequests.status, "queued"),
          )).limit(1);
          if (queuedRuns.length || queuedWakes.length) effect = { kind: "held", reason: "terminal_agent_queue_still_pending" };
        }
      } else if (action.kind === "sync_issue") {
        if (action.companyId !== sourceRead.manifest.source.companyId || action.issueId !== sourceRead.manifest.source.issueId) {
          effect = { kind: "held", reason: "terminal_issue_sync_scope_mismatch" };
        } else {
          const quality = await readExactTerminalQualityCompletion(db, sourceRead.manifest.source);
          if (quality.kind === "held") {
            logger.warn({ companyId: sourceRead.manifest.source.companyId, missionId: sourceRead.manifest.source.missionId,
              workflowRunId: sourceRead.manifest.source.workflowRunId,
              workflowStepRunId: sourceRead.manifest.source.workflowStepRunId,
              heartbeatRunId: sourceRead.manifest.source.heartbeatRunId, issueId: action.issueId, reason: quality.reason },
            "terminal Quality continuation held; sync_issue obligation remains pending");
            effect = quality;
          } else if (quality.kind === "not_applicable") {
            const { workflowService } = await import("./workflow/engine.js");
            try { await workflowService.syncRunStatusForIssue(db, action.issueId, "heartbeat_promotion"); }
            catch (error) {
              const typed = safeTypedQualityHold(error);
              if (!typed) throw error;
              logger.warn({ companyId: sourceRead.manifest.source.companyId, missionId: sourceRead.manifest.source.missionId,
                workflowRunId: sourceRead.manifest.source.workflowRunId,
                workflowStepRunId: sourceRead.manifest.source.workflowStepRunId,
                heartbeatRunId: sourceRead.manifest.source.heartbeatRunId, issueId: action.issueId, typedHold: typed },
              "terminal workflow sync returned a typed Quality hold; sync_issue obligation remains pending");
              effect = { kind: "held", reason: `terminal_workflow_sync_${typed.outcome}${typed.reason ? `_${typed.reason}` : ""}` };
            }
          }
        }
      } else if (action.kind === "unblock_handback") {
        if (action.companyId !== sourceRead.manifest.source.companyId || action.issueId !== sourceRead.manifest.source.issueId
          || action.agentId !== sourceRead.manifest.source.agentId) effect = { kind: "held", reason: "terminal_unblock_scope_mismatch" };
        else {
          const { completeUnblockActionWithSourceHandback } = await import("./missions/owner-action-completion.js");
          await completeUnblockActionWithSourceHandback(db, { unblockIssueId: action.issueId, companyId: action.companyId,
            actor: { agentId: action.agentId }, workflowSyncSource: "heartbeat_promotion" });
          const [issue] = await db.select({ status: issues.status }).from(issues).where(and(
            eq(issues.id, action.issueId), eq(issues.companyId, action.companyId),
          ));
          if (issue?.status !== "done") effect = { kind: "held", reason: "terminal_unblock_handback_not_durable" };
        }
      } else if (action.kind === "missing_evidence") {
        if (action.companyId !== sourceRead.manifest.source.companyId || action.issueId !== sourceRead.manifest.source.issueId
          || action.agentId !== sourceRead.manifest.source.agentId || action.missionId !== sourceRead.manifest.source.missionId) {
          effect = { kind: "held", reason: "terminal_missing_evidence_scope_mismatch" };
        } else if (action.requiredAction === WORKFLOW_VERDICT_REREQUEST_REQUIRED_ACTION) {
          // [S1-7] workflow verdict 재확인 의무: 엄격한 원본 판독은 이미 통과했다(relaxation).
          //   멱등 키의 웨이크가 없을 때만 enqueue 하고, 배달이 증명되지 않으면 오늘의 차단으로 폴백한다.
          effect = await drainWorkflowVerdictRerequestObligation({ db, enqueueWakeup, logger }, sourceRead.manifest.source, action);
        } else if (action.attempt > 2) {
          const requestKey = missingEvidenceRequestKey(action.issueId);
          const requestHash = missingEvidenceCardRequestHash(action.issueId, action.requiredAction);
          let terminalSkipped = false;
          try {
            await insertMissingEvidenceOperatorCard(db, { companyId: action.companyId, issueId: action.issueId,
              agentId: action.agentId, missionId: action.missionId, attempt: action.attempt, requiredAction: action.requiredAction });
          } catch (err) {
            if (!isMissionTerminalOperatorDecisionRejection(err)) throw err;
            // Terminal mission: the card is moot; closeout visibility owns operator attention.
            terminalSkipped = true;
          }
          if (!terminalSkipped) {
            const cards = await db.select().from(operatorDecisions).where(and(
              eq(operatorDecisions.companyId, action.companyId), eq(operatorDecisions.requestKey, requestKey),
            ));
            if (cards.length !== 1 || cards[0]!.requestHash !== requestHash || cards[0]!.issueId !== action.issueId
              || cards[0]!.requestedByAgentId !== action.agentId) effect = { kind: "held", reason: "terminal_missing_evidence_card_not_durable" };
          }
        } else {
          const { hasLiveWakeCoverage } = await import("./missions/qa-rework-cap-oversight-wake.js");
          let covered = await hasLiveWakeCoverage(db, action.companyId, action.issueId);
          if (!covered) {
            await enqueueWakeup(action.agentId, { reason: "missing_evidence_redispatch",
              triggerDetail: "closeout evidence missing after successful run", contextSnapshot: {
                issueId: action.issueId, ...(action.missionId ? { missionId: action.missionId } : {}),
                requiredAction: action.requiredAction, attempt: action.attempt,
              }, source: "on_demand", requestedByActorType: "system", requestedByActorId: "heartbeat",
              idempotencyKey: `missing-evidence-redispatch:${action.issueId}:${action.attempt}` });
            covered = await hasLiveWakeCoverage(db, action.companyId, action.issueId);
          }
          const exactWake = await db.select().from(agentWakeupRequests).where(and(
            eq(agentWakeupRequests.companyId, action.companyId),
            eq(agentWakeupRequests.idempotencyKey, `missing-evidence-redispatch:${action.issueId}:${action.attempt}`),
          ));
          if (!covered && (exactWake.length !== 1 || exactWake[0]!.agentId !== action.agentId
            || exactWake[0]!.issueId !== action.issueId || exactWake[0]!.missionId !== action.missionId)) {
            effect = { kind: "held", reason: "terminal_missing_evidence_wake_not_durable" };
          }
        }
      } else if (action.kind === "reevaluate_source") {
        const { syncWorkflowRunStateWithOutcome } = await import("./workflow/dag-engine.js");
        const outcome = await syncWorkflowRunStateWithOutcome(db, sourceRead.manifest.source.workflowRunId,
          "heartbeat_promotion", { requireRunning: true });
        if (outcome.kind === "busy") effect = { kind: "held", reason: "terminal_source_reevaluation_busy" };
      } else {
        // Pre-pass drains every work_product_registration_retry obligation (ack-or-hold) before this loop;
        // fail closed here so no future or leaked unhandled obligation kind can ever be silently acknowledged.
        const unhandledKind = (action as { kind?: unknown }).kind;
        effect = { kind: "held", reason: `terminal_unhandled_obligation_kind:${String(unhandledKind ?? "unknown")}` };
      }
      if (effect.kind === "held") return effect;
      sourceRead = await readTerminalContinuationSource(eventId, db);
      if (sourceRead.kind !== "ready") {
        if (sourceRead.kind === "held" && sourceRead.reason === "terminal_continuation_source_or_authority_changed") {
          return settleTerminalContinuationFromQaSuccessor(db, eventId);
        }
        return sourceRead;
      }
      const acknowledged = await acknowledgeTerminalReleaseObligation(db, eventId, obligation.effectKey);
      if (acknowledged.kind === "held") return acknowledged;
      const reread = await readTerminalReleaseAcknowledgment(db, eventId, obligation.effectKey);
      if (reread.kind !== "acknowledged") return { kind: "held", reason: reread.kind === "held"
        ? reread.reason : "terminal_obligation_ack_not_durable" };
    }
    return { kind: "complete" };
  }

  return { runTerminalReleaseContinuation };
}
