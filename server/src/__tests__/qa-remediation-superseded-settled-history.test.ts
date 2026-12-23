// server/src/__tests__/qa-remediation-superseded-settled-history.test.ts
//
// [STUCK-RESERVATION-AND-RUNTIME Stage 1b] supersede 이후의 두 후속 사이클이 죽은 예약에 다시
//   붙잡히는 결함을 다룬다(Gate 1 round 2/3).
//
// round 2: isSettledRemediationSupersededByNonMechanicalRejection 이 모든 preparation 의 완료를
//   요구하기 때문에, supersede → rerun → remediations 없는 QA request_changes 에서 prepare 가
//   held/unresolved_pending 을 내고 producer rework 가 시작되지 않는다. 표지 붙은 예약을 완료
//   비교에서 제외하고, 최신 비-기계적 반려가 (표지·마지막 완료 시각보다) 나중일 때 통과시킨다.
//
// round 3: 예약 키에 권한 버전이 없어서, producer 재실행 없이 resume 만 하면 변하지 않은 QA
//   verdict 로 새 예약을 시도 → superseded 행과 같은 키 충돌 → held/unresolved_conflict.
//   tryQaRemediationPass 가 QaRemediationReconcileRequired 를 던지기 전에 같은 키의 표지 붙은
//   예약을 찾으면 not_applicable 로 일반 producer rework 를 돌리게 한다.
//
// 재작업 구동은 기존 main-era-resume 스위트와 동일한 공개 경로다: withQaCorrectionFollowupReconcile
//   (공유 admission 루트) 안에서 applyBackEdgeReworkPass — sync 가 rework pass 를 부르는 같은 봉합점.
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, instanceSettings, issueWorkProducts,
  issues, missions, workflowDefinitions, workflowRuns, workflowStepRuns,
  workflowTerminalDecisions, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { PYTHON } from "./helpers/qa-remediation-parent-death-harness.js";
import { syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { rerunCheckpointStep } from "../services/workflow/checkpoint-coarse-recovery.js";
import { recoverTerminalRun } from "../services/workflow/run-recovery-authority.js";
import { applyBackEdgeReworkPass } from "../services/workflow/control-flow/loop-driver.js";
import { withQaCorrectionFollowupReconcile } from "../services/workflow/control-flow/qa-correction-followup-reconcile.js";
import { isSettledRemediationSupersededByNonMechanicalRejection } from "../services/workflow/control-flow/qa-remediation-settled-history.js";
import {
  QA_REMEDIATION_SUPERSEDED_EVENT_TYPE, qaRemediationSupersededMarkerKey,
} from "../services/workflow/control-flow/qa-remediation-superseded.js";
import { qaRemediationPreparationKey } from "../services/workflow/control-flow/qa-remediation-preparation-contract.js";
import { hashQaCorrectionPayload } from "../services/workflow/control-flow/qa-correction-contract.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip qa-remediation superseded settled-history tests: ${support.reason ?? "unsupported host"}`);

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const BEFORE = "old flawed draft\n";
const AFTER = "old polished draft\n";
const PRODUCER = "produce";
const QA = "qa-validate";
const MAX_ITER = 3;

function buildSteps(agentId: string) {
  return [
    { id: PRODUCER, name: "Produce", agentId, dependencies: [],
      conditionalDependencies: [{ stepId: QA, when: "qa_request_changes" as const, isBackEdge: true, maxIterations: MAX_ITER }] },
    { id: QA, name: "QA validate", type: "qa", agentId, dependencies: [PRODUCER] },
  ];
}

describeEP("qa remediation superseded settled history (stage 1b)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let tempRoot = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-qa-superseded-1b-");
    db = createDb(tempDb.connectionString);
    const { realpath } = await import("node:fs/promises");
    tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "qa-superseded-1b-")));
    vi.stubEnv("PAPERCLIP_QA_FILE_OWNER_LOCK_ROOT", tempRoot);
    vi.stubEnv("PAPERCLIP_QA_FILE_OWNER_PYTHON", PYTHON!);
    await db.insert(instanceSettings).values({
      singletonKey: "default", general: {}, experimental: { enableHeartbeatFinalizationV1: true },
    } as never);
  }, 120_000);

  afterEach(async () => {
    // 각 테스트는 고유 company/mission/workflow 세계를 쓴다(단언은 ctx 스코프).
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(tempRoot, { recursive: true, force: true });
    await db.$client?.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 60_000);

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const missionId = randomUUID();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const produceIssueId = randomUUID();
    const qaIssueId = randomUUID();
    const verdictHeartbeatId = randomUUID();
    const file = path.join(tempRoot, `report-${workflowRunId.slice(0, 8)}.md`);

    await db.insert(companies).values({ id: companyId, name: `SB${companyId.slice(0, 8)}`,
      issuePrefix: `SB${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: `worker-${agentId.slice(0, 8)}`,
      status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId,
      title: "superseded-1b mission", status: "active" });
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId,
      name: "superseded-1b-wf", stepsJson: buildSteps(agentId) });
    await db.insert(workflowRuns).values({ id: workflowRunId, workflowId, companyId, missionId,
      status: "running", triggeredBy: "test", dispatchAuthorityVersion: 2 });
    await db.insert(issues).values([
      { id: produceIssueId, companyId, missionId, title: "produce-report", status: "done", assigneeAgentId: agentId,
        originKind: "workflow_execution", originRunId: workflowRunId },
      { id: qaIssueId, companyId, missionId, title: "qa-validate", status: "done", assigneeAgentId: agentId,
        originKind: "workflow_execution", originRunId: workflowRunId },
    ]);

    const producerCompletedAt = new Date(Date.now() - 60_000);
    const [producerStep] = await db.insert(workflowStepRuns).values({
      workflowRunId, stepId: PRODUCER, companyId, issueId: produceIssueId, status: "completed",
      executionGeneration: 0, retryCount: 0, iterationIndex: 0, completedAt: producerCompletedAt,
    }).returning();
    const [qaStep] = await db.insert(workflowStepRuns).values({
      workflowRunId, stepId: QA, companyId, issueId: qaIssueId, status: "failed",
      executionGeneration: 0, retryCount: 0, iterationIndex: 0, completedAt: new Date(Date.now() - 20_000),
    }).returning();

    // 원천 verdict — remediations 동반(예약의 원천).
    const verdictWakeId = randomUUID();
    // 원천 verdict 는 명시적으로 과거 시각(60s 전)에 둔다 — 이후 음성 케이스의 「표지보다 오래된
    // 최신 반려」가 원천 verdict 보다는 나중이 되도록(최신 판정 = 반려) 시간대를 결정론적으로 만든다.
    const hbAt = new Date(Date.now() - 60_000);
    await db.insert(agentWakeupRequests).values({ id: verdictWakeId, companyId, agentId,
      source: "workflow.dispatch", workflowStepRunId: qaStep!.id, runId: verdictHeartbeatId,
      issueId: qaIssueId, missionId, workflowRunId, workflowExecutionGeneration: 0, status: "completed" });
    await db.insert(heartbeatRuns).values({
      id: verdictHeartbeatId, companyId, agentId, issueId: qaIssueId, status: "succeeded",
      wakeupRequestId: verdictWakeId, startedAt: hbAt, finishedAt: hbAt, updatedAt: hbAt, createdAt: hbAt,
      workflowStepRunId: qaStep!.id, workflowExecutionGeneration: 0,
    });
    const items = [{ op: "string_replace" as const, file, find: "flawed", replace: "polished" }];
    const [verdictEvent] = await db.insert(workflowTransitionEvents).values({
      companyId, missionId, workflowRunId, workflowStepRunId: qaStep!.id, issueId: qaIssueId,
      heartbeatRunId: verdictHeartbeatId, eventType: "workflow_validation_verdict", layer: "workflow_validation",
      verdict: "request_changes", decision: "request_changes", reason: "workflow_api", reasonCode: "workflow_api",
      idempotencyKey: `verdict:${qaStep!.id}:${verdictHeartbeatId}`, createdAt: hbAt,
      payload: { kind: "workflow_validation_verdict", workflowRunId, stepRunId: qaStep!.id, issueId: qaIssueId,
        verdict: "request_changes", reason: "internal term exposure in report",
        remediations: { items } },
    }).returning({ id: workflowTransitionEvents.id });

    await writeFile(file, BEFORE, "utf8");
    await db.insert(issueWorkProducts).values({
      companyId, issueId: produceIssueId, type: "document", provider: "local", title: "report.md",
      status: "active", isPrimary: true, url: file, createdByRunId: verdictHeartbeatId,
      metadata: { path: file },
    });

    // 권한 버전 2의 v2 예약(미완료 pending).
    const preparation = {
      schemaVersion: "workflow.qa-remediation.prepare.v2" as const,
      preparationId: randomUUID(), companyId, missionId, workflowRunId, dispatchAuthorityVersion: 2,
      producer: { stepRunId: producerStep!.id, stepId: PRODUCER, issueId: produceIssueId,
        executionGeneration: 0, retryCount: 0, iterationIndex: 0 },
      verdicts: [{ eventId: verdictEvent!.id, heartbeatRunId: verdictHeartbeatId,
        qa: { stepRunId: qaStep!.id, stepId: QA, issueId: qaIssueId, executionGeneration: 0, retryCount: 0, iterationIndex: 0 },
        items, remediationsHash: hashQaCorrectionPayload(items) }],
      files: [{ path: file, beforeSha256: sha256(BEFORE), afterSha256: sha256(AFTER),
        beforeByteSize: Buffer.byteLength(BEFORE), afterByteSize: Buffer.byteLength(AFTER) }],
      preparedAt: new Date().toISOString(),
    };
    await db.insert(workflowTransitionEvents).values({
      id: preparation.preparationId, companyId, missionId, workflowRunId,
      workflowStepRunId: producerStep!.id, issueId: produceIssueId, executionGeneration: 0,
      eventType: "qa_remediation_prepared", layer: "workflow_validation",
      idempotencyKey: qaRemediationPreparationKey(preparation), payload: preparation,
    });

    // operator resume — manual_resume 소진 2→3.
    await db.update(workflowRuns).set({ status: "failed", completedAt: new Date() }).where(eq(workflowRuns.id, workflowRunId));
    await db.insert(workflowTerminalDecisions).values({ companyId, workflowRunId,
      decidedAuthorityVersion: 2, decision: "failed", policyCause: "recovery_deadline_hard",
      discoveryPath: "test-seed", origin: "test" });
    const result = await recoverTerminalRun(db, { companyId, runId: workflowRunId,
      expectedAuthorityVersion: 2, recoveryKind: "manual_resume", requestedBy: "test", now: new Date() });
    expect(result.kind).toBe("recovered");

    return { companyId, agentId, missionId, workflowRunId, produceIssueId, qaIssueId,
      producerStep: producerStep!, qaStep: qaStep!, file, preparation, verdictHeartbeatId };
  }

  /** 재작업 패스를 공개 admission 루트로 구동(기존 main-era-resume 스위트와 동일 봉합점). */
  async function runReworkPass(dbArg: Db, ctx: Awaited<ReturnType<typeof seed>>) {
    const stepRuns = await dbArg.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, ctx.workflowRunId));
    await applyBackEdgeReworkPass({
      db: dbArg,
      run: { id: ctx.workflowRunId, companyId: ctx.companyId, status: "running", missionId: ctx.missionId },
      steps: buildSteps(ctx.agentId) as Parameters<typeof applyBackEdgeReworkPass>[0]["steps"],
      stepRuns,
      predsByStepId: new Map([[QA, { status: "failed" as const, isQaGate: true, verdict: "request_changes" as const }]]),
      validationVerdictsByIssueId: new Map([[ctx.qaIssueId, { observedAt: new Date() }]]),
      refireQaStep: async () => true,
    });
  }

  async function markerTime(ctx: Awaited<ReturnType<typeof seed>>): Promise<number> {
    const [marker] = await db.select({ createdAt: workflowTransitionEvents.createdAt })
      .from(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.companyId, ctx.companyId),
        eq(workflowTransitionEvents.workflowRunId, ctx.workflowRunId),
        eq(workflowTransitionEvents.eventType, QA_REMEDIATION_SUPERSEDED_EVENT_TYPE),
        eq(workflowTransitionEvents.idempotencyKey, qaRemediationSupersededMarkerKey(ctx.preparation.preparationId)),
      )).limit(1);
    expect(marker).toBeTruthy();
    return marker!.createdAt.getTime();
  }

  /** rerun 완료(producer 재완료) + remediations 없는 새 QA request_changes(createdAt 제어). */
  async function addNonMechanicalRejection(ctx: Awaited<ReturnType<typeof seed>>, createdAt: Date) {
    await db.update(workflowStepRuns).set({ status: "completed", completedAt: new Date() })
      .where(eq(workflowStepRuns.id, ctx.producerStep.id));
    const heartbeatId = randomUUID();
    const wakeId = randomUUID();
    const at = createdAt;
    await db.insert(agentWakeupRequests).values({ id: wakeId, companyId: ctx.companyId, agentId: ctx.agentId,
      source: "workflow.dispatch", workflowStepRunId: ctx.qaStep.id, runId: heartbeatId,
      issueId: ctx.qaIssueId, missionId: ctx.missionId, workflowRunId: ctx.workflowRunId,
      workflowExecutionGeneration: 0, status: "completed", requestedAt: at });
    await db.insert(heartbeatRuns).values({ id: heartbeatId, companyId: ctx.companyId, agentId: ctx.agentId,
      issueId: ctx.qaIssueId, status: "succeeded", wakeupRequestId: wakeId,
      startedAt: at, finishedAt: at, updatedAt: at, createdAt: at,
      workflowStepRunId: ctx.qaStep.id, workflowExecutionGeneration: 0 });
    await db.insert(workflowTransitionEvents).values({
      companyId: ctx.companyId, missionId: ctx.missionId, workflowRunId: ctx.workflowRunId,
      workflowStepRunId: ctx.qaStep.id, issueId: ctx.qaIssueId, heartbeatRunId: heartbeatId,
      eventType: "workflow_validation_verdict", layer: "workflow_validation",
      verdict: "request_changes", decision: "request_changes", reason: "workflow_api",
      reasonCode: "workflow_api", idempotencyKey: `verdict:${ctx.qaStep.id}:${heartbeatId}`, createdAt: at,
      payload: { kind: "workflow_validation_verdict", workflowRunId: ctx.workflowRunId,
        stepRunId: ctx.qaStep.id, issueId: ctx.qaIssueId, verdict: "request_changes",
        reason: "manual review found bigger issues" },
    });
    await db.update(workflowStepRuns).set({ status: "failed", completedAt: at })
      .where(eq(workflowStepRuns.id, ctx.qaStep.id));
  }

  /** rerun 개시 + 첫 sync(표지 작성 — producer 가 열려 있어 재작업 패스를 건너뛴다). */
  async function supersedeWithRerun(ctx: Awaited<ReturnType<typeof seed>>) {
    const rerun = await rerunCheckpointStep(db, { companyId: ctx.companyId, runId: ctx.workflowRunId,
      stepRunId: ctx.producerStep.id, stepId: PRODUCER, steps: buildSteps(ctx.agentId), allowCompletedRerun: true });
    expect(rerun?.idempotent).toBeFalsy();
    const synced = await syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry");
    expect(synced).toBeTruthy();
    return markerTime(ctx);
  }

  async function preparationRows(ctx: Awaited<ReturnType<typeof seed>>) {
    return db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, ctx.companyId),
      eq(workflowTransitionEvents.workflowRunId, ctx.workflowRunId),
      eq(workflowTransitionEvents.eventType, "qa_remediation_prepared"),
    ));
  }

  it("after a supersede, rerun and non-mechanical rejection, the producer rework starts and nothing is held", async () => {
    const ctx = await seed();
    const markerAt = await supersedeWithRerun(ctx);

    // rerun 완료 + remediations 없는 새 QA 반려(표지 이후).
    await addNonMechanicalRejection(ctx, new Date(markerAt + 5_000));
    expect(await isSettledRemediationSupersededByNonMechanicalRejection(db, {
      companyId: ctx.companyId, workflowRunId: ctx.workflowRunId, producerStepRunId: ctx.producerStep.id,
      qaRuns: [ctx.qaStep],
    })).toBe(true);

    // [RED 지점] 오늘날 코드: prepare 가 held/unresolved_pending — 재작업 패스가 throw 한다.
    await withQaCorrectionFollowupReconcile(db, ctx.workflowRunId, rootDb => runReworkPass(rootDb, ctx));
    // producer rework 시작: 두 번째 재작업으로 iteration 이 올라갔다.
    const [producer] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, ctx.producerStep.id));
    expect(producer?.iterationIndex ?? 0).toBeGreaterThan(0);
    expect(producer?.status).not.toBe("completed");
    // nothing is held: 새 예약은 만들어지지 않았다(죽은 예약 1건만).
    expect(await preparationRows(ctx)).toHaveLength(1);
    // 발행 없음 — bytes 불변.
    expect(await readFile(ctx.file, "utf8")).toBe(BEFORE);
  }, 120_000);

  it("stays held when the latest non-mechanical verdict is older than the marker", async () => {
    const ctx = await seed();
    const markerAt = await supersedeWithRerun(ctx);
    // 표지 이전의 비-기계적 반려 — 여전히 held.
    await addNonMechanicalRejection(ctx, new Date(markerAt - 10_000));
    expect(await isSettledRemediationSupersededByNonMechanicalRejection(db, {
      companyId: ctx.companyId, workflowRunId: ctx.workflowRunId, producerStepRunId: ctx.producerStep.id,
      qaRuns: [ctx.qaStep],
    })).toBe(false);
    await expect(withQaCorrectionFollowupReconcile(db, ctx.workflowRunId,
      rootDb => runReworkPass(rootDb, ctx))).rejects.toThrow();
    expect(await preparationRows(ctx)).toHaveLength(1);
    expect(await readFile(ctx.file, "utf8")).toBe(BEFORE);
  }, 120_000);

  it("after a supersede without a producer rerun, the unchanged verdicts fall back to ordinary producer rework", async () => {
    const ctx = await seed();
    // [RED 지점] 오늘날 코드(실측 기록): 이 경로는 held/unresolved_conflict 로 끝난다 —
    //   reconcile prepare 의 writer 가 같은 키로 충돌한 뒤 재독기가 정확 예약을 확인하지 못한다.
    await withQaCorrectionFollowupReconcile(db, ctx.workflowRunId, rootDb => runReworkPass(rootDb, ctx));
    // producer rework 시작 — 마커 판정이 not_applicable 을 반환해 일반 재작업 경로가 돌아갔다.
    const [producer] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, ctx.producerStep.id));
    expect(producer?.iterationIndex ?? 0).toBeGreaterThan(0);
    expect(producer?.status).not.toBe("completed");
    // nothing held: 새 예약 없음(죽은 예약 1건), bytes 불변.
    expect(await preparationRows(ctx)).toHaveLength(1);
    expect(await readFile(ctx.file, "utf8")).toBe(BEFORE);
    // 표지는 커밋됐다(재작업 tx 가 살아서 나왔다).
    expect(await markerTime(ctx)).toBeGreaterThan(0);
  }, 120_000);
});
