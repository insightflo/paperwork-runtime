import { and, eq } from "drizzle-orm";
import { workflowStepRuns, type Db } from "@paperclipai/db";
import { liveStepRunClause } from "../workflow/step-run-liveness.js";
import { ensureDeadTargetHumanEscalation } from "./mission-owner-dead-target-loop.js";

export async function ensureStaleNativeRunBackstop(db: Db, input: {
  readonly companyId: string;
  readonly missionId: string;
  readonly ownerAgentId: string | null;
  readonly ownerActionIssue: { id: string; status: string; title: string | null; identifier: string | null };
  readonly runId: string;
  readonly runStatus: string;
  readonly staleAfterMinutes: number;
  readonly lastObservedAt: Date;
  readonly stepRows: ReadonlyArray<{ stepRun: { workflowRunId: string; stepId: string; status: string } }>;
}): Promise<void> {
  // [P0-25 backstop] 활성 step 실행이 없는 stale native run — settlement 쓰기는 reconciler/finalizeRunTerminal
  //   가 소유하고, 여기서는 claim-once 구조화 에스컬레이션(감사 backstop)만 남긴다(workflow_runs 직접 쓰기 금지).
  const liveStep = await db.select({ id: workflowStepRuns.id }).from(workflowStepRuns)
    .where(and(eq(workflowStepRuns.workflowRunId, input.runId), await liveStepRunClause(db))).limit(1);
  if (liveStep.length > 0) return;
  const perStep = input.stepRows.filter((row) => row.stepRun.workflowRunId === input.runId)
    .map((row) => `${row.stepRun.stepId}:${row.stepRun.status}`).join(",") || "none";
  await ensureDeadTargetHumanEscalation(db, {
    companyId: input.companyId,
    missionId: input.missionId,
    ownerAgentId: input.ownerAgentId,
    loopKey: "stale_native_run",
    anchors: [input.ownerActionIssue],
    ownerActionIssueId: input.ownerActionIssue.id,
    sourceIssueId: null,
    reason: `Native workflow run ${input.runId} is still ${input.runStatus} after ${input.staleAfterMinutes} minutes with no live step execution; terminal settlement stays with the reconciler — this card is the claim-once audit backstop.`,
    evidence: `run=${input.runId} status=${input.runStatus} steps=[${perStep}] staleSince=${input.lastObservedAt.toISOString()}`,
  });
}
