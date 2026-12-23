// server/src/__tests__/mission-owner-dead-target-retry-loop.test.ts
//
// [목적] "죽은 대상(dead target) 향한 owner retry 무한 no-op 순환" 방지 회귀 테스트.
//   2026-10-18 라이브 사고(mission ff703920, 17h+ 교착): 종결(done) 소스를 가리키는
//   retry_source_issue 가 매 감시 틱마다 not_applied 로 거부되면서 다른 행동 전환·실행·
//   에스컬레이션 없이 같은 순환만 반복했다. 이 테스트는 3가지 방어를 검증한다.
//   1) grace auto-default 선택기: 캐노니컬 소스가 종결/숨김/누락이면 retry 대신 escalate 자동 전환.
//   2) 적용 단계 회로 차단기: 같은 (owner-action, retry, 대상) 조합이 3회 not_applied 면 재적용 억제 + 진단.
//   3) tool recovery target_missing 대기 순환도 같은 차단기로 종결(사고 관측 로그 RES-8604).
//   불변 확인: 살아있는 대상 재시도는 기존 grace default retry 유지(3번째 케이스).
// [외부 연결] 대상: services/missions/supervision.ts, mission-owner-dead-target-loop.ts.
// [수정시 주의] 마커/카드는 companyId+combo 로만 구분(테스트마다 randomUUID) — 상호 오염 없음.
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  missions,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { missionService } from "../services/missions.js";
import { issueService } from "../services/issues.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { ensureDeadTargetHumanEscalation } from "../services/missions/mission-owner-dead-target-loop.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip dead-target retry loop: ${support.reason ?? "unsupported"}`);

type Base = { companyId: string; ownerAgentId: string; workerAgentId: string; missionId: string };

async function seedBase(db: ReturnType<typeof createDb>, name: string): Promise<Base> {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const workerAgentId = randomUUID();
  const missionId = randomUUID();
  await db.insert(companies).values({ id: companyId, name, status: "active" });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: "Mission Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: workerAgentId, companyId, name: "Worker Agent", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${name} mission`, status: "active" });
  return { companyId, ownerAgentId, workerAgentId, missionId };
}

async function recordOwnerRetryDecision(db: ReturnType<typeof createDb>, base: Pick<Base, "companyId" | "ownerAgentId" | "missionId">, ownerActionIssueId: string, sourceIssueId: string) {
  const ownerWakeupId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: ownerWakeupId, companyId: base.companyId, agentId: base.ownerAgentId, source: "test",
    status: "completed", issueId: ownerActionIssueId, missionId: base.missionId, reason: "test",
    requestKind: "workflow_resume", requestedAt: new Date(),
  });
  const [ownerRun] = await db.insert(heartbeatRuns).values({
    companyId: base.companyId, agentId: base.ownerAgentId, issueId: ownerActionIssueId,
    status: "succeeded", wakeupRequestId: ownerWakeupId, startedAt: new Date(), finishedAt: new Date(), createdAt: new Date(),
  }).returning({ id: heartbeatRuns.id });
  await recordMissionOwnerDecision({
    db,
    issue: { id: ownerActionIssueId, companyId: base.companyId, missionId: base.missionId },
    submission: { decision: "retry_source_issue", sourceIssueRef: sourceIssueId, reason: "retry the terminal source" },
    sourceIssueId,
    heartbeatRunId: ownerRun.id,
  });
}

describeEP("mission owner dead-target retry loop prevention", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const roots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("dead-target-retry-loop-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(operatorDecisions);
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(workflowTransitionEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => { for (const root of roots) rmSync(root, { recursive: true, force: true }); await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  it("grace auto-default escalates instead of retrying a terminal canonical source, once, with a human decision card", async () => {
    const base = await seedBase(db, "Grace Dead Target Co");
    const svc = missionService(db);
    const source = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "done", title: "Terminal source",
    });
    await svc.runMainExecutorSupervision({ missionId: base.missionId, staleAfterMinutes: 1, now: new Date() });
    // [DEAD-TARGET-LIVE-PROGRESS-1] owner action 은 in_progress 로 둔다 — settlement 이 todo/blocked
    //   unblock 을 종결 소스에 same-tick 종결(done) 시키므로, “열린 owner action × 종결 소스”가
    //   틱 간 지속되는 실제 형태는 in_progress(비-settleable)뿐이다. 종결된 쌍의 무조건 억제는
    //   dead-target-live-progress.test.ts 가 담당한다.
    const ownerAction = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.ownerAgentId, missionId: base.missionId,
      originKind: "mission_main_executor_unblock", originId: source.id, status: "in_progress",
      title: "Unblock for a terminal source",
    });
    await db.update(issues).set({ createdAt: new Date(Date.now() - 40 * 60 * 1000) })
      .where(eq(issues.id, ownerAction.id));

    const result = await svc.runMainExecutorSupervision({
      missionId: base.missionId, staleAfterMinutes: 1, now: new Date(),
      applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false,
    });

    expect(result.findings.join("\n")).not.toContain("owner_action_grace_default_retry");
    expect(result.findings.join("\n")).toContain("owner_action_grace_default_dead_target");
    expect(result.findings.join("\n")).not.toContain("owner_action_decision_not_applied");
    expect(result.appliedActions.filter((action) => action.type === "owner_decision_retry_source_issue")).toEqual([]);
    expect(result.recommendations).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "escalate_blocked" }),
    ]));

    const escalationEvents = await db.select({ id: workflowTransitionEvents.id })
      .from(workflowTransitionEvents)
      .where(and(
        eq(workflowTransitionEvents.companyId, base.companyId),
        eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation"),
      ));
    expect(escalationEvents).toHaveLength(1);
    const cards = await db.select({ id: operatorDecisions.id, sourceType: operatorDecisions.sourceType })
      .from(operatorDecisions)
      .where(and(
        eq(operatorDecisions.companyId, base.companyId),
        eq(operatorDecisions.sourceType, "mission_owner_human_input"),
      ));
    expect(cards).toHaveLength(1);

    // 반복 틱에도 카드/이벤트는 1회(알림 1회 불변) — 조용한 no-op 반복 없이 같은 진단만 유지된다.
    const second = await svc.runMainExecutorSupervision({
      missionId: base.missionId, staleAfterMinutes: 1, now: new Date(Date.now() + 60_000),
      applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false,
    });
    expect(second.findings.join("\n")).toContain("owner_action_grace_default_dead_target");
    expect((await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, base.companyId),
      eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation"),
    ))).length).toBe(1);
    expect((await db.select({ id: operatorDecisions.id }).from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, base.companyId),
      eq(operatorDecisions.sourceType, "mission_owner_human_input"),
    ))).length).toBe(1);
  });

  it("keeps grace auto-default retry for a live source (regression guard)", async () => {
    const base = await seedBase(db, "Grace Live Target Co");
    const svc = missionService(db);
    const source = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "blocked", title: "Live blocked source",
    });
    await svc.runMainExecutorSupervision({ missionId: base.missionId, staleAfterMinutes: 1, now: new Date() });
    const [ownerAction] = await db.select().from(issues).where(and(
      eq(issues.companyId, base.companyId), eq(issues.missionId, base.missionId),
      eq(issues.originKind, "mission_main_executor_unblock"), eq(issues.originId, source.id)));
    expect(ownerAction).toBeTruthy();
    await db.update(issues).set({ createdAt: new Date(Date.now() - 40 * 60 * 1000) })
      .where(eq(issues.id, ownerAction!.id));

    const result = await svc.runMainExecutorSupervision({
      missionId: base.missionId, staleAfterMinutes: 1, now: new Date(),
      applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false,
    });

    expect(result.findings.join("\n")).toContain("owner_action_grace_default_retry");
    expect(result.findings.join("\n")).not.toContain("owner_action_grace_default_dead_target");
    expect((await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, base.companyId),
      eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation"),
    ))).length).toBe(0);
  });

  it("breaks the recorded dead-target retry_source_issue loop after repeated not_applied", async () => {
    const base = await seedBase(db, "Breaker Dead Target Co");
    const svc = missionService(db);
    const source = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "done", title: "Terminal breaker source",
    });
    await svc.runMainExecutorSupervision({ missionId: base.missionId, staleAfterMinutes: 1, now: new Date() });
    const ownerAction = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.ownerAgentId, missionId: base.missionId,
      originKind: "mission_main_executor_unblock", originId: source.id, status: "done",
      title: "Recorded retry toward a terminal source",
    });
    await recordOwnerRetryDecision(db, base, ownerAction.id, source.id);

    const markers = () => db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, base.companyId),
      eq(workflowTransitionEvents.eventType, "mission_owner_decision_not_applied"),
    ));
    const baseTime = Date.now();
    for (const minute of [1, 2, 3]) {
      const run = await svc.runMainExecutorSupervision({
        missionId: base.missionId, staleAfterMinutes: 1, now: new Date(baseTime + minute * 60_000),
        applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false,
      });
      expect(run.findings.join("\n")).toContain("owner_action_decision_not_applied");
      expect(run.findings.join("\n")).not.toContain("owner_action_retry_dead_target_breaker");
    }
    expect((await markers()).length).toBe(3);

    const fourth = await svc.runMainExecutorSupervision({
      missionId: base.missionId, staleAfterMinutes: 1, now: new Date(baseTime + 4 * 60_000),
      applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false,
    });
    expect(fourth.findings.join("\n")).toContain("owner_action_retry_dead_target_breaker");
    expect(fourth.findings.join("\n")).not.toContain("owner_action_decision_not_applied");
    expect(fourth.recommendations).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "escalate_blocked" }),
      expect.objectContaining({ type: "request_replan" }),
    ]));
    expect((await markers()).length).toBe(3);
    const cards = await db.select({ id: operatorDecisions.id, definition: operatorDecisions.definition }).from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, base.companyId),
      eq(operatorDecisions.sourceType, "mission_owner_human_input"),
    ));
    expect(cards).toHaveLength(1);
    // 실행 가능한 workflow binding이 없는 fixture는 종결 원천 재실행 없이 오너가 수행 가능한
    //   3개 실옵션(재계획/담당 재배정/취소)만 노출하고 추천은 두지 않는다.
    const breakerOptions = (cards[0]!.definition as { options: { id: string; recommended?: boolean; recommendationReason?: string | null }[] }).options;
    expect(breakerOptions.map((option) => option.id)).toEqual(["replan-mission", "reassign-owner", "cancel-mission"]);
    expect(breakerOptions.some((option) => option.id === "missing-recovery-target")).toBe(false);
    expect(breakerOptions.every((option) => option.recommended !== true)).toBe(true);

    // 차단 후에도 owner 가 새 결정을 기록하면 새 eventId 로 즉시 다시 평가된다(수동 결정 자유 불변).
    const revived = await recordOwnerRetryDecision(db, base, ownerAction.id, source.id);
    void revived;
    const fifth = await svc.runMainExecutorSupervision({
      missionId: base.missionId, staleAfterMinutes: 1, now: new Date(baseTime + 5 * 60_000),
      applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false,
    });
    expect(fifth.findings.join("\n")).toContain("owner_action_decision_not_applied");
  });

  it("skips the human card while a replacement run is already recovering the dead source", async () => {
    const base = await seedBase(db, "Replacement Running Co");
    const source = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "done", title: "Terminal source with live replacement",
    });
    const ownerAction = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.ownerAgentId, missionId: base.missionId,
      originKind: "mission_main_executor_unblock", originId: source.id, status: "blocked",
      title: "Recovery oversight",
    });
    const workflowId = randomUUID();
    const failedRunId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: base.companyId,
      name: "Dead target workflow", stepsJson: [{ id: "collect", name: "Collect", dependencies: [] }] });
    await db.insert(workflowRuns).values([
      { id: failedRunId, workflowId, companyId: base.companyId, missionId: base.missionId,
        status: "failed", triggeredBy: "test", completedAt: new Date() },
      { id: randomUUID(), workflowId, companyId: base.companyId, missionId: base.missionId,
        status: "running", triggeredBy: "test" },
    ]);
    await db.insert(workflowStepRuns).values({ workflowRunId: failedRunId, stepId: "collect",
      status: "failed", issueId: source.id });

    // 실패 원천의 대체 최상위 실행이 이미 돌고 있으므로 시스템이 복구를 처리 중 — 새 카드를 열지 않는다.
    const result = await ensureDeadTargetHumanEscalation(db, {
      companyId: base.companyId, missionId: base.missionId, ownerAgentId: base.ownerAgentId,
      loopKey: "retry_source_issue",
      anchors: [{ id: ownerAction.id, status: "blocked", title: ownerAction.title, identifier: null }],
      ownerActionIssueId: ownerAction.id, sourceIssueId: source.id,
      reason: "dead target", evidence: "source_terminal",
    });
    expect(result).toEqual({ ensured: false, reason: "insufficient-actionable-options" });
    expect(await db.select({ id: operatorDecisions.id }).from(operatorDecisions)
      .where(eq(operatorDecisions.companyId, base.companyId))).toHaveLength(0);
    expect(await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, base.companyId),
      eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation"),
    ))).toHaveLength(0);
  });

  // [C2 2026-10-30] 이하 2케이스는 실제 스냅샷 기반 실패 tool 소스 + 정상 v1 바인딩 카드로만 새 source proof 를 통과한다.
  async function seedSnapshotToolCard(cardStatus: "todo" | "done") {
    const s = await seedToolRecoveryScenario({ db, artifactExists: false, captureExecutionDefinitionSnapshot: true });
    roots.push(s.tempRoot);
    await db.update(issues).set({ status: cardStatus }).where(eq(issues.id, s.recoveryIssueId));
    await db.insert(workflowTransitionEvents).values({ companyId: s.companyId, missionId: s.missionId,
      issueId: s.recoveryIssueId, workflowRunId: s.workflowRunId, workflowStepRunId: s.stepRunId,
      layer: "mission_owner_recovery", eventType: "owner_tool_recovery_target_v1",
      idempotencyKey: `owner-tool-card:${s.stepRunId}`,
      payload: { schemaVersion: 1, kind: "tool_step", workflowRunId: s.workflowRunId, stepRunId: s.stepRunId } });
    return s;
  }
  const superviseOwner = (missionId: string, now: Date) => missionService(db).runMainExecutorSupervision({
    missionId, staleAfterMinutes: 1, now, applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false });

  it("escalates immediately when the recorded decision lacks a tool-step target (dead decision)", async () => {
    const s = await seedSnapshotToolCard("done");
    // [2단계 2026-10-23] 죽은 결정(기록됐으나 도구 대상 없음)은 3틱 대기 없이 첫 틱에 즉시 에스컬레이션(RES-9071).
    await recordOwnerRetryDecision(db, { companyId: s.companyId, ownerAgentId: s.ownerAgentId, missionId: s.missionId },
      s.recoveryIssueId, s.oversightIssueId);
    const first = await superviseOwner(s.missionId, new Date());
    expect(first.findings.join("\n")).toContain("owner_tool_recovery_dead_target_breaker");
    expect(first.findings.join("\n")).not.toContain("tool_step_recovery_no_op");
    const cards = await db.select({ id: operatorDecisions.id }).from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, s.companyId), eq(operatorDecisions.sourceType, "mission_owner_human_input")));
    expect(cards).toHaveLength(1);
  });

  it("keeps the 3-strike breaker while the owner simply has not decided yet", async () => {
    const s = await seedSnapshotToolCard("todo");
    // 결정 기록 없음 + 도구 회복 카드만 존재 → 오너 응답 대기: 기존 3회 브레이컈 유지.
    const baseTime = Date.now();
    for (const minute of [1, 2, 3]) {
      const run = await superviseOwner(s.missionId, new Date(baseTime + minute * 60_000));
      expect(run.findings.join("\n")).toContain("tool_step_recovery_no_op");
    }
    expect((await superviseOwner(s.missionId, new Date(baseTime + 4 * 60_000))).findings.join("\n"))
      .toContain("owner_tool_recovery_dead_target_breaker");
  });

  // [Stage 2 2026-11-17] resolved/cancelled 에스컬레이션 카드는 "card-exists"로 오보하지 않고,
  //   카드 종결 이후의 새 실패 신호(terminal run / not_applied 마커)가 있을 때만 `:after:` 세대키로
  //   새 에스컬레이션 이벤트 + 새 pending 카드를 연다.
  const deadTargetInput = (base: Base, ownerActionIssueId: string, title: string | null, sourceIssueId: string) => ({
    companyId: base.companyId, missionId: base.missionId, ownerAgentId: base.ownerAgentId,
    loopKey: "retry_source_issue",
    anchors: [{ id: ownerActionIssueId, status: "blocked", title, identifier: null }],
    ownerActionIssueId, sourceIssueId,
    reason: "dead target", evidence: "source_terminal",
  });
  // owner-unblock 카드는 owner.originId → 같은 미션의 실제 소스 이슈 바인딩을 요구한다.
  const seedBlockedOwnerAction = async (base: Base) => {
    const source = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "done", title: "Terminal source",
    });
    const ownerAction = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.ownerAgentId, missionId: base.missionId,
      originKind: "mission_main_executor_unblock", originId: source.id, status: "blocked",
      title: "Dead target oversight",
    });
    return { source, ownerAction };
  };
  const resolveCard = (cardId: string, resolvedAt: Date) => db.update(operatorDecisions).set({
    status: "resolved", resolvedByUserId: "board-user", resolvedAt,
    result: { actionId: "submit", outcome: "submit", selectedOptionIds: ["replan-mission"], comment: null },
  }).where(eq(operatorDecisions.id, cardId));
  const companyCards = (companyId: string) => db.select().from(operatorDecisions)
    .where(eq(operatorDecisions.companyId, companyId));
  const escalationKeys = (companyId: string) => db
    .select({ key: workflowTransitionEvents.idempotencyKey })
    .from(workflowTransitionEvents)
    .where(and(
      eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation"),
    ));

  it("re-opens a fresh card only when a new dead-target generation postdates the resolved card", async () => {
    const base = await seedBase(db, "Resolved Card Co");
    const { source, ownerAction } = await seedBlockedOwnerAction(base);
    const input = deadTargetInput(base, ownerAction.id, ownerAction.title, source.id);

    // 1) 첫 호출이 pending moi1 카드를 만들고, 즉시 재호출은 같은 카드를 멱등 확인한다.
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: true, reason: "card-created" });
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: true, reason: "card-exists" });
    const firstCards = await companyCards(base.companyId);
    expect(firstCards).toHaveLength(1);
    expect(firstCards[0]!.status).toBe("pending");
    expect(firstCards[0]!.requestKey.startsWith("moi1:")).toBe(true);

    // 2) 카드 해결 뒤 새 실패 신호가 없으면 resolved 카드를 "card-exists"로 오보하지 않는다.
    const resolvedAt = new Date();
    await resolveCard(firstCards[0]!.id, resolvedAt);
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: false, reason: "card-already-resolved" });
    expect(await companyCards(base.companyId)).toHaveLength(1);

    // 3) 해결 시각 이후에 끝난 새 종결 실패 run 이 새 세대 에스컬레이션 + 두 번째 pending 카드를 연다.
    const workflowId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: base.companyId,
      name: "Retry target workflow", stepsJson: [] });
    await db.insert(workflowRuns).values({ id: randomUUID(), workflowId, companyId: base.companyId,
      missionId: base.missionId, status: "failed", triggeredBy: "test",
      completedAt: new Date(resolvedAt.getTime() + 60_000) });
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: true, reason: "card-created" });
    const secondCards = await companyCards(base.companyId);
    expect(secondCards).toHaveLength(2);
    expect(secondCards.filter((card) => card.status === "resolved")).toHaveLength(1);
    expect(secondCards.filter((card) => card.status === "pending")).toHaveLength(1);
    expect(new Set(secondCards.map((card) => card.requestKey)).size).toBe(2);
    expect(await escalationKeys(base.companyId)).toHaveLength(2);
    expect((await escalationKeys(base.companyId)).some((event) => event.key?.includes(":after:"))).toBe(true);

    // 같은 세대를 다시 호출하면 최신 이벤트의 pending 카드를 멱등 확인한다.
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: true, reason: "card-exists" });
    expect(await companyCards(base.companyId)).toHaveLength(2);
  });

  it("re-opens a fresh card when a newer not_applied marker postdates the resolved card", async () => {
    const base = await seedBase(db, "Resolved Card NotApplied Co");
    const { source, ownerAction } = await seedBlockedOwnerAction(base);
    const input = deadTargetInput(base, ownerAction.id, ownerAction.title, source.id);

    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: true, reason: "card-created" });
    const [card] = await companyCards(base.companyId);
    const resolvedAt = new Date();
    await resolveCard(card!.id, resolvedAt);
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: false, reason: "card-already-resolved" });

    // 해결 이후 기록된 not_applied 마커가 새 세대 에스컬레이션 + 새 pending 카드를 연다.
    await db.insert(workflowTransitionEvents).values({
      companyId: base.companyId, missionId: base.missionId, issueId: ownerAction.id,
      layer: "mission_owner_recovery", eventType: "mission_owner_decision_not_applied",
      toStatus: "not_applied", decision: "retry_source_issue", reasonCode: "source_terminal",
      idempotencyKey: `not-applied-marker:${randomUUID()}`,
      createdAt: new Date(resolvedAt.getTime() + 60_000),
    });
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: true, reason: "card-created" });
    const cards = await companyCards(base.companyId);
    expect(cards).toHaveLength(2);
    expect(cards.filter((row) => row.status === "pending")).toHaveLength(1);
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: true, reason: "card-exists" });
  });

  // [closed owner-action 2026-11-17] tool-recovery 바인딩(owner_tool_recovery_target_v1)이 R1 을
  //   가리키는 종결 owner-action 은 같은 해결 세대다 — 카드 종결 뒤의 교체 실패 run(R2)이 있어도
  //   resolved 카드를 다시 열지 않는다. R2 는 이 바인딩의 세대 증거가 아니다.
  it("does not re-open a resolved card for a newer failed run once the bound owner action is closed", async () => {
    const base = await seedBase(db, "Closed Tool Target Co");
    const oversight = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.ownerAgentId, missionId: base.missionId,
      originKind: "mission_main_executor_oversight", status: "todo", title: "[OVERSIGHT] tool",
    });
    const ownerAction = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.ownerAgentId, missionId: base.missionId,
      originKind: "mission_main_executor_unblock", originId: oversight.id, status: "done",
      title: "[Owner Action] Tool step failed: collect",
    });
    const workflowId = randomUUID(), r1 = randomUUID(), r2 = randomUUID(), stepRunId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: base.companyId,
      name: "Tool workflow", stepsJson: [] });
    await db.insert(workflowRuns).values({ id: r1, workflowId, companyId: base.companyId,
      missionId: base.missionId, status: "failed", triggeredBy: "test",
      completedAt: new Date(Date.now() - 120_000) });
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: r1, stepId: "collect",
      status: "failed" });
    await db.insert(workflowTransitionEvents).values({ companyId: base.companyId,
      missionId: base.missionId, issueId: ownerAction.id, workflowRunId: r1,
      workflowStepRunId: stepRunId, layer: "mission_owner_recovery",
      eventType: "owner_tool_recovery_target_v1", idempotencyKey: `owner-tool-card:${stepRunId}`,
      payload: { schemaVersion: 1, kind: "tool_step", workflowRunId: r1, stepRunId } });
    const input = { ...deadTargetInput(base, ownerAction.id, ownerAction.title, oversight.id),
      anchors: [
        { id: ownerAction.id, status: "done", title: ownerAction.title, identifier: null },
        { id: oversight.id, status: "todo", title: oversight.title, identifier: null },
      ] };
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: true, reason: "card-created" });
    const [card] = await companyCards(base.companyId);
    expect(card!.requestKey.startsWith("moi1:")).toBe(true);
    const resolvedAt = new Date();
    await resolveCard(card!.id, resolvedAt);
    // 종결된 owner-action 뒤의 새 실패 교체 run 은 새 세대를 만들지 않는다.
    await db.insert(workflowRuns).values({ id: r2, workflowId, companyId: base.companyId,
      missionId: base.missionId, status: "failed", triggeredBy: "test",
      completedAt: new Date(resolvedAt.getTime() + 60_000) });
    await expect(ensureDeadTargetHumanEscalation(db, input))
      .resolves.toEqual({ ensured: false, reason: "card-already-resolved" });
    expect(await companyCards(base.companyId)).toHaveLength(1);
    const keys = await escalationKeys(base.companyId);
    expect(keys).toHaveLength(1);
    expect(keys.some((event) => event.key?.includes(":after:"))).toBe(false);
  });
});
