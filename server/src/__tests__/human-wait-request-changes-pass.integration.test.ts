// [S3-5 request changes] Stage A3 — 사람 반려 재작업 pass 통합 검증(실제 DB).
// 스펙 대응:
//  1) 수정 요청 → 생산자가 사람 텍스트와 함께 1회 재실행(같은 sync wake), 런 running 유지,
//     지역 전 스텝(에이전트 QA 포함) 재실행 → 이후에야 새 pending 카드 발급.
//  2) 두 번째 카드 승인이 스텝을 완료; 첫 카드는 재해결·두 번째 결과 승인 불가.
//  3) 한도 도달 시 한도를 명명하는 이유로 런 실패.
//  4) 늦은 sync·이미 running 인 생산자·트랜잭션 도중 취소된 run — 정확히 1회 또는 0회 재작업.
//  5) stuck reconciler 가 라운드 사이 run 을 실패 처리하지 않는다(wake 생존).
//  7) enableHeartbeatFinalizationV1 on/off, 조건 엣지 유무, 병렬 QA 지역 재실행.
//  9) 사람 라운드 후 소진된 QA 한도에 operator 부여 1 → 정확히 1회 재작업(기계 QA 경로).
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, companies, createDb, instanceSettings, issueComments,
  issueWorkProducts, issues, operatorDecisions, workflowDefinitions, workflowRuns,
  workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { buildHumanWaitDecisionInput, ensureHumanWaitDecisionCard } from "../services/workflow/human-wait-card.js";
import { HUMAN_WAIT_SOURCE_TYPE } from "../services/workflow/human-wait-card.js";
import { HUMAN_WAIT_APPROVE_OPTION_ID, HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID } from "../services/workflow/control-flow/human-wait-gate.js";
import {
  HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY,
  applyHumanWaitRequestChanges,
} from "../services/workflow/control-flow/human-wait-rework.js";
import { readCapBoostAmount } from "../services/workflow/control-flow/types.js";
import { hasActiveWorkflowReworkIteration } from "../services/workflow/rework-liveness.js";
import { reconcileStuckWorkflowRuns } from "../services/workflow/reconciler.js";

// mechanical-qa-rework-loop 와 같은 wakeup-mock preamble: issue 생성/wake 경로가 assignment
// wakeup 을 큐잉한다 — heartbeat.wakeup 을 스파이로 묶어 실행 사이드 이펙트를 배제한다.
const { heartbeatWakeup } = vi.hoisted(() => ({ heartbeatWakeup: vi.fn() }));
vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return { ...actual, heartbeatService: () => ({ wakeup: heartbeatWakeup }) };
});
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>();
  return {
    ...actual,
    queueIssueAssignmentWakeup: (input: Parameters<typeof actual.queueIssueAssignmentWakeup>[0]) =>
      actual.queueIssueAssignmentWakeup({ ...input, heartbeat: { wakeup: heartbeatWakeup } }),
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type StepRunRow = typeof workflowStepRuns.$inferSelect;
type DecisionRow = typeof operatorDecisions.$inferSelect;

interface ScenarioSeed {
  runId: string;
  companyId: string;
  agentId: string;
  producerIssueId: string;
  qaIssueId: string | null;
  card: DecisionRow;
}

describeDb("human_wait request-changes rework pass (A3)", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("hw-reqchg-a3-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  afterEach(async () => {
    heartbeatWakeup.mockClear();
    await db.delete(activityLog);
    await db.delete(operatorDecisions);
    await db.delete(issueComments);
    await db.delete(agentWakeupRequests);
    await db.delete(issueWorkProducts);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  async function setV1(enabled: boolean): Promise<void> {
    await db.insert(instanceSettings).values({
      singletonKey: "default", general: {},
      experimental: { enableHeartbeatFinalizationV1: enabled },
    } as never);
  }

  async function seedScenario(options: {
    maxRounds?: number;
    /** 병렬 QA: qa 가 wait 가 아닌 produce 를 직접 의존한다(둘 다 produce 자손). */
    parallelQa?: boolean;
    /** produce 에 agent QA back-edge 를 선언한다(조건 엣지 존재 변형). */
    conditionalBackEdge?: boolean;
    /** run startedAt 를 과거로 돌린다(stuck 후보). */
    oldRun?: boolean;
    v1?: boolean;
  } = {}): Promise<ScenarioSeed> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const maxRounds = options.maxRounds ?? 2;
    await db.insert(companies).values({
      id: companyId, name: `ReqChgCo-${companyId.slice(0, 8)}`,
      issuePrefix: `RQ${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "worker", role: "writer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    if (options.v1) await setV1(options.v1);

    const qaDependencies = options.parallelQa ? ["produce"] : ["produce"];
    const waitDependencies = options.parallelQa ? ["produce"] : ["qa"];
    const steps: Array<Record<string, unknown>> = [
      {
        id: "produce", name: "Produce draft", type: "agent", agentId, dependencies: [],
        ...(options.conditionalBackEdge
          ? { conditionalDependencies: [{ stepId: "qa", when: "qa_request_changes", isBackEdge: true, maxIterations: 2 }] }
          : {}),
      },
      {
        id: "qa", name: "Review draft", type: "agent", agentId, qaType: "semantic",
        dependencies: qaDependencies,
      },
      {
        id: "wait", name: "Approve draft", type: "human_wait", agentId: "",
        dependencies: waitDependencies,
        decisionTemplate: { allowRequestChanges: { producerStepId: "produce", maxRounds } },
      },
    ];
    const wfId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: wfId, companyId, name: "reqchg-wf", stepsJson: steps });
    await db.insert(workflowRuns).values({
      id: runId, companyId, workflowId: wfId, status: "running", triggeredBy: "test",
      startedAt: options.oldRun ? new Date(Date.now() - 90 * 60_000) : new Date(),
    });

    const producerIssueId = randomUUID();
    await db.insert(issues).values({
      id: producerIssueId, companyId, title: "produce-draft", description: "Write the draft.",
      status: "done", assigneeAgentId: agentId, completedAt: new Date(Date.now() - 10 * 60_000),
    });
    const qaIssueId = options.parallelQa ? randomUUID() : randomUUID();
    await db.insert(issues).values({
      id: qaIssueId, companyId, title: "review-draft", description: "Review the draft.",
      status: "done", assigneeAgentId: agentId, completedAt: new Date(Date.now() - 9 * 60_000),
    });

    await db.insert(workflowStepRuns).values([
      {
        workflowRunId: runId, companyId, stepId: "produce", issueId: producerIssueId,
        status: "completed", iterationIndex: 0, startedAt: new Date(Date.now() - 20 * 60_000),
        completedAt: new Date(Date.now() - 10 * 60_000),
      },
      {
        workflowRunId: runId, companyId, stepId: "qa", issueId: qaIssueId,
        status: "completed", iterationIndex: 0, startedAt: new Date(Date.now() - 15 * 60_000),
        completedAt: new Date(Date.now() - 9 * 60_000),
      },
      { workflowRunId: runId, companyId, stepId: "wait", issueId: null, status: "pending", iterationIndex: 0 },
    ]);

    const ensured = await ensureHumanWaitDecisionCard(db, buildHumanWaitDecisionInput({
      companyId, workflowRunId: runId, stepKey: "wait", generation: 0,
      missionId: null, issueId: null, stepName: "Approve draft", decisionTemplate: null,
    }));
    if (ensured.card == null) throw new Error("card creation failed");
    return { runId, companyId, agentId, producerIssueId, qaIssueId, card: ensured.card };
  }

  async function resolveCard(decisionId: string, selectedOptionIds: string[], comment: string | null): Promise<number> {
    const now = new Date();
    const updated = await db.update(operatorDecisions).set({
      status: "resolved",
      result: { actionId: "submit", outcome: "submit", selectedOptionIds, comment },
      resolvedByUserId: "test-operator", resolvedAt: now, updatedAt: now,
    }).where(and(eq(operatorDecisions.id, decisionId), eq(operatorDecisions.status, "pending")))
      .returning({ id: operatorDecisions.id });
    return updated.length;
  }

  function stepRunBy(rows: StepRunRow[], stepId: string): StepRunRow {
    const row = rows.find((candidate) => candidate.stepId === stepId);
    if (!row) throw new Error(`step run missing: ${stepId}`);
    return row;
  }

  async function loadStepRuns(runId: string): Promise<StepRunRow[]> {
    return db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId));
  }

  async function humanWaitCards(runId: string): Promise<DecisionRow[]> {
    const rows = await db.select().from(operatorDecisions).where(eq(operatorDecisions.sourceType, HUMAN_WAIT_SOURCE_TYPE));
    return rows.filter((row) =>
      (row.sourceContext as Record<string, unknown> | null)?.workflowRunId === runId);
  }

  function roundsRecord(stepRun: StepRunRow): Record<string, unknown> {
    const metadata = (stepRun.metadata ?? {}) as Record<string, unknown>;
    const record = metadata[HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY];
    return record && typeof record === "object" ? record as Record<string, unknown> : {};
  }

  function reworkContract(stepRun: StepRunRow): Record<string, unknown> | null {
    const metadata = (stepRun.metadata ?? {}) as Record<string, unknown>;
    const contract = metadata.workflowReworkContract;
    return contract && typeof contract === "object" ? contract as Record<string, unknown> : null;
  }

  async function completeSteps(runId: string, stepIds: string[]): Promise<void> {
    const completedAt = new Date();
    for (const stepId of stepIds) {
      await db.update(workflowStepRuns)
        .set({ status: "completed", completedAt, startedAt: completedAt, dispatchReadyAt: completedAt })
        .where(and(eq(workflowStepRuns.workflowRunId, runId), eq(workflowStepRuns.stepId, stepId)));
    }
  }

  it("spec 1: reworks the region once with the person's text, stays running, and wakes the producer in the same sync", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-1" });
    const seed = await seedScenario();

    expect(await resolveCard(seed.card.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "Please tighten the intro section."))
      .toBe(1);
    const result = await syncWorkflowRunState(db, seed.runId);
    expect(result.status).toBe("running");

    const rows = await loadStepRuns(seed.runId);
    const producer = stepRunBy(rows, "produce");
    const qa = stepRunBy(rows, "qa");
    const wait = stepRunBy(rows, "wait");

    // 생산자가 다시 pending(같은 sync wake) — 사람 텍스트를 실은 재작업 계약과 cap base.
    expect(producer.status).toBe("pending");
    expect(producer.iterationIndex).toBe(1);
    const contract = reworkContract(producer);
    expect(contract).not.toBeNull();
    const feedbacks = contract!.qaFeedbacks as Array<{ qaStepId: string; feedback: string | null }>;
    expect(feedbacks).toEqual([{ qaStepId: "wait", qaIssueId: null, feedback: "Please tighten the intro section." }]);
    expect((producer.metadata as Record<string, unknown>).qaReworkCapBase).toBe(1);
    expect((producer.metadata as Record<string, unknown>).qaReworkCapBoost).toBeUndefined();
    // 에이전트 QA 스텝도 지역 재실행 대상 — 옛 계약은 사라진다(깨지 않으면 wake 가 옛 지시 재전송).
    expect(qa.status).toBe("pending");
    expect(qa.iterationIndex).toBe(1);
    expect(reworkContract(qa)).toBeNull();
    // human_wait 스텝은 pending 유지(never failed), 세대만 진행, 라운드 1 소비.
    expect(wait.status).toBe("pending");
    expect(wait.executionGeneration).toBe(1);
    expect(roundsRecord(wait)).toMatchObject({ schemaVersion: 1, maxRounds: 2, roundsUsed: 1 });

    // 사람 텍스트가 redaction 을 거쳐 생산자 이슈 코멘트로 게시되었다.
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, seed.producerIssueId));
    expect(comments.some((comment) => comment.body.includes("Please tighten the intro section."))).toBe(true);

    // 같은 sync 의 launch wake — 생산자가 리셋과 같은 sync 에 시작된다.
    expect(heartbeatWakeup).toHaveBeenCalled();
    const wakeAgentIds = heartbeatWakeup.mock.calls.map((call) => call[0]);
    expect(wakeAgentIds).toContain(seed.agentId);

    // 이 시점에는 새 카드가 없다 — 지역 재완료 후에만 발급된다.
    expect((await humanWaitCards(seed.runId)).filter((card) => card.status === "pending")).toHaveLength(0);
  });

  it("spec 2: new pending card appears only after the region re-completes; approve completes the step; the first card stays resolved", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-2" });
    const seed = await seedScenario();
    await resolveCard(seed.card.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "Shorten section two.");
    await syncWorkflowRunState(db, seed.runId);

    // 지역 재완료 전 두 번째 sync — 카드 없음, 재작업도 1회만(roundsUsed 그대로).
    await syncWorkflowRunState(db, seed.runId);
    const beforeComplete = await loadStepRuns(seed.runId);
    expect(roundsRecord(stepRunBy(beforeComplete, "wait"))).toMatchObject({ roundsUsed: 1 });

    await completeSteps(seed.runId, ["produce", "qa"]);
    const afterComplete = await syncWorkflowRunState(db, seed.runId);
    expect(afterComplete.status).toBe("running");

    const cards = await humanWaitCards(seed.runId);
    expect(cards).toHaveLength(2);
    const [firstCard, secondCard] = cards.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(firstCard.status).toBe("resolved");
    expect(secondCard.status).toBe("pending");
    expect(secondCard.requestKey).not.toBe(firstCard.requestKey);

    // 첫 카드는 이미 resolved — 재해결(=두 번째 결과 승인)은 불가능하다.
    expect(await resolveCard(firstCard.id, [HUMAN_WAIT_APPROVE_OPTION_ID], null)).toBe(0);

    // 두 번째 카드 승인 → 스텝 완료, 런 completed.
    expect(await resolveCard(secondCard.id, [HUMAN_WAIT_APPROVE_OPTION_ID], null)).toBe(1);
    const final = await syncWorkflowRunState(db, seed.runId);
    expect(final.status).toBe("completed");
    const wait = stepRunBy(await loadStepRuns(seed.runId), "wait");
    expect(wait.status).toBe("completed");
  });

  it("spec 3: at the limit the run fails with a reason that names the limit", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-3" });
    const seed = await seedScenario({ maxRounds: 1 });
    await resolveCard(seed.card.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "One more change.");
    await syncWorkflowRunState(db, seed.runId);
    await completeSteps(seed.runId, ["produce", "qa"]);
    await syncWorkflowRunState(db, seed.runId);

    const cards = await humanWaitCards(seed.runId);
    const second = cards.find((card) => card.status === "pending");
    expect(second).toBeTruthy();
    await resolveCard(second!.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "Another change.");

    const final = await syncWorkflowRunState(db, seed.runId);
    expect(final.status).toBe("failed");
    const wait = stepRunBy(await loadStepRuns(seed.runId), "wait");
    expect(wait.status).toBe("failed");
    expect(wait.lastDispatchErrorSummary).toContain("max rounds 1");
    // 라운드는 1에서 멈춘다 — 한도 초과 재작업 없음.
    expect(roundsRecord(wait)).toMatchObject({ roundsUsed: 1, maxRounds: 1 });
  });

  it("spec 4: a producer already running again makes the pass wait (no rework, text not lost)", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-4" });
    const seed = await seedScenario();
    await resolveCard(seed.card.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "Hold on, region is busy.");
    // 병렬 재실행 중인 생산자 — 실제 흐름과 같이 이슈도 in_progress 로 일관되게 둔다.
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, seed.producerIssueId));
    await db.update(workflowStepRuns).set({ status: "running" })
      .where(and(eq(workflowStepRuns.workflowRunId, seed.runId), eq(workflowStepRuns.stepId, "produce")));

    await syncWorkflowRunState(db, seed.runId);
    const rows = await loadStepRuns(seed.runId);
    expect(stepRunBy(rows, "produce").status).toBe("running");
    expect(stepRunBy(rows, "produce").iterationIndex).toBe(0);
    expect(stepRunBy(rows, "wait").executionGeneration).toBe(0);
    // 라운드 미소비(기록 없음 = 0) — 재작업 없이 기다렸다.
    expect(roundsRecord(stepRunBy(rows, "wait")).roundsUsed ?? 0).toBe(0);
    // 카드는 resolved 로 남아 다음 sync 가 재시도한다(텍스트 유실 없음).
    const [card] = await humanWaitCards(seed.runId);
    expect(card.status).toBe("resolved");
  });

  it("spec 4: a run cancelled between loading and the transaction is not reset", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-5" });
    const seed = await seedScenario();
    await resolveCard(seed.card.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "Too late, run is gone.");
    await db.update(workflowRuns).set({ status: "cancelled" }).where(eq(workflowRuns.id, seed.runId));

    // 호출자 스냅샷(run.status="running")은 낡았다 — 트랜잭션 안의 잠긴 run 행이 권위다.
    const stepRuns = await loadStepRuns(seed.runId);
    const outcome = await applyHumanWaitRequestChanges({
      db, run: { id: seed.runId, companyId: seed.companyId, status: "running", missionId: null },
      steps: [
        { id: "produce", name: "Produce draft", agentId: seed.agentId, dependencies: [] },
        { id: "qa", name: "Review draft", agentId: seed.agentId, dependencies: ["produce"] },
        { id: "wait", name: "Approve draft", type: "human_wait", agentId: "", dependencies: ["qa"],
          decisionTemplate: { allowRequestChanges: { producerStepId: "produce", maxRounds: 2 } } },
      ] as never,
      stepRuns,
    });
    expect(outcome.reworkedCount).toBe(0);
    const rows = await loadStepRuns(seed.runId);
    expect(stepRunBy(rows, "produce").status).toBe("completed");
    expect(stepRunBy(rows, "wait").executionGeneration).toBe(0);
  });

  it("spec 5: the stuck reconciler skips the run between rounds (wake liveness), even older than the stuck limit", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-6" });
    const seed = await seedScenario({ oldRun: true });
    await resolveCard(seed.card.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "Still reworking.");
    await syncWorkflowRunState(db, seed.runId);

    // 실제 흐름의 launch wake 가 남기는 queued wakeup 요청을 시드한다(라운드 사이 생존 신호).
    const producer = stepRunBy(await loadStepRuns(seed.runId), "produce");
    const now = new Date();
    await db.insert(agentWakeupRequests).values({
      companyId: seed.companyId, agentId: seed.agentId, source: "automation", status: "queued",
      reason: "workflow_step_runnable", requestKind: "workflow_resume", issueId: seed.producerIssueId,
      workflowRunId: seed.runId, workflowStepRunId: producer.id,
      requestedAt: now, createdAt: now, updatedAt: now,
    });
    expect(await hasActiveWorkflowReworkIteration(db, { companyId: seed.companyId, workflowRunId: seed.runId }))
      .toBe(true);

    // startedAt 이 cutoff 보다 오래된 run — 라운드 사이에도 실패 처리되지 않는다.
    const results = await reconcileStuckWorkflowRuns(db, 0);
    const entry = results.find((candidate) => candidate.runId === seed.runId);
    expect(entry?.action).toBe("skipped");
    const wait = stepRunBy(await loadStepRuns(seed.runId), "wait");
    expect(wait.status).toBe("pending");
  });

  it("spec 7: rework also works with enableHeartbeatFinalizationV1 on", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-7" });
    const seed = await seedScenario({ v1: true });
    await resolveCard(seed.card.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "V1 flag on rework.");
    const result = await syncWorkflowRunState(db, seed.runId);
    expect(result.status).toBe("running");

    const rows = await loadStepRuns(seed.runId);
    const producer = stepRunBy(rows, "produce");
    const wait = stepRunBy(rows, "wait");
    expect(producer.status).toBe("pending");
    expect(producer.iterationIndex).toBe(1);
    // v1 여부와 무관하게 human_wait 세대는 정확히 1회 진행한다(결정 5).
    expect(wait.executionGeneration).toBe(1);
    expect(roundsRecord(wait)).toMatchObject({ roundsUsed: 1 });
    expect((producer.metadata as Record<string, unknown>).qaReworkCapBase).toBe(1);

    // 재완료 → 새 카드 → 승인 종결(v1 on 에서도 동일 계약).
    await completeSteps(seed.runId, ["produce", "qa"]);
    await syncWorkflowRunState(db, seed.runId);
    const cards = await humanWaitCards(seed.runId);
    const second = cards.find((card) => card.status === "pending");
    expect(second).toBeTruthy();
    await resolveCard(second!.id, [HUMAN_WAIT_APPROVE_OPTION_ID], null);
    const final = await syncWorkflowRunState(db, seed.runId);
    expect(final.status).toBe("completed");
  });

  it("spec 7: a parallel agent QA sibling is part of the region and is reset (not delayed by the wait)", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-8" });
    // produce → {qa(병렬), wait} — qa 와 wait 둘 다 produce 의 순방향 자손이다.
    const seed = await seedScenario({ parallelQa: true });
    await resolveCard(seed.card.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "Rework both branches.");
    const result = await syncWorkflowRunState(db, seed.runId);
    expect(result.status).toBe("running");
    const rows = await loadStepRuns(seed.runId);
    expect(stepRunBy(rows, "produce").status).toBe("pending");
    expect(stepRunBy(rows, "qa").status).toBe("pending");
    expect(stepRunBy(rows, "qa").iterationIndex).toBe(1);
    expect(stepRunBy(rows, "wait").status).toBe("pending");
  });

  it("spec 7: a conditional back edge on the producer does not double-reset it in the same sync", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-9" });
    const seed = await seedScenario({ conditionalBackEdge: true });
    await resolveCard(seed.card.id, [HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID], "Person first, loop second.");
    const result = await syncWorkflowRunState(db, seed.runId);
    expect(result.status).toBe("running");
    const producer = stepRunBy(await loadStepRuns(seed.runId), "produce");
    // 사람 패스가 먼저 pending 으로 리셋 → back-edge 패스는 terminal producer 만 다루므로 미간섭.
    expect(producer.status).toBe("pending");
    expect(producer.iterationIndex).toBe(1);
    expect(readCapBoostAmount(producer.metadata)).toBe(1);
  });
});

describeDb("spec 9: person round + used-up QA limit + operator grant of 1 (A3, mechanical path)", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("hw-reqchg-cap-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });
  afterEach(async () => {
    heartbeatWakeup.mockClear();
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  it("readCapBoostAmount counts operator boost plus the person-round base", () => {
    expect(readCapBoostAmount(null)).toBe(0);
    expect(readCapBoostAmount({ qaReworkCapBoost: { amount: 2 } })).toBe(2);
    expect(readCapBoostAmount({ qaReworkCapBase: 3 })).toBe(3);
    expect(readCapBoostAmount({ qaReworkCapBoost: { amount: 2 }, qaReworkCapBase: 3 })).toBe(5);
    expect(readCapBoostAmount({ qaReworkCapBoost: { amount: 0 }, qaReworkCapBase: -1 })).toBe(0);
  });

  it("after a person round, a used-up QA limit and an operator grant of 1 give exactly one rework", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "wake-cap-1" });
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "CapBaseCo", issuePrefix: "CB", requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "worker", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const producerIssueId = randomUUID();
    await db.insert(issues).values({
      id: producerIssueId, companyId, title: "produce", description: "Produce.",
      status: "done", assigneeAgentId: agentId, completedAt: new Date(Date.now() - 30 * 60_000),
    });
    const steps = [
      {
        id: "produce", name: "Produce", type: "agent", agentId, dependencies: [],
        conditionalDependencies: [{ stepId: "qa-mech", when: "qa_request_changes", isBackEdge: true, maxIterations: 1 }],
      },
      { id: "qa-mech", name: "Mechanical QA gate", type: "tool", qaType: "action", agentId: "", toolNames: ["qa-content-gate"], dependencies: ["produce"] },
    ];
    const wfId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: wfId, companyId, name: "cap-wf", stepsJson: steps });
    await db.insert(workflowRuns).values({ id: runId, companyId, workflowId: wfId, status: "running", triggeredBy: "test" });

    /** 사람 라운드 이후 상태: iteration 2(사람 리셋 1회 + 초기 1), base 2 → QA cap 1+2=3 소진(=3). */
    async function seedRejectedQa(iteration: number, metadata: Record<string, unknown>): Promise<void> {
      await db.delete(workflowStepRuns);
      const requestId = `req-${randomUUID()}`;
      const errorSummary = "qa_artifact_runtime_checks_failed:https-links";
      await db.insert(workflowStepRuns).values([
        {
          workflowRunId: runId, companyId, stepId: "produce", issueId: producerIssueId,
          status: "completed", iterationIndex: iteration, completedAt: new Date(Date.now() - 20 * 60_000),
          metadata,
        },
        {
          workflowRunId: runId, companyId, stepId: "qa-mech", issueId: null, status: "failed",
          startedAt: new Date(Date.now() - 10 * 60_000), completedAt: new Date(Date.now() - 5 * 60_000),
          lastDispatchErrorAt: new Date(Date.now() - 5 * 60_000), lastDispatchErrorSummary: errorSummary,
          lastDispatchRequestId: requestId,
          metadata: {
            toolInvocation: { requestId, toolName: "qa-content-gate", args: {}, dispatchedAt: new Date().toISOString(), dispatchError: errorSummary },
            toolResult: { requestId, success: false, error: errorSummary },
          },
        },
      ]);
    }

    // 사람 라운드로 되돌린 생산자: iteration 2, base 2 — QA cap 1+2=3 이므로 iteration 3 까지 가능.
    await seedRejectedQa(2, { qaReworkCapBase: 2 });
    await syncWorkflowRunState(db, runId);
    let producer = (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId)))
      .find((row) => row.stepId === "produce")!;
    expect(producer.status).toBe("pending");
    expect(producer.iterationIndex).toBe(3);
    expect(readCapBoostAmount(producer.metadata)).toBe(2);

    // QA 한도 재소진(iteration 3 = cap 3) — 더 이상 재작업하지 않는다.
    await seedRejectedQa(3, { qaReworkCapBase: 2 });
    await syncWorkflowRunState(db, runId);
    producer = (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId)))
      .find((row) => row.stepId === "produce")!;
    expect(producer.status).toBe("completed");
    expect(producer.iterationIndex).toBe(3);

    // operator 부여 1 → cap 3+1=4 → 정확히 1회 더.
    await seedRejectedQa(3, { qaReworkCapBase: 2, qaReworkCapBoost: { amount: 1, grantedAt: new Date().toISOString() } });
    await syncWorkflowRunState(db, runId);
    producer = (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId)))
      .find((row) => row.stepId === "produce")!;
    expect(producer.status).toBe("pending");
    expect(producer.iterationIndex).toBe(4);
    expect(readCapBoostAmount(producer.metadata)).toBe(3);

    // 부여 소진 후 같은 상태 재시도 → 더 이상 재작업하지 않는다(정확히 1회).
    await seedRejectedQa(4, { qaReworkCapBase: 2, qaReworkCapBoost: { amount: 1, grantedAt: new Date().toISOString() } });
    await syncWorkflowRunState(db, runId);
    producer = (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId)))
      .find((row) => row.stepId === "produce")!;
    expect(producer.status).toBe("completed");
    expect(producer.iterationIndex).toBe(4);
  });
});
