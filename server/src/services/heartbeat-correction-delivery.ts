import { and, eq, is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { agents, agentWakeupRequests, issues, type Db, type heartbeatRuns } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import { deriveTaskKey } from "./heartbeat-run-context.js";
import {
  insertInitialWakeupRun,
  promoteDeferredWakeupRequest,
  promoteQueuedWakeupRequest,
  type HeartbeatFollowupPromotionDeps,
} from "./heartbeat-followup-promotion.js";
import { publishQueuedRun } from "./heartbeat-queue-lifecycle.js";
import { isWorkflowStepResumeWake } from "./heartbeat-workflow-resume-wake.js";
import type { WakeupOptions } from "./heartbeat-wake-context.js";
import { readQaCorrectionWakeRef } from "./work-products/qa-correction-producer-attempt.js";
import { withoutWorkflowAttemptProof } from "./heartbeat-finalization/workflow-attempt-proof.js";
import {
  withCorrectionDeliveryRoot,
  type CorrectionDeliveryInput,
  type CorrectionDeliveryResult,
} from "./workflow/control-flow/qa-correction-delivery-root.js";
import { assertDeliveryInput, requireDelivery } from "./workflow/control-flow/qa-correction-delivery-receipt.js";
import {
  validateAndRegisterQaCorrectionRootDrain,
  type ReplacementRootNotifications,
} from "./issue-assignment-wakeup.js";

export type HeartbeatCorrectionDeliveryDeps = {
  readonly db: Db;
  readonly deferredWakeContextKey: string;
  readonly followupPromotionDeps: HeartbeatFollowupPromotionDeps;
  readonly resolveSessionBeforeForWakeup: HeartbeatFollowupPromotionDeps["resolveSessionBeforeForWakeup"];
  readonly getRun: (runId: string) => Promise<typeof heartbeatRuns.$inferSelect | null>;
  readonly startNextQueuedRunForAgent: (agentId: string) => Promise<unknown>;
  readonly resumeQueuedRuns: (agentId?: string) => Promise<void>;
};

export function createHeartbeatCorrectionDelivery(deps: HeartbeatCorrectionDeliveryDeps) {
  const {
    db,
    deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
    followupPromotionDeps,
    resolveSessionBeforeForWakeup,
    getRun,
    startNextQueuedRunForAgent,
    resumeQueuedRuns,
  } = deps;

  // Stored requests carry a server proof and reserved context; neither is caller payload.
  async function connectCorrectionDelivery(candidate: CorrectionDeliveryInput | { wakeupRequestId: string },
    transactionProfile: "public_callback" | "recovery_skip_locked"):
    Promise<{ kind: CorrectionDeliveryResult["kind"] | "nested_pending"; run: typeof heartbeatRuns.$inferSelect | null }> {
    let input: CorrectionDeliveryInput;
    if ("wakeupRequestId" in candidate) {
      const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, candidate.wakeupRequestId));
      requireDelivery(wake, "candidate");
      const ref = readQaCorrectionWakeRef(wake);
      const clean = withoutWorkflowAttemptProof(wake.payload) ?? {};
      const saved = clean[DEFERRED_WAKE_CONTEXT_KEY];
      requireDelivery(ref && saved && typeof saved === "object" && !Array.isArray(saved), "context");
      delete clean[DEFERRED_WAKE_CONTEXT_KEY];
      const contextSnapshot = saved as Record<string, unknown>;
      const deferredReason = (wake.status === "deferred_issue_execution" && wake.runId === null
        && wake.reason === "issue_execution_deferred") || (wake.runId !== null && wake.reason === "issue_execution_promoted");
      requireDelivery(wake.issueId && wake.missionId && wake.workflowRunId && wake.workflowStepRunId
        && wake.workflowExecutionGeneration !== null, "scope");
      input = { mode: wake.status === "deferred_issue_execution" ? "deferred" : "queued", ref,
        companyId: wake.companyId, agentId: wake.agentId, issueId: wake.issueId, missionId: wake.missionId,
        workflowRunId: wake.workflowRunId, workflowStepRunId: wake.workflowStepRunId,
        workflowExecutionGeneration: wake.workflowExecutionGeneration, candidateWakeupRequestId: wake.id,
        request: { idempotencyKey: wake.idempotencyKey!, source: wake.source, triggerDetail: wake.triggerDetail,
          reason: deferredReason ? contextSnapshot.wakeReason as string | null : wake.reason,
          requestKind: wake.requestKind, requestedByActorType: wake.requestedByActorType,
          requestedByActorId: wake.requestedByActorId, payload: clean, contextSnapshot } };
    } else input = candidate;
    assertDeliveryInput(input);
    if (is(db, PgTransaction)) {
      await validateAndRegisterQaCorrectionRootDrain(db, input);
      return { kind: "nested_pending", run: null };
    }
    const r = input.request, contextSnapshot = r.contextSnapshot, taskKey = deriveTaskKey(contextSnapshot, r.payload);
    const mention = r.reason === "issue_comment_mentioned" || contextSnapshot.wakeReason === "issue_comment_mentioned";
    const result = await withCorrectionDeliveryRoot(db, input, async (tx, wake) => {
      const [currentAgent] = await tx.select().from(agents).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
      const [issue] = await tx.select().from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)));
      requireDelivery(currentAgent && issue, "scope");
      if (input.mode === "deferred") return promoteDeferredWakeupRequest(followupPromotionDeps, tx, { deferred: wake, deferredAgent: currentAgent, issue });
      const isWorkflowStepResume = isWorkflowStepResumeWake({ ...r, contextSnapshot });
      if (input.mode === "initial") {
        const sessionBefore = await resolveSessionBeforeForWakeup(
          currentAgent, mention ? `mission:${input.missionId}` : taskKey, { missionId: input.missionId },
        );
        return insertInitialWakeupRun(followupPromotionDeps, tx, {
          agent: currentAgent, request: wake, contextSnapshot, taskKey, sessionBefore,
          issue: mention ? null : issue, isWorkflowStepResume,
        });
      }
      return promoteQueuedWakeupRequest(followupPromotionDeps, tx, {
        agent: currentAgent, request: wake, promotedContextSnapshot: contextSnapshot,
        promotedSource: wake.source as WakeupOptions["source"], promotedTriggerDetail: wake.triggerDetail,
        promotedIssueId: issue.id, promotedTaskKey: taskKey, missionIdForWake: input.missionId, promotedIssue: issue,
        isWorkflowStepResume, isPlanReworkPromotion: r.reason === "mission_owner_plan_rework_requested" && issue.originKind === "mission_main_executor_plan",
      });
    }, { transactionProfile });
    if (result.kind === "waiting") return { kind: result.kind, run: null };
    const run = await getRun(result.heartbeatRunId);
    requireDelivery(run && run.wakeupRequestId === result.wakeupRequestId && run.companyId === input.companyId
      && run.agentId === input.agentId && (result.kind !== "new_delivery" || result.startRunId === run.id), "writer_link");
    return { kind: result.kind, run };
  }

  async function deliverStoredQaCorrectionWake(wakeupRequestId: string,
    transactionProfile: "public_callback" | "recovery_skip_locked", resumeQueue: boolean) {
    const result = await connectCorrectionDelivery({ wakeupRequestId }, transactionProfile);
    if (result.kind !== "new_delivery" || !result.run) return;
    publishQueuedRun(result.run);
    if (resumeQueue) await startNextQueuedRunForAgent(result.run.agentId);
  }

  async function drainC5RootNotifications(notifications: ReplacementRootNotifications) {
    for (const wakeupRequestId of [...notifications.correctionWakeupRequestIds].sort()) {
      try { await deliverStoredQaCorrectionWake(wakeupRequestId, "public_callback", true); }
      catch (error) {
        logger.warn({ err: error, wakeupRequestId }, "committed C5 correction wake notification remains undrained");
      }
    }
    for (const agentId of [...notifications.agentIds].sort()) {
      try { await resumeQueuedRuns(agentId); }
      catch (error) { logger.warn({ err: error, agentId }, "committed C5 queue notification remains undrained"); }
    }
  }

  return { connectCorrectionDelivery, deliverStoredQaCorrectionWake, drainC5RootNotifications };
}
