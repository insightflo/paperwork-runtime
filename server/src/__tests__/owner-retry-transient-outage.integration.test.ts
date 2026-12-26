// server/src/__tests__/owner-retry-transient-outage.integration.test.ts
//
// [S2-5 bounded transient-outage retry] 5시간+ 무-reset 429 장애에서 grace auto retry 1회가
//   실패한 뒤 감독이 `owner_action_decision_already_applied` 만 반복하며 침묵하던 상태의 회귀 테스트.
//   계약(brief s2-5-outage-retry-bound):
//   1) already-applied 분기에서 최근 실패가 transient provider 오류고 20분이 지났으면 같은 native
//      resume 을 새 generation 키로 재발사한다(claim-then-dispatch, 최대 4 generation).
//   2) bound 소진 + 마지막 실패도 transient 면 미션당 정확히 1장의 사람 카드(episode 마커 claim)를
//      기존 dead-target 에스컬레이션으로 올린다. escalation 이 카드를 못 만들면 claim 을 푼다.
//   3) claimed-but-not-dispatched generation 은 다음 틱에 같은 키로 재발사한다(세대 소모 없음).
//   4) 비-transient 실패·producer rework·명시적 owner 결정은 기존 동작 유지.
//   두 파트: (A) 모듈 레벨 — phase 함수를 임베디드 PG 상태 시드로 직접 호출(빠른 회귀),
//   (B) heartbeat 엔진 + 감독 전체를 리플레이 픽스처로 구동하는 통합(장애 ≥ bound).
//   [시계] 시드/실행은 실제 시계, 장애 tick 축은 fake Date(performance.now 폴링) — provider-outage-replay
//   픽스처 규약과 동일. 성공 run 은 run 자신의 신원으로 workflow API 를 통해 결과를 제출한다.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issues,
  missions,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import { heartbeatService } from "../services/heartbeat.ts";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { globalProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import { PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS } from "../services/heartbeat-overload-backoff.js";
import { dispatchSourceIssueNativeResume } from "../services/workflow/source-issue-native-resume.js";
import { recoverTerminalUnsettledRuns } from "../services/heartbeat-finalization/recovery.js";
import { missionService } from "../services/missions.js";
import { issueService } from "../services/issues.js";
import { registerWorkflowArtifactWithStorage } from "../services/workflow/registered-artifact-storage.js";
import { completeWorkflowIssue } from "../services/workflow/agent-api.js";
import { syncWorkflowCompletionAfterFinalization } from "../services/workflow/completion-finalization-sync.js";
import { workflowService } from "../services/workflow/engine.js";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";

const executeSpy = vi.fn();
const originalPaperclipHome = process.env.PAPERCLIP_HOME;
const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));

const PRIMARY = { adapterType: "codex_local", provider: "zhipu", model: "glm-4.6" };
const NO_FALLBACK_CONFIG = { command: "codex", provider: PRIMARY.provider, model: PRIMARY.model };
const plain429 = "429 provider_rate_limited: Rate limit reached for requests";
const permanent401 = "401 provider_auth_failed: invalid api key";

function adapterFailureResult(errorText: string, errorCode: string) {
  return {
    exitCode: 1, signal: null, timedOut: false,
    errorMessage: errorText, errorCode,
    usage: null, provider: "test", model: "test-model", resultJson: null, runtimeServices: [],
  };
}
function adapterSuccessResult() {
  return {
    exitCode: 0, signal: null, timedOut: false, errorMessage: null,
    usage: null, provider: "test", model: "test-model", resultJson: null, runtimeServices: [],
  };
}

/** 어댑터는 Date.now() 로 "지금 usable 한가"만 판단한다 — outageEnd 전엔 무-reset 429, 이후 성공. */
function installPlainOutageAdapter(outageEndMs: number, failureCode = "provider_rate_limited") {
  executeSpy.mockImplementation(async (ctx: { runId?: string; agent?: { id?: string } }) => {
    if (Date.now() >= outageEndMs) {
      if (!ctx.runId || !ctx.agent?.id) throw new Error("stub submission: missing run/agent identity");
      await submitRunResultThroughWorkflowApi(ctx.runId, ctx.agent.id);
      return adapterSuccessResult();
    }
    return adapterFailureResult(failureCode === "provider_rate_limited" ? plain429 : permanent401, failureCode);
  });
}

let db!: Db;
let instance: EmbeddedPostgresInstance | null = null;
let dataDir = "";
let nowMs = 0;

function at(ms: number): number {
  nowMs = ms;
  vi.setSystemTime(new Date(ms));
  return ms;
}
function beginScenario(): number {
  nowMs = Date.now();
  return nowMs;
}
function beginOutageClock(startAtMs: number): void {
  vi.useFakeTimers({ toFake: ["Date"], now: startAtMs });
  nowMs = startAtMs;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function pollWithAction(action: () => Promise<unknown>, read: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    await action();
    if (await read()) return;
    if (performance.now() >= deadline) throw new Error(`poll timeout: ${label}`);
    await sleep(25);
  }
}

async function submitRunResultThroughWorkflowApi(runId: string, agentId: string): Promise<void> {
  const [run] = await db.select({ issueId: heartbeatRuns.issueId }).from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, runId));
  if (!run?.issueId) throw new Error(`stub submission: run ${runId} has no issue`);
  const issue = await issueService(db).getById(run.issueId);
  if (!issue) throw new Error(`stub submission: issue ${run.issueId} not found`);
  const actor = { actorType: "agent" as const, actorId: agentId, agentId, runId };
  await issueService(db).assertCheckoutOwner(issue.id, agentId, runId);
  await registerWorkflowArtifactWithStorage({
    db, issue, actor,
    data: { type: "preview_url", url: `https://example.test/transient-outage/${runId}`, title: "transient outage result" },
  });
  const updated = await completeWorkflowIssue({ db, issue, actor, data: {}, deferWorkflowSync: true });
  await syncWorkflowCompletionAfterFinalization({
    issueId: updated.id,
    finalizeLinkedRuns: () => heartbeatService(db).finalizeLinkedRunsForIssueStatus({
      issueId: updated.id,
      companyId: updated.companyId,
      status: "done",
      linkedRunIds: [issue.checkoutRunId, issue.executionRunId, runId],
    }),
    syncWorkflowRun: () => workflowService.syncRunStatusForIssue(db, updated.id, "workflow_agent_api"),
  });
}

// ─────────────────────────────── 공통 픽스처 헬퍼 ───────────────────────────────

interface MissionFixture {
  companyId: string;
  missionId: string;
  ownerAgentId: string;
  workerAgentId: string;
  issueIds: string[];
  stepRunIds: string[];
  workflowRunId: string;
}

async function seedOutageMission(db: Db, label: string, stepCount: number, adapterConfig: Record<string, unknown>): Promise<MissionFixture> {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const workerAgentId = randomUUID();
  const missionId = randomUUID();
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  const now = new Date(nowMs || Date.now());
  await db.insert(companies).values({
    id: companyId,
    name: `Transient outage ${label}`,
    status: "active",
    issuePrefix: `TO${companyId.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: `${label} owner`, role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: workerAgentId, companyId, name: `${label} worker`, role: "engineer", status: "active", adapterType: "codex_local", adapterConfig, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${label} mission`, status: "active" });
  const steps = Array.from({ length: stepCount }, (_, index) => ({
    id: `execute-${index}`, name: `Execute ${index}`, type: "agent", agentId: workerAgentId, dependencies: [],
  }));
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, name: `${label} flow`, stepsJson: steps,
  });
  await db.insert(workflowRuns).values({ id: workflowRunId, workflowId, companyId, missionId, status: "running", triggeredBy: "test", startedAt: now });
  const issueIds: string[] = [];
  const stepRunIds: string[] = [];
  for (let index = 0; index < stepCount; index++) {
    const issueId = randomUUID();
    const stepRunId = randomUUID();
    issueIds.push(issueId);
    stepRunIds.push(stepRunId);
    await db.insert(issues).values({
      id: issueId, companyId, missionId, identifier: `${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}-${index}`,
      title: `${label} outage step ${index}`, status: "in_progress", assigneeAgentId: workerAgentId,
      originKind: "workflow_execution", originRunId: workflowRunId,
      startedAt: now, createdAt: now, updatedAt: now,
    });
    await db.insert(workflowStepRuns).values({
      id: stepRunId, workflowRunId, stepId: `execute-${index}`, issueId, status: "running", iterationIndex: 0, startedAt: now,
    });
  }
  return { companyId, missionId, ownerAgentId, workerAgentId, issueIds, stepRunIds, workflowRunId };
}

/** [수동 run 금지] 초기 진입도 엔진 자체 invoke(enqueueWakeup → claim) 경로로만 만든다. */
async function invokeIssue(db: Db, mission: MissionFixture, issueIndex: number): Promise<string> {
  const heartbeat = heartbeatService(db);
  const run = await heartbeat.invoke(
    mission.workerAgentId, "on_demand",
    { taskKey: `issue:${mission.issueIds[issueIndex]}`, issueId: mission.issueIds[issueIndex] },
    "manual", { actorType: "system", actorId: "test-suite" },
  );
  expect(run).toBeTruthy();
  return run!.id;
}

async function waitAgentSettled(db: Db, agentId: string): Promise<void> {
  const deadline = performance.now() + 20_000;
  let previous = -1;
  let stableSince: number | null = null;
  for (;;) {
    const rows = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status })
      .from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    const live = rows.filter((row) => row.status === "claimed" || row.status === "running").length;
    const signature = live * 100 + rows.length;
    const now = performance.now();
    if (live === 0 && signature === previous) {
      if (stableSince === null) stableSince = now;
      else if (now - stableSince >= 400) return;
    } else {
      stableSince = null;
    }
    previous = signature;
    if (now >= deadline) throw new Error(`poll timeout: agent ${agentId} settlement to stabilize`);
    await sleep(25);
  }
}

async function claimSweep(db: Db, agentId: string): Promise<void> {
  await heartbeatService(db).resumeQueuedRuns(agentId);
  await waitAgentSettled(db, agentId);
}

/** [advisor] 아직 시작되지 않은 queued run 의 createdAt/updatedAt 을 현재 fake 시각로 당긴다. */
async function alignQueuedRunTimestamps(db: Db, companyId: string): Promise<void> {
  const fakeNow = new Date(nowMs);
  await db.update(heartbeatRuns).set({ createdAt: fakeNow, updatedAt: fakeNow })
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.status, "queued"),
      lt(heartbeatRuns.createdAt, fakeNow),
    ));
}

/** [advisor:20분 게이트 실측] 소스 이슈의 최신 실패 run 타임스탬프를 fake 시계로 정렬한다.
 *  미정렬 시 fake 시각이 PG now() 보다 항상 앞서 20분 게이트가 항상 통과돼(사실상 미검증) 게이트가
 *  실제로 막는 순간을 만들 수 없다. startedAt/wake 행은 건드리지 않는다(계보 증명 보존). */
async function alignLatestFailedRunTimestamps(db: Db, companyId: string, issueId: string): Promise<void> {
  const [latest] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.issueId, issueId),
      inArray(heartbeatRuns.status, ["failed", "timed_out"]),
    ))
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(1);
  if (!latest) return;
  const fakeNow = new Date(nowMs);
  await db.update(heartbeatRuns)
    .set({ createdAt: fakeNow, finishedAt: fakeNow, updatedAt: fakeNow })
    .where(eq(heartbeatRuns.id, latest.id));
}

/** [ladder drain] queued run 의 machine-written providerBackoff.notBefore 로 fake 시계를 점프하며
 *  클레임 sweep 을 반복한다(회차당 1 시도 — 백오프 [2,5,10,20,20,20]분 소진). notBefore 없는
 *  queued run(wake run 등)은 즉시 클레임한다. sweep 상한 초과 시 실패(수렴 증명). */
async function drainLadders(db: Db, mission: MissionFixture, maxSweeps: number): Promise<void> {
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    const queued = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, mission.companyId), eq(heartbeatRuns.agentId, mission.workerAgentId), eq(heartbeatRuns.status, "queued")));
    if (queued.length === 0) return;
    const dues = queued
      .map((row) => {
        const contract = (row.contextSnapshot as { providerBackoff?: { notBefore?: unknown } } | null)?.providerBackoff;
        const notBefore = contract?.notBefore;
        return typeof notBefore === "string" ? Date.parse(notBefore) : Number.NaN;
      })
      .filter((value) => Number.isFinite(value));
    at(Math.max(nowMs + 1_000, dues.length > 0 ? Math.min(...dues) + 5_000 : nowMs));
    await claimSweep(db, mission.workerAgentId);
    await alignQueuedRunTimestamps(db, mission.companyId);
    await sleep(1_000);
  }
  throw new Error(`ladder drain did not converge within ${maxSweeps} sweeps`);
}

/** [prestart-cancel release 대기] attempt-unproven 취소 run 의 issue lock 해제/이전 상태 복원은
 *  followup promotion 으로 실시간 수초 더 진행된다 — 소스가 재적용 가능 상태(blocked/todo)로
 *  돌아올 때까지 실제 시계로 기다린다(fake 시각은 그대로 둔다). */
async function waitForSourceReapplyable(db: Db, mission: MissionFixture, issueIndex: number): Promise<void> {
  const deadline = performance.now() + 20_000;
  for (;;) {
    const issue = await readIssue(db, mission.issueIds[issueIndex]!);
    if (issue.status !== "in_progress") return;
    if (performance.now() >= deadline) return;
    await sleep(200);
  }
}

/** [라이브 동등성] 회복 레인이 종단-미정산 v1 run 을 정산한 뒤 감독한다 — 정산되지 않은 실패 run 은
 *  native resume dispatch 를 wake_rejected 로 막는다(lifecycleInFlight). */
async function superviseTick(db: Db, mission: MissionFixture) {
  await recoverTerminalUnsettledRuns(db, new Date(nowMs));
  const result = await missionService(db, { onOwnerDecisionRetrySourceIssueApplied: productionRetrySourceIssueCallback(db) })
    .runMainExecutorSupervision({
      missionId: mission.missionId,
      now: new Date(nowMs),
      staleAfterMinutes: 1,
      applySafeActions: true,
      applyOwnerDecisionActions: true,
      dispatchOwnerDecisionWakeups: true,
    });
  await waitAgentSettled(db, mission.workerAgentId);
  return result;
}

/** [시나리오 D와 동일한 production callback] app.ts:973 의 production callback 모양. */
function productionRetrySourceIssueCallback(db: Db) {
  return async (input: {
    mission: { companyId: string; id: string };
    ownerActionIssue: { id: string };
    sourceIssue: { id: string };
    targetAgentId: string;
    decisionCommentId?: string | null;
  }) => {
    const outcome = await dispatchSourceIssueNativeResume(db, {
      companyId: input.mission.companyId,
      issueId: input.sourceIssue.id,
      allowBlockedIssue: true,
      agentId: input.targetAgentId,
      ownerAction: {
        ownerActionIssueId: input.ownerActionIssue.id,
        missionId: input.mission.id,
        decisionCommentId: input.decisionCommentId ?? "",
      },
    });
    if (outcome.kind === "dispatched" || outcome.kind === "cap_override_applied") {
      return { status: "dispatched" as const, runId: outcome.workflowRunId };
    }
    if (outcome.kind === "already_in_flight" || outcome.kind === "cap_override_already_applied") {
      return { status: "workflow_already_dispatched" as const };
    }
    return { status: "not_requested" as const, runId: null, reason: (outcome as { reason?: unknown }).reason ?? null };
  };
}

/** [advisor:시계 정렬] 감독이 방금 만든 unblock owner action 의 createdAt 을 fake 시계축으로 옮긴다. */
async function alignUnblockOwnerActions(db: Db, mission: MissionFixture): Promise<number> {
  const aligned = new Date(nowMs);
  const updated = await db.update(issues).set({ createdAt: aligned, updatedAt: aligned }).where(and(
    eq(issues.companyId, mission.companyId),
    eq(issues.missionId, mission.missionId),
    eq(issues.originKind, "mission_main_executor_unblock"),
  )).returning({ id: issues.id });
  return updated.length;
}

/** [baseKey 실체 조회] owner action issue id 는 감독이 mint 한 것이라 미리 알 수 없다 — DB 에서 읽는다. */
async function unblockOwnerActionBaseKeys(db: Db, mission: MissionFixture): Promise<Map<string, string>> {
  const rows = await db.select({ id: issues.id, originId: issues.originId }).from(issues).where(and(
    eq(issues.companyId, mission.companyId),
    eq(issues.missionId, mission.missionId),
    eq(issues.originKind, "mission_main_executor_unblock"),
  ));
  return new Map(rows.map((row) => [
    row.id,
    `mission-owner-decision-wakeup:${mission.missionId}:${row.id}:${row.originId ?? "none"}:retry_source_issue`,
  ]));
}

type OperatorDecisionRow = typeof operatorDecisions.$inferSelect;
async function missionCards(db: Db, companyId: string, missionId: string): Promise<OperatorDecisionRow[]> {
  const rows = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
  return rows.filter((card) => (card.sourceContext as { missionId?: string | null } | null)?.missionId === missionId);
}
function humanInputCards(cards: OperatorDecisionRow[]): OperatorDecisionRow[] {
  return cards.filter((card) => card.sourceType === "mission_owner_human_input");
}
async function transientOutageCardMarkers(db: Db, companyId: string, missionId: string) {
  return db.select({
    id: workflowTransitionEvents.id, idempotencyKey: workflowTransitionEvents.idempotencyKey, createdAt: workflowTransitionEvents.createdAt,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.missionId, missionId),
    eq(workflowTransitionEvents.eventType, "mission_owner_transient_outage_card"),
  ));
}
async function generationMarkers(db: Db, companyId: string, baseKey: string) {
  const rows = await db.select({
    idempotencyKey: workflowTransitionEvents.idempotencyKey, toStatus: workflowTransitionEvents.toStatus,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    sql`${workflowTransitionEvents.idempotencyKey} like ${`${baseKey}:gen%`}`,
  ));
  return rows;
}
async function readIssue(db: Db, issueId: string) {
  const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
  return row!;
}
async function readStep(db: Db, stepRunId: string) {
  const [row] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
  return row!;
}
async function runsForAgent(db: Db, agentId: string) {
  return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)).orderBy(heartbeatRuns.createdAt);
}

beforeAll(async () => {
  const started = await startTempDatabase();
  db = createDb(started.connectionString);
  instance = started.instance;
  dataDir = started.dataDir;
  process.env.PAPERCLIP_HOME = path.join(dataDir, "paperclip-home");
  process.env.PAPERCLIP_INSTANCE_ID = "owner-retry-transient-outage-test";
  await db.insert(instanceSettings)
    .values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: true } })
    .onConflictDoNothing();
}, 120_000);

afterEach(() => {
  executeSpy.mockReset();
  globalUsageLimitGate.clear();
  globalProviderPacingTracker.clear();
  vi.useRealTimers();
});

afterAll(async () => {
  await pollWithAction(
    async () => undefined,
    async () => {
      const live = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(inArray(heartbeatRuns.status, ["queued", "claimed", "running"]));
      return live.length === 0;
    },
    10_000,
    "heartbeat runs to drain before teardown",
  ).catch(() => undefined);
  process.env.PAPERCLIP_HOME = originalPaperclipHome ?? (delete process.env.PAPERCLIP_HOME, undefined);
  process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId ?? (delete process.env.PAPERCLIP_INSTANCE_ID, undefined);
  await instance?.stop();
  if (dataDir) await fs.promises.rm(dataDir, { recursive: true, force: true });
});

// ───────────────────── Part A: 모듈 레벨 phase 테스트(임베디드 PG 시드) ─────────────────────

type TransientOutagePhaseModule = typeof import("../services/missions/owner-retry-transient-outage.js");

interface ModuleWorld {
  companyId: string;
  missionId: string;
  ownerAgentId: string;
  workerAgentId: string;
  sourceIssueId: string;
  ownerActionIssueId: string;
  baseKey: string;
}

/** phase 직접 호출용 최소 시드: company/agents/mission + blocked source + 열린 owner action + base dispatch 마커 + 실패 run. */
async function seedPhaseWorld(db: Db, label: string, clockStartMs: number): Promise<ModuleWorld> {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const workerAgentId = randomUUID();
  const missionId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: `${label} phase world`, status: "active",
    issuePrefix: `PW${companyId.replace(/-/g, "").slice(0, 8).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: `${label} owner`, role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: workerAgentId, companyId, name: `${label} worker`, role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${label} phase mission`, status: "active" });
  const sourceIssueId = randomUUID();
  const ownerActionIssueId = randomUUID();
  const createdAt = new Date(clockStartMs - 10 * 60 * 60_000);
  await db.insert(issues).values([
    {
      id: sourceIssueId, companyId, missionId, identifier: `${label}-SRC`, title: `${label} source`,
      status: "blocked", assigneeAgentId: workerAgentId, originKind: "workflow_execution",
      createdAt, updatedAt: createdAt,
    },
    {
      id: ownerActionIssueId, companyId, missionId, identifier: `${label}-OA`, title: `${label} owner action`,
      status: "in_progress", assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_unblock",
      originId: sourceIssueId, createdAt, updatedAt: createdAt,
    },
  ]);
  const baseKey = `mission-owner-decision-wakeup:${missionId}:${ownerActionIssueId}:${sourceIssueId}:retry_source_issue`;
  await db.insert(workflowTransitionEvents).values({
    companyId, missionId, issueId: ownerActionIssueId,
    eventType: "mission_owner_retry_wakeup", layer: "mission_owner_recovery", decision: "retry_source_issue",
    toStatus: "dispatched", reason: "owner_recovery_api", reasonCode: "owner_recovery_api",
    idempotencyKey: baseKey, createdAt: new Date(clockStartMs - 8 * 60 * 60_000),
    payload: { kind: "mission_owner_retry_wakeup", ownerActionIssueId },
  });
  return { companyId, missionId, ownerAgentId, workerAgentId, sourceIssueId, ownerActionIssueId, baseKey };
}

/** source 위의 최신 실패 run 시드(provider_rate_limited 는 typed transient classifier 가 잡는다). */
async function seedFailedRun(db: Db, world: ModuleWorld, input: {
  errorText: string; errorCode: string; createdAtMs: number;
}): Promise<string> {
  const [row] = await db.insert(heartbeatRuns).values({
    companyId: world.companyId, agentId: world.workerAgentId, issueId: world.sourceIssueId,
    status: "failed", error: input.errorText, errorCode: input.errorCode, exitCode: 1,
    startedAt: new Date(input.createdAtMs - 60_000),
    createdAt: new Date(input.createdAtMs), finishedAt: new Date(input.createdAtMs),
    updatedAt: new Date(input.createdAtMs),
  }).returning({ id: heartbeatRuns.id });
  return row!.id;
}

async function seedGenerationMarker(db: Db, world: ModuleWorld, generation: number, toStatus: string | null, createdAtMs: number): Promise<void> {
  await db.insert(workflowTransitionEvents).values({
    companyId: world.companyId, missionId: world.missionId, issueId: world.ownerActionIssueId,
    eventType: "mission_owner_retry_wakeup", layer: "mission_owner_recovery", decision: "retry_source_issue",
    toStatus, reason: "owner_recovery_api", reasonCode: "owner_recovery_api",
    idempotencyKey: `${world.baseKey}:gen${generation}`,
    createdAt: new Date(createdAtMs),
    payload: { kind: "mission_owner_retry_wakeup", ownerActionIssueId: world.ownerActionIssueId, generation },
  }).onConflictDoNothing();
}

function phaseInput(db: Db, world: ModuleWorld, overrides: {
  now: Date; dispatch: ((input: unknown) => Promise<unknown>) | null;
  sourceRuns?: Array<Record<string, unknown>>;
}) {
  return {
    db,
    mission: { companyId: world.companyId, id: world.missionId, ownerAgentId: world.ownerAgentId },
    ownerActionIssue: { id: world.ownerActionIssueId, status: "in_progress", title: "phase owner action", identifier: "OA" },
    sourceIssue: { id: world.sourceIssueId },
    sourceLabel: "phase-SRC",
    targetAgentId: world.workerAgentId,
    sourceRuns: overrides.sourceRuns ?? [],
    sourceHasActiveHeartbeat: false,
    sourceHasQueuedWake: false,
    idempotencyKey: world.baseKey,
    now: overrides.now,
    dispatch: overrides.dispatch,
    escalationAnchorIssueIds: [{ id: world.ownerActionIssueId, status: "in_progress", title: "phase owner action", identifier: "OA" }],
  };
}

describe("owner retry transient outage module phase (embedded PostgreSQL)", () => {
  it("redispatches a claimed-but-not-dispatched generation without burning the next one", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "Redispatch", t0);
    const failedAt = t0 - 30 * 60_000;
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: failedAt });
    // gen1 이 claim 됐지만(실패 상태로 기록) 발사되지 않은 상태.
    await seedGenerationMarker(db, world, 1, "failed", failedAt - 10 * 60_000);
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const, runId: "run-1" }));
    const phase = await runOwnerRetryTransientOutagePhase(phaseInput(db, world, {
      now: new Date(t0), dispatch: dispatch as unknown as (input: unknown) => Promise<unknown>,
    }));
    expect(phase).not.toBeNull();
    expect(phase!.handled).toBe(true);
    expect(phase!.findings.join("\n")).toContain("owner_transient_outage_generation_redispatched");
    // 같은 세대 키로 재발사 — 세대 2 를 새로 소모하지 않는다.
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ idempotencyKey: `${world.baseKey}:gen1`, decisionCommentId: null });
    const markers = await db.select({ toStatus: workflowTransitionEvents.toStatus })
      .from(workflowTransitionEvents)
      .where(and(
        eq(workflowTransitionEvents.companyId, world.companyId),
        eq(workflowTransitionEvents.idempotencyKey, `${world.baseKey}:gen1`),
      ));
    expect(markers.map((row) => row.toStatus)).toContain("dispatched");
    const gen2 = await generationMarkers(db, world.companyId, world.baseKey);
    expect(gen2.filter((row) => row.idempotencyKey === `${world.baseKey}:gen2`)).toHaveLength(0);
  }, 30_000);

  it("dispatches nothing for a non-transient failure", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "NonTransient", t0);
    await seedFailedRun(db, world, { errorText: permanent401, errorCode: "provider_auth_failed", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const }));
    const phase = await runOwnerRetryTransientOutagePhase(phaseInput(db, world, {
      now: new Date(t0), dispatch: dispatch as unknown as (input: unknown) => Promise<unknown>,
    }));
    expect(phase).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    expect(await generationMarkers(db, world.companyId, world.baseKey)).toHaveLength(0);
    expect(await transientOutageCardMarkers(db, world.companyId, world.missionId)).toHaveLength(0);
  }, 30_000);

  it("two concurrent ticks dispatch one generation once", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "Concurrent", t0);
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const, runId: "run-1" }));
    const input = () => phaseInput(db, world, { now: new Date(t0), dispatch: dispatch as unknown as (input: unknown) => Promise<unknown> });
    const [a, b] = await Promise.all([
      runOwnerRetryTransientOutagePhase(input()),
      runOwnerRetryTransientOutagePhase(input()),
    ]);
    const handled = [a, b].filter((phase) => phase !== null && phase.handled);
    expect(handled.length).toBeGreaterThanOrEqual(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const gen1 = await db.select({ id: workflowTransitionEvents.id, toStatus: workflowTransitionEvents.toStatus })
      .from(workflowTransitionEvents)
      .where(and(
        eq(workflowTransitionEvents.companyId, world.companyId),
        eq(workflowTransitionEvents.idempotencyKey, `${world.baseKey}:gen1`),
      ));
    expect(gen1).toHaveLength(1);
    expect(gen1[0]!.toStatus).toBe("dispatched");
    const gen2 = await generationMarkers(db, world.companyId, world.baseKey);
    expect(gen2.filter((row) => row.idempotencyKey === `${world.baseKey}:gen2`)).toHaveLength(0);
  }, 30_000);

  it("when the bound is exhausted the phase raises exactly one mission card, releases the claim if the escalation fails, and a later outage can raise a card again", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "Episode", t0);
    // bound 4 세대가 모두 발사된 상태 + gen4 이후 transient 실패(30분 경과).
    for (let gen = 1; gen <= 4; gen++) {
      await seedGenerationMarker(db, world, gen, "dispatched", t0 - (9 - gen) * 60 * 60_000);
    }
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const }));
    const phase = await runOwnerRetryTransientOutagePhase(phaseInput(db, world, {
      now: new Date(t0), dispatch: dispatch as unknown as (input: unknown) => Promise<unknown>,
    }));
    expect(phase).not.toBeNull();
    expect(phase!.handled).toBe(true);
    expect(phase!.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    expect(dispatch).not.toHaveBeenCalled(); // bound 소진 — 세대 5 발사 없음
    let cards = humanInputCards(await missionCards(db, world.companyId, world.missionId));
    expect(cards).toHaveLength(1);
    let markers = await transientOutageCardMarkers(db, world.companyId, world.missionId);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.idempotencyKey).toBe(`mission-owner-transient-outage-card:${world.missionId}:0`);

    // 같은 상태 재호출 — 이미 claim 된 마커가 있으므로 카드 1장 유지.
    const repeat = await runOwnerRetryTransientOutagePhase(phaseInput(db, world, {
      now: new Date(t0 + 60_000), dispatch: dispatch as unknown as (input: unknown) => Promise<unknown>,
    }));
    expect(repeat!.handled).toBe(true);
    cards = humanInputCards(await missionCards(db, world.companyId, world.missionId));
    expect(cards).toHaveLength(1);

    // 사람이 카드를 해결 → episode 증가. 이후 별도 outage(새 실패 증거)에서 같은 미션이 다시 카드를 올린다.
    await db.update(operatorDecisions)
      .set({ status: "resolved", resolvedAt: new Date(t0 + 5 * 60_000), updatedAt: new Date(t0 + 5 * 60_000) })
      .where(eq(operatorDecisions.id, cards[0]!.id));
    const t2 = t0 + 2 * 60 * 60_000;
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t2 - 30 * 60_000 });
    const second = await runOwnerRetryTransientOutagePhase(phaseInput(db, world, {
      now: new Date(t2), dispatch: dispatch as unknown as (input: unknown) => Promise<unknown>,
    }));
    expect(second!.handled).toBe(true);
    expect(second!.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    cards = humanInputCards(await missionCards(db, world.companyId, world.missionId));
    expect(cards).toHaveLength(2);
    markers = await transientOutageCardMarkers(db, world.companyId, world.missionId);
    expect(markers.map((row) => row.idempotencyKey).sort()).toEqual([
      `mission-owner-transient-outage-card:${world.missionId}:0`,
      `mission-owner-transient-outage-card:${world.missionId}:1`,
    ]);
  }, 60_000);
});

// ─────────────── Part B: heartbeat + 감독 통합(bound 소진 → 카드, 무-reset 장애) ───────────────

describe("owner retry transient outage bound (heartbeat + supervision integration)", () => {
  it("an outage longer than the bound gives exactly one card per mission and no further run", async () => {
    const t0 = beginScenario();
    const outageEndMs = t0 + 11 * 60 * 60_000;
    installPlainOutageAdapter(outageEndMs);
    const mission = await seedOutageMission(db, "OutBound", 1, NO_FALLBACK_CONFIG);
    await invokeIssue(db, mission, 0);
    await waitAgentSettled(db, mission.workerAgentId);
    beginOutageClock(t0);

    // 1) 초기 백오프 사다리 소진 → step failed / issue blocked.
    await drainLadders(db, mission, 20);
    await waitAgentSettled(db, mission.workerAgentId);
    at(t0 + 80 * 60_000);
    expect((await readStep(db, mission.stepRunIds[0]!)).status).toBe("failed");
    expect((await readIssue(db, mission.issueIds[0]!)).status).toBe("blocked");
    await waitForSourceReapplyable(db, mission, 0);
    const mintTick = await superviseTick(db, mission);
    expect(mintTick.findings.join("\n")).not.toContain("owner_transient_outage_generation_dispatched");
    expect(await alignUnblockOwnerActions(db, mission)).toBe(1);

    // 2) grace auto-default retry(세대 0) 적용 → native resume wake → 자체 사다리 소진.
    at(t0 + 101 * 60_000);
    const baseTick = await superviseTick(db, mission);
    expect(baseTick.findings.join("\n")).toContain("owner_action_grace_default_retry");
    await drainLadders(db, mission, 30);
    await waitForSourceReapplyable(db, mission, 0);

    // 3) 세대 1..4: 최신 실패가 transient 고 20분이 지나야 다음 세대를 발사한다(10분엔 막힘).
    for (let gen = 1; gen <= 4; gen++) {
      await alignLatestFailedRunTimestamps(db, mission.companyId, mission.issueIds[0]!);
      const failedAt = nowMs;
      at(failedAt + 10 * 60_000);
      const gateTick = await superviseTick(db, mission);
      expect(gateTick.findings.join("\n")).not.toContain("owner_transient_outage_generation_dispatched");
      expect(gateTick.findings.join("\n")).toContain("owner_action_decision_already_applied");
      at(failedAt + 21 * 60_000);
      const genTick = await superviseTick(db, mission);
      expect(genTick.findings.join("\n")).toContain(`owner_transient_outage_generation_dispatched`);
      const markers = await generationMarkers(db, mission.companyId, `mission-owner-decision-wakeup:${mission.missionId}:`);
      const genMarkers = markers.filter((row) => row.idempotencyKey.endsWith(`:gen${gen}`));
      expect(genMarkers).toHaveLength(1);
      expect(genMarkers[0]!.toStatus).toBe("dispatched");
      await drainLadders(db, mission, 30);
      await waitForSourceReapplyable(db, mission, 0);
    }

    // 4) bound 소진 + 마지막 실패도 transient → 미션당 정확히 1장의 카드. 세대 5 발사 없음.
    const baseKeys = await unblockOwnerActionBaseKeys(db, mission);
    expect(baseKeys.size).toBe(1);
    const [ownerActionIssueId, baseKey] = [...baseKeys.entries()][0]!;
    expect((await generationMarkers(db, mission.companyId, baseKey)).length).toBe(4);
    await alignLatestFailedRunTimestamps(db, mission.companyId, mission.issueIds[0]!);
    const cardTickAt = nowMs + 21 * 60_000;
    at(cardTickAt);
    const cardTick = await superviseTick(db, mission);
    expect(cardTick.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    const cards = humanInputCards(await missionCards(db, mission.companyId, mission.missionId));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.status).toBe("pending");
    const markers = await transientOutageCardMarkers(db, mission.companyId, mission.missionId);
    expect(markers).toHaveLength(1);
    // [plain words] 카드는 429 계속 거부·자동 재시도 횟수·나중에 재시도가 답임을 한국어로 말한다.
    const cardText = JSON.stringify(cards[0]!.definition);
    expect(cardText).toContain("429");
    expect(cardText).toContain("자동 재시도");
    expect(cardText).toContain("나중에");
    expect(ownerActionIssueId).toBeTruthy();
    const runIdsBeforeCard = new Set((await runsForAgent(db, mission.workerAgentId)).map((row) => row.id));

    // 5) 장애가 끝난 뒤에도 카드 1장 유지 + 추가 run 없음(자동 재시도는 bound 에서 끝난다).
    at(outageEndMs + 60_000);
    await claimSweep(db, mission.workerAgentId);
    await alignQueuedRunTimestamps(db, mission.companyId);
    const postTick = await superviseTick(db, mission);
    expect(postTick.findings.join("\n")).not.toContain("owner_transient_outage_generation_dispatched");
    expect(humanInputCards(await missionCards(db, mission.companyId, mission.missionId))).toHaveLength(1);
    const finalRuns = await runsForAgent(db, mission.workerAgentId);
    expect(finalRuns.some((row) => row.status === "queued" || row.status === "claimed" || row.status === "running")).toBe(false);
    for (const row of finalRuns) expect(runIdsBeforeCard.has(row.id)).toBe(true);
    expect(finalRuns.filter((row) => !runIdsBeforeCard.has(row.id)).length).toBe(0);
  }, 420_000);

  it("one mission with two independent blocked steps still raises exactly one card", async () => {
    const t0 = beginScenario();
    const outageEndMs = t0 + 15 * 60 * 60_000;
    installPlainOutageAdapter(outageEndMs);
    const mission = await seedOutageMission(db, "TwoSteps", 2, NO_FALLBACK_CONFIG);
    // [advisor: onset offset] step A 먼저 소진, step B 는 수 시간 뒤 진입 — 두 step 의 소진 시각이
    //   어긋나도(버킷 구현이라면 갈라졌을 조건) 카드는 미션당 1장이어야 한다.
    await invokeIssue(db, mission, 0);
    await waitAgentSettled(db, mission.workerAgentId);
    beginOutageClock(t0);
    await drainLadders(db, mission, 20);
    at(t0 + 80 * 60_000);
    await superviseTick(db, mission);
    await alignUnblockOwnerActions(db, mission);
    at(t0 + 101 * 60_000);
    await superviseTick(db, mission); // step A grace retry(세대 0)
    await drainLadders(db, mission, 30);

    // step B 진입(수 시간 오프셋) — 같은 worker, 독립 blocked step.
    at(t0 + 3 * 60 * 60_000);
    await invokeIssue(db, mission, 1);
    await drainLadders(db, mission, 40);

    // [round driver] 매 라운드: 실패 run 정렬 → +21분 → 감독(다음 세대/grace/카드) → 사다리 drain.
    let cardCreatedAtMarker: { idempotencyKey: string } | null = null;
    for (let round = 0; round < 20 && cardCreatedAtMarker === null; round++) {
      for (const issueId of mission.issueIds) {
        await alignLatestFailedRunTimestamps(db, mission.companyId, issueId);
      }
      await alignUnblockOwnerActions(db, mission);
      at(nowMs + 21 * 60_000);
      await superviseTick(db, mission);
      await drainLadders(db, mission, 40);
      const markers = await transientOutageCardMarkers(db, mission.companyId, mission.missionId);
      if (markers.length > 0) cardCreatedAtMarker = markers[0]!;
    }
    expect(cardCreatedAtMarker).not.toBeNull();
    const cards = humanInputCards(await missionCards(db, mission.companyId, mission.missionId));
    expect(cards).toHaveLength(1);
    const markers = await transientOutageCardMarkers(db, mission.companyId, mission.missionId);
    expect(markers).toHaveLength(1);
    // 두 owner action 이 각각 자기 bound(≤4 세대)를 소모했고, 미션 카드 마커는 정확히 1개다.
    const baseKeys = await unblockOwnerActionBaseKeys(db, mission);
    expect(baseKeys.size).toBe(2);
    for (const baseKey of baseKeys.values()) {
      const genMarkers = await generationMarkers(db, mission.companyId, baseKey);
      expect(genMarkers.length).toBeLessThanOrEqual(4);
      expect(genMarkers.length).toBeGreaterThan(0);
    }
    // 카드 이후에도 추가 run 없음.
    const runIdsAtCard = new Set((await runsForAgent(db, mission.workerAgentId)).map((row) => row.id));
    at(outageEndMs + 60_000);
    await claimSweep(db, mission.workerAgentId);
    await alignUnblockOwnerActions(db, mission);
    await superviseTick(db, mission);
    const finalRuns = await runsForAgent(db, mission.workerAgentId);
    for (const row of finalRuns) expect(runIdsAtCard.has(row.id)).toBe(true);
    expect(humanInputCards(await missionCards(db, mission.companyId, mission.missionId))).toHaveLength(1);
    for (const baseKey of baseKeys.values()) {
      expect((await generationMarkers(db, mission.companyId, baseKey)).length).toBeLessThanOrEqual(4);
    }
    expect(maxAttemptUsed(finalRuns)).toBeGreaterThanOrEqual(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);
  }, 540_000);
});

function maxAttemptUsed(runs: Array<{ processLossRetryCount?: number | null }>): number {
  return Math.max(0, ...runs.map((run) => run.processLossRetryCount ?? 0));
}
