// [purpose] S1-6 — terminalSource 종료(workflow-step actual-drain release)에서도 등록 재시도가 정확히
//   한 번 스케줄되는지 검증한다. 시드는 실제 형태: step running/failed, issue blocked.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agentWakeupRequests, agents, companies, heartbeatRuns, instanceSettings, issueWorkProducts, issues,
  missions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import type { Db } from "@paperwork/db";
import { executeSpy, startWikiLessonFixture, successfulAdapterResult, waitForIssueStatus,
  waitForRunTerminal, type WikiLessonFixture } from "./helpers/heartbeat-wiki-lesson-fixture.js";
import { createTerminalReleaseManifest, readTerminalReleaseAcknowledgment, writeTerminalReleaseManifest,
  TERMINAL_RELEASE_ACK_EVENT_TYPE, TERMINAL_RELEASE_EVENT_TYPE, type TerminalReleaseManifest,
  type TerminalReleaseObligationInput } from "../services/heartbeat-terminal-release-continuation.js";
import type { HeartbeatActualDrainIdentity } from "../services/heartbeat-actual-drain.js";
import { WORK_PRODUCT_REGISTRATION_RETRY_REQUIRED_ACTION } from "../services/heartbeat-wp-registration-retry.js";
import { workflowService } from "../services/workflow/engine.js";

let db!: Db;
let fixture!: WikiLessonFixture;
type World = Awaited<ReturnType<typeof seedWorld>>;
type SeededTerminal = { w: World; heartbeatRunId: string; continuationId: string; retryEffectKey: string | null; manifest: TerminalReleaseManifest };

/** company/agent/mission/2-step workflow/producer issue 를 실제 형태로 시드한다. plainIssue 는 워크플로우 연결이 없는 비종말(non-terminal) 종료용 이슈를 만든다. */
async function seedWorld(options: { singleStep?: boolean; plainIssue?: boolean } = {}) {
  const { singleStep = false, plainIssue = false } = options;
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), produceIssueId = randomUUID();
  const workflowId = randomUUID(), workflowRunId = randomUUID(), produceStepRunId = randomUUID(), laterStepRunId = randomUUID();
  const missionOutputRoot = `/tmp/regretry/${companyId}/produced_work/missions/${missionId}`;
  await db.insert(companies).values({ id: companyId, name: "RegRetry Co", status: "active",
    issuePrefix: `RR${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
    workProductRoot: `/tmp/regretry/${companyId}/produced_work` });
  await db.insert(agents).values({ id: agentId, companyId, name: "RegRetry Producer", role: "writer", status: "active",
    adapterType: "codex_local", adapterConfig: { promptTemplate: "Produce the deliverable." },
    runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2 } }, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "regretry mission", status: "active" });
  await db.insert(issues).values({ id: produceIssueId, companyId, missionId, identifier: `RR-${missionId.slice(0, 6)}`,
    title: "Produce workflow deliverable", status: "todo", assigneeAgentId: agentId, originKind: "workflow_execution", ...(plainIssue ? {} : { originRunId: workflowRunId }) });
  if (plainIssue) return { companyId, agentId, missionId, produceIssueId, workflowRunId, produceStepRunId, missionOutputRoot };
  const steps = singleStep ? [{ id: "produce", name: "Produce", type: "agent", agentId, dependencies: [] }]
    : [{ id: "produce", name: "Produce", type: "agent", agentId, dependencies: [] },
      { id: "later", name: "Later", type: "agent", agentId, dependencies: ["produce"] }];
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "regretry wf", stepsJson: steps });
  await db.insert(workflowRuns).values({ id: workflowRunId, companyId, workflowId, missionId, status: "running", triggeredBy: "test" });
  await db.insert(workflowStepRuns).values({ id: produceStepRunId, workflowRunId, stepId: "produce", issueId: produceIssueId,
    status: "running", startedAt: new Date(), executionGeneration: 0, retryCount: 0, iterationIndex: 0, metadata: {} });
  if (!singleStep) await db.insert(workflowStepRuns).values({ id: laterStepRunId, workflowRunId, stepId: "later", status: "pending",
    executionGeneration: 0, retryCount: 0, iterationIndex: 0, metadata: {} });
  return { companyId, agentId, missionId, produceIssueId, workflowRunId, produceStepRunId, missionOutputRoot };
}

/** 게이트가 실행 주인을 해제한 뒤의 내구 상태(v1 run + completed wake + manifest + actual-drain 영수증)를 시드한다. */
async function seedTerminalWorld(options: { withRetry?: boolean } = {}): Promise<SeededTerminal> {
  const w = await seedWorld({ singleStep: true });
  const heartbeatRunId = randomUUID(), wakeupRequestId = randomUUID(), now = new Date();
  await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId: w.companyId, agentId: w.agentId, source: "workflow",
    reason: "workflow_step_runnable", status: "completed", missionId: w.missionId, issueId: w.produceIssueId,
    workflowRunId: w.workflowRunId, workflowStepRunId: w.produceStepRunId, workflowExecutionGeneration: 0, runId: heartbeatRunId, payload: {} });
  await db.insert(heartbeatRuns).values({ id: heartbeatRunId, companyId: w.companyId, agentId: w.agentId, issueId: w.produceIssueId,
    wakeupRequestId, invocationSource: "on_demand", status: "succeeded", finalizationVersion: 1, executionScopeKind: "workflow_step",
    workflowStepRunId: w.produceStepRunId, workflowExecutionGeneration: 0, executionEpoch: 0, executionToken: randomUUID(), executorOwnerId: "default",
    executorOwnerLeaseEpoch: 1, executorOwnerLeaseToken: randomUUID(), executorOwnerReleasedAt: now, terminalOutcome: "succeeded",
    terminalDecisionSource: "adapter_success", processPid: null, startedAt: now, finishedAt: now, settledAt: now,
    resultJson: { retained: heartbeatRunId }, retryOfRunId: null, processLossRetryCount: 0 });
  await db.update(workflowStepRuns).set({ dispatchOwnerHeartbeatRunId: heartbeatRunId, dispatchOwnerWakeupRequestId: wakeupRequestId })
    .where(eq(workflowStepRuns.id, w.produceStepRunId));
  await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, w.produceIssueId));
  await db.insert(activityLog).values({ companyId: w.companyId, actorType: "system", actorId: "heartbeat",
    action: "issue.artifact_work_product_missing_auto_blocked", entityType: "issue", entityId: w.produceIssueId,
    agentId: w.agentId, runId: heartbeatRunId, details: { previousStatus: "in_progress", nextStatus: "blocked", reason: "missing_work_product_registration", attempt: 1, budget: 1, recoveryAction: "registration_retry_queued" } });
  const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, heartbeatRunId));
  const identity: HeartbeatActualDrainIdentity = { companyId: w.companyId, missionId: w.missionId,
    workflowRunId: w.workflowRunId, dispatchAuthorityVersion: 0, workflowStepRunId: w.produceStepRunId, stepId: "produce",
    issueId: w.produceIssueId, heartbeatRunId, wakeupRequestId, executionGeneration: 0, retryCount: 0, iterationIndex: 0,
    executionScopeKind: "workflow_step", executionEpoch: 0, executionToken: run!.executionToken!, executorOwnerId: "default",
    ownerLeaseEpoch: 1, ownerLeaseToken: run!.executorOwnerLeaseToken!, retryOfRunId: null, processLossRetryCount: 0, ancestry: { rootHeartbeatRunId: heartbeatRunId, rootWakeupRequestId: wakeupRequestId } };
  const obligations: TerminalReleaseObligationInput[] = [
    { stage: "issue_promotion", action: { kind: "promote_issue_wakes", companyId: w.companyId, issueId: w.produceIssueId } },
    { stage: "workflow_evidence_sync", action: { kind: "sync_issue", companyId: w.companyId, issueId: w.produceIssueId } }];
  if (options.withRetry !== false) obligations.push({ stage: "workflow_evidence_sync",
    action: { kind: "work_product_registration_retry", companyId: w.companyId, issueId: w.produceIssueId, agentId: w.agentId, missionId: w.missionId, attempt: 1, requiredAction: WORK_PRODUCT_REGISTRATION_RETRY_REQUIRED_ACTION } });
  obligations.push({ stage: "issue_promotion", action: { kind: "promote_agent_queue", companyId: w.companyId, agentId: w.agentId } },
    { stage: "workflow_evidence_sync", action: { kind: "reevaluate_source" } });
  const manifest = createTerminalReleaseManifest(identity, w.agentId, obligations);
  const written = await db.transaction(tx => writeTerminalReleaseManifest(tx, manifest));
  await db.insert(workflowTransitionEvents).values({ companyId: w.companyId, missionId: w.missionId,
    workflowRunId: w.workflowRunId, workflowStepRunId: w.produceStepRunId, issueId: w.produceIssueId, wakeupRequestId: null,
    heartbeatRunId, dispatchOwnerHeartbeatRunId: heartbeatRunId, executorOwnerId: "default", executionGeneration: 0,
    eventType: "heartbeat_actual_drained_v1", layer: "heartbeat", reason: "actual_adapter_settled_and_cleaned", reasonCode: "actual_drain_observed",
    idempotencyKey: `heartbeat-actual-drained:v1:${heartbeatRunId}:${manifest.source.identityDigest}`,
    payload: { schemaVersion: "workflow.heartbeat-actual-drain.v1", identity, actual: { outcome: "fulfilled", observedAt: new Date().toISOString() }, cleanup: { runtimeServicesRelease: { called: true, succeeded: true }, heartbeatSettlement: { called: true, succeeded: true }, resources: { workspaceOperationsSettled: true, runtimeServicesStopped: true, missionRuntimeIdle: true } } } });
  const retry = manifest.obligations.find(item => item.action.kind === "work_product_registration_retry") ?? null;
  return { w, heartbeatRunId, continuationId: written.eventId, retryEffectKey: retry?.effectKey ?? null, manifest };
}

const retryWakes = (w: World) => db.select().from(agentWakeupRequests)
  .where(and(eq(agentWakeupRequests.companyId, w.companyId), eq(agentWakeupRequests.reason, "work_product_registration_retry")));
const drain = (eventId: string) => fixture.heartbeat.recoverTerminalReleaseContinuation(eventId);
const continuationFor = (w: World, heartbeatRunId: string) => db.select().from(workflowTransitionEvents).where(and(
  eq(workflowTransitionEvents.companyId, w.companyId), eq(workflowTransitionEvents.heartbeatRunId, heartbeatRunId), eq(workflowTransitionEvents.eventType, TERMINAL_RELEASE_EVENT_TYPE)));

async function pollFor<T>(probe: () => Promise<T>, predicate: (value: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 80; i += 1) {
    const value = await probe();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** 생산자(producer) run 을 실제 웨이크 경로로 시작한다. */
async function wakeProducerRun(w: World) {
  const wakeContext = { issueId: w.produceIssueId, missionId: w.missionId, workflowRunId: w.workflowRunId, workflowStepRunId: w.produceStepRunId };
  return fixture.heartbeat.wakeup(w.agentId, { source: "assignment", triggerDetail: "system",
    reason: "workflow_step_runnable", payload: wakeContext, contextSnapshot: wakeContext });
}

/** 비종말(non-terminal) 종료는 오늘과 같은 legacy 레인(플래그 off)에서 재현한다. */
async function setFinalizationFlag(enabled: boolean) {
  await db.delete(instanceSettings);
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: {
    enableHeartbeatFinalizationV1: enabled, enableRunTerminalBoundaryV1: enabled } } as never);
}

describe("terminal release work-product registration retry", () => {
  beforeAll(async () => {
    fixture = await startWikiLessonFixture("regretry-");
    db = fixture.db;
    await setFinalizationFlag(true);
  }, 120_000);

  afterEach(async () => {
    executeSpy.mockReset();
    executeSpy.mockImplementation(async () => ({ ...successfulAdapterResult(), exitCode: 1, errorMessage: "cleanup" }));
    await fixture.cleanupBetweenTests();
  });

  afterAll(async () => { await fixture?.cleanup(); });
  it("a: enqueues exactly one registration retry wake and completes the step through the normal path", async () => {
    const w = await seedWorld();
    // [경합 제거] run 시작 전에 두 동작을 정한다: 첫 호출은 등록 누락+에이전트 정지(파킹)이고 이후 호출은 모두 등록한다 — 파킹 중 in-band drain 은 재시도 웨이크를 큐 행(runId=null)으로만 남긴다.
    executeSpy.mockImplementationOnce(async () => { await db.update(agents).set({ status: "paused" }).where(eq(agents.id, w.agentId)); return successfulAdapterResult(); });
    executeSpy.mockImplementation(async ({ runId }: { runId: string }) => {
      await db.insert(issueWorkProducts).values({ companyId: w.companyId, issueId: w.produceIssueId, type: "file", provider: "local",
        title: "report.md", status: "active", isPrimary: true, url: `${w.missionOutputRoot}/runs/${runId}/steps/produce/report.md`, createdByRunId: runId });
      return successfulAdapterResult();
    });
    const run = await wakeProducerRun(w);
    expect((await waitForRunTerminal(fixture.heartbeat, run!.id)).status).toBe("succeeded");
    await waitForIssueStatus(db, w.produceIssueId, "blocked");
    // 워크플로우 동기화(웨이크 이전): blocked 이슈가 step 을 failed 로 매핑해도 카운터와 dispatch owner 는 유지된다.
    await workflowService.syncRunStatusForIssue(db, w.produceIssueId, "heartbeat_promotion");
    const [synced] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.produceStepRunId));
    expect(synced?.status).toBe("failed");
    expect(synced?.dispatchOwnerHeartbeatRunId).toBe(run!.id);
    expect(synced).toMatchObject({ executionGeneration: 0, retryCount: 0, iterationIndex: 0 });  // 시도 카운터 유지
    const [continuation] = await continuationFor(w, run!.id);
    expect(continuation).toBeDefined();  // terminalSource 종료의 manifest
    await pollFor(() => retryWakes(w), rows => rows.length === 1, "parked retry wake");  // [경합 제거] un-pause 전에 파킹된 큐 행이 커밋됐는지 기다린다 — resume 이 빈 큐를 보면 행이 방치된다.
    await db.update(agents).set({ status: "active" }).where(eq(agents.id, w.agentId));  // [파킹 해제]
    await fixture.heartbeat.resumeQueuedRuns(w.agentId);  // 큐 재개: 파킹된 재시도 웨이크의 run 승격
    // settle 경로가 영수증 직후 스스로 drain 을 돌리므로(in-band), 웨이크는 유계 폴링으로 기다린다.
    const wakes = await pollFor(() => retryWakes(w), rows => rows.length === 1 && rows[0]!.runId !== null, "registration retry wake");
    const retryRunId = wakes[0]!.runId!;
    const starts = await db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, w.produceIssueId), eq(activityLog.action, "issue.execution_started"), eq(activityLog.runId, retryRunId)));
    expect(starts).toHaveLength(1);
    expect((starts[0]!.details as { previousStatus: string }).previousStatus).toBe("blocked");  // blocked 입장 허용
    expect((await waitForRunTerminal(fixture.heartbeat, retryRunId)).status).toBe("succeeded");
    expect((await waitForIssueStatus(db, w.produceIssueId, "done")).executionRunId).toBeNull();
    // 워크플로우 동기화(웨이크 이후): 정상 경로로 step 이 완결된다.
    await workflowService.syncRunStatusForIssue(db, w.produceIssueId, "heartbeat_promotion");
    const [completed] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.produceStepRunId));
    expect(completed?.status).toBe("completed");
    expect((await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, w.companyId), eq(heartbeatRuns.issueId, w.produceIssueId))))).toHaveLength(2);
    // 첫 재시도 run 종료 후 재드레인: 웨이크는 여전히 정확히 하나다.
    await drain(continuation!.id);
    expect(await retryWakes(w)).toHaveLength(1);
  }, 60_000);

  it("b: replays, crash recovery and a skipped wake row keep one wake in total", async () => {
    executeSpy.mockImplementation(async () => successfulAdapterResult());
    const t = await seedTerminalWorld();
    await drain(t.continuationId);
    await drain(t.continuationId);  // replay: the existing row is acknowledged, no new wake
    expect(await retryWakes(t.w)).toHaveLength(1);
    // enqueue 와 ack 사이 충돌: 존재하던 ack 행을 지우고 재드레인해도 새 웨이크는 없다.
    expect((await readTerminalReleaseAcknowledgment(db, t.continuationId, t.retryEffectKey!)).kind).toBe("acknowledged");
    await db.delete(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.eventType, TERMINAL_RELEASE_ACK_EVENT_TYPE),
      eq(workflowTransitionEvents.correlationId, t.continuationId)));
    await drain(t.continuationId);
    expect(await retryWakes(t.w)).toHaveLength(1);
    expect((await readTerminalReleaseAcknowledgment(db, t.continuationId, t.retryEffectKey!)).kind).toBe("acknowledged");
    // 첫 재시도 run 이 끝난 뒤 재드레인: 여전히 하나.
    await waitForRunTerminal(fixture.heartbeat, (await retryWakes(t.w))[0]!.runId!);
    await drain(t.continuationId);
    expect(await retryWakes(t.w)).toHaveLength(1);
    // skipped 웨이크 행: 처리된 것으로 간주해 ack 하고 새로 만들지 않는다.
    const s = await seedTerminalWorld();
    await db.insert(agentWakeupRequests).values({ companyId: s.w.companyId, agentId: s.w.agentId, issueId: s.w.produceIssueId,
      source: "on_demand", reason: "work_product_registration_retry", status: "skipped",
      idempotencyKey: `wp-registration-retry:${s.w.produceIssueId}:1`, requestedByActorType: "system",
      requestedByActorId: "heartbeat", finishedAt: new Date(), payload: {} });
    await drain(s.continuationId);
    const sWakes = await retryWakes(s.w);
    expect(sWakes).toHaveLength(1);
    expect(sWakes[0]!.status).toBe("skipped");
    expect((await readTerminalReleaseAcknowledgment(db, s.continuationId, s.retryEffectKey!)).kind).toBe("acknowledged");
  }, 60_000);

  it("c: a second miss on the same issue creates no obligation and keeps today's escalation", async () => {
    const w = await seedWorld();
    executeSpy.mockImplementation(async () => successfulAdapterResult());
    const run = await wakeProducerRun(w);
    await waitForIssueStatus(db, w.produceIssueId, "blocked");
    const [continuation] = await continuationFor(w, run!.id);
    await drain(continuation!.id);
    const [retryWake] = await pollFor(() => retryWakes(w), rows => rows.length === 1, "registration retry wake");
    await waitForRunTerminal(fixture.heartbeat, retryWake!.runId!);
    await waitForIssueStatus(db, w.produceIssueId, "blocked");
    const blocks = await db.select().from(activityLog).where(and(eq(activityLog.entityId, w.produceIssueId),
      eq(activityLog.action, "issue.artifact_work_product_missing_auto_blocked")));
    expect(blocks).toHaveLength(2);
    expect((blocks[1]!.details as { recoveryAction?: string }).recoveryAction).toBeUndefined();
    const [retryManifest] = await continuationFor(w, retryWake!.runId!);
    expect(retryManifest).toBeDefined();  // 두 번째 종료의 manifest
    const manifest = retryManifest!.payload as TerminalReleaseManifest;
    expect(manifest.obligations.some(item => item.action.kind === "work_product_registration_retry")).toBe(false);
    expect(await retryWakes(w)).toHaveLength(1);
  }, 60_000);

  it("d: existing live wake coverage acknowledges the obligation without adding a wake", async () => {
    const t = await seedTerminalWorld();
    await db.insert(agentWakeupRequests).values({ companyId: t.w.companyId, agentId: t.w.agentId, issueId: t.w.produceIssueId,
      source: "assignment", reason: "workflow_step_runnable", status: "queued", missionId: t.w.missionId,
      workflowRunId: t.w.workflowRunId, workflowStepRunId: t.w.produceStepRunId, workflowExecutionGeneration: 0, payload: {} });
    await drain(t.continuationId);
    expect(await retryWakes(t.w)).toHaveLength(0);
    expect((await readTerminalReleaseAcknowledgment(db, t.continuationId, t.retryEffectKey!)).kind).toBe("acknowledged");
  });

  it("e: an issue that left the manifest mission holds the obligation", async () => {
    const t = await seedTerminalWorld();
    const otherMissionId = randomUUID();
    await db.insert(missions).values({ id: otherMissionId, companyId: t.w.companyId, ownerAgentId: t.w.agentId, title: "other mission", status: "active" });
    await db.update(issues).set({ missionId: otherMissionId }).where(eq(issues.id, t.w.produceIssueId));
    const result = await drain(t.continuationId);
    expect(result).toMatchObject({ kind: "held" });
    expect((result as { reason: string }).reason).toContain("terminal_registration_retry");
    expect(await retryWakes(t.w)).toHaveLength(0);
    expect((await readTerminalReleaseAcknowledgment(db, t.continuationId, t.retryEffectKey!)).kind).toBe("pending");
  });

  it("f: an old manifest without the new kind keeps today's drain behavior", async () => {
    const t = await seedTerminalWorld({ withRetry: false });
    expect(await drain(t.continuationId)).toMatchObject({ kind: "held" });
    for (const obligation of t.manifest.obligations) {
      expect(await readTerminalReleaseAcknowledgment(db, t.continuationId, obligation.effectKey)).toMatchObject({ kind: "pending" });
    }
    expect(await retryWakes(t.w)).toHaveLength(0);
  });

  it("g: the non-terminal exit still flushes exactly one registration retry wake as today", async () => {
    await setFinalizationFlag(false);
    try {
      const w = await seedWorld({ plainIssue: true });
      executeSpy.mockImplementation(async () => successfulAdapterResult());
      const run = await fixture.heartbeat.invoke(w.agentId, "on_demand", { issueId: w.produceIssueId, missionId: w.missionId }, "manual", { actorType: "system", actorId: "test-suite" });
      expect((await waitForRunTerminal(fixture.heartbeat, run!.id)).status).toBe("succeeded");
      await waitForIssueStatus(db, w.produceIssueId, "blocked");
      const wakes = await pollFor(() => retryWakes(w), rows => rows.length === 1, "registration retry wake");
      expect(wakes[0]!.idempotencyKey).toBe(`wp-registration-retry:${w.produceIssueId}:1`);
    } finally {
      await setFinalizationFlag(true);
    }
  }, 60_000);

  it("h: superseded sources are acknowledged without a wake row or a run", async () => {
    const stepId = (t: SeededTerminal) => eq(workflowStepRuns.id, t.w.produceStepRunId);
    const cases: Array<[string, (t: SeededTerminal) => Promise<void>]> = [
      ["step retried", async t => { await db.update(workflowStepRuns).set({ retryCount: 1 }).where(stepId(t)); }],
      ["step completed", async t => { await db.update(workflowStepRuns).set({ status: "completed" }).where(stepId(t)); }],
      ["issue done", async t => { await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, t.w.produceIssueId)); }],
      ["issue cancelled", async t => { await db.update(issues).set({ status: "cancelled", cancelledAt: new Date() }).where(eq(issues.id, t.w.produceIssueId)); }],
      ["finalized failed advanced the step generation", async t => { await db.update(workflowStepRuns).set({ status: "failed", executionGeneration: 1 }).where(stepId(t)); }],
    ];
    for (const [name, mutate] of cases) {
      const t = await seedTerminalWorld();
      await mutate(t);
      await drain(t.continuationId);
      expect(await retryWakes(t.w), name).toHaveLength(0);
      expect((await readTerminalReleaseAcknowledgment(db, t.continuationId, t.retryEffectKey!)), name).toMatchObject({ kind: "acknowledged" });
      const runs = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, t.w.companyId), eq(heartbeatRuns.issueId, t.w.produceIssueId)));
      expect(runs.map(row => row.id), name).toEqual([t.heartbeatRunId]);
    }
  });
});
