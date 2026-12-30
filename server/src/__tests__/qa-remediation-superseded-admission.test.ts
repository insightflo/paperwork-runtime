// server/src/__tests__/qa-remediation-superseded-admission.test.ts
//
// [STUCK-RESERVATION-AND-RUNTIME Stage 1a] 사고 A(run 1c4ab7db / reservation cd9d6c8e)의 재현:
//   prepare.v2 예약이 권한 버전 2에서 잡혀 있고, 소진된 manual_resume 가 런을 버전 3으로 옮겼다.
//   오늘날 코드는 이 죽은 예약 때문에 (a) step rerun → unresolved_after_back_edge_rework 500,
//   (b) run/mission cancel → cancel_pending_scope_unproven / heartbeat_pause_revocation_scope_unproven 500,
//   rerun/재시도 전부가 영구 붙잡힌다.
//
// 본 슈트는 실제 공개 경로(공유 admission 을 거치는 workflow sync, 취소 브리지, pause 무효화,
//   C5 claim/adapter-start 루트)에서 superseded 판정이 예약을 pending 에서 제외하는지를 red-first 로
//   검증한다. 음성 케이스는 양성 픽스처에서 정확히 한 조건만 뒤집은 것이다(fail-closed 보존).
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, instanceSettings, issueWorkProducts,
  issues, missions, workflowDefinitions, workflowRecoveryAuthorities, workflowRuns, workflowStepRuns,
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
import { cancelWorkflowRunWithCleanup, cancelMissionWorkflowRuns } from "../services/workflow/workflow-cancellation.js";
import { commitPauseInvalidation } from "../services/heartbeat-pause-invalidation.js";
import { withQaCorrectionExecutionRoot } from "../services/workflow/control-flow/qa-correction-claim-root.js";
import { createReplacementRootNotifications, withReplacementRootNotificationDb } from "../services/issue-assignment-wakeup.js";
import {
  QA_REMEDIATION_SUPERSEDED_EVENT_TYPE,
  isQaRemediationPreparationSuperseded,
  qaRemediationSupersededMarkerKey,
} from "../services/workflow/control-flow/qa-remediation-superseded.js";
import { parseQaRemediationPreparation, qaRemediationPreparationKey } from "../services/workflow/control-flow/qa-remediation-preparation-contract.js";
import { hashQaCorrectionPayload } from "../services/workflow/control-flow/qa-correction-contract.js";
import { QA_REMEDIATION_COMPLETION_EVENT_TYPE, completeQaRemediationReservation, legacyQaRemediationRefireWakeKey,
  qaRemediationCompletionKey, qaRemediationRefireV2WakeKey } from "../services/workflow/control-flow/qa-remediation-completion.js";
import { createQaFileOwnerRuntime } from "../services/workflow/control-flow/qa-remediation-runtime.js";
import type { QaRemediationSharedAdmissionRuntime } from "../services/workflow/control-flow/qa-remediation-admission-root.js";
import { WORKFLOW_ATTEMPT_PROOF_KEY } from "../services/heartbeat-finalization/workflow-attempt-proof.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip qa-remediation superseded admission tests: ${support.reason ?? "unsupported host"}`);

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const BEFORE = "old flawed draft\n";
const AFTER = "old polished draft\n";

type SeedOpts = {
  /** manual_resume 소진 사슬(2→3)을 만들지(기본 true — 양성). false 면 버전만 3으로(원장 행 없음). */
  resume?: boolean;
  /** 사슬에 빈 구멍: 2→3 소비 행만 남기고 런을 4로(3→4 행 없음). */
  chainGap?: boolean;
  /** 예약 생산자 스텝에 RUNNING heartbeat(gen 0) 추가 — 조건 3 위반. */
  runningProducerHeartbeat?: boolean;
  /** 예약 생산자 스텝에 미정산 terminal v1 heartbeat(gen 0) 추가 — 조건 3 위반. */
  unsettledProducerHeartbeat?: boolean;
  /** legacy refire 키의 queued wake 추가 — 조건 3(wake) 위반. */
  queuedRefireWake?: boolean;
  /** 파일 내용을 after 로(반쯤 발행) — 조건 5 위반. */
  fileAlreadyAfter?: boolean;
  /** rerun 후 새 사이클(gen 1) RUNNING 생산자 heartbeat 추가(양성 — 조건 3은 세대 초과 run 제외). */
  newCycleRunningProducer?: boolean;
};

const PRODUCER = "produce";
const QA = "qa-validate";
const MAX_ITER = 2;

function buildSteps(agentId: string) {
  return [
    { id: PRODUCER, name: "Produce", agentId, dependencies: [],
      conditionalDependencies: [{ stepId: QA, when: "qa_request_changes" as const, isBackEdge: true, maxIterations: MAX_ITER }] },
    { id: QA, name: "QA validate", agentId, dependencies: [PRODUCER] },
  ];
}

describeEP("qa remediation superseded admission (stage 1a)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let tempRoot = "";
  let lockRoot = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-qa-superseded-");
    db = createDb(tempDb.connectionString);
    const { realpath } = await import("node:fs/promises");
    tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "qa-superseded-")));
    lockRoot = path.join(tempRoot, "locks");
    const { mkdir, chmod } = await import("node:fs/promises");
    await mkdir(lockRoot, { mode: 0o700, recursive: true });
    await chmod(lockRoot, 0o700);
    vi.stubEnv("PAPERCLIP_QA_FILE_OWNER_LOCK_ROOT", lockRoot);
    vi.stubEnv("PAPERCLIP_QA_FILE_OWNER_PYTHON", PYTHON!);
    await db.insert(instanceSettings).values({
      singletonKey: "default", general: {}, experimental: { enableHeartbeatFinalizationV1: true },
    } as never);
  }, 120_000);

  afterEach(async () => {
    // 각 테스트는 고유 company/mission/workflow 세계를 쓴다(단언은 ctx 스코프). sync/cancel 은
    // 활동 로그·런타임 상태 등 부속 테이블을 회사 스코프로 쓰므로 cross-test 행 삭제 정리는
    // FK 연쇄를 만든다 — 격리만으로 충분하다(스테이지2 와 동일 원칙).
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(tempRoot, { recursive: true, force: true });
    await db.$client?.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 60_000);

  async function seed(opts: SeedOpts = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const missionId = randomUUID();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const produceIssueId = randomUUID();
    const qaIssueId = randomUUID();
    const verdictEventId = randomUUID();
    const verdictHeartbeatId = randomUUID();
    const file = path.join(tempRoot, `report-${workflowRunId.slice(0, 8)}.md`);

    await db.insert(companies).values({ id: companyId, name: `SUP${companyId.slice(0, 8)}`,
      issuePrefix: `SP${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: `worker-${agentId.slice(0, 8)}`,
      status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId,
      title: "superseded mission", status: "active" });
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId,
      name: "superseded-wf", stepsJson: buildSteps(agentId) });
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

    // 공식 workflow_api 반려 verdict — 예약의 원천 remediations 를 동봉한다.
    const verdictWakeId = randomUUID();
    const hbAt = new Date(Date.now() - 25_000);
    await db.insert(agentWakeupRequests).values({ id: verdictWakeId, companyId, agentId,
      source: "workflow.dispatch", workflowStepRunId: qaStep!.id, runId: verdictHeartbeatId,
      issueId: qaIssueId, missionId, workflowRunId, workflowExecutionGeneration: 0, status: "completed" });
    await db.insert(heartbeatRuns).values({
      id: verdictHeartbeatId, companyId, agentId, issueId: qaIssueId, status: "succeeded",
      wakeupRequestId: verdictWakeId, startedAt: hbAt, finishedAt: hbAt, updatedAt: hbAt, createdAt: hbAt,
      workflowStepRunId: qaStep!.id, workflowExecutionGeneration: 0,
    });
    await db.insert(workflowTransitionEvents).values({
      companyId, missionId, workflowRunId, workflowStepRunId: qaStep!.id, issueId: qaIssueId,
      heartbeatRunId: verdictHeartbeatId, eventType: "workflow_validation_verdict", layer: "workflow_validation",
      verdict: "request_changes", decision: "request_changes", reason: "internal term exposure", reasonCode: "workflow_api",
      idempotencyKey: `verdict:${qaStep!.id}:${verdictHeartbeatId}`,
      payload: { kind: "workflow_validation_verdict", workflowRunId, stepRunId: qaStep!.id, issueId: qaIssueId,
        verdict: "request_changes", reason: "internal term exposure in report",
        remediations: { items: [{ op: "string_replace", file, find: "flawed", replace: "polished" }] } },
    });

    // 생산자 산출물 등록(경계) — bytes 는 before 상태(양성) 또는 after(조건 5 음성).
    await writeFile(file, opts.fileAlreadyAfter ? AFTER : BEFORE, "utf8");
    await db.insert(issueWorkProducts).values({
      companyId, issueId: produceIssueId, type: "document", provider: "local", title: "report.md",
      status: "active", isPrimary: true, url: file, createdByRunId: verdictHeartbeatId,
      metadata: { path: file },
    });

    // [사고 A] 권한 버전 2에서 잡힌 v2 예약 — 미완료(pending)로 남는다.
    const items = [{ op: "string_replace" as const, file, find: "flawed", replace: "polished" }];
    const preparation = {
      schemaVersion: "workflow.qa-remediation.prepare.v2" as const,
      preparationId: randomUUID(), companyId, missionId, workflowRunId, dispatchAuthorityVersion: 2,
      producer: { stepRunId: producerStep!.id, stepId: PRODUCER, issueId: produceIssueId,
        executionGeneration: 0, retryCount: 0, iterationIndex: 0 },
      verdicts: [{ eventId: verdictEventId, heartbeatRunId: verdictHeartbeatId,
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

    // 조건 3 음성 변형: 예약 생산자 스텝(gen 0)에 살아있는/미정산 heartbeat 를 붙인다.
    if (opts.runningProducerHeartbeat) {
      await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId,
        issueId: produceIssueId, status: "running", workflowStepRunId: producerStep!.id,
        workflowExecutionGeneration: 0, startedAt: new Date(), updatedAt: new Date(),
        contextSnapshot: { missionId, workflowRunId } });
    }
    if (opts.unsettledProducerHeartbeat) {
      const unsettledAt = new Date(Date.now() - 30_000);
      await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId,
        issueId: produceIssueId, status: "failed", workflowStepRunId: producerStep!.id,
        workflowExecutionGeneration: 0, startedAt: unsettledAt, finishedAt: unsettledAt,
        updatedAt: unsettledAt, finalizationVersion: 1, settledAt: null, executionScopeKind: "workflow_step",
        contextSnapshot: { missionId, workflowRunId } } as never);
    }
    if (opts.queuedRefireWake) {
      await db.insert(agentWakeupRequests).values({ id: randomUUID(), companyId, agentId,
        source: "automation", reason: "workflow_step_runnable", status: "queued", runId: null,
        issueId: qaIssueId, missionId, workflowRunId, workflowStepRunId: qaStep!.id,
        workflowExecutionGeneration: 0, requestedByActorType: "system",
        idempotencyKey: legacyQaRemediationRefireWakeKey(workflowRunId, qaStep!.id), payload: {} });
    }

    // operator resume — 소진된 manual_resume 로 2→3(또는 음성 변형).
    await db.update(workflowRuns).set({ status: "failed", completedAt: new Date() }).where(eq(workflowRuns.id, workflowRunId));
    await db.insert(workflowTerminalDecisions).values({ companyId, workflowRunId,
      decidedAuthorityVersion: 2, decision: "failed", policyCause: "recovery_deadline_hard",
      discoveryPath: "test-seed", origin: "test" });
    if (opts.resume !== false) {
      const result = await recoverTerminalRun(db, { companyId, runId: workflowRunId,
        expectedAuthorityVersion: 2, recoveryKind: "manual_resume", requestedBy: "test", now: new Date() });
      expect(result.kind).toBe("recovered");
    } else {
      await db.update(workflowRuns).set({ status: "running", completedAt: null, dispatchAuthorityVersion: 3 })
        .where(eq(workflowRuns.id, workflowRunId));
    }
    if (opts.chainGap) {
      // 빈 구멍: 런을 4로 올리고 3→4 소비 행을 남기지 않는다.
      await db.update(workflowRuns).set({ dispatchAuthorityVersion: 4 }).where(eq(workflowRuns.id, workflowRunId));
    }
    if (opts.newCycleRunningProducer) {
      // rerun 이후 새 사이클(gen 1)의 살아있는 생산자 heartbeat — 예약 세대 초과라 조건 3 이 제외한다.
      const newWakeId = randomUUID();
      const newRunId = randomUUID();
      await db.insert(agentWakeupRequests).values({ id: newWakeId, companyId, agentId,
        source: "automation", reason: "workflow_step_runnable", status: "claimed", runId: newRunId,
        issueId: produceIssueId, missionId, workflowRunId, workflowStepRunId: producerStep!.id,
        workflowExecutionGeneration: 1, requestedByActorType: "system",
        payload: { [WORKFLOW_ATTEMPT_PROOF_KEY]: { schemaVersion: 1, companyId, missionId, workflowRunId,
          stepRunId: producerStep!.id, executionGeneration: 1, retryCount: 1, iterationIndex: 0, agentId,
          issueId: produceIssueId, wakeupRequestId: newWakeId, parentHeartbeatRunId: null } } });
      await db.insert(heartbeatRuns).values({ id: newRunId, companyId, agentId, issueId: produceIssueId,
        status: "running", workflowStepRunId: producerStep!.id, workflowExecutionGeneration: 1,
        wakeupRequestId: newWakeId, startedAt: new Date(), updatedAt: new Date(), executionScopeKind: "workflow_step",
        contextSnapshot: { companyId, missionId, workflowRunId, issueId: produceIssueId,
          workflowStepRunId: producerStep!.id, workflowExecutionGeneration: 1 } });
      return { companyId, agentId, missionId, workflowRunId, produceIssueId, qaIssueId,
        producerStep: producerStep!, qaStep: qaStep!, file, preparation,
        verdictHeartbeatId, activeNewCycleRunId: newRunId };
    }

    return { companyId, agentId, missionId, workflowRunId, produceIssueId, qaIssueId,
      producerStep: producerStep!, qaStep: qaStep!, file, preparation,
      verdictHeartbeatId, activeNewCycleRunId: null as string | null };
  }

  function sharedAdmission(): QaRemediationSharedAdmissionRuntime {
    const notifications = createReplacementRootNotifications();
    return {
      ownerRuntime: createQaFileOwnerRuntime({ qaFileOwnerLockRoot: lockRoot, qaFileOwnerPython: PYTHON! }),
      outerNotifications: notifications,
      resolutionMap: new Map<string, unknown>(),
      bindResolutionMap: () => {},
      driftBudget: { corrections: 0 },
    };
  }

  async function markerRows(ctx: Awaited<ReturnType<typeof seed>>) {
    return db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, ctx.companyId),
      eq(workflowTransitionEvents.workflowRunId, ctx.workflowRunId),
      eq(workflowTransitionEvents.eventType, QA_REMEDIATION_SUPERSEDED_EVENT_TYPE),
      eq(workflowTransitionEvents.idempotencyKey, qaRemediationSupersededMarkerKey(ctx.preparation.preparationId)),
    ));
  }

  // [CANCEL-COMPLETED-RESERVATION] describe 전체가 공유하는 setStatus 기록기 — 서비스가 주입하는
  //   StatusWriter 계약(기대 상태 안에서만 취소로 전이)을 그대로 흉내 낸다.
  const setStatus = vi.fn(async (tx: Db, id: string, status: string,
    patch: Partial<typeof heartbeatRuns.$inferInsert>, options: { expectedStatuses: string[] }) => {
    const { inArray } = await import("drizzle-orm");
    const [updated] = await tx.update(heartbeatRuns).set({ status, ...patch, updatedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, id), inArray(heartbeatRuns.status, options.expectedStatuses)))
      .returning();
    return updated ?? null;
  });

  /** 실제 완료 API 로 예약을 정산한다(파일 bytes 는 발행된 after 상태가 된다). */
  async function settleCompletion(ctx: Awaited<ReturnType<typeof seed>>) {
    await writeFile(ctx.file, AFTER, "utf8");
    const preparation = parseQaRemediationPreparation(ctx.preparation);
    await db.transaction(tx => withReplacementRootNotificationDb(tx, createReplacementRootNotifications(),
      () => completeQaRemediationReservation(tx, { preparation,
        publication: { files: [{ file: ctx.file, status: "applied" as const, detail: "test publication" }] } })));
    return preparation;
  }

  /** pending/corrupt 예약은 종료 요청이 여전히 409 로 붙잡힌다(fail-closed 보존). */
  async function expectHeldUnproven(ctx: Awaited<ReturnType<typeof seed>>) {
    await expect(commitPauseInvalidation(db, { kind: "run", id: ctx.activeNewCycleRunId! },
      "user_cancel", "completed reservation hold test", setStatus))
      .rejects.toMatchObject({ message: "heartbeat_pause_revocation_scope_unproven", status: 409 });
  }

  it("(a) rerun + sync succeed for a superseded reservation, the marker is committed, and (c) file bytes stay untouched", async () => {
    const ctx = await seed();
    const rerun = await rerunCheckpointStep(db, { companyId: ctx.companyId, runId: ctx.workflowRunId,
      stepRunId: ctx.producerStep.id, stepId: PRODUCER, steps: buildSteps(ctx.agentId), allowCompletedRerun: true });
    expect(rerun?.idempotent).toBeFalsy();

    // [RED 지점] 오늘날 코드: unresolved_after_back_edge_rework(admission pending) 로 500.
    const synced = await syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry");
    expect(synced).toBeTruthy();

    // 표지는 sync admission 트랜잭션 커밋과 함께 내구 커밋됐다(잠금 안 작성).
    const markers = await markerRows(ctx);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.payload).toMatchObject({ kind: "qa_remediation_superseded", preparationId: ctx.preparation.preparationId,
      dispatchAuthorityVersionFrom: 2, dispatchAuthorityVersionTo: 3 });
    // 표지가 최종 답 — 조건 재평가 없이도 helper 는 참을 반환한다.
    expect(await isQaRemediationPreparationSuperseded(db, parseQaRemediationPreparation(ctx.preparation), { writeMarker: false })).toBe(true);

    // (c) 죽은 예약은 발행되지 않는다 — bytes 는 before 그대로.
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(ctx.file, "utf8")).toBe(BEFORE);

    // 다음 sync 도 성공(두 번째 진입은 표지 읽기만으로 판정).
    const syncedAgain = await syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry");
    expect(syncedAgain).toBeTruthy();
    expect((await markerRows(ctx)).length).toBe(1);
  }, 120_000);

  it("(b1) run cancel succeeds for a superseded reservation", async () => {
    const ctx = await seed();
    // [RED 지점] 오늘날 코드: cancel_pending_scope_unproven(버전 불일치 pending) 으로 500.
    await expect(cancelWorkflowRunWithCleanup(db, ctx.workflowRunId, ctx.companyId)).resolves.toBe(true);
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, ctx.workflowRunId));
    expect(run?.status).toBe("cancelled");
    expect((await markerRows(ctx)).length).toBe(1);
  }, 120_000);

  it("(b2) pause invalidation and mission cancel end cancelled for a superseded reservation", async () => {
    const ctx = await seed({ newCycleRunningProducer: true });
    // [RED 지점] 오늘날 코드: discoverRevocationPreparations 의 버전 검사가
    //   heartbeat_pause_revocation_scope_unproven 을 던져 mission cancel 이 갇힌다.
    const committed = await commitPauseInvalidation(db, { kind: "run", id: ctx.activeNewCycleRunId! },
      "user_cancel", "mission cancel test", setStatus);
    expect(committed.changed).toHaveLength(1);
    expect(committed.changed[0]!.original.id).toBe(ctx.activeNewCycleRunId);
    const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, ctx.activeNewCycleRunId!));
    expect(cancelled?.status).toBe("cancelled");

    // 미션 취소의 나머지 다리: 비종결 workflow run 취소 + 미션 종결(라우트와 같은 순서).
    const cancelResult = await cancelMissionWorkflowRuns(db, { companyId: ctx.companyId, missionId: ctx.missionId });
    expect(cancelResult.cancelledRunIds).toContain(ctx.workflowRunId);
    const [mission] = await db.select().from(missions).where(eq(missions.id, ctx.missionId));
    expect(mission?.status).toBe("active");
    await db.update(missions).set({ status: "cancelled", completedAt: new Date() })
      .where(eq(missions.id, ctx.missionId));
    const [missionAfter] = await db.select().from(missions).where(eq(missions.id, ctx.missionId));
    expect(missionAfter?.status).toBe("cancelled");
  }, 120_000);

  // ── [CANCEL-COMPLETED-RESERVATION] 완료된(completed) 예약은 취소를 붙잡지 않는다 ──
  //   양성: 증명된 완료(실제 완료 API 정산)가 있으면 남은 취소 잔여가 없다(inventoryForRun 의
  //   settled 제외와 같은 배치). 음성: 양성 픽스처에서 정확히 한 조건만 뒤집고 전부 여전히 409.

  it("(b3) pause invalidation cancels the new-cycle run for a proven completed reservation (version clause)", async () => {
    // (a1) 버전 조항(:164): 권한 버전만 3으로 옮기고(소진 사슬 없는 이동 — 스텝 행은 gen 0 그대로라
    //   sameAttempt 는 통과) 완료 판독보다 앞선 버전 검사가 취소를 갇힌다.
    const ctx = await seed({ newCycleRunningProducer: true, resume: false });
    await settleCompletion(ctx);
    // [RED 지점] 오늘날 코드: heartbeat_pause_revocation_scope_unproven 으로 취소가 갇힌다.
    const committed = await commitPauseInvalidation(db, { kind: "run", id: ctx.activeNewCycleRunId! },
      "user_cancel", "completed reservation cancel test", setStatus);
    expect(committed.changed).toHaveLength(1);
    expect(committed.changed[0]!.original.id).toBe(ctx.activeNewCycleRunId);
    const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, ctx.activeNewCycleRunId!));
    expect(cancelled?.status).toBe("cancelled");
    // 완료된 발행은 취소가 되돌리지 않는다(bytes 는 after 그대로).
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(ctx.file, "utf8")).toBe(AFTER);
  }, 120_000);

  it("(b3-gen) same cancel freedom when only the producer attempt generation advanced (generation clause)", async () => {
    // (a2) 세대 조항(:165): 권한 버전은 예약과 같게(2) 두고 producer 스텝 시도를 gen 1/retry 1 로
    //   올려 sameAttempt 만 튕기게 한다(버전 조항은 통과). 증명된 완료가 있으면 역시 취소된다.
    const ctx = await seed({ newCycleRunningProducer: true, resume: false });
    await db.update(workflowRuns).set({ dispatchAuthorityVersion: 2 }).where(eq(workflowRuns.id, ctx.workflowRunId));
    await db.update(workflowStepRuns).set({ executionGeneration: 1, retryCount: 1 })
      .where(eq(workflowStepRuns.id, ctx.producerStep.id));
    await settleCompletion(ctx);
    const committed = await commitPauseInvalidation(db, { kind: "run", id: ctx.activeNewCycleRunId! },
      "user_cancel", "completed reservation cancel test", setStatus);
    expect(committed.changed).toHaveLength(1);
    expect(committed.changed[0]!.original.id).toBe(ctx.activeNewCycleRunId);
    const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, ctx.activeNewCycleRunId!));
    expect(cancelled?.status).toBe("cancelled");
  }, 120_000);

  it("(b3-pending) a pending twin without the completion row still holds unproven", async () => {
    // (b) (b3) 에서 완료 행 하나만 뺀 pending twin — bytes 는 after(조건 5 로 superseded 아님).
    const ctx = await seed({ newCycleRunningProducer: true, fileAlreadyAfter: true, resume: false });
    await expectHeldUnproven(ctx);
  }, 120_000);

  it("(b3-key) a completion row with a mismatched idempotency key still holds unproven", async () => {
    // (c1) 정산 후 완료 행의 idempotencyKey 만 다른 verdict id 로 뒤섞는다(키 불일치).
    const ctx = await seed({ newCycleRunningProducer: true, resume: false });
    const preparation = await settleCompletion(ctx);
    const wrong = { ...preparation, verdicts: [{ ...preparation.verdicts[0]!, eventId: randomUUID() }] };
    await db.update(workflowTransitionEvents).set({ idempotencyKey: qaRemediationCompletionKey(wrong) })
      .where(and(eq(workflowTransitionEvents.companyId, ctx.companyId),
        eq(workflowTransitionEvents.eventType, QA_REMEDIATION_COMPLETION_EVENT_TYPE)));
    await expectHeldUnproven(ctx);
  }, 120_000);

  it("(b3-evidence) a well-keyed completion with broken evidence still holds unproven", async () => {
    // (c2) 올바른 키의 완료 행이라도 증거가 깨졌으면(정산 후 refire wake 행 삭제) 여전히 409.
    const ctx = await seed({ newCycleRunningProducer: true, resume: false });
    const preparation = await settleCompletion(ctx);
    await db.delete(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, ctx.companyId),
      eq(agentWakeupRequests.idempotencyKey, qaRemediationRefireV2WakeKey(preparation,
        preparation.verdicts[0]!.qa.stepRunId, preparation.verdicts[0]!.eventId))));
    await expectHeldUnproven(ctx);
  }, 120_000);

  it("superseded plus a RUNNING new-cycle producer run still admits the new producer claim and adapter start", async () => {
    const ctx = await seed();
    // rerun 으로 생산자 스텝을 새 사이클으로 연고 sync 가 표지를 남긴다(sync 의 rework pass 가
    // 세대/재시도를 다시 올리므로 클레임 증명은 현재 스텝 시도를 그대로 읽어 맞춘다).
    await rerunCheckpointStep(db, { companyId: ctx.companyId, runId: ctx.workflowRunId,
      stepRunId: ctx.producerStep.id, stepId: PRODUCER, steps: buildSteps(ctx.agentId), allowCompletedRerun: true });
    await syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry");
    expect((await markerRows(ctx)).length).toBe(1);

    // 새 사이클 queued producer heartbeat + attempt-proof wake — 실제 claim/adapter-start 경로.
    const [freshStep] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, ctx.producerStep.id));
    expect(freshStep?.executionGeneration).toBeGreaterThan(ctx.producerStep.executionGeneration);
    const attempt = { executionGeneration: freshStep!.executionGeneration, retryCount: freshStep!.retryCount ?? 0,
      iterationIndex: freshStep!.iterationIndex ?? 0 };
    const wakeId = randomUUID();
    const queuedRunId = randomUUID();
    await db.insert(agentWakeupRequests).values({ id: wakeId, companyId: ctx.companyId, agentId: ctx.agentId,
      source: "automation", triggerDetail: "workflow_step", reason: "workflow_step_runnable", status: "queued",
      runId: queuedRunId, issueId: ctx.produceIssueId, missionId: ctx.missionId, workflowRunId: ctx.workflowRunId,
      workflowStepRunId: ctx.producerStep.id, workflowExecutionGeneration: attempt.executionGeneration,
      requestKind: "workflow_step_dispatch", requestedByActorType: "system",
      // producer-attempt 원천: 재시도 번호를 인코딩하는 정식 재시도 키(retry 0 은 키 없음)。
      ...(attempt.retryCount >= 1 ? { idempotencyKey: `workflow-step-retry:${ctx.producerStep.id}:${attempt.retryCount}` } : {}),
      payload: { [WORKFLOW_ATTEMPT_PROOF_KEY]: { schemaVersion: 1, companyId: ctx.companyId, missionId: ctx.missionId,
        workflowRunId: ctx.workflowRunId, stepRunId: ctx.producerStep.id, executionGeneration: attempt.executionGeneration,
        retryCount: attempt.retryCount, iterationIndex: attempt.iterationIndex, agentId: ctx.agentId,
        issueId: ctx.produceIssueId, wakeupRequestId: wakeId, parentHeartbeatRunId: null } } });
    await db.insert(heartbeatRuns).values({ id: queuedRunId, companyId: ctx.companyId, agentId: ctx.agentId,
      issueId: ctx.produceIssueId, invocationSource: "automation", status: "queued",
      workflowStepRunId: ctx.producerStep.id, workflowExecutionGeneration: attempt.executionGeneration,
      wakeupRequestId: wakeId, executionScopeKind: "workflow_step", executionEpoch: 0,
      executionToken: randomUUID(), executorOwnerId: "claim-test-owner", executorOwnerLeaseEpoch: 1,
      executorOwnerLeaseToken: randomUUID(), executorOwnerLeaseExpiresAt: new Date(Date.now() + 60_000),
      executorOwnerAcknowledgedAt: new Date(),
      contextSnapshot: { companyId: ctx.companyId, missionId: ctx.missionId, workflowRunId: ctx.workflowRunId,
        issueId: ctx.produceIssueId, workflowStepRunId: ctx.producerStep.id,
        workflowExecutionGeneration: attempt.executionGeneration } });

    const queuedRun = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queuedRunId)))[0]!;
    // [RED 지점] 오늘날 코드: 죽은 예약이 claim 실행 단위 차단 → admission hold.
    const claimBoundary = await withQaCorrectionExecutionRoot(db, queuedRun, {
      phase: "claim",
      sharedAdmission: sharedAdmission(),
      admit: async () => {},
      work: async (t, currentRun) => {
        const { inArray } = await import("drizzle-orm");
        const [claimed] = await t.update(heartbeatRuns).set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(heartbeatRuns.id, currentRun.id), inArray(heartbeatRuns.status, ["queued"])))
          .returning();
        if (!claimed) throw new Error("claim update lost the race");
        await t.update(agentWakeupRequests).set({ status: "claimed", claimedAt: new Date() })
          .where(eq(agentWakeupRequests.id, currentRun.wakeupRequestId!));
        return claimed;
      },
    });
    expect(claimBoundary.kind).toBe("performed");
    const [runningRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queuedRunId));
    expect(runningRun?.status).toBe("running");

    // adapter_start — 같은 공개 루트의 시작 단계.
    const startBoundary = await withQaCorrectionExecutionRoot(db, runningRun!, {
      phase: "adapter_start",
      sharedAdmission: sharedAdmission(),
      admit: async () => {},
      work: async (_t, _run, _scope, _context, invokeOnce) => {
        const box = await invokeOnce(async () => "adapter-actual-result");
        return await box.result;
      },
    });
    expect(startBoundary.kind).toBe("performed");
    if (startBoundary.kind === "performed") expect(startBoundary.value).toBe("adapter-actual-result");
  }, 120_000);

  it("combined flow: supersede by resume, rerun, claim + adapter start, next sync, then a later cancel", async () => {
    // [fk_ffb6d8bd19b3 round-4 추가 흐름] 개별 경로(rerun+sync, claim/adapter-start, cancel)가
    //   각각 녹색인 것과 한 실행 안에서 이어지는 것은 다르다 — 사고 A 의 실제 운영 순서대로
    //   한 흐름으로 잇는다: resume 으로 supersede → 생산자 rerun → 새 사이클 claim/adapter-start →
    //   다음 sync → 이후 run cancel. 어느 단계도 죽은 예약 때문에 거부되지 않아야 한다.
    const ctx = await seed();
    // supersede: rerun 후 첫 sync 가 공유 admission 을 통과하며 표지를 남긴다.
    await rerunCheckpointStep(db, { companyId: ctx.companyId, runId: ctx.workflowRunId,
      stepRunId: ctx.producerStep.id, stepId: PRODUCER, steps: buildSteps(ctx.agentId), allowCompletedRerun: true });
    const synced = await syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry");
    expect(synced).toBeTruthy();
    expect((await markerRows(ctx)).length).toBe(1);

    // 새 사이클 queued producer heartbeat + attempt-proof wake — 실제 claim/adapter-start 경로.
    const [freshStep] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, ctx.producerStep.id));
    expect(freshStep?.executionGeneration).toBeGreaterThan(ctx.producerStep.executionGeneration);
    const attempt = { executionGeneration: freshStep!.executionGeneration, retryCount: freshStep!.retryCount ?? 0,
      iterationIndex: freshStep!.iterationIndex ?? 0 };
    const wakeId = randomUUID();
    const queuedRunId = randomUUID();
    await db.insert(agentWakeupRequests).values({ id: wakeId, companyId: ctx.companyId, agentId: ctx.agentId,
      source: "automation", triggerDetail: "workflow_step", reason: "workflow_step_runnable", status: "queued",
      runId: queuedRunId, issueId: ctx.produceIssueId, missionId: ctx.missionId, workflowRunId: ctx.workflowRunId,
      workflowStepRunId: ctx.producerStep.id, workflowExecutionGeneration: attempt.executionGeneration,
      requestKind: "workflow_step_dispatch", requestedByActorType: "system",
      ...(attempt.retryCount >= 1 ? { idempotencyKey: `workflow-step-retry:${ctx.producerStep.id}:${attempt.retryCount}` } : {}),
      payload: { [WORKFLOW_ATTEMPT_PROOF_KEY]: { schemaVersion: 1, companyId: ctx.companyId, missionId: ctx.missionId,
        workflowRunId: ctx.workflowRunId, stepRunId: ctx.producerStep.id, executionGeneration: attempt.executionGeneration,
        retryCount: attempt.retryCount, iterationIndex: attempt.iterationIndex, agentId: ctx.agentId,
        issueId: ctx.produceIssueId, wakeupRequestId: wakeId, parentHeartbeatRunId: null } } });
    await db.insert(heartbeatRuns).values({ id: queuedRunId, companyId: ctx.companyId, agentId: ctx.agentId,
      issueId: ctx.produceIssueId, invocationSource: "automation", status: "queued",
      workflowStepRunId: ctx.producerStep.id, workflowExecutionGeneration: attempt.executionGeneration,
      wakeupRequestId: wakeId, executionScopeKind: "workflow_step", executionEpoch: 0,
      executionToken: randomUUID(), executorOwnerId: "claim-test-owner", executorOwnerLeaseEpoch: 1,
      executorOwnerLeaseToken: randomUUID(), executorOwnerLeaseExpiresAt: new Date(Date.now() + 60_000),
      executorOwnerAcknowledgedAt: new Date(),
      contextSnapshot: { companyId: ctx.companyId, missionId: ctx.missionId, workflowRunId: ctx.workflowRunId,
        issueId: ctx.produceIssueId, workflowStepRunId: ctx.producerStep.id,
        workflowExecutionGeneration: attempt.executionGeneration } });

    const queuedRun = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queuedRunId)))[0]!;
    const claimBoundary = await withQaCorrectionExecutionRoot(db, queuedRun, {
      phase: "claim",
      sharedAdmission: sharedAdmission(),
      admit: async () => {},
      work: async (t, currentRun) => {
        const { inArray } = await import("drizzle-orm");
        const [claimed] = await t.update(heartbeatRuns).set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(heartbeatRuns.id, currentRun.id), inArray(heartbeatRuns.status, ["queued"])))
          .returning();
        if (!claimed) throw new Error("claim update lost the race");
        await t.update(agentWakeupRequests).set({ status: "claimed", claimedAt: new Date() })
          .where(eq(agentWakeupRequests.id, currentRun.wakeupRequestId!));
        return claimed;
      },
    });
    expect(claimBoundary.kind).toBe("performed");
    const [runningRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queuedRunId));
    expect(runningRun?.status).toBe("running");

    const startBoundary = await withQaCorrectionExecutionRoot(db, runningRun!, {
      phase: "adapter_start",
      sharedAdmission: sharedAdmission(),
      admit: async () => {},
      work: async (_t, _run, _scope, _context, invokeOnce) => {
        const box = await invokeOnce(async () => "adapter-actual-result");
        return await box.result;
      },
    });
    expect(startBoundary.kind).toBe("performed");

    // 다음 sync — claim/adapter-start 로 살아있는 새 사이클 생산자 run 이 있어도 superseded
    //   예약은 sync 를 막지 않는다(표지가 최종 답).
    const syncedAgain = await syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry");
    expect(syncedAgain).toBeTruthy();

    // 이후 취소도 성공 — 죽은 예약이 run cancel 을 영구 붙잡지 않는다(사고 A 해방).
    await expect(cancelWorkflowRunWithCleanup(db, ctx.workflowRunId, ctx.companyId)).resolves.toBe(true);
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, ctx.workflowRunId));
    expect(run?.status).toBe("cancelled");
  }, 120_000);

  // ── 음성: 양성 픽스처에서 정확히 한 조건만 뒤집는다 — 전부 여전히 held ──

  it("stays held when the version moved without a ledger row", async () => {
    const ctx = await seed({ resume: false });
    expect(await isQaRemediationPreparationSuperseded(db, parseQaRemediationPreparation(ctx.preparation), { writeMarker: false })).toBe(false);
    await expect(syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry")).rejects.toThrow();
    expect((await markerRows(ctx)).length).toBe(0);
    expect(await import("node:fs/promises").then(fs => fs.readFile(ctx.file, "utf8"))).toBe(BEFORE);
  }, 120_000);

  it("stays held when the authority chain has a gap", async () => {
    const ctx = await seed({ chainGap: true });
    expect(await isQaRemediationPreparationSuperseded(db, parseQaRemediationPreparation(ctx.preparation), { writeMarker: false })).toBe(false);
    await expect(syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry")).rejects.toThrow();
    expect((await markerRows(ctx)).length).toBe(0);
  }, 120_000);

  it("stays held when a running producer heartbeat backs the reservation", async () => {
    const ctx = await seed({ runningProducerHeartbeat: true });
    expect(await isQaRemediationPreparationSuperseded(db, parseQaRemediationPreparation(ctx.preparation), { writeMarker: false })).toBe(false);
    await expect(syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry")).rejects.toThrow();
    expect((await markerRows(ctx)).length).toBe(0);
  }, 120_000);

  it("stays held when an unsettled producer heartbeat backs the reservation", async () => {
    const ctx = await seed({ unsettledProducerHeartbeat: true });
    expect(await isQaRemediationPreparationSuperseded(db, parseQaRemediationPreparation(ctx.preparation), { writeMarker: false })).toBe(false);
    await expect(syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry")).rejects.toThrow();
    expect((await markerRows(ctx)).length).toBe(0);
  }, 120_000);

  it("stays held when a queued refire wake carries the reservation's refire key", async () => {
    const ctx = await seed({ queuedRefireWake: true });
    expect(await isQaRemediationPreparationSuperseded(db, parseQaRemediationPreparation(ctx.preparation), { writeMarker: false })).toBe(false);
    await expect(syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry")).rejects.toThrow();
    expect((await markerRows(ctx)).length).toBe(0);
  }, 120_000);

  it("stays held when the reserved file already equals the after content", async () => {
    const ctx = await seed({ fileAlreadyAfter: true });
    expect(await isQaRemediationPreparationSuperseded(db, parseQaRemediationPreparation(ctx.preparation), { writeMarker: false })).toBe(false);
    await expect(syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry")).rejects.toThrow();
    expect((await markerRows(ctx)).length).toBe(0);
  }, 120_000);

  it("stays held while the run version still equals the reservation version (no resume yet)", async () => {
    // known limit: operator resume 가 버전을 옮기기 전까지 그대로 held.
    const ctx = await seed();
    await db.update(workflowRuns).set({ dispatchAuthorityVersion: 2, status: "running", completedAt: null })
      .where(eq(workflowRuns.id, ctx.workflowRunId));
    await db.delete(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.workflowRunId, ctx.workflowRunId));
    expect(await isQaRemediationPreparationSuperseded(db, parseQaRemediationPreparation(ctx.preparation), { writeMarker: false })).toBe(false);
    await expect(syncWorkflowRunState(db, ctx.workflowRunId, "workflow_retry")).rejects.toThrow();
    expect((await markerRows(ctx)).length).toBe(0);
  }, 120_000);
});
