// server/src/__tests__/qa-cap-direct-owner-decision.test.ts
//
// [QA-CAP-DIRECT] qa_rework_cap_oversight_created 깨움은 owner 를 cap issue 자체에 올린다
//   (production: app.ts onOwnerActionCreated → heartbeat.wakeup). 감독(supervision) 이슈가
//   아니라 cap issue 에 묶인 run 이 submitMissionOwnerDecision 으로 결정을 기록하는
//   직접 경로를 검증한다. 어댑터 execute 는 영구 pending 프라미스로 고정 — 깨움 입장
//   (run 생성 + checkout)과 결정 권한만이 검증 대상이고, 실행 사이드 이펙트는 배제한다.
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues, missions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { loadQaCapStepRows, seedQaCapBase, seedQaCapWorkflow, seedStepHeartbeat,
  seedWorkflowVerdict } from "./helpers/qa-cap-oversight-fixture.js";
import { testWake } from "./helpers/cap-override-fixtures.js";
import { detectQaReworkCapExhaustion, ensureQaReworkCapOversightIssue } from "../services/missions/qa-rework-cap-oversight.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import { loadLatestMissionOwnerDecision, validateOwnerDecisionEvent } from "../services/missions/mission-owner-recovery-ledger.js";
import { dispatchSourceIssueNativeResume } from "../services/workflow/source-issue-native-resume.js";
import { heartbeatService } from "../services/heartbeat.js";

// [test isolation] 실제 heartbeat.wakeup 은 claim 후 어댑터까지 실행을 이어간다 —
//   execute 를 영구 pending 으로 묶어 run 을 running 으로 유지한다(mention-wake 패턴).
const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../adapters/index.js", async original => ({
  ...await original<typeof import("../adapters/index.js")>(),
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute }),
}));

describe("QA cap direct owner decision (owner run woken on the cap issue)", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("qa-cap-direct-");
    db = createDb(temp.connectionString);
    heartbeat = heartbeatService(db);
    execute.mockImplementation(() => new Promise(() => {}));
  }, 60_000);
  afterAll(async () => {
    // [drain] 영구 pending 실행기는 끝나지 않는다 — 행을 실패 종결로 표시하고 흡수 창을 둔다.
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), error: "test-teardown-drain" })
      .where(eq(heartbeatRuns.status, "running"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await db?.$client.end({ timeout: 5 });
    await temp?.cleanup();
  });

  async function baseFixture() {
    const base = await seedQaCapBase(db);
    await db.update(companies).set({ issuePrefix: `D${base.companyId.replaceAll("-", "")}` })
      .where(eq(companies.id, base.companyId));
    return base;
  }

  // [production wake] app.ts 의 onOwnerActionCreated 인자를 그대로: cap wake 가 owner 를
  //   cap issue 자체에 깨우고 입장이 checkout 을 만든다. description(cap-key marker 포함)은
  //   덮어쓰지 않는다 — reset 검증에서 marker 가 cap-override 권위 증명이 된다.
  async function directFixture(runStatus = "running") {
    const base = await baseFixture();
    const workflow = await seedQaCapWorkflow(db, base, { iteration: 2, runStatus });
    if (runStatus === "failed") {
      // [실제 실행 상태] cap-override apply 의 shape 검증은 실패 run 이 startedAt/completedAt 를
      //   가지는 실제 종결 상태를 가정한다(운영 run 은 시작 시각이 항상 있다).
      await db.update(workflowRuns).set({ startedAt: new Date(Date.now() - 120_000), completedAt: new Date(Date.now() - 90_000) })
        .where(eq(workflowRuns.id, workflow.runId));
      // [실제 갱신 이력] 완결된 producer 이슈는 상태 갱신 시점의 ms 정밀도 updatedAt 를 갖는다
      //   (운영 update 는 updatedAt: new Date() 를 쓴다). insert defaultNow() 의 마이크로초 정밀도
      //   그대로면 cap-override 의 reopen CAS(updatedAt 동등 비교)가 실패한다.
      await db.update(issues).set({ updatedAt: new Date(Date.now() - 45_000) })
        .where(eq(issues.id, workflow.producerIssueId));
    }
    const qa = workflow.qas[0]!;
    const hb = await seedStepHeartbeat(db, base, {
      workflowRunId: workflow.runId, workflowStepRunId: qa.stepRunId, issueId: qa.issueId,
    });
    await seedWorkflowVerdict(db, base, {
      workflowRunId: workflow.runId, workflowStepRunId: qa.stepRunId, issueId: qa.issueId, heartbeatRunId: hb,
    });
    // [실제 소비 상태] QA 스텝의 wake 는 이미 실행되어 소진된 상태여야 한다 — cap-override 의
    //   lockCapRecovery(replacementExecutionInFlight) 는 살아있는(queued) wake 를 실행 중으로 본다.
    await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: new Date() })
      .where(eq(agentWakeupRequests.workflowStepRunId, qa.stepRunId));
    const [mission] = await db.select().from(missions).where(eq(missions.id, base.missionId));
    const [oversight] = await db.insert(issues).values({ companyId: base.companyId, missionId: base.missionId,
      title: "Supervision", originKind: "mission_main_executor_oversight", assigneeAgentId: base.agentId,
      status: "in_progress" }).returning();
    const [exhaustion] = await detectQaReworkCapExhaustion({
      db, companyId: base.companyId, stepRows: await loadQaCapStepRows(db, base),
    });
    expect(exhaustion).toBeDefined();
    const result = await ensureQaReworkCapOversightIssue({ db, mission, oversightIssue: oversight, exhaustion,
      workflowName: "QA Cap",
      onOwnerActionCreated: async ({ mission: ownerMission, issue, sourceIssue }) => heartbeat.wakeup(ownerMission.ownerAgentId, {
        source: "assignment", triggerDetail: "system", reason: "qa_rework_cap_oversight_created",
        payload: { issueId: issue.id, missionId: ownerMission.id, mutation: "mission_main_executor_unblock", sourceIssueId: sourceIssue.id },
        requestedByActorType: "system", requestedByActorId: "mission-owner-supervision-monitor",
        contextSnapshot: { issueId: issue.id, missionId: ownerMission.id, source: "mission_supervision_monitor", sourceIssueId: sourceIssue.id },
      }),
      createIssue: createOwnerActions({ db, deps: {} }).createMissionOwnerActionIssue });
    const cap = result!.issue;
    // 깨움이 checkout 을 실제로 만들었는지 증명한다(직접 경로의 전제 조건).
    const [run] = await db.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, base.companyId), eq(heartbeatRuns.issueId, cap.id)))
      .orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    const [capRow] = await db.select().from(issues).where(eq(issues.id, cap.id));
    expect(run).toMatchObject({ agentId: base.agentId, status: "running" });
    expect(capRow).toMatchObject({ status: "in_progress", checkoutRunId: run.id, assigneeAgentId: base.agentId });
    // [race guard — fk_ffb6d8bd19b3] heartbeat.wakeup 은 claim 후 executeRun 을 detached 로
    //   띄운다(heartbeat-queue-claim.ts). fixture 반환 시점에 그 setup 이 아직 진행 중이면,
    //   반환 직후의 run/issue 변형(other_agent 등)이 setup 의 ensureMissionRuntimeForHeartbeat
    //   readProducer(run.id+companyId+agentId) 를 비워 stale 로 만들고, setup 실패 정산이
    //   queue_run_completed(adapter_failed) 전이 이벤트를 이벤트 스냅샷과 동정 사이에 쓴다.
    //   고정 sleep 없이 이 run 이 핀으로 고정한 adapter mock(execute) 에 도달했음을 폴링한다 —
    //   setup 전 단계가 끝나 실행이 영구 pending 프라미스로 묶였다는 증거이고, 그 뒤의 어떤
    //   변형도 setup 을 깨뜨릴 수 없다. run id 로 스코프해 이전 fixture 의 호출과 구분한다.
    await vi.waitFor(() => {
      expect(execute.mock.calls.some((call) => call[0]?.runId === run.id)).toBe(true);
    }, { timeout: 9_000, interval: 10 });
    return { ...base, workflow, mission, oversight, cap: capRow, run };
  }

  const submit = (s: Awaited<ReturnType<typeof directFixture>>, agentId = s.agentId, actorId = agentId) =>
    submitMissionOwnerDecision({ db, issueId: s.cap.id,
      actor: { actorType: "agent", actorId, agentId, runId: s.run.id },
      data: { decision: "retry_source_issue", reworkTargetRef: s.workflow.producerIssueId,
        recoveryTarget: { kind: "issue", issueId: s.workflow.producerIssueId } } });

  it("records the direct cap-wake decision idempotently, reads it back, and resets the producer", async () => {
    // runStatus failed: cap-override apply 는 failed run + completed producer(at cap) 에서만 분기한다.
    const s = await directFixture("failed");
    const recorded = await submit(s);
    expect((await submit(s)).eventId).toBe(recorded.eventId);
    expect((await loadLatestMissionOwnerDecision({ db, companyId: s.companyId,
      ownerActionIssueId: s.cap.id }))?.eventId).toBe(recorded.eventId);
    expect((await validateOwnerDecisionEvent({ db, companyId: s.companyId, ownerActionIssueId: s.cap.id,
      missionOwnerAgentId: s.agentId, producerIssueId: s.workflow.producerIssueId, producerIdentifier: null,
      producerCompletedAt: s.workflow.producerCompletedAt, decisionEventId: recorded.eventId }))?.eventId).toBe(recorded.eventId);
    // [reset] granted rework 가 기존 cap-override 경로(applyOwnerCapOverrideRetry)로 producer 를
    //   되살린다 — wake 는 test 주입(no-spawn), iteration+1 + pending 을 증명한다.
    const outcome = await dispatchSourceIssueNativeResume(db, { companyId: s.companyId,
      issueId: s.workflow.producerIssueId, allowBlockedIssue: true,
      ownerAction: { ownerActionIssueId: s.cap.id, missionId: s.missionId, decisionCommentId: recorded.eventId },
      wakeFn: testWake(db) });
    expect(outcome.kind).toBe("cap_override_applied");
    const [producer] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, s.workflow.producerStepRunId));
    expect(producer.status).toBe("pending");
    expect(producer.iterationIndex).toBe(3);
  });

  // 각 거부 변형은 통과하는 직접 fixture 에서 정확히 하나만 바꾼다. no_checkout 은
  //   executionRunId 를 run.id 로 유지한다 — assertCheckoutOwner 의 malformed-lock repair 가
  //   체크아웃을 복구해 우회하지 않음을 증명(엄격 조건이 repair 보다 먼저 평가된다).
  it.each(["no_checkout", "other_checkout", "closed_cap", "hidden_cap", "finished_run", "other_agent",
    "other_company", "completed_mission", "terminated_agent", "spoofed_actor"])("rejects direct %s without checkout or ledger writes", async (variant) => {
    const s = await directFixture();
    if (variant === "no_checkout") {
      await db.update(issues).set({ checkoutRunId: null }).where(eq(issues.id, s.cap.id));
    } else if (variant === "other_checkout") {
      // 종결된(terminal) run 이 잠금을 잡게 한다 — 살아있는 run 이라면 adoption 경로가 다르다.
      const otherRunId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: otherRunId, companyId: s.companyId, agentId: s.agentId, issueId: s.cap.id, status: "succeeded" });
      await db.update(issues).set({ checkoutRunId: otherRunId }).where(eq(issues.id, s.cap.id));
    } else if (variant === "closed_cap" || variant === "hidden_cap") {
      await db.update(issues).set(variant === "closed_cap" ? { status: "done" } : { hiddenAt: new Date() }).where(eq(issues.id, s.cap.id));
    } else if (variant === "finished_run") {
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, s.run.id));
    } else if (variant === "other_agent") {
      const [other] = await db.insert(agents).values({ companyId: s.companyId, name: "not owner", role: "operator" }).returning();
      await db.update(heartbeatRuns).set({ agentId: other.id }).where(eq(heartbeatRuns.id, s.run.id));
    } else if (variant === "other_company") {
      // 회사 위반은 run 을 바꾼다(claim 이 아니다) — run 의 company 가 identity 를 깨뜨린다.
      const other = await baseFixture();
      await db.update(heartbeatRuns).set({ companyId: other.companyId }).where(eq(heartbeatRuns.id, s.run.id));
    } else if (variant === "completed_mission") {
      await db.update(missions).set({ status: "completed" }).where(eq(missions.id, s.missionId));
    } else if (variant === "terminated_agent") {
      await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, s.agentId));
    }
    const before = await db.select().from(issues).where(eq(issues.id, s.cap.id));
    const events = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.companyId, s.companyId));
    await expect(submit(s, s.agentId, variant === "spoofed_actor" ? randomUUID() : s.agentId))
      .rejects.toMatchObject({ status: 409 });
    expect(await db.select().from(issues).where(eq(issues.id, s.cap.id))).toEqual(before);
    expect(await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.companyId, s.companyId))).toEqual(events);
  });
});
