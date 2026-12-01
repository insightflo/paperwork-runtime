import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents, companies, createDb, heartbeatRuns, issues, missions, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureExecutionDefinition, type TransactionDb } from "../services/workflow/execution-definition.js";
import { executeMissionOwnerAction, getMissionOwnerActionResult } from "../services/missions/mission-owner-execute.js";

type Db = ReturnType<typeof createDb>;
async function seed(db: Db) {
  const companyId=randomUUID(), ownerAgentId=randomUUID(), missionId=randomUUID(), runId=randomUUID();
  const upstreamId=randomUUID(), downstreamId=randomUUID(), ownerIssueId=randomUUID(), heartbeatRunId=randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Owner skipped resume", issuePrefix: `OS${companyId.replace(/-/g,"").slice(0,6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "Mission", status: "active" });
  await db.insert(workflowDefinitions).values({ companyId, name: "DAG", stepsJson: [
    { id:"produce", name:"Produce", type:"agent", agentId:ownerAgentId, dependencies:[] },
    { id:"downstream", name:"Downstream", type:"agent", agentId:ownerAgentId, dependencies:[], conditionalDependencies:[{stepId:"produce",when:"success"}] },
  ]});
  const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.companyId, companyId));
  await db.insert(workflowRuns).values({ id: runId, workflowId: definition!.id, companyId, missionId, triggeredBy: "test", status: "pending", metadata: { executionDefinitionVersion: 1 } });
  await db.transaction((tx) => captureExecutionDefinition(tx as unknown as TransactionDb, runId));
  await db.update(workflowRuns).set({ status: "failed", completedAt: new Date() }).where(eq(workflowRuns.id, runId));
  const decisionId=randomUUID();
  await db.insert(workflowTerminalDecisions).values({ id: decisionId, companyId, workflowRunId: runId, decidedAuthorityVersion: 0,
    decision: "failed", policyCause: "outcome_convergence", discoveryPath: "engine_recompute", origin: "dag_engine" });
  await db.insert(workflowStepRuns).values([
    { id: upstreamId, workflowRunId: runId, stepId: "produce", status: "completed", statusTransitionVersion: 3, executionGeneration: 1,
      startedAt: new Date(), completedAt: new Date(), dispatchReadyAt: new Date(), lastDispatchRequestId: "produce-req" },
    { id: downstreamId, workflowRunId: runId, stepId: "downstream", status: "skipped", statusTransitionVersion: 1, executionGeneration: 1,
      completedAt: new Date(), dispatchReadyAt: new Date(), metadata: { controlFlowSkipped: true } },
  ]);
  const ev=(stepRunId:string,fromStatus:string,toStatus:string,version:number,sec:number)=>({ companyId, missionId, workflowRunId: runId,
    workflowStepRunId: stepRunId, eventType: "workflow_step_status_transition", layer: "workflow_sync", fromStatus, toStatus, reasonCode: "workflow_sync",
    idempotencyKey: `wf-step-status:${stepRunId}:${toStatus}:${version}`, payload: { source:"workflow_sync", priorStatus:fromStatus, transitionVersion:version },
    createdAt: new Date(sec*1000) });
  await db.insert(workflowTransitionEvents).values([ev(upstreamId,"running","failed",2,1),ev(downstreamId,"pending","skipped",1,2),ev(upstreamId,"failed","completed",3,3)]);
  await db.insert(issues).values({ id: ownerIssueId, companyId, missionId, title: "Owner action", status: "in_progress", assigneeAgentId: ownerAgentId });
  await db.insert(heartbeatRuns).values({ id: heartbeatRunId, companyId, agentId: ownerAgentId, issueId: ownerIssueId, invocationSource: "automation", status: "running" });
  return { companyId, ownerAgentId, missionId, runId, upstreamId, downstreamId, ownerIssueId, heartbeatRunId, decisionId };
}
function request(s: Awaited<ReturnType<typeof seed>>, version=0) {
  return { schemaVersion: 1 as const, missionId: s.missionId, ownerActionIssueId: s.ownerIssueId,
    actionRequestId: `owner-resume-${s.runId}`, expectedIntentEventId: null, ownerDecisionEventId: null,
    action: { operation: "resume_skipped_downstream" as const, terminalDecisionId: s.decisionId,
      target: { kind: "tool_step" as const, workflowRunId: s.runId, stepRunId: s.upstreamId,
        expectedAuthorityVersion: version, expectedExecutionGeneration: 1, failedDispatchRequestId: "produce-req" } } };
}
describe("owner execute resume_skipped_downstream", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db;
  beforeAll(async () => { temp=await startEmbeddedPostgresTestDatabase("p018-owner-"); db=createDb(temp.connectionString); }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });
  it("owner self-resolution applies once, projects the receipt, and replays without another bump", async () => {
    const s=await seed(db); const context={ db, companyId:s.companyId, agentId:s.ownerAgentId, heartbeatRunId:s.heartbeatRunId };
    const result=await executeMissionOwnerAction(context, request(s));
    expect(result).toMatchObject({ operation:"resume_skipped_downstream", state:"resolved", reasonCode:null });
    const rows=await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId,s.runId));
    expect(rows.find((row)=>row.id===s.upstreamId)).toMatchObject({ status:"completed", executionGeneration:2 });
    expect(rows.find((row)=>row.id===s.downstreamId)).toMatchObject({ status:"pending", executionGeneration:2 });
    const replay=await executeMissionOwnerAction(context, request(s));
    expect(replay).toMatchObject({ state:"resolved", actionId:result.actionId });
    const projected=await getMissionOwnerActionResult(context,{ schemaVersion:1, missionId:s.missionId, actionId:result.actionId });
    expect(projected).toMatchObject({ state:"resolved", reasonCode:null });
  });
  it("validation failure is explicit and points to board fallback rather than silent dispatch", async () => {
    const s=await seed(db); const context={ db, companyId:s.companyId, agentId:s.ownerAgentId, heartbeatRunId:s.heartbeatRunId };
    const result=await executeMissionOwnerAction(context, request(s,99));
    expect(result).toMatchObject({ state:"blocked", reasonCode:"stale_authority_version",
      requiredAction:{ kind:"board_resume", targetId:s.runId, reasonCode:"stale_authority_version" } });
    expect((await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id,s.downstreamId)))[0]).toMatchObject({ status:"skipped" });
  });
});
