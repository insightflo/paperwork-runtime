// server/src/__tests__/helpers/provider-outage-replay-driver.ts
//
// [S2-4 provider-outage-replay] 라이브 서버가 5분마다 돌리는 실행/회복 레인을 한 곳에 모은 공용 드라이버.
//   reapOrphanedRuns(5m/15m/15m) → reapStaleBusyMissionRuntimes → reapStalledIssueExecutionLocks
//   → 전역 resumeQueuedRuns() → native workflow reconciler(60m) → owner supervision(app.ts callbacks).
//   시나리오별 레인은 없다. 시계만 fake Date 로 5분 단위로 옮기고, 폴링은 performance.now() 로 한다.
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { expect } from "vitest";
import {
  agents,
  companies,
  heartbeatRuns,
  issues,
  missions,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import { heartbeatService } from "../../services/heartbeat.js";
import { globalUsageLimitGate } from "../../services/usage-limit-gate.js";
import { globalProviderPacingTracker } from "../../services/heartbeat-provider-pacing-tracker.js";
import { PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS, classifyTypedTransientProviderError, isTransientServerOverloadError } from "../../services/heartbeat-overload-backoff.js";
import { dispatchSourceIssueNativeResume } from "../../services/workflow/source-issue-native-resume.js";
import { missionService } from "../../services/missions.js";
import { issueService } from "../../services/issues.js";
import { registerWorkflowArtifactWithStorage } from "../../services/workflow/registered-artifact-storage.js";
import { completeWorkflowIssue } from "../../services/workflow/agent-api.js";
import { syncWorkflowCompletionAfterFinalization } from "../../services/workflow/completion-finalization-sync.js";
import { workflowService } from "../../services/workflow/engine.js";
import { createNativeWorkflowReconciler } from "../../services/workflow/reconciler.js";
import { findExistingWorkflowResumeWake } from "../../services/workflow-resume-wake.js";
import { skipWakeupWhenMissionBlocksWork } from "../../services/missions/mission-wake-guards.js";
import {
  createPlanQaWakeupHandler,
  createPlanningIssueWakeupHandler,
} from "../../services/missions/plan-qa-wakeup.js";

export const PRIMARY = { adapterType: "codex_local", provider: "zhipu", model: "glm-4.6" };
export const BACKUP = { provider: "openai", model: "gpt-5.4-mini" };
export const NO_FALLBACK_CONFIG = { command: "codex", provider: PRIMARY.provider, model: PRIMARY.model };
export const WITH_BACKUP_CONFIG = {
  ...NO_FALLBACK_CONFIG,
  fallback: { order: [BACKUP] },
};

export function resetText(resetAtMs: number): string {
  const iso = new Date(resetAtMs).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}Z`;
}

export const outage429WithReset = (resetAtMs: number) =>
  `429 provider_rate_limited: Usage limit reached for 5 hour. Your limit will reset at ${resetText(resetAtMs)}`;
export const plain429 = "429 provider_rate_limited: Rate limit reached for requests";

export function adapterFailureResult(errorText: string) {
  return {
    exitCode: 1, signal: null, timedOut: false,
    errorMessage: errorText, errorCode: "provider_rate_limited",
    usage: null, provider: "test", model: "test-model", resultJson: null, runtimeServices: [],
  };
}

export function adapterSuccessResult() {
  return {
    exitCode: 0, signal: null, timedOut: false, errorMessage: null,
    usage: null, provider: "test", model: "test-model", resultJson: null, runtimeServices: [],
  };
}

/** 성공 스텁은 실제 에이전트처럼 run 자신의 신원으로 workflow API 뒤의 서비스를 호출한다.
 *  step/issue 행을 직접 쓰지 않는다. workflow step 이 없는 run(오너/미션 wake)은 제출하지 않는다. */
export async function submitRunResultThroughWorkflowApi(
  db: Db,
  runId: string,
  agentId: string,
): Promise<boolean> {
  const [run] = await db.select({ issueId: heartbeatRuns.issueId }).from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, runId));
  if (!run?.issueId) return false;
  const [step] = await db.select({ id: workflowStepRuns.id }).from(workflowStepRuns)
    .where(eq(workflowStepRuns.issueId, run.issueId)).limit(1);
  if (!step) return false;
  const issue = await issueService(db).getById(run.issueId);
  if (!issue) throw new Error(`stub submission: issue ${run.issueId} not found`);
  const actor = { actorType: "agent" as const, actorId: agentId, agentId, runId };
  await issueService(db).assertCheckoutOwner(issue.id, agentId, runId);
  await registerWorkflowArtifactWithStorage({
    db, issue, actor,
    data: {
      type: "preview_url",
      url: `https://example.test/outage-replay/${runId}`,
      title: "outage replay result",
    },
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
  return true;
}

export interface OutageAdapterOptions {
  submitSuccessfulRunResults?: boolean;
  plainEndMs?: number;
  schedule?: Array<{ provider: string; usableFromMs: number; resetAtMs: number }>;
}

export function installOutageAdapter(
  executeSpy: ReturnType<typeof import("vitest").vi.fn>,
  db: Db,
  options: OutageAdapterOptions,
): void {
  const schedule = options.schedule ?? [];
  executeSpy.mockImplementation(async (ctx: {
    config: Record<string, unknown>;
    runId?: string;
    agent?: { id?: string };
  }) => {
    const succeed = async () => {
      if (options.submitSuccessfulRunResults !== false) {
        if (!ctx.runId || !ctx.agent?.id) throw new Error("stub submission: missing run/agent identity");
        await submitRunResultThroughWorkflowApi(db, ctx.runId, ctx.agent.id);
      }
      return adapterSuccessResult();
    };
    if (options.plainEndMs !== undefined) {
      return Date.now() >= options.plainEndMs ? succeed() : adapterFailureResult(plain429);
    }
    const provider = typeof ctx.config?.provider === "string" ? ctx.config.provider : null;
    const entry = schedule.find((candidate) => candidate.provider === provider) ?? schedule[0]!;
    return Date.now() >= entry.usableFromMs ? succeed() : adapterFailureResult(outage429WithReset(entry.resetAtMs));
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function pollWithAction(
  action: () => Promise<unknown>,
  read: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    await action();
    if (await read()) return;
    if (performance.now() >= deadline) throw new Error(`poll timeout: ${label}`);
    await sleep(25);
  }
}

export async function readStep(db: Db, stepRunId: string) {
  const [row] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
  return row!;
}

export async function readIssue(db: Db, issueId: string) {
  const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
  return row!;
}

export async function readWorkflowRun(db: Db, workflowRunId: string) {
  const [row] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, workflowRunId));
  return row!;
}

export type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;

export async function runsForAgent(db: Db, agentId: string): Promise<HeartbeatRunRow[]> {
  return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId)).orderBy(heartbeatRuns.createdAt);
}

export function readNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function maxAttemptUsed(runs: HeartbeatRunRow[]): number {
  return Math.max(0, ...runs.map((run) => run.processLossRetryCount ?? 0));
}

// [정산 안정화 — 상태 기반] 실패 run 은 후처리(후계 재시도 등록)가 끝나야 정산된 것으로 본다.
//   기존 구현은 run 수/live 수가 250ms 동안 같으면 반환했다. 느린 머신에서는 실패 run 의 후계
//   enqueue 가 그보다 늦어, 감시가 "실패 run 은 있는데 queued retry 는 없는" 중간 상태를 읽고
//   불필요한 unblock action 을 만들었다(D 의 40분 action). 그래서 조용한 시간이 아니라 다음
//   상태를 기다린다: 후계 run 이 존재하거나, 재시도 예산이 소진되고 연결 step/issue/workflow 가
//   종결됐거나, 미션 워크플로가 끝났거나. queued run 은 아직 실행 전인 안정 상태다.
const SETTLE_ACTIVE_RUN_STATUSES = new Set(["claimed", "running"]);
const SETTLE_FAILED_RUN_STATUSES = new Set(["failed", "timed_out"]);
const SETTLE_TERMINAL_STEP_STATUSES = new Set(["completed", "failed", "skipped", "cancelled", "canceled"]);
const SETTLE_TERMINAL_WORKFLOW_STATUSES = new Set(["completed", "failed", "cancelled", "aborted", "timed-out"]);
const SETTLE_TERMINAL_ISSUE_STATUSES = new Set(["done", "cancelled"]);
// stale_queued 는 회수 레인이 이미 내린 종결 판정이다. 후계 재시도를 만들지 않으므로
//   step/issue/workflow 쓰기가 뒤따르기 전이라도 실패 후처리는 끝난 상태다(B 의 stale 회수 경로).
const SETTLE_TERMINAL_FAILURE_ERROR_CODES = new Set(["stale_queued"]);
// [S2-4b fail-fast] 정산 대기 중 남을 수 있는 예상된 재시도/폴백 생산 실패 코드다(heartbeat.ts
//   프로덕션 재시도/폴백 의미 미러링). 이 외의 비-일시적 실패는 30s spin 대신 fail-fast 한다.
const SETTLE_RETRYABLE_TYPED_FAILURE_CODES = new Set(["process_lost", "adapter_failed", "provider_quota_exhausted", "execution_stale_timeout"]);

function isExpectedRetryableFailure(run: SettleRunRow): boolean {
  return (
    classifyTypedTransientProviderError(run.errorCode) !== null
    || (run.errorCode !== null && SETTLE_RETRYABLE_TYPED_FAILURE_CODES.has(run.errorCode))
    || isTransientServerOverloadError(run.error)
  );
}
const SETTLE_SUCCESSOR_CONTEXT_KEYS = ["fallbackOfRunId", "retryOfRunId", "turnBudgetContinuationOfRunId"] as const;

type SettleRunRow = typeof heartbeatRuns.$inferSelect;
type SettlePendingRun = Record<string, unknown>;

function settleContext(run: SettleRunRow): Record<string, unknown> {
  return (run.contextSnapshot ?? {}) as Record<string, unknown>;
}

function settleText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** 후계 enqueue 가 이미 일어난 run id 집합. 행 retryOfRunId 가 1차 근거이고,
 *  fallback/continuation 계보는 context 에만 남는 경우가 있어 함께 본다. */
function collectRetrySuccessorIds(runs: SettleRunRow[]): Set<string> {
  const ids = new Set<string>();
  for (const run of runs) {
    if (run.retryOfRunId) ids.add(run.retryOfRunId);
    const context = settleContext(run);
    for (const key of SETTLE_SUCCESSOR_CONTEXT_KEYS) {
      const value = settleText(context[key]);
      if (value) ids.add(value);
    }
  }
  return ids;
}

/** 실패/종료 run 중 후처리가 아직 끝나지 않은 것만 고른다. active run 도 대기로 남긴다. */
async function findUnsettledRuns(db: Db, companyId: string): Promise<SettlePendingRun[]> {
  const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
  const pending: SettlePendingRun[] = runs
    .filter((run) => SETTLE_ACTIVE_RUN_STATUSES.has(run.status))
    .map((run) => ({ id: run.id, status: run.status, reason: "run_active", error: run.error ?? null }));
  const successors = collectRetrySuccessorIds(runs);
  const unresolved = runs.filter((run) =>
    SETTLE_FAILED_RUN_STATUSES.has(run.status)
    && !successors.has(run.id)
    && !SETTLE_TERMINAL_FAILURE_ERROR_CODES.has(run.errorCode ?? ""));
  if (unresolved.length === 0) return pending;

  const stepIds = new Set<string>();
  const workflowIds = new Set<string>();
  const issueIds = new Set<string>();
  const missionIds = new Set<string>();
  for (const run of unresolved) {
    const context = settleContext(run);
    const contextStepId = settleText(context.workflowStepRunId) ?? settleText(context.workflowStepId);
    const contextWorkflowId = settleText(context.workflowRunId);
    const contextMissionId = settleText(context.missionId);
    if (run.workflowStepRunId) stepIds.add(run.workflowStepRunId);
    if (contextStepId) stepIds.add(contextStepId);
    if (contextWorkflowId) workflowIds.add(contextWorkflowId);
    if (run.issueId) issueIds.add(run.issueId);
    if (contextMissionId) missionIds.add(contextMissionId);
  }
  const issueRows = issueIds.size === 0 ? [] : await db.select({
    id: issues.id,
    status: issues.status,
    originKind: issues.originKind,
    originRunId: issues.originRunId,
    missionId: issues.missionId,
  }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, [...issueIds])));
  for (const issue of issueRows) {
    if (issue.missionId) missionIds.add(issue.missionId);
    if (issue.originKind === "workflow_execution" && settleText(issue.originRunId)) {
      workflowIds.add(issue.originRunId!);
    }
  }
  const stepRows = stepIds.size === 0 ? [] : await db.select({
    id: workflowStepRuns.id,
    status: workflowStepRuns.status,
    workflowRunId: workflowStepRuns.workflowRunId,
  }).from(workflowStepRuns).where(inArray(workflowStepRuns.id, [...stepIds]));
  for (const step of stepRows) workflowIds.add(step.workflowRunId);
  const missionWorkflowRows = missionIds.size === 0 ? [] : await db.select({
    id: workflowRuns.id,
    missionId: workflowRuns.missionId,
  }).from(workflowRuns).where(and(eq(workflowRuns.companyId, companyId), inArray(workflowRuns.missionId, [...missionIds])));
  for (const workflow of missionWorkflowRows) workflowIds.add(workflow.id);
  const workflowRows = workflowIds.size === 0 ? [] : await db.select({
    id: workflowRuns.id,
    status: workflowRuns.status,
  }).from(workflowRuns).where(and(eq(workflowRuns.companyId, companyId), inArray(workflowRuns.id, [...workflowIds])));

  const issueById = new Map(issueRows.map((row) => [row.id, row]));
  const stepById = new Map(stepRows.map((row) => [row.id, row]));
  const workflowStatusById = new Map(workflowRows.map((row) => [row.id, row.status]));
  const workflowIdsByMission = new Map<string, string[]>();
  for (const workflow of missionWorkflowRows) {
    if (!workflow.missionId) continue;
    const ids = workflowIdsByMission.get(workflow.missionId) ?? [];
    ids.push(workflow.id);
    workflowIdsByMission.set(workflow.missionId, ids);
  }

  for (const run of unresolved) {
    const context = settleContext(run);
    const stepId = run.workflowStepRunId ?? settleText(context.workflowStepRunId) ?? settleText(context.workflowStepId);
    const step = stepId ? stepById.get(stepId) : undefined;
    const issue = run.issueId ? issueById.get(run.issueId) : undefined;
    const missionId = issue?.missionId ?? settleText(context.missionId);
    const relatedWorkflowIds = new Set<string>();
    if (step?.workflowRunId) relatedWorkflowIds.add(step.workflowRunId);
    const contextWorkflowId = settleText(context.workflowRunId);
    if (contextWorkflowId) relatedWorkflowIds.add(contextWorkflowId);
    if (issue?.originKind === "workflow_execution" && settleText(issue.originRunId)) {
      relatedWorkflowIds.add(issue.originRunId!);
    }
    for (const id of (missionId ? workflowIdsByMission.get(missionId) ?? [] : [])) relatedWorkflowIds.add(id);
    const relatedWorkflowStatuses = [...relatedWorkflowIds]
      .map((id) => workflowStatusById.get(id))
      .filter((status): status is string => status !== undefined);
    const workflowFinished = relatedWorkflowStatuses.length > 0
      && relatedWorkflowStatuses.every((status) => SETTLE_TERMINAL_WORKFLOW_STATUSES.has(status));
    const issueTerminal = issue !== undefined && SETTLE_TERMINAL_ISSUE_STATUSES.has(issue.status);
    const stepStatus = step?.status ?? null;
    const stepTerminal = stepStatus !== null && SETTLE_TERMINAL_STEP_STATUSES.has(stepStatus);
    const budgetExhausted = (run.processLossRetryCount ?? 0) >= PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS;
    // step 이 있으면 예산 소진과 함께 step 종결 또는 정산 완료(settledAt)를 요구한다. 실패 쓰기가
    //   늦는 경우는 step 이 종결될 때까지 기다리지만, 다른 실행 계보가 step 을 계속 돌리는 경우
    //   (D2: 원 계보는 예산 소진, native-resume 계보가 step 을 이어받음)에는 정산 완료가 근거가 된다.
    // step 이 없는 run(오너/미션 wake 등)은 예산 소진 또는 워크플로/이슈 종결이 정산 근거다.
    const settled = workflowFinished || issueTerminal
      || (budgetExhausted && (stepStatus === null || stepTerminal || run.settledAt !== null));
    if (!settled) {
      pending.push({
        id: run.id,
        status: run.status,
        reason: isExpectedRetryableFailure(run) ? "retry_post_processing" : "unexpected_non_transient_failure",
        retryCount: run.processLossRetryCount ?? 0,
        errorCode: run.errorCode,
        stepStatus,
        issueStatus: issue?.status ?? null,
        workflowStatuses: relatedWorkflowStatuses,
        error: run.error ?? null,
        settledAt: run.settledAt ? run.settledAt.toISOString() : null,
      });
    }
  }
  return pending;
}

export async function waitCompanyRunsSettled(db: Db, companyId: string): Promise<void> {
  // 느린 CI/공유 머신(349 파일 샤드 + embedded PG)에서 실행 중 run 이 정상적으로 끝날 여유를 둔다
  // (비-일시적 실패는 아래 fail-fast 로 1초 내 즉시 거부되고, 정상 경로는 수 초 내 반환).
  const deadline = performance.now() + 90_000;
  // 상태 조건을 만족한 뒤에도 250ms 동안 그 상태가 유지돼야 한다. 상태 기반 조건이 느린 후계
  //   enqueue 를 기다리는 동안, 이 짧은 안정 구간은 이전 대기가 제공하던 비동기 실행/드레인 정착
  //   여유를 보존한다(조용한 시간만으로 반환하던 기존 버그는 상태 조건이 막는다).
  let settledSince: number | null = null;
  let unexpectedFailureSince: number | null = null;
  for (;;) {
    const pending = await findUnsettledRuns(db, companyId);
    const now = performance.now();
    // [S2-4b fail-fast] 예상 불가능한 비-일시적 실패는 30s spin 대신 즉시(정산 완료) 또는
    //   1s grace 뒤에 실패시킨다. active run 이 살아 있으면 grace 를 일시 정지(리셋 아님)해
    //   형제 active run 이 fail-fast 를 무한히 지연시키지 않게 한다.
    const hasActive = pending.some((entry) => entry.reason === "run_active");
    const unexpected = pending.filter((entry) => entry.reason === "unexpected_non_transient_failure");
    if (unexpected.length === 0) {
      unexpectedFailureSince = null;
    } else if (!hasActive) {
      if (unexpected.some((entry) => entry.settledAt !== null)) {
        throw new Error(`unexpected non-transient run failure in company ${companyId}: ${JSON.stringify(unexpected)}`);
      }
      if (unexpectedFailureSince === null) unexpectedFailureSince = now;
      else if (now - unexpectedFailureSince >= 1_000) {
        throw new Error(`unexpected non-transient run failure in company ${companyId}: ${JSON.stringify(unexpected)}`);
      }
    }
    if (pending.length === 0) {
      if (settledSince === null) settledSince = now;
      else if (now - settledSince >= 250) return;
    } else {
      settledSince = null;
    }
    if (now >= deadline) {
      throw new Error(`poll timeout: company ${companyId} runs to settle: ${JSON.stringify(pending)}`);
    }
    await sleep(25);
  }
}

export async function alignQueuedRunTimestamps(
  db: Db,
  companyId: string,
  now: Date,
  alreadyAligned?: Set<string>,
): Promise<void> {
  // [라이브 정렬 규약] 새로 관측된 queued run 만 한 번 fake 시각으로 당긴다. 매 tick 다시 당기면
  //   queued age 가 0 으로 리셋되어 retry/stale 판정이 라이브와 달라진다(특히 재시작 시나리오에서
  //   한 미션의 재시도만 계속 밀릴 수 있다). 이미 정렬한 run 은 다시 쓰지 않는다.
  const queued = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    eq(heartbeatRuns.status, "queued"),
  ));
  const freshIds = queued.map((row) => row.id).filter((id) => !alreadyAligned?.has(id));
  if (freshIds.length === 0) return;
  await db.update(heartbeatRuns).set({ createdAt: now, updatedAt: now })
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      inArray(heartbeatRuns.id, freshIds),
    ));
  for (const id of freshIds) alreadyAligned?.add(id);
}

export interface LiveClockAlignment {
  decisionIds: Set<string>;
  transitionEventIds: Set<string>;
}

/** [라이브 DB 시계 정렬] 카드가 읽는 operator_decisions.created_at/updated_at 과
 *  source workflow_transition_events.created_at 은 DB defaultNow() 라 embedded PG 의 실제 시계에 남는다.
 *  fake 시계와 섞이면 dead-card sweep 이 카드 이전의 실패 chain 을 카드 이후 progress 로 오인한다.
 *  새로 관측된 회사 행만 한 번 fake 시각으로 맞춘다(Set 으로 중복 갱신 금지). tick 시작에 호출해
 *  어떤 레인도 실제 시계 행을 읽기 전에 정렬한다. */
export async function alignLiveDbClockRows(
  db: Db,
  companyId: string,
  now: Date,
  aligned: LiveClockAlignment,
): Promise<void> {
  const decisions = await db.select({ id: operatorDecisions.id }).from(operatorDecisions)
    .where(eq(operatorDecisions.companyId, companyId));
  const freshDecisionIds = decisions.map((row) => row.id).filter((id) => !aligned.decisionIds.has(id));
  if (freshDecisionIds.length > 0) {
    await db.update(operatorDecisions).set({ createdAt: now, updatedAt: now })
      .where(and(
        eq(operatorDecisions.companyId, companyId),
        inArray(operatorDecisions.id, freshDecisionIds),
      ));
    for (const id of freshDecisionIds) aligned.decisionIds.add(id);
  }
  const events = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
    .where(eq(workflowTransitionEvents.companyId, companyId));
  const freshEventIds = events.map((row) => row.id).filter((id) => !aligned.transitionEventIds.has(id));
  if (freshEventIds.length > 0) {
    await db.update(workflowTransitionEvents).set({ createdAt: now })
      .where(and(
        eq(workflowTransitionEvents.companyId, companyId),
        inArray(workflowTransitionEvents.id, freshEventIds),
      ));
    for (const id of freshEventIds) aligned.transitionEventIds.add(id);
  }
}

/** 감시가 만든 unblock owner action 의 createdAt 을 fake 시계축으로 맞춘다.
 *  embedded PG 의 실제 now() 가 fake Date 보다 뒤처져 grace 가 일찍 열리는 것을 막는다. */
export async function alignMissionUnblockIssues(
  db: Db,
  companyId: string,
  missionId: string,
  now: Date,
): Promise<void> {
  const rows = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, companyId),
    eq(issues.missionId, missionId),
    eq(issues.originKind, "mission_main_executor_unblock"),
  ));
  for (const row of rows) {
    await db.update(issues).set({ createdAt: now, updatedAt: now }).where(eq(issues.id, row.id));
  }
}

export interface MissionFixture {
  companyId: string;
  missionId: string;
  ownerAgentId: string;
  workerAgentId: string;
  issueId: string;
  workflowRunId: string;
  stepRunId: string;
}

export async function seedCompany(db: Db, label: string): Promise<string> {
  const companyId = randomUuid();
  await db.insert(companies).values({
    id: companyId,
    name: `Provider outage replay ${label}`,
    status: "active",
    issuePrefix: `PQ${companyId.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  return companyId;
}

function randomUuid(): string {
  return randomUUID();
}

export async function seedOutageMission(
  db: Db,
  companyId: string,
  label: string,
  index: number,
  adapterConfig: Record<string, unknown>,
  nowMs: number,
): Promise<MissionFixture> {
  const ownerAgentId = randomUuid();
  const workerAgentId = randomUuid();
  const missionId = randomUuid();
  const workflowId = randomUuid();
  const workflowRunId = randomUuid();
  const issueId = randomUuid();
  const stepRunId = randomUuid();
  const now = new Date(nowMs);
  await db.insert(agents).values([
    {
      id: ownerAgentId, companyId, name: `${label} owner ${index}`, role: "operator", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    },
    {
      id: workerAgentId, companyId, name: `${label} worker ${index}`, role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig, runtimeConfig: {}, permissions: {},
    },
  ]);
  await db.insert(missions).values({
    id: missionId, companyId, ownerAgentId, title: `${label} mission ${index}`, status: "active",
  });
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, name: `${label} flow ${index}`,
    stepsJson: [{ id: "execute", name: "Execute", type: "agent", agentId: workerAgentId, dependencies: [] }],
  });
  await db.insert(workflowRuns).values({
    id: workflowRunId, workflowId, companyId, missionId, status: "running", triggeredBy: "test", startedAt: now,
  });
  await db.insert(issues).values({
    id: issueId, companyId, missionId,
    identifier: `${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}-${index}`,
    title: `${label} outage step ${index}`, status: "in_progress", assigneeAgentId: workerAgentId,
    originKind: "workflow_execution", originRunId: workflowRunId,
    startedAt: now, createdAt: now, updatedAt: now,
  });
  await db.insert(workflowStepRuns).values({
    id: stepRunId, workflowRunId, stepId: "execute", issueId, status: "running", iterationIndex: 0, startedAt: now,
  });
  return { companyId, missionId, ownerAgentId, workerAgentId, issueId, workflowRunId, stepRunId };
}

export async function invokeIssue(db: Db, mission: MissionFixture): Promise<string> {
  const run = await heartbeatService(db).invoke(
    mission.workerAgentId, "on_demand",
    { taskKey: `issue:${mission.issueId}`, issueId: mission.issueId },
    "manual", { actorType: "system", actorId: "test-suite" },
  );
  if (!run) throw new Error("seed invoke did not create a run");
  return run.id;
}

export interface OutagePair {
  company: string;
  a: MissionFixture;
  b: MissionFixture;
  aOriginalRunId: string;
  bOriginalRunId: string;
}

export async function seedPair(
  db: Db,
  adapterConfig: Record<string, unknown>,
  label: string,
  nowMs: number,
): Promise<OutagePair> {
  const company = await seedCompany(db, label);
  const a = await seedOutageMission(db, company, label, 1, adapterConfig, nowMs);
  const b = await seedOutageMission(db, company, label, 2, adapterConfig, nowMs);
  const aOriginalRunId = await invokeIssue(db, a);
  const bOriginalRunId = await invokeIssue(db, b);
  await waitCompanyRunsSettled(db, company);
  return { company, a, b, aOriginalRunId, bOriginalRunId };
}

export interface SupervisionTickSummary {
  findings: string[];
  appliedActions: string[];
}

export interface LiveDriver {
  tick: (companyId: string, now: Date) => Promise<SupervisionTickSummary>;
  retryDispatchCount: (missionId: string) => number;
}

/** 앱의 owner supervision callbacks 와 같은 결선. dispatch 관측은 테스트 전용 옵저버다. */
function createLiveSupervision(
  db: Db,
  onRetryDispatch?: (missionId: string) => void,
): (companyId: string, now: Date) => Promise<SupervisionTickSummary> {
  const heartbeat = heartbeatService(db);
  const enqueuePlanQaWakeup = createPlanQaWakeupHandler(
    heartbeat,
    { requestedByActorId: "mission-owner-supervision-monitor", contextSource: "mission_owner_supervision_plan_qa" },
  );
  const enqueuePlanningIssueWakeup = createPlanningIssueWakeupHandler(
    heartbeat,
    { requestedByActorId: "mission-owner-supervision-monitor", contextSource: "mission_owner_supervision_plan_rework" },
  );
  const service = missionService(db, {
    onOwnerActionCreated: skipWakeupWhenMissionBlocksWork(({ mission, issue, sourceIssue, reason }) =>
      heartbeat.wakeup(mission.ownerAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: reason ?? "mission_unblock_action_created",
        payload: {
          issueId: issue.id,
          missionId: mission.id,
          mutation: "mission_main_executor_unblock",
          sourceIssueId: sourceIssue.id,
        },
        requestedByActorType: "system",
        requestedByActorId: "mission-owner-supervision-monitor",
        contextSnapshot: {
          issueId: issue.id,
          missionId: mission.id,
          source: "mission_supervision_monitor",
          sourceIssueId: sourceIssue.id,
        },
      })),
    onOwnerDecisionRetrySourceIssueApplied: async (input) => {
      const { mission, ownerActionIssue, sourceIssue, targetAgentId, decisionCommentId } = input;
      const outcome = await dispatchSourceIssueNativeResume(db, {
        companyId: mission.companyId,
        issueId: sourceIssue.id,
        allowBlockedIssue: true,
        agentId: targetAgentId,
        ownerAction: {
          ownerActionIssueId: ownerActionIssue.id,
          missionId: mission.id,
          decisionCommentId: decisionCommentId ?? "",
        },
      });
      if (outcome.kind === "dispatched" || outcome.kind === "cap_override_applied") {
        onRetryDispatch?.(mission.id);
        return { status: "dispatched" as const, runId: outcome.workflowRunId };
      }
      if (outcome.kind === "already_in_flight" || outcome.kind === "cap_override_already_applied") {
        return outcome.kind === "already_in_flight"
          ? {
            status: "workflow_already_dispatched" as const,
            workflowWakeupRequestId: outcome.workflowWakeupRequestId,
            runId: outcome.runId,
          }
          : { status: "workflow_already_dispatched" as const, workflowWakeupRequestId: null, runId: null };
      }
      return {
        status: "not_requested" as const,
        runId: null,
        reason: (outcome as { reason?: unknown }).reason ?? null,
      };
    },
    onStaleSourceIssueWakeupRequested: skipWakeupWhenMissionBlocksWork(
      ({ mission, sourceIssue, failedRun, idempotencyKey }) => heartbeat.wakeup(mission.ownerAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "mission_stale_source_issue_wakeup",
        idempotencyKey,
        payload: {
          issueId: sourceIssue.id,
          missionId: mission.id,
          mutation: "mission_stale_source_issue_wakeup",
          failedRunId: failedRun.id,
          failedRunStatus: failedRun.status,
        },
        requestedByActorType: "system",
        requestedByActorId: "mission-owner-supervision-monitor",
        contextSnapshot: {
          issueId: sourceIssue.id,
          missionId: mission.id,
          source: "mission_stale_source_issue_wakeup",
          failedRunId: failedRun.id,
          failedRunStatus: failedRun.status,
        },
      }),
    ),
    onWorkProductReuseWakeupRequested: skipWakeupWhenMissionBlocksWork(async ({
      mission, sourceIssue, targetAgentId, artifactPath, stalledRecoveryIssueId, stalledRun, idempotencyKey,
    }) => {
      const existingWorkflowWake = await findExistingWorkflowResumeWake(db, {
        companyId: mission.companyId,
        agentId: targetAgentId,
        issueId: sourceIssue.id,
      });
      if (existingWorkflowWake) {
        return {
          status: "workflow_already_dispatched",
          workflowWakeupRequestId: existingWorkflowWake.id,
          runId: existingWorkflowWake.runId,
        };
      }
      return heartbeat.wakeup(targetAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "mission_workproduct_reuse_wakeup",
        idempotencyKey,
        payload: {
          issueId: sourceIssue.id,
          missionId: mission.id,
          mutation: "mission_workproduct_reuse_wakeup",
          artifactPath,
          stalledRecoveryIssueId,
          stalledRunId: stalledRun.id,
        },
        requestedByActorType: "system",
        requestedByActorId: "mission-owner-supervision-monitor",
        contextSnapshot: {
          issueId: sourceIssue.id,
          missionId: mission.id,
          source: "mission_workproduct_reuse_wakeup",
          artifactPath,
          stalledRecoveryIssueId,
          stalledRunId: stalledRun.id,
        },
      });
    }),
    onPlanSubmissionMissing: skipWakeupWhenMissionBlocksWork(
      ({ mission, planIssueId, targetAgentId, idempotencyKey }) => heartbeat.wakeup(targetAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "mission_owner_plan_submission_missing",
        idempotencyKey,
        payload: {
          issueId: planIssueId,
          missionId: mission.id,
          mutation: "mission_main_executor_plan",
        },
        requestedByActorType: "system",
        requestedByActorId: "mission-owner-supervision-monitor",
        contextSnapshot: {
          issueId: planIssueId,
          missionId: mission.id,
          source: "mission_owner_plan_submission_missing",
          wakeReason: "mission_owner_plan_submission_missing",
          forceFreshSession: true,
        },
      }),
    ),
    onPlanRevisionRequested: skipWakeupWhenMissionBlocksWork(
      ({ mission, planIssueId, planQaIssueId, targetAgentId, decisionHash }) =>
        enqueuePlanningIssueWakeup({
          companyId: mission.companyId,
          agentId: targetAgentId,
          issueId: planIssueId,
          issueStatus: "todo",
          missionId: mission.id,
          planQaIssueId,
          decisionHash,
        }),
    ),
    onMissionTerminalRunCloseoutWakeRequested: skipWakeupWhenMissionBlocksWork(
      ({ mission, run, planUnitKey, oversightIssueId, idempotencyKey }) => heartbeat.wakeup(mission.ownerAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "mission_terminal_run_closeout",
        idempotencyKey,
        payload: {
          ...(oversightIssueId ? { issueId: oversightIssueId } : {}),
          missionId: mission.id,
          mutation: "mission_terminal_run_closeout",
          workflowRunId: run.id,
          runStatus: run.status,
          planUnitKey,
        },
        requestedByActorType: "system",
        requestedByActorId: "mission-owner-supervision-monitor",
        contextSnapshot: {
          missionId: mission.id,
          source: "mission_supervision_closeout",
          workflowRunId: run.id,
          runStatus: run.status,
          planUnitKey,
        },
      }),
    ),
    onOwnerDecisionDispatchStalledWakeRequested: skipWakeupWhenMissionBlocksWork(
      ({ mission, ownerActionIssue, sourceIssue, dispatchStatus, idempotencyKey }) =>
        heartbeat.wakeup(mission.ownerAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "mission_owner_decision_dispatch_stalled",
          idempotencyKey,
          payload: {
            issueId: ownerActionIssue.id,
            missionId: mission.id,
            mutation: "mission_owner_decision_dispatch_stalled",
            sourceIssueId: sourceIssue.id,
            dispatchStatus,
          },
          requestedByActorType: "system",
          requestedByActorId: "mission-owner-supervision-monitor",
          contextSnapshot: {
            issueId: ownerActionIssue.id,
            missionId: mission.id,
            source: "mission_owner_decision_dispatch_stalled",
            sourceIssueId: sourceIssue.id,
            dispatchStatus,
          },
        }),
    ),
    onMissionOwnerPeriodicReviewWakeRequested: skipWakeupWhenMissionBlocksWork(
      async ({ mission, openOwnerActionIds, inFlightUnitLabels, idempotencyKey }) => {
        const [oversightIssue] = await db.select({ id: issues.id }).from(issues).where(and(
          eq(issues.companyId, mission.companyId),
          eq(issues.missionId, mission.id),
          eq(issues.originKind, "mission_main_executor_oversight"),
          inArray(issues.status, ["backlog", "todo", "in_progress", "blocked", "in_review"]),
        )).orderBy(issues.createdAt).limit(1);
        if (!oversightIssue) return null;
        return heartbeat.wakeup(mission.ownerAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "mission_owner_periodic_review",
          idempotencyKey,
          payload: {
            issueId: oversightIssue.id,
            missionId: mission.id,
            mutation: "mission_owner_periodic_review",
            openOwnerActionIds,
            inFlightUnits: inFlightUnitLabels,
          },
          requestedByActorType: "system",
          requestedByActorId: "mission-owner-supervision-monitor",
          contextSnapshot: {
            issueId: oversightIssue.id,
            missionId: mission.id,
            source: "mission_owner_periodic_review",
            openOwnerActionIds,
            inFlightUnits: inFlightUnitLabels,
          },
        });
      },
    ),
    onPlanQaIssueCreated: enqueuePlanQaWakeup,
  });

  return async (companyId, now) => {
    const result = await service.runActiveMissionOwnerSupervision({
      companyId,
      now,
      staleAfterMinutes: 30,
      applySafeActions: true,
      applyOwnerDecisionActions: true,
      dispatchOwnerDecisionWakeups: true,
    });
    return {
      findings: result.missions.flatMap((mission) => mission.findings),
      appliedActions: result.missions.flatMap((mission) =>
        mission.appliedActions.map((action) => (typeof action === "string" ? action : JSON.stringify(action)))),
    };
  };
}

/** 라이브와 같은 레인 순서를 한 번 실행한다. 시나리오 전용 레인은 없다. */
export function createLiveDriver(
  db: Db,
  options: { onRetryDispatch?: (missionId: string) => void } = {},
): LiveDriver {
  const heartbeat = heartbeatService(db);
  const reconciler = createNativeWorkflowReconciler({ db, timeoutMinutes: 60 });
  const dispatchCounts = new Map<string, number>();
  const alignedRunIds = new Set<string>();
  const alignedClockRows: LiveClockAlignment = {
    decisionIds: new Set<string>(),
    transitionEventIds: new Set<string>(),
  };
  const supervise = createLiveSupervision(db, (missionId) => {
    dispatchCounts.set(missionId, (dispatchCounts.get(missionId) ?? 0) + 1);
    options.onRetryDispatch?.(missionId);
  });
  return {
    retryDispatchCount: (missionId) => dispatchCounts.get(missionId) ?? 0,
    async tick(companyId, now) {
      // 레인이 DB 시계 행을 읽기 전에 한 번 정렬한다. tick 끝에도 호출해 이번 tick 이 만든 행을
      //   다음 tick 의 레인이 읽기 전에 맞춘다(Set 으로 행당 한 번만).
      await alignLiveDbClockRows(db, companyId, now, alignedClockRows);
      await heartbeat.reapOrphanedRuns({
        staleThresholdMs: 5 * 60_000,
        activeExecutionTimeoutMs: 15 * 60_000,
        queuedStaleThresholdMs: 15 * 60_000,
      });
      await heartbeat.reapStaleBusyMissionRuntimes().catch((error) => {
        throw new Error(`live recovery lane failed: ${
          error instanceof Error ? error.message : String(error)
        }`, { cause: error });
      });
      await heartbeat.reapStalledIssueExecutionLocks().catch((error) => {
        throw new Error(`live recovery lane failed: ${
          error instanceof Error ? error.message : String(error)
        }`, { cause: error });
      });
      // 라이브 recovery lane 과 같은 단일 전역 sweep. agentId 로 쪼개지 않는다.
      await heartbeat.resumeQueuedRuns();
      await waitCompanyRunsSettled(db, companyId);
      await reconciler.reconcile(now);
      const summary = await supervise(companyId, now);
      await waitCompanyRunsSettled(db, companyId);
      await alignQueuedRunTimestamps(db, companyId, now, alignedRunIds);
      await alignLiveDbClockRows(db, companyId, now, alignedClockRows);
      return summary;
    },
  };
}

export type OperatorDecisionRow = typeof operatorDecisions.$inferSelect;

export async function companyCards(db: Db, companyId: string): Promise<OperatorDecisionRow[]> {
  return db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
}

export function missionScopedCards(cards: OperatorDecisionRow[], missionId: string): OperatorDecisionRow[] {
  return cards.filter((card) => (card.sourceContext as { missionId?: string | null } | null)?.missionId === missionId);
}

export function outageCards(cards: OperatorDecisionRow[]): OperatorDecisionRow[] {
  return cards.filter((card) => card.sourceType === "provider_quota_outage");
}

export function assertCardLimits(
  cards: OperatorDecisionRow[],
  missionList: MissionFixture[],
  maxOutageCards: number,
): void {
  for (const mission of missionList) {
    expect(missionScopedCards(cards, mission.missionId).length).toBeLessThanOrEqual(1);
  }
  expect(outageCards(cards).length).toBeLessThanOrEqual(maxOutageCards);
  const requestKeys = new Set(outageCards(cards).map((card) => card.requestKey));
  expect(requestKeys.size).toBe(outageCards(cards).length);
}

export function assertNoResolvedCards(cards: OperatorDecisionRow[]): void {
  for (const card of cards) {
    expect(card.resolvedAt).toBeNull();
    expect(card.resolvedByUserId).toBeNull();
    expect(card.status).not.toBe("resolved");
  }
}

export function assertOutageHappened(runs: HeartbeatRunRow[], errorText: string): void {
  const failed429 = runs.filter((run) => run.status === "failed" && (run.error ?? "").includes(errorText));
  expect(failed429.length).toBeGreaterThanOrEqual(1);
  const queuedRetry = runs.some((run) => run.status === "queued"
    && (run.retryOfRunId !== null || readNonEmpty(run.contextSnapshot?.fallbackOfRunId) !== null));
  expect(queuedRetry).toBe(true);
}

export function assertNativeResumeLineage(run: HeartbeatRunRow, originalRunId: string): void {
  const context = (run.contextSnapshot ?? {}) as Record<string, unknown>;
  const isOriginal = run.id === originalRunId;
  const isQueuedRetryLineage = run.retryOfRunId !== null || readNonEmpty(context.fallbackOfRunId) !== null;
  const isNativeResumeWake = readNonEmpty(context.wakeReason) === "workflow_step_runnable";
  expect(isOriginal || isQueuedRetryLineage || isNativeResumeWake).toBe(true);
}

export async function assertStepCompleted(db: Db, mission: MissionFixture): Promise<boolean> {
  const step = await readStep(db, mission.stepRunId);
  const issue = await readIssue(db, mission.issueId);
  const run = await readWorkflowRun(db, mission.workflowRunId);
  return step.status === "completed" && issue.status === "done" && run.status === "completed";
}

export { PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS, globalProviderPacingTracker, globalUsageLimitGate };