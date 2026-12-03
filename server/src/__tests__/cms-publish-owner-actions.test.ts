import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog, agentToolGrants, createDb, effectIntents, heartbeatRuns, issues, toolDefinitions,
  workflowRecoveryAuthorities, workflowRuns, workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents,
} from "@paperclipai/db";
import { missionOwnerExecuteSchema } from "@paperclipai/shared/validators/mission-owner-authority";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { database, fixture } from "./helpers/qa-receipt-fixture.js";
import { executeCoreWorkflowTool } from "../services/workflow/core-tool-executor.js";
import {
  completeWorkflowToolStepFromResult, processQueuedWorkflowToolStepRuns, setWorkflowToolStepExecutor,
} from "../services/workflow/dag-engine.js";
import { getMissionOwnerActionResult } from "../services/missions/mission-owner-execute.js";
import { resolveDeadTargetCardContext } from "../services/missions/dead-target-card-context.js";
import { CMS_PUBLISH_EFFECT_KIND, REPLAY_PUBLISH_INTENT_OPTION_ID } from "../services/missions/cms-publish-owner-actions.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_ID } from "../services/missions/workflow-restart-option.js";

const TOOL_COMMAND = `node -e "console.log(JSON.stringify({status:'success',cmsPublish:'fired'}))"`;
type Db = ReturnType<typeof createDb>;
type Scenario = Awaited<ReturnType<typeof seedToolRecoveryScenario>> & {
  heartbeatRunId: string; effectId: string; originalRequestId: string; paramsHash: string;
};
let publishFireCount = 0;
let activeEffectId: string | null = null;

describe("CMS publish owner replay/reset through mission_owner_execute", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  const roots: string[] = [];
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("cms-owner-action-");
    db = createDb(temp.connectionString);
    setWorkflowToolStepExecutor(async (request) => {
      const coreResult = await executeCoreWorkflowTool({ db, companyId: request.companyId,
        agentId: request.agentId, agentName: request.agentName, toolName: request.toolName,
        parameters: request.args ?? {}, requestId: request.requestId, workflowRunId: request.workflowRunId,
        stepRunId: request.stepRunId, stepId: request.stepId });
      const success = coreResult.status === 200;
      await completeWorkflowToolStepFromResult(db, { companyId: request.companyId, stepRunId: request.stepRunId,
        requestId: request.requestId, workflowRunId: request.workflowRunId, stepId: request.stepId,
        toolName: request.toolName, success, stdout: coreResult.body.content ?? "", data: coreResult.body.data,
        stderr: coreResult.body.stderr ?? "", exitCode: success ? 0 : 1, error: coreResult.body.error });
      if (success && activeEffectId) {
        publishFireCount += 1; // stands in for the P0-26 publish-step CAS boundary in this composition test
        await db.update(effectIntents).set({ status: "applied", appliedAt: new Date(), updatedAt: new Date(),
          attemptRunId: request.requestId, resultSummary: { commandKey: "article:1", published: true } })
          .where(eq(effectIntents.effectId, activeEffectId));
      }
      return { accepted: true as const };
    });
  }, 60_000);
  afterAll(async () => {
    setWorkflowToolStepExecutor(null);
    await temp?.cleanup();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  async function seed(effectKind: string = CMS_PUBLISH_EFFECT_KIND): Promise<Scenario> {
    const s = await seedToolRecoveryScenario({ db, artifactExists: true });
    roots.push(s.tempRoot);
    const tools = await db.insert(toolDefinitions).values([
      { companyId: s.companyId, name: "mission_owner_execute", adapterType: "builtin", adapterConfig: { kind: "mission-owner-execute" } },
      { companyId: s.companyId, name: "collect-us-stockflow", adapterType: "builtin", adapterConfig: { command: TOOL_COMMAND } },
    ]).returning();
    await db.insert(agentToolGrants).values(tools.map((tool) => (
      { companyId: s.companyId, agentId: s.ownerAgentId, toolId: tool.id, grantedBy: "test" })));
    const heartbeatRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: heartbeatRunId, companyId: s.companyId,
      agentId: s.ownerAgentId, issueId: s.recoveryIssueId, status: "succeeded" });
    await db.insert(workflowTerminalDecisions).values({ companyId: s.companyId, workflowRunId: s.workflowRunId,
      decidedAuthorityVersion: 0, decision: "failed", policyCause: "recovery_deadline_hard",
      discoveryPath: "stuck_diagnostic", origin: "reconciler" });
    const originalRequestId = randomUUID();
    await db.update(workflowStepRuns).set({ lastDispatchRequestId: originalRequestId,
      lastDispatchErrorSummary: "cms-publish-locked-operator-required" }).where(eq(workflowStepRuns.id, s.stepRunId));
    const effectId = randomUUID().replaceAll("-", "");
    const paramsHash = "same-payload-hash";
    await db.insert(effectIntents).values({ companyId: s.companyId, effectKind,
      effectId, anchorKey: JSON.stringify({ contentId: "article" }), generationKey: "gen-1", paramsHash,
      status: "intent", attemptRunId: originalRequestId, resultSummary: { contentId: "article" } });
    activeEffectId = effectId;
    return { ...s, heartbeatRunId, effectId, originalRequestId, paramsHash };
  }
  const target = (s: Scenario) => ({ kind: "tool_step" as const, workflowRunId: s.workflowRunId,
    stepRunId: s.stepRunId, expectedAuthorityVersion: 0, expectedExecutionGeneration: 0,
    failedDispatchRequestId: s.originalRequestId, publishIntentEffectId: s.effectId, expectedParamsHash: s.paramsHash });
  const ownerBody = (s: Scenario, operation: "replay_publish_intent" | "reset_publish_intent") => ({
    schemaVersion: 1 as const, missionId: s.missionId, ownerActionIssueId: s.recoveryIssueId,
    actionRequestId: randomUUID(), expectedIntentEventId: null, ownerDecisionEventId: null,
    action: operation === "reset_publish_intent"
      ? { operation, target: target(s), reason: "operator lock persisted without apply" }
      : { operation, target: target(s) } });
  const callExecute = (s: Scenario, body: unknown) => executeCoreWorkflowTool({ db, companyId: s.companyId,
    agentId: s.ownerAgentId, heartbeatRunId: s.heartbeatRunId, toolName: "mission_owner_execute",
    parameters: body, requestId: randomUUID() });
  const getResult = (s: Scenario, actionId: string) => getMissionOwnerActionResult({ db, companyId: s.companyId,
    agentId: s.ownerAgentId, heartbeatRunId: s.heartbeatRunId }, { schemaVersion: 1, missionId: s.missionId, actionId });

  it("re-fires the exact failed publish step once for the same intent and same-request replay is a no-op receipt", async () => {
    const s = await seed();
    publishFireCount = 0;
    const body = ownerBody(s, "replay_publish_intent");
    expect(missionOwnerExecuteSchema.safeParse(body).success).toBe(true);
    const first = await callExecute(s, body);
    expect(first.status).toBe(200);
    const action = first.body.data as { actionId: string; state: string };
    expect(action.state).toBe("executing");
    expect(await db.select().from(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.workflowRunId, s.workflowRunId))).toHaveLength(1);
    await processQueuedWorkflowToolStepRuns(db);
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, s.stepRunId));
    expect(step.status).toBe("completed");
    expect(publishFireCount).toBe(1);
    const [intent] = await db.select().from(effectIntents).where(eq(effectIntents.effectId, s.effectId));
    expect(intent.status).toBe("applied");
    expect(intent.attemptRunId).toBe(step.lastDispatchRequestId);
    expect((await getResult(s, action.actionId)).state).toBe("resolved");
    const replay = await callExecute(s, body);
    expect(replay.status).toBe(200);
    expect(replay.body.data).toMatchObject({ actionId: action.actionId, state: "resolved" });
    const alreadyApplied = await callExecute(s, ownerBody(s, "replay_publish_intent"));
    expect(alreadyApplied.status).toBe(200);
    expect((alreadyApplied.body.data as { state: string }).state).toBe("resolved");
    expect(publishFireCount).toBe(1);
    expect(await db.select().from(effectIntents).where(eq(effectIntents.effectId, s.effectId))).toHaveLength(1);
    const audits = await db.select().from(activityLog).where(eq(activityLog.entityId, s.effectId));
    expect(audits.map((row) => row.action)).toContain("cms_publish_intent.owner_replay");
  }, 30_000);

  it("resets a stuck intent with owner reason so a replacement intent can proceed", async () => {
    const s = await seed();
    const body = ownerBody(s, "reset_publish_intent");
    expect(missionOwnerExecuteSchema.safeParse(body).success).toBe(true);
    const first = await callExecute(s, body);
    expect(first.status).toBe(200);
    const action = first.body.data as { actionId: string; state: string };
    expect(action.state).toBe("resolved");
    const [row] = await db.select().from(effectIntents).where(eq(effectIntents.effectId, s.effectId));
    expect(row.status).toBe("reset");
    expect(row.resultSummary?.reset).toMatchObject({ reason: "operator lock persisted without apply", missionId: s.missionId });
    const replacementId = randomUUID().replaceAll("-", "");
    await db.insert(effectIntents).values({ companyId: s.companyId, effectKind: CMS_PUBLISH_EFFECT_KIND,
      effectId: replacementId, anchorKey: row.anchorKey, generationKey: "gen-2", paramsHash: row.paramsHash,
      status: "intent", attemptRunId: randomUUID() });
    expect((await db.select().from(effectIntents).where(eq(effectIntents.effectId, replacementId)))[0]?.status).toBe("intent");
    expect((await getResult(s, action.actionId)).state).toBe("resolved");
    const audits = await db.select().from(activityLog).where(eq(activityLog.entityId, s.effectId));
    expect(audits.map((row) => row.action)).toContain("cms_publish_intent.owner_reset");
  }, 30_000);

  it("rejects a cross-mission or mismatched intent with 409 before recording an owner intent", async () => {
    const s = await seed();
    await db.update(effectIntents).set({ resultSummary: { missionId: randomUUID() } })
      .where(eq(effectIntents.effectId, s.effectId));
    const response = await callExecute(s, ownerBody(s, "replay_publish_intent"));
    expect(response.status).toBe(409);
    expect(response.body.error).toBe("cms_publish_intent_scope_mismatch");
    expect(await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.companyId, s.companyId)))
      .toEqual([]);
  }, 30_000);

  it.each(["workflow.external_effect", "workflow.custom_webhook"] as const)(
    "supports replay_publish_intent and reset_publish_intent for non-CMS effectKind %s",
    async (effectKind) => {
      const sReplay = await seed(effectKind);
      publishFireCount = 0;
      const replayReq = ownerBody(sReplay, "replay_publish_intent");
      const replayRes = await callExecute(sReplay, replayReq);
      expect(replayRes.status).toBe(200);
      const replayAction = replayRes.body.data as { actionId: string; state: string };
      expect(replayAction.state).toBe("executing");
      await processQueuedWorkflowToolStepRuns(db);
      const [appliedIntent] = await db.select().from(effectIntents).where(eq(effectIntents.effectId, sReplay.effectId));
      expect(appliedIntent.effectKind).toBe(effectKind);
      expect(appliedIntent.status).toBe("applied");
      expect(publishFireCount).toBe(1);
      expect((await getResult(sReplay, replayAction.actionId)).state).toBe("resolved");
      const noopRes = await callExecute(sReplay, ownerBody(sReplay, "replay_publish_intent"));
      expect(noopRes.status).toBe(200);
      expect((noopRes.body.data as { state: string }).state).toBe("resolved");
      expect(publishFireCount).toBe(1);

      const sReset = await seed(effectKind);
      const resetRes = await callExecute(sReset, ownerBody(sReset, "reset_publish_intent"));
      expect(resetRes.status).toBe(200);
      const resetAction = resetRes.body.data as { actionId: string; state: string };
      expect(resetAction.state).toBe("resolved");
      const [resetIntent] = await db.select().from(effectIntents).where(eq(effectIntents.effectId, sReset.effectId));
      expect(resetIntent.effectKind).toBe(effectKind);
      expect(resetIntent.status).toBe("reset");
      expect(resetIntent.resultSummary?.reset).toMatchObject({ reason: "operator lock persisted without apply", missionId: sReset.missionId });
      expect((await getResult(sReset, resetAction.actionId)).state).toBe("resolved");
    },
    30_000,
  );
});

it("recommends replay/reset intent for a CMS lock and keeps restart for other failures", async () => {
  const f = await fixture();
  const db = database();
  const [issue] = await db.select().from(issues).where(eq(issues.missionId, f.missionId));
  await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, f.runId));
  await db.update(workflowStepRuns).set({ status: "failed", lastDispatchErrorSummary: "cms-publish-locked-operator-required" })
    .where(eq(workflowStepRuns.issueId, issue!.id));
  const cmsCard = await resolveDeadTargetCardContext(db, {
    companyId: f.companyId, missionId: f.missionId, loopKey: "dead_target", ownerActionIssueId: randomUUID(), anchorId: randomUUID(),
    sourceIssueId: issue!.id, reason: "cms-publish-locked-operator-required", evidence: "recorded-not-applied",
  });
  expect(cmsCard.recommendedOptionId).toBe(REPLAY_PUBLISH_INTENT_OPTION_ID);
  expect(cmsCard.structuredOptions.map((option) => option.id)).not.toContain(WORKFLOW_RESTART_FROM_START_OPTION_ID);
  expect(cmsCard.workflowRunId).toBeNull();

  await db.update(workflowStepRuns).set({ lastDispatchErrorSummary: "ordinary tool failure" })
    .where(eq(workflowStepRuns.issueId, issue!.id));
  const otherCard = await resolveDeadTargetCardContext(db, {
    companyId: f.companyId, missionId: f.missionId, loopKey: "dead_target", ownerActionIssueId: randomUUID(), anchorId: randomUUID(),
    sourceIssueId: issue!.id, reason: "ordinary tool failure", evidence: "ordinary tool failure",
  });
  expect(otherCard.recommendedOptionId).toBe(WORKFLOW_RESTART_FROM_START_OPTION_ID);
  expect(otherCard.structuredOptions.map((option) => option.id)).toContain(WORKFLOW_RESTART_FROM_START_OPTION_ID);
});
