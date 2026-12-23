import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  instanceSettings,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperwork/db";
import {
  executeSpy,
  successfulAdapterResult,
  settleWikiRecording,
  startWikiLessonFixture,
  waitForIssueStatus,
  waitForRunTerminal,
  waitForWikiEntries,
  type WikiLessonFixture,
} from "./helpers/heartbeat-wiki-lesson-fixture.js";

async function seedWorkflowProducerIssue(db: WikiLessonFixture["db"]) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  const workflowStepRunId = randomUUID();
  const stepId = "produce";
  const workProductRoot = `/tmp/heartbeat-wiki-lesson/${companyId}/produced_work`;
  await db.insert(companies).values({
    id: companyId,
    name: "Wiki Lesson Workflow Co",
    issuePrefix: `WW${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
    workProductRoot,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Workflow Producer",
    role: "writer",
    status: "active",
    adapterType: "codex_local",
    adapterConfig: { promptTemplate: "Produce the workflow deliverable." },
    runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2 } },
    permissions: {},
  });
  await db.insert(missions).values({
    id: missionId,
    companyId,
    ownerAgentId: agentId,
    title: "wiki lesson workflow mission",
    status: "active",
  });
  await db.insert(workflowDefinitions).values({
    id: workflowId,
    companyId,
    missionId,
    name: "wiki lesson workflow",
    stepsJson: [{ id: stepId, name: "Produce", type: "agent", agentId, dependencies: [] }],
  });
  await db.insert(workflowRuns).values({
    id: workflowRunId,
    companyId,
    workflowId,
    missionId,
    status: "running",
    triggeredBy: "test",
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    missionId,
    title: "Produce workflow deliverable",
    status: "todo",
    assigneeAgentId: agentId,
    originKind: "workflow_execution",
    originRunId: workflowRunId,
  });
  await db.insert(workflowStepRuns).values({
    id: workflowStepRunId,
    workflowRunId,
    stepId,
    issueId,
    status: "running",
    startedAt: new Date(Date.now() - 1_000),
    executionGeneration: 0,
    retryCount: 0,
    iterationIndex: 0,
    metadata: {},
  });
  return { companyId, agentId, missionId, issueId, workflowRunId, workflowStepRunId, stepId };
}

/**
 * [S4-1 첫 조각, terminalSource 종료] 워크플로우 스텝 run(frozen actual-drain identity)도
 * missing workProduct 등록 게이트로 이슈가 block 될 때 audience='agent' wiki 교훈을 남긴다.
 * finalization V1 플래그가 켜져야 실행 스코프가 workflow_step 으로 클레임되고 actual-drain
 * 종료 경로가 활성화된다(컨트롤 플레인 인스턴스 설정 — 프로덕션과 동일한 경로).
 */
describe("heartbeat missing-registration wiki lesson (frozen actual-drain exit)", () => {
  let fixture!: WikiLessonFixture;

  beforeAll(async () => {
    fixture = await startWikiLessonFixture("wiki-lesson-terminal-");
    await fixture.db
      .insert(instanceSettings)
      .values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: true } })
      .onConflictDoUpdate({
        target: instanceSettings.singletonKey,
        set: { experimental: { enableHeartbeatFinalizationV1: true } },
      });
  }, 120_000);

  afterEach(async () => {
    await fixture.cleanupBetweenTests();
  });

  afterAll(async () => {
    await fixture.cleanup();
  });

  it("a: a workflow-step run with a frozen actual-drain identity blocks the issue and records the lesson with stepId", async () => {
    const seed = await seedWorkflowProducerIssue(fixture.db);
    executeSpy.mockImplementation(async () => successfulAdapterResult());

    const run = await fixture.heartbeat.wakeup(seed.agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "workflow_step_runnable",
      payload: {
        issueId: seed.issueId,
        missionId: seed.missionId,
        workflowRunId: seed.workflowRunId,
        workflowStepRunId: seed.workflowStepRunId,
      },
      contextSnapshot: {
        issueId: seed.issueId,
        missionId: seed.missionId,
        workflowRunId: seed.workflowRunId,
        workflowStepRunId: seed.workflowStepRunId,
      },
    });
    expect(run).not.toBeNull();
    const finalized = await waitForRunTerminal(fixture.heartbeat, run!.id);
    expect(finalized.status).toBe("succeeded");
    expect(finalized.executionScopeKind).toBe("workflow_step");

    const issue = await waitForIssueStatus(fixture.db, seed.issueId, "blocked");
    expect(issue?.executionRunId).toBeNull();
    expect(issue?.checkoutRunId).toBeNull();

    const entries = await waitForWikiEntries(fixture.db, seed.companyId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      pattern: "workProduct 미등록",
      errorCode: "workproduct_registration_missing",
      audience: "agent",
      status: "active",
      agentId: seed.agentId,
      missionId: seed.missionId,
      stepId: seed.stepId,
    });
  });
});
