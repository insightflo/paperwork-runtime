// server/src/__tests__/dead-target-live-progress.test.ts
//
// [목적] DEAD-TARGET-LIVE-PROGRESS-1 회귀 테스트. 2026-12-22 라이브 사고(tech-scout/tech-ai-news):
//   종결(done) 소스와 그 종결 owner action(mission_main_executor_unblock) 쌍에 대해 감시가 매 틱
//   mission_owner_decision_not_applied(retry_source_issue, source_not_retryable, sourceStatus=done)
//   마커를 쌓고, 취소된 카드를 새 세대로 다시 열며 사람 결정 카드를 반복 발행했다(22:35/22:55).
//   검증: (1) 종결 쌍은 마커/이벤트/카드 0 유지(취소 카드 재발행 포함), (2) 소스 자체의 live run 은
//   카드를 연기(영구 억제 아님)하고 run 실패 종결 후 1회 발행, (3) 열린 owner action×종결/숨김/취소/
//   누락 소스와 무관한 미션 실행이 살아 있는 비재시도 소스는 여전히 에스컬레이션(미션 전체 liveness
//   금지 — 무관한 실행은 억제 근거가 될 수 없다).
// [외부 연결] 대상: services/missions/supervision-main.ts(grace 게이트),
//   mission-owner-dead-target-loop.ts(source-run-active 연기), dead-target-source-state.ts(판정).
// [수정시 주의] 시나리오마다 독립 company/mission(randomUUID) — 상호 오염 없음. 구조 행만 근거.
//   누락 소스는 에스컬레이션 이벤트까지만 보증한다 — 카드 결속(legacy lock)이 같은 미션 소스를
//   요구하므로 카드 생성은 기존 fail-closed 거부가 정상 동작이다.
import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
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
import { cleanMissionServiceFixture } from "./helpers/mission-service-cleanup-fixture.js";
import { missionService } from "../services/missions.js";
import { issueService } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip dead-target live progress: ${support.reason ?? "unsupported"}`);

type Base = { companyId: string; ownerAgentId: string; workerAgentId: string; missionId: string };
type Db = ReturnType<typeof createDb>;

async function seedBase(db: Db, name: string): Promise<Base> {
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

// 라이브 형태 소스: workflow_execution + 완결 step row(소스 스텝은 completed, run 은 사후 실패 —
//   미션 최근 run 이 '종결 성공'이 아니게 해 카드 반려(mission_terminal_operator_decision_rejected)를 피한다).
//   시작 상태는 in_progress(비재시도 원천) — 에스컬레이션 카드를 만든 뒤 종결로 전환해 닫힌 쌍을 만든다.
async function seedNonRetryableSourceWithStep(db: Db, base: Base, title: string) {
  const source = await issueService(db).create(base.companyId, {
    assigneeAgentId: base.workerAgentId, missionId: base.missionId,
    originKind: "workflow_execution", status: "in_progress", title,
  });
  const workflowId = randomUUID();
  const runId = randomUUID();
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId: base.companyId, name: `${title} workflow`,
    stepsJson: [{ id: "collect", name: "Collect", type: "agent", agentId: base.workerAgentId, dependencies: [] }] });
  await db.insert(workflowRuns).values({ id: runId, workflowId, companyId: base.companyId,
    missionId: base.missionId, status: "failed", triggeredBy: "test", completedAt: new Date() });
  await db.insert(workflowStepRuns).values({ workflowRunId: runId, stepId: "collect",
    status: "completed", issueId: source.id });
  return source;
}

async function seedAgedOwnerAction(db: Db, base: Base, sourceIssueId: string, title: string) {
  const ownerAction = await issueService(db).create(base.companyId, {
    assigneeAgentId: base.ownerAgentId, missionId: base.missionId,
    originKind: "mission_main_executor_unblock", originId: sourceIssueId, status: "todo", title,
  });
  await db.update(issues).set({ createdAt: new Date(Date.now() - 40 * 60 * 1000) })
    .where(eq(issues.id, ownerAction.id));
  return ownerAction;
}

describeEP("dead-target live progress (closed pair recovery satisfaction)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("dead-target-live-progress-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    // [RED 정리 안전] 사고 재현 틱이 post-cancel owner wake 를 실제로 enqueue 하며
    //   agent_runtime_state/company_* 행을 남긴다 — 기존 공용 정리 픽스처(FK 역순+재시도)로
    //   비우고, 카드/이벤트는 이 픽스처가 다루지 않으므로 먼저 지운다(수정 후에는 이 wake 자체가
    //   발생하지 않는다).
    await db.delete(operatorDecisions);
    await db.delete(workflowTransitionEvents);
    await cleanMissionServiceFixture(db);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  const supervise = (base: Base, now: Date) => missionService(db).runMainExecutorSupervision({
    missionId: base.missionId, staleAfterMinutes: 1, now, applyOwnerDecisionActions: true, dispatchOwnerDecisionWakeups: false });
  const drySupervise = (base: Base) => missionService(db).runMainExecutorSupervision({
    missionId: base.missionId, staleAfterMinutes: 1, now: new Date() });
  const notAppliedMarkers = (companyId: string) => db.select({ id: workflowTransitionEvents.id })
    .from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.eventType, "mission_owner_decision_not_applied")));
  const escalationEvents = (companyId: string) => db.select({ id: workflowTransitionEvents.id })
    .from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation")));
  const humanCards = (companyId: string) => db.select({ id: operatorDecisions.id, status: operatorDecisions.status })
    .from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, companyId),
      eq(operatorDecisions.sourceType, "mission_owner_human_input")));

  it("emits nothing for a closed owner action over a done source across ticks, even after a cancelled card and with a queued downstream run", async () => {
    const base = await seedBase(db, "Closed Pair Co");
    const source = await seedNonRetryableSourceWithStep(db, base, "Terminal source");
    // owner action 을 dry-run 전에 둔다 — 열린 unblock 회복이 존재하면 post-loop terminal report 가
    //   발행되지 않아(open-owner-action-recovery) 이 테스트의 카드는 dead-target 에스컬레이션뿐이다.
    const ownerAction = await seedAgedOwnerAction(db, base, source.id, "Closed unblock pair");
    await drySupervise(base);

    // 소스가 아직 열려 있으면(비재시도 원천) 기존대로 1회 마커+이벤트+카드를 발행한다.
    const open = await supervise(base, new Date());
    expect(open.findings.join("\n")).toContain("owner_action_grace_default_dead_target");
    expect(await notAppliedMarkers(base.companyId)).toHaveLength(1);
    expect(await escalationEvents(base.companyId)).toHaveLength(1);

    // 소스 성공 종결 + 카드 취소(라이브 22:35→취소) + owner action 종결 — 회복 쌍이 닫혔다.
    //   (settlement 도 같은 틱에 owner action 을 닫지만, 종결 상태를 명시해 판정 대상을 고정한다.)
    const [card] = await humanCards(base.companyId);
    await db.update(operatorDecisions).set({ status: "cancelled", cancelledAt: new Date() })
      .where(eq(operatorDecisions.id, card!.id));
    await db.update(issues).set({ status: "done", completedAt: new Date() })
      .where(eq(issues.id, source.id));
    await db.update(issues).set({ status: "done", completedAt: new Date() })
      .where(eq(issues.id, ownerAction.id));
    // 무관한 하류 실행(tech-ai-news RES-14869 queued)이 살아 있어도 쌍 판정이 우선한다.
    const downstream = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "in_progress", title: "Downstream step",
    });
    await db.insert(heartbeatRuns).values({ companyId: base.companyId, agentId: base.workerAgentId,
      issueId: downstream.id, status: "queued" });

    // 반복 틱(사고: 22:20~22:55 마커 누적+카드 재발행) — 마커/이벤트/카드가 전혀 증가하지 않는다.
    const baseTime = Date.now();
    for (const minute of [1, 2, 3, 4]) {
      const tick = await supervise(base, new Date(baseTime + minute * 60_000));
      expect(tick.findings.join("\n")).not.toContain("owner_action_grace_default");
    }
    expect(await notAppliedMarkers(base.companyId)).toHaveLength(1);
    expect(await escalationEvents(base.companyId)).toHaveLength(1);
    const cardsAfter = await humanCards(base.companyId);
    expect(cardsAfter).toHaveLength(1);
    expect(cardsAfter[0]!.status).toBe("cancelled");
  });

  it("defers the retry_source_issue card while the source has a live run, then escalates once that run ends unsuccessfully", async () => {
    const base = await seedBase(db, "Live Source Run Co");
    const source = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "in_progress", title: "Non-retryable source with live retry",
    });
    // 과거 실패 run(비재시도 원천) + 살아있는 재시도 run — 이번 틱에는 카드를 내지 않고 연기한다.
    await db.insert(heartbeatRuns).values([
      { companyId: base.companyId, agentId: base.workerAgentId, issueId: source.id, status: "failed",
        startedAt: new Date(Date.now() - 30 * 60_000), finishedAt: new Date(Date.now() - 25 * 60_000),
        createdAt: new Date(Date.now() - 30 * 60_000) },
      { companyId: base.companyId, agentId: base.workerAgentId, issueId: source.id, status: "running",
        startedAt: new Date(), createdAt: new Date() },
    ]);
    await drySupervise(base);
    await seedAgedOwnerAction(db, base, source.id, "Live source run oversight");

    const deferredTick = await supervise(base, new Date());
    expect(deferredTick.findings.join("\n")).toContain("source-run-active");
    expect(await escalationEvents(base.companyId)).toHaveLength(0);
    expect(await humanCards(base.companyId)).toHaveLength(0);

    // 살아있던 run 이 실패로 끝나면(성공 아님) 다음 틱에 정확히 1회 카드를 발행한다.
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() })
      .where(and(eq(heartbeatRuns.companyId, base.companyId), eq(heartbeatRuns.issueId, source.id),
        eq(heartbeatRuns.status, "running")));
    const escalated = await supervise(base, new Date(Date.now() + 5_000));
    expect(escalated.findings.join("\n")).toContain("owner_action_grace_default_dead_target");
    expect(await escalationEvents(base.companyId)).toHaveLength(1);
    expect((await humanCards(base.companyId)).filter((row) => row.status === "pending")).toHaveLength(1);
  });

  it.each([
    { name: "Hidden Source Co", kind: "hidden" },
    { name: "Cancelled Source Co", kind: "cancelled" },
    { name: "Missing Source Co", kind: "missing" },
  ])("still escalates an open owner action when the source is $kind", async ({ name, kind }) => {
    const base = await seedBase(db, name);
    let sourceIssueId = randomUUID();
    if (kind !== "missing") {
      const source = await issueService(db).create(base.companyId, {
        assigneeAgentId: base.workerAgentId, missionId: base.missionId,
        originKind: "workflow_execution", status: kind === "hidden" ? "done" : "cancelled",
        title: `Source ${kind}`,
      });
      if (kind === "hidden") {
        await db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, source.id));
      }
      sourceIssueId = source.id;
    }
    await drySupervise(base);
    await seedAgedOwnerAction(db, base, sourceIssueId, `Open action over ${kind} source`);
    const result = await supervise(base, new Date());
    expect(result.findings.join("\n")).toContain("owner_action_grace_default_dead_target");
    expect(await escalationEvents(base.companyId)).toHaveLength(1);
    if (kind === "missing") {
      // 누락 소스는 카드 결속(같은 미션 소스 요구)이 fail-closed — 이벤트/파인딩만 보증한다.
      expect(await humanCards(base.companyId)).toHaveLength(0);
    } else {
      expect((await humanCards(base.companyId)).filter((row) => row.status === "pending")).toHaveLength(1);
    }
  });

  it("still escalates a non-retryable source with no live run while an unrelated mission run is active", async () => {
    const base = await seedBase(db, "Unrelated Activity Co");
    const source = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "in_progress", title: "Failed non-retryable source",
    });
    await db.insert(heartbeatRuns).values({ companyId: base.companyId, agentId: base.workerAgentId,
      issueId: source.id, status: "failed", startedAt: new Date(), finishedAt: new Date() });
    // 무관한 다른 이슈의 실행이 살아 있어도(미션 전체 liveness 금지) 이 소스는 여전히 카드를 낸다.
    const unrelated = await issueService(db).create(base.companyId, {
      assigneeAgentId: base.workerAgentId, missionId: base.missionId,
      originKind: "workflow_execution", status: "in_progress", title: "Unrelated active work",
    });
    await db.insert(heartbeatRuns).values({ companyId: base.companyId, agentId: base.workerAgentId,
      issueId: unrelated.id, status: "running", startedAt: new Date() });
    await drySupervise(base);
    await seedAgedOwnerAction(db, base, source.id, "Unrelated activity oversight");

    const result = await supervise(base, new Date());
    expect(result.findings.join("\n")).toContain("owner_action_grace_default_dead_target");
    expect(await escalationEvents(base.companyId)).toHaveLength(1);
    expect((await humanCards(base.companyId)).filter((row) => row.status === "pending")).toHaveLength(1);
  });
});
