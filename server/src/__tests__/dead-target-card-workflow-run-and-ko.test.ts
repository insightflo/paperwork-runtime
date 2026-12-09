import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, companies, createDb, issues, missions, operatorDecisions, recoveryAnalyses,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import type { OperatorDecisionDefinition } from "@paperwork/shared/types/operator-decision";
import type { RecoveryOption } from "@paperwork/shared/validators/recovery-option";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { ensureDeadTargetHumanEscalation } from "../services/missions/mission-owner-dead-target-loop.js";
import { resolveDeadTargetWorkflowRunContext } from "../services/missions/dead-target-run-lookup.js";
import { loadOperatorDecisionProjection } from "../services/operator-decision-view.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_ID } from "../services/missions/workflow-restart-option.js";
import { loadRecoveryCardOverlayFacts } from "../services/recovery/recovery-card-overlay.js";
import { revalidateRecoveryOptionRisk } from "../services/recovery/recovery-risk-table.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip dead-target workflowRunId contract: ${support.reason ?? "unsupported"}`);

const GENERAL_NEXT_ACTION = "재시도할 수 없는 대상입니다. 미션 재계획, 다른 실행 경로 지정, 담당자 재배정 또는 종료 중 하나를 선택해 주세요.";
const STALE_NEXT_ACTION = "멈춘 워크플로 실행의 원인을 확인한 뒤 미션 재계획, 담당자 재배정 또는 종료 중 하나를 선택해 주세요.";

function liveRetryOption(): RecoveryOption {
  const option: RecoveryOption = {
    optionId: `opt-${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    cause: { summary: "collect HTTP 502 일시 장애", fingerprint: `fp:${randomUUID()}`, evidenceRefs: ["step:collect"] },
    previousAttempts: [],
    action: { type: "reassign_owner", args: {} },
    preconditions: [],
    expectedOutcome: "완료 단계를 보존하고 실패 단계만 재개됩니다.",
    risk: "low",
    executor: "system",
    needsHuman: true,
    whyThisResolvesCause: "일시적 502 이므로 완료 단계를 보존하고 실패 단계만 재개해야 합니다.",
    cost: { runs: 1, tokens: 1000, externalCalls: 1 },
  };
  expect(revalidateRecoveryOptionRisk(option).status).toBe("valid");
  return option;
}

async function seedWorld(db: Db, label: string) {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const missionId = randomUUID();
  const workflowId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: `${label} Co`, status: "active", issuePrefix: `D${randomUUID().replaceAll("-", "").slice(0, 7).toUpperCase()}` });
  await db.insert(agents).values({
    id: ownerAgentId, companyId, name: "Mission Owner", role: "operator", status: "active",
    adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${label} mission`, status: "active" });
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, missionId, name: `${label} workflow`,
    stepsJson: [{ id: "collect", name: "Collect", dependencies: [] }],
  });
  return { companyId, ownerAgentId, missionId, workflowId };
}

async function seedOwnerAction(db: Db, world: Awaited<ReturnType<typeof seedWorld>>, title: string) {
  const [ownerAction] = await db.insert(issues).values({
    companyId: world.companyId, missionId: world.missionId, assigneeAgentId: world.ownerAgentId,
    title, status: "blocked",
  }).returning();
  return ownerAction!;
}

function escalationInput(world: Awaited<ReturnType<typeof seedWorld>>, ownerAction: { id: string; title: string | null }, extra: { loopKey?: string; workflowRunId?: string; sourceIssueId?: string | null; reason?: string; evidence?: string }) {
  return {
    companyId: world.companyId,
    missionId: world.missionId,
    ownerAgentId: world.ownerAgentId,
    loopKey: "retry_source_issue",
    anchors: [{ id: ownerAction.id, status: "blocked", title: ownerAction.title, identifier: null }],
    ownerActionIssueId: ownerAction.id,
    sourceIssueId: null,
    reason: "dead target",
    evidence: "source_terminal",
    ...extra,
  };
}

async function onlyCard(db: Db, companyId: string) {
  const cards = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
  expect(cards).toHaveLength(1);
  return cards[0]!;
}

async function expectNoCards(db: Db, companyId: string) {
  const cards = await db.select({ id: operatorDecisions.id }).from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
  expect(cards).toHaveLength(0);
}

async function waitForLiveRecoveryAnalysis(db: Db, input: { companyId: string; missionId: string; workflowRunId: string }) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await db.select().from(recoveryAnalyses).where(and(
      eq(recoveryAnalyses.companyId, input.companyId),
      eq(recoveryAnalyses.missionId, input.missionId),
      eq(recoveryAnalyses.workflowRunId, input.workflowRunId),
    ));
    if (row && row.status !== "running") return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for live recovery analysis");
}

describeEP("CARD-1d2 dead-target workflowRunId and Korean nextAction contract", () => {
  let db!: Db;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("dead-target-card-run-ko-");
    db = createDb(temp.connectionString);
  }, 180_000);

  afterEach(async () => {
    await db.delete(operatorDecisions);
    await db.delete(activityLog);
    await db.delete(recoveryAnalyses);
    await db.delete(workflowTransitionEvents);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(issues);
    await db.delete(workflowDefinitions);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await temp?.cleanup();
  });

  it("binds retry_source_issue to the verified failed run, emits Korean nextAction, and projects run-scoped recovery advice", async () => {
    const world = await seedWorld(db, "Retry binding");
    const workflowRunId = randomUUID();
    const sourceIssueId = randomUUID();
    await db.insert(issues).values({
      id: sourceIssueId, companyId: world.companyId, missionId: world.missionId,
      title: "Terminal source", status: "done",
    });
    await db.insert(workflowRuns).values({
      id: workflowRunId, workflowId: world.workflowId, companyId: world.companyId, missionId: world.missionId,
      status: "failed", triggeredBy: "test", completedAt: new Date(),
    });
    await db.insert(workflowStepRuns).values({
      workflowRunId, stepId: "collect", status: "failed", issueId: sourceIssueId,
      lastDispatchErrorSummary: "수집 응답 본문이 비어 있습니다",
    });
    const ownerAction = await seedOwnerAction(db, world, "Dead target oversight");

    await expect(ensureDeadTargetHumanEscalation(db, escalationInput(world, ownerAction, { sourceIssueId })))
      .resolves.toEqual({ ensured: true, reason: "card-created" });

    const card = await onlyCard(db, world.companyId);
    const sourceContext = card.sourceContext as Record<string, unknown>;
    expect(sourceContext.workflowRunId).toBe(workflowRunId);
    const definition = card.definition as OperatorDecisionDefinition;
    expect(definition.humanReview?.recommendedNextStep).toBe(GENERAL_NEXT_ACTION);
    expect(definition.options.map((option) => option.id)).toContain(WORKFLOW_RESTART_FROM_START_OPTION_ID);

    const liveAnalysis = await waitForLiveRecoveryAnalysis(db, {
      companyId: world.companyId, missionId: world.missionId, workflowRunId,
    });
    expect(liveAnalysis.shadow).toBe(false);
    expect(["completed", "failed"]).toContain(liveAnalysis.status);

    await db.insert(recoveryAnalyses).values({
      companyId: world.companyId, missionId: world.missionId, workflowRunId,
      fingerprint: `fp-live-${randomUUID()}|ko-v1`, status: "completed", shadow: false, model: "test", durationMs: 5,
      options: [liveRetryOption()],
    });
    const overlayFacts = await loadRecoveryCardOverlayFacts(db, [card]);
    expect(overlayFacts.get(card.id)?.failedStepSummaries[0]).toBe("collect: 수집 응답 본문이 비어 있습니다");
    const projection = await loadOperatorDecisionProjection(db, card);
    const recommended = projection.view.definition.options.filter((option) => option.recommended === true);
    expect(recommended).toHaveLength(1);
    expect(recommended[0]?.id).toBe("reassign-owner");
  });

  it("uses the caller-supplied stale run after mission-scoped verification and does not offer restart for a running run", async () => {
    const world = await seedWorld(db, "Stale native");
    const workflowRunId = randomUUID();
    await db.insert(workflowRuns).values({
      id: workflowRunId, workflowId: world.workflowId, companyId: world.companyId, missionId: world.missionId,
      status: "running", triggeredBy: "test",
    });
    const ownerAction = await seedOwnerAction(db, world, "Stale native run oversight");

    await expect(ensureDeadTargetHumanEscalation(db, escalationInput(world, ownerAction, {
      loopKey: "stale_native_run", workflowRunId,
      reason: `Native workflow run ${workflowRunId} is still running`,
      evidence: `run=${workflowRunId} status=running`,
    }))).resolves.toEqual({ ensured: true, reason: "card-created" });

    const card = await onlyCard(db, world.companyId);
    expect((card.sourceContext as Record<string, unknown>).workflowRunId).toBe(workflowRunId);
    const definition = card.definition as OperatorDecisionDefinition;
    expect(definition.humanReview?.recommendedNextStep).toBe(STALE_NEXT_ACTION);
    expect(definition.options.some((option) => option.id === WORKFLOW_RESTART_FROM_START_OPTION_ID)).toBe(false);
  });

  it("rejects a cross-mission caller hint and resolves only a same-mission fallback run", async () => {
    const world = await seedWorld(db, "Mission scope");
    const otherMissionId = randomUUID();
    await db.insert(missions).values({ id: otherMissionId, companyId: world.companyId, ownerAgentId: world.ownerAgentId, title: "Other mission", status: "active" });
    const otherRunId = randomUUID();
    const sameMissionRunId = randomUUID();
    await db.insert(workflowRuns).values([
      { id: otherRunId, workflowId: world.workflowId, companyId: world.companyId, missionId: otherMissionId, status: "failed", triggeredBy: "test", completedAt: new Date() },
      { id: sameMissionRunId, workflowId: world.workflowId, companyId: world.companyId, missionId: world.missionId, status: "failed", triggeredBy: "test", completedAt: new Date(Date.now() - 60_000) },
    ]);
    const ownerAction = await seedOwnerAction(db, world, "Scoped oversight");

    await expect(ensureDeadTargetHumanEscalation(db, escalationInput(world, ownerAction, { workflowRunId: otherRunId })))
      .resolves.toEqual({ ensured: true, reason: "card-created" });
    const card = await onlyCard(db, world.companyId);
    expect((card.sourceContext as Record<string, unknown>).workflowRunId).toBe(sameMissionRunId);
    const events = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
      .where(and(eq(workflowTransitionEvents.companyId, world.companyId), eq(workflowTransitionEvents.missionId, world.missionId)));
    expect(events.length).toBeGreaterThan(0);
  });
  it("orders owner targets before origin runs and ignores malformed issue UUIDs", async () => {
    const world = await seedWorld(db, "Lookup precedence");
    const sourceIssueId = randomUUID(), ownerRunId = randomUUID(), originRunId = randomUUID(), unrelatedRunId = randomUUID();
    await db.insert(issues).values({ id: sourceIssueId, companyId: world.companyId, missionId: world.missionId, title: "Origin source", status: "done", originRunId });
    const ownerAction = await seedOwnerAction(db, world, "Precedence oversight");
    await db.insert(workflowRuns).values([ownerRunId, originRunId, unrelatedRunId].map((id) => ({ id, workflowId: world.workflowId,
      companyId: world.companyId, missionId: world.missionId, status: "failed" as const, triggeredBy: "test", completedAt: new Date() })));
    const eventBase = { companyId: world.companyId, missionId: world.missionId, layer: "mission_owner_recovery", eventType: "owner_tool_recovery_target_v1", payload: {} };
    await db.insert(workflowTransitionEvents).values([
      { ...eventBase, issueId: ownerAction.id, workflowRunId: ownerRunId, idempotencyKey: `owner-target:${randomUUID()}`, createdAt: new Date(Date.now() - 2_000) },
      { ...eventBase, issueId: sourceIssueId, workflowRunId: unrelatedRunId, idempotencyKey: `other-target:${randomUUID()}` },
    ]);
    const lookup = (sourceIssue: string | null, ownerActionIssue: string | null) => resolveDeadTargetWorkflowRunContext(db, {
      companyId: world.companyId, missionId: world.missionId, loopKey: "retry_source_issue", sourceIssueId: sourceIssue, ownerActionIssueId: ownerActionIssue });
    expect((await lookup(sourceIssueId, ownerAction.id))?.run.id).toBe(ownerRunId);
    await db.delete(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.issueId, ownerAction.id), eq(workflowTransitionEvents.eventType, "owner_tool_recovery_target_v1")));
    expect((await lookup(sourceIssueId, ownerAction.id))?.run.id).toBe(originRunId);
    expect((await lookup("not-a-source-uuid", "not-an-owner-uuid"))?.run.id).toBe(unrelatedRunId);
  });

  it("suppresses tool-target escalation when a newer running replacement exists", async () => {
    const world = await seedWorld(db, "P1-19 tool");
    const ownerAction = await seedOwnerAction(db, world, "Tool target oversight");
    const t0 = new Date(ownerAction.createdAt.getTime() + 1_000), t1 = new Date(ownerAction.createdAt.getTime() + 2_000);
    const deadRunId = randomUUID(), activeRunId = randomUUID(), otherIssueId = randomUUID();
    await db.insert(issues).values({ id: otherIssueId, companyId: world.companyId, missionId: world.missionId, title: "Other tool source", status: "blocked" });
    await db.insert(workflowRuns).values([
      { id: deadRunId, workflowId: world.workflowId, companyId: world.companyId, missionId: world.missionId, status: "cancelled", triggeredBy: "test", createdAt: t0, completedAt: t0 },
      { id: activeRunId, workflowId: world.workflowId, companyId: world.companyId, missionId: world.missionId, status: "running", triggeredBy: "test", createdAt: t1 },
    ]);
    await db.insert(workflowStepRuns).values({ workflowRunId: deadRunId, stepId: "collect", status: "failed" });
    await db.insert(workflowTransitionEvents).values({ companyId: world.companyId, missionId: world.missionId, issueId: otherIssueId, workflowRunId: activeRunId, eventType: "owner_tool_recovery_target_v1", layer: "mission_owner_recovery", idempotencyKey: `other-active:${randomUUID()}`, payload: {} });

    await expect(ensureDeadTargetHumanEscalation(db, escalationInput(world, ownerAction, { loopKey: "tool_recovery_target_missing" })))
      .resolves.toEqual({ ensured: false, reason: "superseded-by-newer-active-run" });
    await expectNoCards(db, world.companyId);
  });

  it("suppresses retry-source escalation when a newer pending replacement exists", async () => {
    const world = await seedWorld(db, "P1-19 retry");
    const ownerAction = await seedOwnerAction(db, world, "Retry source oversight");
    const sourceIssueId = randomUUID(), activeRunId = randomUUID();
    const t1 = new Date(ownerAction.createdAt.getTime() + 2_000);
    await db.insert(issues).values({ id: sourceIssueId, companyId: world.companyId, missionId: world.missionId, title: "Missing step source", status: "done", createdAt: ownerAction.createdAt });
    await db.insert(workflowRuns).values({ id: activeRunId, workflowId: world.workflowId, companyId: world.companyId, missionId: world.missionId, status: "pending", triggeredBy: "test", createdAt: t1 });

    await expect(ensureDeadTargetHumanEscalation(db, escalationInput(world, ownerAction, { sourceIssueId })))
      .resolves.toEqual({ ensured: false, reason: "superseded-by-newer-active-run" });
    await expectNoCards(db, world.companyId);
  });

});
