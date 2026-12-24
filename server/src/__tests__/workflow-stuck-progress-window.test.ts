// server/src/__tests__/workflow-stuck-progress-window.test.ts
//
// [purpose] S1-13 회귀 — 60분 창을 넘은 run 도 같은 창 안에서 step 이 시작/완료되고 있으면
//   stuck 실패 처리에서 보호한다. heartbeat/열린 이슈 어느 쪽도 없는 tool step 이 시작 6초 만에
//   정산 실패한 라이브 사고(dabffa24)의 재발 방지. red: a/a2/b/f, 회귀: c/d/e/h.
//   h 는 스냅숏 적재 뒤·잠금 전에 pending 스텝이 running 으로 전이되는 경합을
//   hasLiveWorkflowChildWait 시임(advisor 승인 방식)으로 재현한다 — 운영 코드 훅 없음.
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  instanceSettings,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupTerminalBoundaryTables } from "./helpers/run-terminal-boundary-fixture.js";
import {
  seedBoundaryIntegrationRun,
  setRunTerminalBoundaryFlag,
  type BoundaryRunWorld,
} from "./helpers/run-terminal-boundary-integration-fixtures.js";
import { invalidateStaleCheckpointConsumers } from "../services/workflow/checkpoint-stale-consumer.js";
import { reconcileStuckWorkflowRuns } from "../services/workflow/reconciler.js";

// h 시임 — settleStuckFailureCascade 는 두 스냅숏(pendingSteps/boundaryStepRuns) 적재 뒤에
//   pending 스텝마다 hasLiveWorkflowChildWait 를 부른다. 첫 호출에 등록된 훅을 실행한 뒤
//   원본을 그대로 부른다(나머지 export 는 실구현 전가).
const { childWaitSeam } = vi.hoisted(() => ({
  childWaitSeam: { onFirstCall: null as null | (() => Promise<void> | void) },
}));
vi.mock("../services/workflow/workflow-child-execution.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/workflow/workflow-child-execution.js")>();
  const original = actual.hasLiveWorkflowChildWait;
  return {
    ...actual,
    hasLiveWorkflowChildWait: (
      db: Parameters<typeof original>[0],
      stepRun: Parameters<typeof original>[1],
    ) => {
      const hook = childWaitSeam.onFirstCall;
      if (!hook) return original(db, stepRun);
      childWaitSeam.onFirstCall = null;
      return (async () => {
        await hook();
        return await original(db, stepRun);
      })();
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping stuck progress window tests: ${support.reason ?? "unsupported host"}`);
}

const MIN = 60_000;
const PROGRESS_REASON = "Workflow run has step progress inside the stuck window";
const DISCARD_REASON = "Failure cascade discarded: run or step observation changed";

let db: Db;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("stuck-progress-window-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterEach(async () => {
  childWaitSeam.onFirstCall = null;
  await db.delete(workflowTransitionEvents);
  await db.delete(instanceSettings);
  await cleanupTerminalBoundaryTables(db);
});

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
  await tempDb.cleanup();
});

const runOf = async (runId: string) =>
  await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).then((rows) => rows[0]);
const stepOf = async (stepRunId: string) =>
  await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId)).then((rows) => rows[0]);

/** 창 밖(61+ 분) run + 스텝 타임스탬프 정밀 제어 시드(픽스처는 run 시각을 복사하므로 덮어쓴다). */
async function seedStaleRun(steps: ReadonlyArray<{
  stepId: string; dependencies: string[]; status: string;
  startedAt?: Date | null; completedAt?: Date | null; metadata?: Record<string, unknown>;
}>): Promise<BoundaryRunWorld> {
  const runStartedAt = new Date(Date.now() - 61 * MIN);
  const world = await seedBoundaryIntegrationRun(db, {
    startedAt: runStartedAt,
    steps: steps.map((step) => ({
      stepId: step.stepId,
      dependencies: step.dependencies,
      status: step.status,
      metadata: step.metadata,
    })),
  });
  for (const step of steps) {
    await db.update(workflowStepRuns).set({
      startedAt: step.startedAt ?? null,
      completedAt: step.completedAt ?? null,
    }).where(eq(workflowStepRuns.id, world.stepRunIdsByStep[step.stepId]!));
  }
  return world;
}

describeEP("reconcileStuckWorkflowRuns spares runs with step progress inside the stuck window", () => {
  it("a) a tool-style step running for 5 seconds inside the window keeps the 61-minute run untouched", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "completed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      // heartbeat/이슈 없는 running 스텝 = 사고의 verify tool step. 시작 5초.
      { stepId: "verify", dependencies: ["collect"], status: "running", startedAt: new Date(Date.now() - 5_000) },
      { stepId: "publish", dependencies: ["verify"], status: "pending" },
    ]);

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      { runId: world.runId, action: "skipped", reason: PROGRESS_REASON },
    ]);
    expect((await runOf(world.runId))?.status).toBe("running");
    const verify = await stepOf(world.stepRunIdsByStep["verify"]!);
    expect(verify?.status).toBe("running");
    expect(verify?.lastDispatchErrorSummary).toBeNull();
    expect((await stepOf(world.stepRunIdsByStep["publish"]!))?.status).toBe("pending");
  });

  it("b) a publish step completed 1 second ago protects the run with verify still pending", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "completed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      { stepId: "publish", dependencies: ["collect"], status: "completed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 1_000) },
      { stepId: "verify", dependencies: ["publish"], status: "pending" },
    ]);

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      { runId: world.runId, action: "skipped", reason: PROGRESS_REASON },
    ]);
    expect((await runOf(world.runId))?.status).toBe("running");
    expect((await stepOf(world.stepRunIdsByStep["verify"]!))?.status).toBe("pending");
  });

  it("c) no progress in the window: a pending-step run fails as today (flag OFF)", async () => {
    await setRunTerminalBoundaryFlag(db, false);
    const world = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "failed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      { stepId: "publish", dependencies: ["collect"], status: "pending" },
    ]);

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      expect.objectContaining({ runId: world.runId, action: "recovered" }),
    ]);
    expect((await runOf(world.runId))?.status).toBe("failed");
    expect((await stepOf(world.stepRunIdsByStep["publish"]!))?.status).toBe("skipped");
  });

  it("c) no progress in the window: a pending-step run fails as today (flag ON)", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "failed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      { stepId: "publish", dependencies: ["collect"], status: "pending" },
    ]);

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      expect.objectContaining({ runId: world.runId, action: "recovered" }),
    ]);
    expect((await runOf(world.runId))?.status).toBe("failed");
    expect((await stepOf(world.stepRunIdsByStep["publish"]!))?.status).toBe("skipped");
  });

  it("c2) a tool step running for 61 minutes fails as today (flag ON)", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "completed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      // started_at 가 창보다 오래됨 — 진행 아님(사양 4: 창보다 오래 running 인 tool step 은 실패).
      { stepId: "verify", dependencies: ["collect"], status: "running", startedAt: new Date(Date.now() - 61 * MIN) },
      { stepId: "publish", dependencies: ["verify"], status: "pending" },
    ]);

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      expect.objectContaining({ runId: world.runId, action: "recovered" }),
    ]);
    expect((await runOf(world.runId))?.status).toBe("failed");
    expect((await stepOf(world.stepRunIdsByStep["verify"]!))?.status).toBe("failed");
  });

  it("d) only skipped or failed rows inside the window are not progress (flag OFF)", async () => {
    await setRunTerminalBoundaryFlag(db, false);
    const skippedWorld = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "skipped", startedAt: new Date(Date.now() - 5_000), completedAt: new Date(Date.now() - 5_000), metadata: { controlFlowSkipped: true } },
      { stepId: "publish", dependencies: ["collect"], status: "pending" },
    ]);
    const failedWorld = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "failed", startedAt: new Date(Date.now() - 5_000), completedAt: new Date(Date.now() - 5_000) },
      { stepId: "publish", dependencies: ["collect"], status: "pending" },
    ]);

    const results = await reconcileStuckWorkflowRuns(db, 60);

    const reported = new Map(results.map((row) => [row.runId, row]));
    expect(reported.get(skippedWorld.runId)).toMatchObject({ action: "recovered" });
    expect(reported.get(failedWorld.runId)).toMatchObject({ action: "recovered" });
    expect((await runOf(skippedWorld.runId))?.status).toBe("failed");
    expect((await runOf(failedWorld.runId))?.status).toBe("failed");
  });

  it("e1) another company's recent progress does not protect this run", async () => {
    await setRunTerminalBoundaryFlag(db, false);
    const progressing = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "completed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      { stepId: "verify", dependencies: ["collect"], status: "running", startedAt: new Date(Date.now() - 5_000) },
      { stepId: "publish", dependencies: ["verify"], status: "pending" },
    ]);
    const stalled = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "failed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      { stepId: "publish", dependencies: ["collect"], status: "pending" },
    ]);

    const results = await reconcileStuckWorkflowRuns(db, 60);

    const reported = new Map(results.map((row) => [row.runId, row]));
    expect(reported.get(progressing.runId)).toMatchObject({ action: "skipped", reason: PROGRESS_REASON });
    expect(reported.get(stalled.runId)).toMatchObject({ action: "recovered" });
    expect((await runOf(stalled.runId))?.status).toBe("failed");
    expect((await runOf(progressing.runId))?.status).toBe("running");
  });

  it("e2) another run of the same mission with recent progress does not protect this run", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const progressing = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "completed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 1_000) },
      { stepId: "publish", dependencies: ["collect"], status: "pending" },
    ]);
    const stalled = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "completed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      { stepId: "publish", dependencies: ["collect"], status: "pending" },
    ]);
    // 같은 미션의 다른 run — 최근 진행이 이 run 을 보호하지 않아야 한다.
    await db.update(workflowRuns).set({ missionId: progressing.missionId })
      .where(eq(workflowRuns.id, stalled.runId));

    const results = await reconcileStuckWorkflowRuns(db, 60);

    const reported = new Map(results.map((row) => [row.runId, row]));
    expect(reported.get(progressing.runId)).toMatchObject({ action: "skipped", reason: PROGRESS_REASON });
    expect(reported.get(stalled.runId)).toMatchObject({ action: "recovered" });
    expect((await runOf(stalled.runId))?.status).toBe("failed");
    expect((await runOf(progressing.runId))?.status).toBe("running");
  });

  it("f) live case: invalidateStaleCheckpointConsumers reopens skipped steps, verify runs, pass skips", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    // 라이브 사고(dabffa24) 축소 재현: build 실패→스킵 정리→소유 에이전트 회복(build 완료가 스킵보다 나중)
    //   → skip-clear 재오픈 → qa/publish 완료·verify 실행 중·notify 대기 상태에서 stuck pass.
    const companyId = randomUUID();
    const runId = randomUUID();
    const missionId = randomUUID();
    const agentId = randomUUID();
    const workflowId = randomUUID();
    const runStartedAt = new Date(Date.now() - 61 * MIN);
    const skippedAt = new Date(Date.now() - 70 * MIN);
    const buildCompletedAt = new Date(Date.now() - 65 * MIN);
    const chain = [
      { id: "build", dependencies: [] as string[] },
      { id: "qa", dependencies: ["build"] },
      { id: "publish", dependencies: ["qa"] },
      { id: "verify", dependencies: ["publish"] },
      { id: "notify", dependencies: ["verify"] },
    ];
    const toolSteps = chain.map((step) => ({
      id: step.id, name: step.id, type: "tool", agentId: "", dependencies: step.dependencies,
      toolNames: [`${step.id}-tool`], toolArgs: {},
    }));
    await db.insert(companies).values({
      id: companyId, name: "Live Incident Co",
      issuePrefix: `LI${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Live Incident Agent", role: "engineer",
      status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(missions).values({
      id: missionId, companyId, ownerAgentId: agentId, title: "service-onboarding",
      status: "active", startedAt: runStartedAt,
    });
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId, name: "live-incident-wf", stepsJson: toolSteps,
    });
    await db.insert(workflowRuns).values({
      id: runId, workflowId, companyId, missionId,
      status: "running", triggeredBy: "test", startedAt: runStartedAt,
    });
    const stepRunIds: Record<string, string> = {};
    const rows = [
      { stepId: "build", status: "completed", startedAt: runStartedAt, completedAt: buildCompletedAt, metadata: {} },
      ...chain.slice(1).map((step) => ({
        stepId: step.id, status: "skipped", startedAt: null, completedAt: skippedAt,
        metadata: { failureCascadeSkipped: true },
      })),
    ];
    for (const row of rows) {
      const [inserted] = await db.insert(workflowStepRuns).values({
        workflowRunId: runId, stepId: row.stepId, status: row.status,
        startedAt: row.startedAt, completedAt: row.completedAt,
        metadata: row.metadata,
      }).returning({ id: workflowStepRuns.id });
      stepRunIds[row.stepId] = inserted!.id;
    }
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
    const stepRuns = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId));

    // skip-clear 경로 실구현 호출 — 재오픈은 startedAt/completedAt 을 지운다(알려진 한계).
    const outcome = await invalidateStaleCheckpointConsumers(db, {
      run: run!,
      steps: toolSteps as never,
      stepRuns,
    });
    expect(outcome.reopenedStepRunIds).toEqual([]);
    expect(new Set(outcome.clearedSkippedStepRunIds)).toEqual(new Set([
      stepRunIds["qa"]!, stepRunIds["publish"]!, stepRunIds["verify"]!, stepRunIds["notify"]!,
    ]));
    for (const stepId of ["qa", "publish", "verify", "notify"]) {
      const row = await stepOf(stepRunIds[stepId]!);
      expect(row?.status).toBe("pending");
      expect(row?.startedAt).toBeNull();
      expect(row?.completedAt).toBeNull();
    }

    // 재오픈된 스텝이 다시 움직인다: qa/publish 완료, verify 시작 5초, notify 대기.
    const now = Date.now();
    await db.update(workflowStepRuns).set({
      status: "completed", startedAt: new Date(now - 120_000), completedAt: new Date(now - 60_000),
    }).where(eq(workflowStepRuns.id, stepRunIds["qa"]!));
    await db.update(workflowStepRuns).set({
      status: "completed", startedAt: new Date(now - 50_000), completedAt: new Date(now - 10_000),
    }).where(eq(workflowStepRuns.id, stepRunIds["publish"]!));
    await db.update(workflowStepRuns).set({
      status: "running", startedAt: new Date(now - 5_000), completedAt: null,
    }).where(eq(workflowStepRuns.id, stepRunIds["verify"]!));

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      { runId, action: "skipped", reason: PROGRESS_REASON },
    ]);
    expect((await runOf(runId))?.status).toBe("running");
    expect((await stepOf(stepRunIds["verify"]!))?.status).toBe("running");
    expect((await stepOf(stepRunIds["notify"]!))?.status).toBe("pending");
  });

  it("h) flag ON: a step that turns running between snapshot and settlement is not failed", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "failed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      { stepId: "verify", dependencies: ["collect"], status: "pending" },
    ]);
    const verifyStepRunId = world.stepRunIdsByStep["verify"]!;
    // hasLiveWorkflowChildWait 는 스냅숏 로드 후·잠금 전에 호출된다 — 이 시점에 pending→running 전이.
    childWaitSeam.onFirstCall = async () => {
      await db.update(workflowStepRuns)
        .set({ status: "running", startedAt: new Date(), completedAt: null })
        .where(eq(workflowStepRuns.id, verifyStepRunId));
    };

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      { runId: world.runId, action: "skipped", reason: DISCARD_REASON },
    ]);
    expect((await runOf(world.runId))?.status).toBe("running");
    expect((await stepOf(verifyStepRunId))?.status).toBe("running");
  });

  it("h) flag OFF: a step that turns running between snapshot and settlement is not failed", async () => {
    await setRunTerminalBoundaryFlag(db, false);
    const world = await seedStaleRun([
      { stepId: "collect", dependencies: [], status: "failed", startedAt: new Date(Date.now() - 61 * MIN), completedAt: new Date(Date.now() - 60.5 * MIN) },
      { stepId: "verify", dependencies: ["collect"], status: "pending" },
    ]);
    const verifyStepRunId = world.stepRunIdsByStep["verify"]!;
    childWaitSeam.onFirstCall = async () => {
      await db.update(workflowStepRuns)
        .set({ status: "running", startedAt: new Date(), completedAt: null })
        .where(eq(workflowStepRuns.id, verifyStepRunId));
    };

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      { runId: world.runId, action: "skipped", reason: DISCARD_REASON },
    ]);
    expect((await runOf(world.runId))?.status).toBe("running");
    expect((await stepOf(verifyStepRunId))?.status).toBe("running");
  });
});
