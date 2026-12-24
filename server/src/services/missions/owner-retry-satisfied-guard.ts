import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { heartbeatRuns, workflowRuns, workflowStepRuns, type Db } from "@paperwork/db";
import type { MissionOwnerDecisionRecord } from "./mission-owner-decision-contract.js";
import { resolveOwnerRetryKey } from "./mission-owner-retry-identity.js";
import { hasDispatchedRecoveryWakeup } from "./supervision-support.js";

const TERMINAL_HEARTBEAT_STATUSES = ["succeeded", "failed", "timed_out", "cancelled"] as const;

export type OwnerRetrySatisfiedReason =
  | "post_decision_succeeded_run"
  | "post_decision_completed_step"
  | "dispatched_retry_source_done";

export type OwnerRetrySatisfiedResult =
  | { readonly satisfied: true; readonly reason: OwnerRetrySatisfiedReason }
  | { readonly satisfied: false };

export interface OwnerRetrySatisfiedGuardInput {
  readonly companyId: string;
  readonly missionId: string;
  readonly ownerActionIssueId: string;
  readonly decision: MissionOwnerDecisionRecord | null;
  readonly sourceIssue: {
    readonly id: string;
    readonly status: string;
    readonly completedAt: Date | null;
  };
}

type TerminalHeartbeatRow = {
  readonly id: string;
  readonly status: string;
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly exitCode: number | null;
  readonly finishedAt: Date | null;
  readonly createdAt: Date;
};

function isCleanSucceededRun(run: TerminalHeartbeatRow): boolean {
  // Succeeded runs carry no error channel here; a non-zero exit (e.g. 143 after the run was
  // already finalized as succeeded) is post-success cleanup noise, not a failure. Only a
  // recorded error/errorCode — or a failed/timed_out/cancelled status — keeps a run unclean.
  return run.status === "succeeded" && !run.error && !run.errorCode;
}

function endedAt(run: TerminalHeartbeatRow): Date {
  return run.finishedAt ?? run.createdAt;
}

/**
 * Determines whether a structured `retry_source_issue` decision is already satisfied
 * so supervision does not misclassify the now-done source issue as a dead target.
 * Fail-closed on auto-defaulted decisions, non-`done` sources, or post-decision failed runs.
 */
export async function isOwnerRetryDecisionAlreadySatisfied(
  db: Db,
  input: OwnerRetrySatisfiedGuardInput,
): Promise<OwnerRetrySatisfiedResult> {
  const { decision, sourceIssue } = input;
  if (!decision) return { satisfied: false };
  if (sourceIssue.status !== "done") return { satisfied: false };

  const decisionAtMs = decision.createdAt.getTime();
  const endedAtExpr = sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt})`;

  const [latestTerminalRun] = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      error: heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      exitCode: heartbeatRuns.exitCode,
      finishedAt: heartbeatRuns.finishedAt,
      createdAt: heartbeatRuns.createdAt,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.issueId, sourceIssue.id),
      inArray(heartbeatRuns.status, [...TERMINAL_HEARTBEAT_STATUSES]),
    ))
    .orderBy(desc(endedAtExpr), desc(heartbeatRuns.id))
    .limit(1);

  if (
    latestTerminalRun
    && !isCleanSucceededRun(latestTerminalRun)
    && endedAt(latestTerminalRun).getTime() > decisionAtMs
  ) {
    return { satisfied: false };
  }

  if (
    latestTerminalRun
    && isCleanSucceededRun(latestTerminalRun)
    && endedAt(latestTerminalRun).getTime() > decisionAtMs
  ) {
    return { satisfied: true, reason: "post_decision_succeeded_run" };
  }

  const [completedStep] = await db
    .select({ id: workflowStepRuns.id })
    .from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
    .where(and(
      eq(workflowRuns.companyId, input.companyId),
      eq(workflowRuns.missionId, input.missionId),
      eq(workflowStepRuns.issueId, sourceIssue.id),
      eq(workflowStepRuns.status, "completed"),
      gt(workflowStepRuns.completedAt, decision.createdAt),
    ))
    .limit(1);

  if (completedStep) {
    return { satisfied: true, reason: "post_decision_completed_step" };
  }

  if (sourceIssue.completedAt !== null && sourceIssue.completedAt.getTime() > decisionAtMs) {
    const retryKey = await resolveOwnerRetryKey({
      db,
      companyId: input.companyId,
      missionId: input.missionId,
      ownerActionIssueId: input.ownerActionIssueId,
      sourceIssueId: sourceIssue.id,
      decision,
    });
    if (await hasDispatchedRecoveryWakeup(db, input.companyId, retryKey)) {
      return { satisfied: true, reason: "dispatched_retry_source_done" };
    }
  }

  return { satisfied: false };
}
