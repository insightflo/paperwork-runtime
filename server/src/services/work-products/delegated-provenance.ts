import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issues, workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { conflict, unprocessable } from "../../errors.js";
import { lockProducerSelection } from "./producer-selection-lock.js";

export type ProducerDelegation = { readonly kind: "mission_owner_unblock_source"; readonly issueId: string };

/** Separate authority supplied by the authorized workflow API, never by work-product metadata. */
export async function delegatedProducer(db: Pick<Db, "select">, companyId: string, issueId: string,
  heartbeat: typeof heartbeatRuns.$inferSelect, delegation: ProducerDelegation) {
  const [target] = await db.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).for("share");
  const [owner] = await db.select().from(issues).where(and(eq(issues.id, delegation.issueId), eq(issues.companyId, companyId))).for("share");
  if (delegation.kind !== "mission_owner_unblock_source" || heartbeat.companyId !== companyId
    || heartbeat.issueId !== delegation.issueId || !target?.missionId || target.originKind !== "workflow_execution"
    || !owner || owner.missionId !== target.missionId || owner.originKind !== "mission_main_executor_unblock"
    || owner.originId !== target.id || owner.status !== "in_progress" || owner.assigneeAgentId !== heartbeat.agentId
    || owner.checkoutRunId !== heartbeat.id) throw conflict("workproduct_producer_scope_mismatch");
  const bindings = await db.select({ run: workflowRuns, step: workflowStepRuns }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
    .where(and(eq(workflowStepRuns.issueId, target.id), eq(workflowRuns.companyId, companyId),
      eq(workflowRuns.missionId, target.missionId)));
  if (bindings.length !== 1) throw unprocessable("workproduct_owner_unblock_target_step_unresolvable", {
    issueId: target.id, ownerActionIssueId: owner.id, stepRunCount: bindings.length,
  });
  const locked = await lockProducerSelection(db, { companyId, workflowRunId: bindings[0].run.id,
    stepRunIds: [bindings[0].step.id] }, "share");
  const source = locked.run && locked.steps.length === 1 ? { run: locked.run, step: locked.steps[0] } : null;
  if (!source || source.step.id !== bindings[0].step.id || source.run.missionId !== target.missionId) {
    throw unprocessable("workproduct_owner_unblock_target_step_unresolvable", { issueId: target.id });
  }
  return { schemaVersion: "workflow.work-product-producer.v1" as const,
    companyId, missionId: target.missionId,
    workflowRunId: source.run.id, stepRunId: source.step.id, stepId: source.step.stepId,
    executionGeneration: source.step.executionGeneration, retryCount: source.step.retryCount,
    iterationIndex: source.step.iterationIndex, heartbeatRunId: heartbeat.id };
}
