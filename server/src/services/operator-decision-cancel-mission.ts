import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { activityLog, issues, missions, operatorDecisions, workflowRuns } from "@paperwork/db";
import { conflict } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { lockMissionTerminalFence } from "./missions/terminal-cleanup-fence.js";
import { operatorDecisionMissionLinkPredicates } from "./missions/mission-identity.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type CancelMissionFromOperatorDecisionInput = {
  companyId: string;
  missionId: string;
  operatorDecisionId: string;
  resolvedByUserId: string;
};

async function cancelMissionFromOperatorDecision(
  tx: Tx,
  input: CancelMissionFromOperatorDecisionInput,
  mission: { id: string; status: string; completedAt: Date | null },
): Promise<void> {
  const now = new Date();
  if (mission.status !== "cancelled") {
    await tx.update(missions).set({
      status: "cancelled",
      completedAt: mission.completedAt ?? now,
      updatedAt: now,
    }).where(and(eq(missions.companyId, input.companyId), eq(missions.id, input.missionId)));
  }

  const cancelledIssues = await tx.update(issues).set({
    status: "cancelled",
    cancelledAt: now,
    updatedAt: now,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
  }).where(and(
    eq(issues.companyId, input.companyId),
    eq(issues.missionId, input.missionId),
    sql`${issues.status} not in ('done', 'cancelled')`,
  )).returning({ id: issues.id });

  const missionIssueIds = tx.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, input.companyId),
    eq(issues.missionId, input.missionId),
  ));
  const withdrawn = await tx.update(operatorDecisions).set({
    status: "cancelled",
    cancelledAt: now,
    updatedAt: now,
  }).where(and(
    eq(operatorDecisions.companyId, input.companyId),
    eq(operatorDecisions.status, "pending"),
    sql`(${sql.join([
      inArray(operatorDecisions.issueId, missionIssueIds),
      ...operatorDecisionMissionLinkPredicates(input.companyId, input.missionId),
    ], sql` OR `)})`,
  )).returning({ id: operatorDecisions.id, requestKey: operatorDecisions.requestKey });
  if (withdrawn.length > 0) {
    await tx.insert(activityLog).values(withdrawn.map((row) => ({
      companyId: input.companyId,
      actorType: "user" as const,
      actorId: input.resolvedByUserId,
      action: "operator_decision.cancelled",
      entityType: "operator_decision",
      entityId: row.id,
      details: {
        schemaVersion: 1,
        operatorDecisionId: row.id,
        requestKey: row.requestKey,
        cancelledByActorType: "user",
        cancelledByActorId: input.resolvedByUserId,
        cancelledAt: now.toISOString(),
        reason: "mission_cancelled",
        missionId: input.missionId,
        sourceOperatorDecisionId: input.operatorDecisionId,
      },
    })));
  }

  await tx.insert(activityLog).values({
    companyId: input.companyId,
    actorType: "user",
    actorId: input.resolvedByUserId,
    action: "mission.cancelled",
    entityType: "mission",
    entityId: input.missionId,
    details: {
      schemaVersion: 1,
      missionId: input.missionId,
      operatorDecisionId: input.operatorDecisionId,
      reason: "operator_decision_cancel_mission",
      cancelledIssueCount: cancelledIssues.length,
      withdrawnDecisionCount: withdrawn.length,
      cancelledAt: now.toISOString(),
    },
  });
}

const POST_COMMIT_WORKFLOW_CANCEL_ATTEMPTS = 3;

function errorSummary(error: unknown) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

async function cancelMissionWorkflowRunsWithRetry(
  db: Db,
  input: CancelMissionFromOperatorDecisionInput,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= POST_COMMIT_WORKFLOW_CANCEL_ATTEMPTS; attempt++) {
    try {
      const { cancelMissionWorkflowRuns } = await import("./workflow/workflow-cancellation.js");
      await cancelMissionWorkflowRuns(db, { companyId: input.companyId, missionId: input.missionId });
      const [openRun] = await db.select({ id: workflowRuns.id }).from(workflowRuns).where(and(
        eq(workflowRuns.companyId, input.companyId),
        eq(workflowRuns.missionId, input.missionId),
        sql`${workflowRuns.status} not in ('completed', 'cancelled', 'aborted', 'failed', 'timed-out')`,
      )).limit(1);
      if (!openRun) return;
      throw new Error(`mission workflow cancellation left open workflow run ${openRun.id}`);
    } catch (error) {
      lastError = error;
      logger.warn({ err: error, companyId: input.companyId, missionId: input.missionId,
        operatorDecisionId: input.operatorDecisionId, attempt },
        "post-commit mission workflow cancellation attempt failed");
      if (attempt < POST_COMMIT_WORKFLOW_CANCEL_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
      }
    }
  }
  logger.error({ err: lastError, companyId: input.companyId, missionId: input.missionId,
    operatorDecisionId: input.operatorDecisionId, attempts: POST_COMMIT_WORKFLOW_CANCEL_ATTEMPTS },
    "post-commit mission workflow cancellation exhausted retries");
  try {
    await db.insert(activityLog).values({
      companyId: input.companyId,
      actorType: "system",
      actorId: "operator-decision-cancel-mission",
      action: "mission.workflow_cancellation_failed",
      entityType: "mission",
      entityId: input.missionId,
      details: {
        schemaVersion: 1,
        missionId: input.missionId,
        operatorDecisionId: input.operatorDecisionId,
        attempts: POST_COMMIT_WORKFLOW_CANCEL_ATTEMPTS,
        error: errorSummary(lastError),
        failedAt: new Date().toISOString(),
      },
    });
  } catch (auditError) {
    logger.error({ err: auditError, companyId: input.companyId, missionId: input.missionId,
      operatorDecisionId: input.operatorDecisionId },
      "failed to record post-commit mission workflow cancellation failure");
  }
}

export async function withOperatorCancelMissionTransaction(
  db: Db,
  input: CancelMissionFromOperatorDecisionInput,
  resolve: (tx: Tx) => Promise<boolean>,
): Promise<boolean> {
  const outcome = await db.transaction(async (tx) => {
    await lockMissionTerminalFence(tx, input.companyId, input.missionId);
    const [mission] = await tx.select({
      id: missions.id,
      status: missions.status,
      completedAt: missions.completedAt,
    }).from(missions).where(and(
      eq(missions.companyId, input.companyId),
      eq(missions.id, input.missionId),
    )).for("update");
    if (!mission) throw conflict("cancel_mission_scope_missing");
    if (mission.status === "completed") {
      throw conflict("Mission is already completed", {
        code: "mission_already_completed",
        missionId: input.missionId,
      });
    }
    const resolved = await resolve(tx);
    let directCancelMissionApplied = false;
    if (resolved === true) {
      await cancelMissionFromOperatorDecision(tx, input, mission);
      directCancelMissionApplied = true;
    }
    return { resolved, directCancelMissionApplied };
  });
  // Verified boundary: workflow-cancel-bridge.ts:104 rejects a PgTransaction with
  // cancel_transaction_root_required because plain-run cancellation must enter the QA admission
  // root owner. Workflow-run cancellation therefore cannot join this transaction; mission status,
  // outstanding issue cancellation, and pending-card withdrawal are the atomic in-tx part, while
  // the idempotent post-commit run cleanup below gets bounded retries plus durable failure logging.
  if (outcome.resolved === true && outcome.directCancelMissionApplied === true) {
    await cancelMissionWorkflowRunsWithRetry(db, input);
  }
  return outcome.resolved;
}
