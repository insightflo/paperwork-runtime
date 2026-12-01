import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, agentWakeupRequests, heartbeatRuns, issues, workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { producerAttempt } from "./work-products/producer-attempt.js";
import { WORKFLOW_ATTEMPT_PROOF_KEY, withoutWorkflowAttemptProof, workflowAttemptProofSchema } from "./heartbeat-finalization/workflow-attempt-proof.js";
import { resolveExecutableWakeMissionScope } from "./missions/wake-mission-scope.js";


/** Resolve every durable mission link on an executable wake, then close the closeout fence.
 * The lock and terminal revalidation are intentionally inside the insertion transaction. */
export async function assertExecutableWakeMissionAdmission(
  tx: Db,
  values: Pick<typeof agentWakeupRequests.$inferInsert,
    "companyId" | "missionId" | "issueId" | "workflowRunId" | "workflowStepRunId" | "payload">,
): Promise<void> {
  await resolveExecutableWakeMissionScope(tx, values);
}

type ParentHeartbeatRun = typeof heartbeatRuns.$inferSelect;

export type InsertWorkflowWakeRequestOptions = {
  parentLockMode?: "share" | "update";
  beforeInsert?: (tx: Db, parent: ParentHeartbeatRun | null) => Promise<boolean>;
};

/** Original insertion only. Nested callers use a savepoint; row locks last until outer admission commits. */
export async function insertWorkflowWakeRequest(db: Db, values: typeof agentWakeupRequests.$inferInsert,
  parentHeartbeatRunId: string | null = null, options: InsertWorkflowWakeRequestOptions = {}): Promise<Array<typeof agentWakeupRequests.$inferSelect>> {
  return db.transaction(async tx => {
    const reject = () => { throw conflict("heartbeat_workflow_attempt_unproven"); };
    const rejectAgent = () => {
      throw Object.assign(conflict("heartbeat_agent_not_invokable"), { code: "heartbeat_agent_not_invokable" });
    };
    const id = values.id ?? randomUUID(), payload = withoutWorkflowAttemptProof(values.payload ?? null);
    const auditOnly = ["skipped", "coalesced"].includes(values.status ?? "queued");
    const lockInvokableAgent = async () => {
      const [agent] = await tx.select({ companyId: agents.companyId, status: agents.status }).from(agents)
        .where(eq(agents.id, values.agentId)).for("share");
      if (!agent || agent.companyId !== values.companyId || ["terminated", "archived"].includes(agent.status)) rejectAgent();
    };
    const lockParent = async () => {
      if (!parentHeartbeatRunId) return null;
      const query = tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, parentHeartbeatRunId));
      const rows = options.parentLockMode === "update" ? await query.for("update") : await query.for("share");
      return rows[0] ?? null;
    };
    const insertWhenAllowed = async (parent: ParentHeartbeatRun | null, proofPayload: Record<string, unknown> | null) => {
      if (options.beforeInsert && !(await options.beforeInsert(tx as unknown as Db, parent))) return [];
      return tx.insert(agentWakeupRequests).values({ ...values, id, payload: proofPayload ?? payload }).returning();
    };
    // Diagnostic rows do not execute. Other legacy NULL identities remain NULL, but still need
    // a current, same-company invokable agent before they may be inserted.
    if (auditOnly) {
      return tx.insert(agentWakeupRequests).values({ ...values, id, payload }).returning();
    }
    await assertExecutableWakeMissionAdmission(tx as unknown as Db, values);
    if (values.workflowExecutionGeneration == null) {
      await lockInvokableAgent();
      const parent = options.parentLockMode ? await lockParent() : null;
      if (options.parentLockMode && parentHeartbeatRunId && (!parent || parent.companyId !== values.companyId
        || parent.agentId !== values.agentId || parent.issueId !== (values.issueId ?? null))) return reject();
      return insertWhenAllowed(parent, null);
    }
    if (!values.workflowStepRunId || !values.workflowRunId) return reject();
    const [linked] = await tx.select({ step: workflowStepRuns, run: workflowRuns, issueCompanyId: issues.companyId })
      .from(workflowStepRuns).innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
      .leftJoin(issues, eq(issues.id, workflowStepRuns.issueId))
      .where(eq(workflowStepRuns.id, values.workflowStepRunId)).for("share", { of: workflowStepRuns });
    if (!linked || linked.run.companyId !== values.companyId || linked.run.id !== values.workflowRunId
      || linked.step.issueId !== (values.issueId ?? null) || (values.issueId && linked.issueCompanyId !== values.companyId)
      || linked.run.missionId !== (values.missionId ?? null)
      || linked.step.executionGeneration !== values.workflowExecutionGeneration) return reject();
    await lockInvokableAgent();
    const parent = await lockParent();
    let attempt = { retryCount: linked.step.retryCount, iterationIndex: linked.step.iterationIndex };
    if (parentHeartbeatRunId) {
      if (!parent || parent.companyId !== values.companyId || parent.agentId !== values.agentId
        || parent.issueId !== (values.issueId ?? null) || parent.workflowStepRunId !== linked.step.id
        || parent.workflowExecutionGeneration !== values.workflowExecutionGeneration) return reject();
      attempt = await producerAttempt(tx as unknown as Db, parent, linked.step);
    }
    const proof = workflowAttemptProofSchema.parse({ schemaVersion: 1, companyId: values.companyId, agentId: values.agentId,
      issueId: values.issueId ?? null, missionId: linked.run.missionId, workflowRunId: linked.run.id,
      stepRunId: linked.step.id, executionGeneration: linked.step.executionGeneration, ...attempt,
      wakeupRequestId: id, parentHeartbeatRunId });
    return insertWhenAllowed(parent, { ...payload, [WORKFLOW_ATTEMPT_PROOF_KEY]: proof });
  });
}
