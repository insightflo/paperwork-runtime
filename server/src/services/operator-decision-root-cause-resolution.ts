import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { workflowRuns, workflowStepRuns } from "@paperclipai/db";
import { readTargetSnapshot } from "./operator-decision-currentness.js";

// Resolved-root-cause probe. Snapshot values are used only as stable identifiers; every status
// below is read live, so a frozen symptom/status snapshot never decides cancellation.
export async function collectRootCauseResolution(db: Db, companyId: string, snapshot: NonNullable<ReturnType<typeof readTargetSnapshot>>) {
  if (snapshot.stepRunId) {
    const [step] = await db.select({ status: workflowStepRuns.status, runCompanyId: workflowRuns.companyId })
      .from(workflowStepRuns).innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
      .where(eq(workflowStepRuns.id, snapshot.stepRunId)).limit(1);
    if (step?.runCompanyId === companyId && step.status === "completed") return "upstream_step_succeeded";
  }
  if (snapshot.workflowRunId) {
    const [run] = await db.select().from(workflowRuns).where(and(eq(workflowRuns.id, snapshot.workflowRunId), eq(workflowRuns.companyId, companyId))).limit(1);
    if (run?.status === "completed") return "retry_succeeded";
    if (run?.missionId) {
      const [retry] = await db.select({ id: workflowRuns.id }).from(workflowRuns).where(and(
        eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, run.missionId),
        eq(workflowRuns.workflowId, run.workflowId), eq(workflowRuns.status, "completed"),
        sql`${workflowRuns.createdAt} > ${run.createdAt}`,
      )).limit(1);
      if (retry) return "retry_succeeded";
    }
  }
  return null;
}

