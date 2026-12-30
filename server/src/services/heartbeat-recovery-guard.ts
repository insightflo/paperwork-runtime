import { and, eq, inArray, is, or } from "drizzle-orm";
import { agents, agentWakeupRequests, companies, heartbeatRuns, issues, missions, workflowRuns, workflowStepRuns, type Db } from "@paperwork/db";
import { AGENT_NON_INVOKABLE_STATUSES } from "@paperwork/shared";
import { PgTransaction } from "drizzle-orm/pg-core";
import { isQaCorrectionRootOwnerRequired } from "./issue-assignment-wakeup.js";
import { captureQaCorrectionExecutionIdentity, isClaimDiscoveryHold, QaCorrectionClaimRejected, withQaCorrectionClaimRoot,
  withQaCorrectionExecutionRoot, type ExecutionBoundary, type QaCorrectionExecutionBox }
  from "./workflow/control-flow/qa-correction-claim-root.js";
import { isC5PreInvocationRollback, QaRemediationAdmissionHold, readC5NotInvokedProof, type QaRemediationSharedAdmissionRuntime }
  from "./workflow/control-flow/qa-remediation-admission-root.js";
import { conflict, HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { assertHeartbeatAdapterMayStart, createHeartbeatAdapterScope } from "./heartbeat-adapter-scope.js";
import { runtimeExecutionLifecycle } from "./runtime-execution-lifecycle.js";
import { budgetService } from "./budgets.js";
import { assertRunNotReplaced } from "./workflow/run-replacement-guard.js";
import { budgetBlockers } from "./workflow/resume/preview-facts.js";
import { assertMissionRuntimeAcceptsWork } from "./missions/mission-runtime-manager.js";
import { claimQueuedHeartbeatRun } from "./heartbeat-finalization/shadow-writes.js";
import { preparePauseChildAdmission, assertCurrentPauseChild, type PauseChildAdmission } from "./heartbeat-pause-admission.js";
import { acceptOwnerHumanResponseAtClaim, assertOwnerHumanResponseDelivery,
  recordOwnerHumanAdapterStart, type OwnerResponseRun, type OwnerResponseScope,
} from "./missions/owner-human-response.js";

type Scope = OwnerResponseScope & {
  id?: string;
  companyId: string; agentId: string;
  issueId?: string | null; missionId?: string | null;
  workflowRunId?: string | null; workflowStepRunId?: string | null;
  contextSnapshot?: unknown; wakeupRequestId?: string | null; idempotencyKey?: string | null;
  source?: string | null; reason?: string | null; payload?: unknown;
  requestedByActorType?: string | null; requestedByActorId?: string | null;
  operatorDecisionInitialAdmission?: boolean; operatorDecisionStoredAdmission?: boolean; operatorDecisionOnly?: boolean;
};
function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function text(value: unknown): string | null { return typeof value === "string" && value.trim() ? value : null; }

/** OR all identity paths; owner issue membership alone is not execution linkage. Caller owns the transaction. */
export async function assertHeartbeatRecoveryAdmission(db: Db, input: Scope) {
  const context = record(input.contextSnapshot);
  let ownerDelivery = Boolean(await assertOwnerHumanResponseDelivery(db, input));
  if (!ownerDelivery && input.id && input.wakeupRequestId
    && !input.operatorDecisionInitialAdmission && !input.operatorDecisionStoredAdmission) {
    ownerDelivery = Boolean(await acceptOwnerHumanResponseAtClaim(db, input as OwnerResponseRun));
  }
  if (input.operatorDecisionOnly) return;
  const issueIds = [...new Set([input.issueId, text(context.issueId)].filter((id): id is string => !!id))];
  const stepIds = [...new Set([input.workflowStepRunId, text(context.workflowStepRunId)].filter((id): id is string => !!id))];
  const runIds = new Set([input.workflowRunId, text(context.workflowRunId)].filter((id): id is string => !!id));
  if (input.wakeupRequestId) {
    const [wake] = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.id, input.wakeupRequestId), eq(agentWakeupRequests.companyId, input.companyId)));
    if (wake?.workflowRunId) runIds.add(wake.workflowRunId);
    if (wake?.workflowStepRunId) stepIds.push(wake.workflowStepRunId);
    if (wake?.issueId) issueIds.push(wake.issueId);
  }
  if (issueIds.length || stepIds.length) {
    const steps = await db.select({ runId: workflowStepRuns.workflowRunId }).from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
      .where(and(eq(workflowRuns.companyId, input.companyId), or(inArray(workflowStepRuns.issueId, issueIds), inArray(workflowStepRuns.id, stepIds))));
    for (const step of steps) runIds.add(step.runId);
    const origins = await db.select({ runId: issues.originRunId }).from(issues).where(and(
      eq(issues.companyId, input.companyId), inArray(issues.id, issueIds), eq(issues.originKind, "workflow_execution")));
    for (const origin of origins) if (origin.runId) runIds.add(origin.runId);
  }
  if (!runIds.size && !input.missionId && !ownerDelivery) return;
  const runs = await db.select().from(workflowRuns).where(and(eq(workflowRuns.companyId, input.companyId), inArray(workflowRuns.id, [...runIds])));
  if (runs.length !== runIds.size) throw conflict("heartbeat_workflow_scope_missing");
  runs.sort((a, b) => (a.missionId ?? "").localeCompare(b.missionId ?? "") || a.id.localeCompare(b.id));
  // A pause receipt can carry an explicit original mission without borrowing a workflow from context.
  if (input.missionId && !runs.some(r => r.missionId === input.missionId)) {
    await db.select().from(missions).where(and(eq(missions.id, input.missionId), eq(missions.companyId, input.companyId))).for("no key update");
    await assertMissionRuntimeAcceptsWork(db, { companyId: input.companyId, missionId: input.missionId });
  }
  for (const run of runs) {
    // NO KEY UPDATE conflicts with replacement's UPDATE lock but permits FK key-share
    // reads by the existing session initializer on its separate connection.
    if (run.missionId) {
      await db.select().from(missions).where(and(eq(missions.id, run.missionId), eq(missions.companyId, input.companyId))).for("no key update");
      await assertMissionRuntimeAcceptsWork(db, { companyId: input.companyId, missionId: run.missionId });
    }
    const [locked] = await db.select().from(workflowRuns).where(and(eq(workflowRuns.id, run.id), eq(workflowRuns.companyId, input.companyId))).for("no key update");
    if (!locked || locked.missionId !== run.missionId) throw conflict("workflow_run_scope_changed");
    await assertRunNotReplaced(db, run.id, input.companyId);
    if (locked.status === "cancelled") throw conflict("workflow_run_cancelled");
  }
  // The monthly counters are authoritative even before an asynchronous pause policy fires.
  // Share locks keep budget/cancel updates from crossing the actual adapter-start boundary.
  const [company] = await db.select().from(companies).where(eq(companies.id, input.companyId)).for("share");
  const [agent] = await db.select().from(agents).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId))).for("share");
  if (!company || !agent || budgetBlockers(company).length || budgetBlockers(agent).length) throw conflict("heartbeat_workflow_budget_hard_stop");
  if ((AGENT_NON_INVOKABLE_STATUSES as readonly string[]).includes(agent.status)) throw conflict("heartbeat_agent_not_invokable");
  const block = await budgetService(db).getInvocationBlock(input.companyId, input.agentId, {
    issueId: input.issueId ?? text(context.issueId), projectId: text(context.projectId),
  });
  if (block) throw conflict(block.reason);
}

/** Claim and replacement admission serialize on the same mission/source-run locks. */
async function claimWithinAdmission(t: Db, run: typeof heartbeatRuns.$inferSelect, claimedAt: Date,
  pause: PauseChildAdmission | null) {
  const [agent] = await t.select().from(agents).where(eq(agents.id, run.agentId));
  if (!agent || (AGENT_NON_INVOKABLE_STATUSES as readonly string[]).includes(agent.status)) throw conflict("Cancelled because the agent is not invokable");
  const context = record(run.contextSnapshot);
  const block = await budgetService(t).getInvocationBlock(run.companyId, run.agentId, { issueId: text(context.issueId), projectId: text(context.projectId) });
  if (block) throw conflict(block.reason);
  const missionId = text(context.missionId);
  if (missionId) await assertMissionRuntimeAcceptsWork(t, { companyId: run.companyId, missionId });
  await assertCurrentPauseChild(t, run, pause);
  return await claimQueuedHeartbeatRun(t, run, claimedAt);
}

async function guardedClaim(db: Db, run: typeof heartbeatRuns.$inferSelect, claimedAt: Date) {
  let pause: PauseChildAdmission | null = null;
  return withQaCorrectionClaimRoot(db, run, async t => {
    pause = await preparePauseChildAdmission(t, run, missionId => assertHeartbeatRecoveryAdmission(t, { ...run, missionId }));
  }, async t => claimWithinAdmission(t, run, claimedAt, pause));
}

// Preserve main's definitive refusal before C5 discovery; locked admission still rechecks before work.
async function preflightC5Refusal(db: Db, run: typeof heartbeatRuns.$inferSelect, adapterStart = false) {
  const passed = {}; // Even a successful preflight must roll back owner-response acceptance writes.
  try {
    await db.transaction(async tx => {
      await assertHeartbeatRecoveryAdmission(tx as unknown as Db, run);
      if (!adapterStart) throw passed;
      const [current] = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).for("share");
      if (!current || current.status !== "running" || executionIdentity(current) !== executionIdentity(run)) {
        throw conflict("heartbeat_execution_cancelled_or_scope_changed");
      }
      throw passed;
    });
  } catch (error) {
    if (error === passed) return;
    const missionRefusal = error instanceof Error && "code" in error && error.code === "mission_not_accepting_work";
    throw error instanceof HttpError || missionRefusal ? new QaCorrectionClaimRejected(error) : error;
  }
}

async function guardedC5Claim(db: Db, run: typeof heartbeatRuns.$inferSelect, claimedAt: Date,
  sharedAdmission: QaRemediationSharedAdmissionRuntime): Promise<ExecutionBoundary<typeof heartbeatRuns.$inferSelect | null>> {
  await preflightC5Refusal(db, run);
  let pause: PauseChildAdmission | null = null;
  return withQaCorrectionExecutionRoot(db, run, {
    phase: "claim",
    sharedAdmission,
    admit: async (t, currentRun) => {
      pause = await preparePauseChildAdmission(t, currentRun,
        missionId => assertHeartbeatRecoveryAdmission(t, { ...currentRun, missionId }));
    },
    work: async (t, currentRun) => claimWithinAdmission(t, currentRun, claimedAt, pause),
  });
}

/** Preserve the existing direct claim API; public queue callers also distinguish registered deferral. */
export async function claimHeartbeatWithRecoveryGuard(db: Db, run: typeof heartbeatRuns.$inferSelect, claimedAt: Date) {
  const outcome = await guardedClaim(db, run, claimedAt);
  return outcome.kind === "performed" ? outcome.value : null;
}

function executionIdentity(run: typeof heartbeatRuns.$inferSelect) {
  const context = record(run.contextSnapshot);
  return JSON.stringify([run.agentId, run.issueId, run.wakeupRequestId, run.workflowStepRunId,
    run.workflowExecutionGeneration, run.retryOfRunId, context.issueId, context.workflowRunId, context.workflowStepRunId]);
}

/** Start the adapter under the lock, but never hold a DB transaction for its lifetime.
 * The returned box prevents Promise assimilation until after the transaction commits.
 */
export async function executeHeartbeatWithRecoveryGuard<T>(db: Db, run: typeof heartbeatRuns.$inferSelect, execute: () => Promise<T>): Promise<T> {
  let pause: PauseChildAdmission | null = null;
  const started = await withQaCorrectionClaimRoot(db, run, async t => {
    pause = await preparePauseChildAdmission(t, run, missionId => assertHeartbeatRecoveryAdmission(t, { ...run, missionId }));
  }, async t => {
    await assertCurrentPauseChild(t, run, pause);
    // C08 currentness owns the mission/authority prefix before the heartbeat lock.
    // The locked heartbeat is then revalidated before the adapter can start.
    await recordOwnerHumanAdapterStart(t, run);
    const [current] = await t.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId))).for("share");
    if (!current || current.status !== "running" || executionIdentity(current) !== executionIdentity(run)) {
      throw Object.assign(conflict("heartbeat_execution_cancelled_or_scope_changed"), { code: "heartbeat_recovery_blocked" });
    }
    assertHeartbeatAdapterMayStart(createHeartbeatAdapterScope(runtimeExecutionLifecycle, { runId: run.id,
      wakeupRequestId: run.wakeupRequestId, executorOwnerLeaseToken: run.executorOwnerLeaseToken,
      executionEpoch: run.executionEpoch, workflowExecutionGeneration: run.workflowExecutionGeneration }), runtimeExecutionLifecycle);
    const result = execute();
    // Attach immediately so an adapter's synchronous rejection cannot be unhandled while committing.
    void result.catch(() => {});
    return { result };
  }).catch(error => {
    throw Object.assign(error, { code: "heartbeat_recovery_blocked" });
  });
  if (started.kind !== "performed") {
    throw Object.assign(conflict("heartbeat_execution_deferred"), { code: "heartbeat_recovery_blocked" });
  }
  return started.value.result;
}

/** Opt-in public adapter start: retain the existing heartbeat admission checks while
 * returning C5's authenticated pre-invocation hold separately from started work.
 */
export async function startHeartbeatWithC5ExecutionGuard<T>(db: Db,
  run: typeof heartbeatRuns.$inferSelect, execute: () => Promise<T>,
  sharedAdmission: QaRemediationSharedAdmissionRuntime): Promise<ExecutionBoundary<QaCorrectionExecutionBox<T>>> {
  let pause: PauseChildAdmission | null = null;
  try {
    await preflightC5Refusal(db, run, true);
    return await withQaCorrectionExecutionRoot(db, run, {
      phase: "adapter_start",
      sharedAdmission,
      admit: async (t, currentRun) => {
        pause = await preparePauseChildAdmission(t, currentRun,
          missionId => assertHeartbeatRecoveryAdmission(t, { ...currentRun, missionId }));
      },
      work: async (t, currentRun, _scope, _context, invokeOnce) => {
        await assertCurrentPauseChild(t, currentRun, pause);
        await recordOwnerHumanAdapterStart(t, currentRun);
        const [current] = await t.select().from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.id, currentRun.id), eq(heartbeatRuns.companyId, currentRun.companyId))).for("share");
        if (!current || current.status !== "running" || executionIdentity(current) !== executionIdentity(currentRun)) {
          throw Object.assign(conflict("heartbeat_execution_cancelled_or_scope_changed"), { code: "heartbeat_recovery_blocked" });
        }
        assertHeartbeatAdapterMayStart(createHeartbeatAdapterScope(runtimeExecutionLifecycle, { runId: currentRun.id,
          wakeupRequestId: currentRun.wakeupRequestId, executorOwnerLeaseToken: currentRun.executorOwnerLeaseToken,
          executionEpoch: currentRun.executionEpoch, workflowExecutionGeneration: currentRun.workflowExecutionGeneration }), runtimeExecutionLifecycle);
        return invokeOnce(execute);
      },
    });
  } catch (error) {
    const failure = error instanceof Error ? error : new Error("heartbeat recovery admission failed", { cause: error });
    throw Object.assign(failure, { code: "heartbeat_recovery_blocked" });
  }
}

type Run = typeof heartbeatRuns.$inferSelect;
export type ClaimOutcome =
  | { kind: "claimed"; run: Run }
  | { kind: "not_claimed" }
  | { kind: "waiting"; reason: "retry_backoff" | "blocked_primary" | "pacing" }
  | { kind: "root_deferred" }
  | { kind: "correction_rejected" }
  | { kind: "c5_held" }
  | { kind: "c5_unknown" };
type ClaimEffects = {
  db: Db;
  sharedAdmission?: QaRemediationSharedAdmissionRuntime;
  cancelRun: (id: string, reason: string, resumeQueue: false) => Promise<unknown>;
  recordQueueTransitionEvent: (event: Parameters<typeof import("./heartbeat.js").recordHeartbeatQueueTransitionEvent>[1]) => Promise<void>;
  publishLiveEvent: typeof import("./live-events.js").publishLiveEvent;
  setWakeupStatus: (id: string | null, status: "claimed", patch: { claimedAt: Date }) => Promise<unknown>;
};

/** Cancellation is awaited after root rollback; only a real correction rejection enables queue refresh. */
export async function claimQueuedRunWithRecoveryGuard(deps: ClaimEffects, run: Run): Promise<ClaimOutcome> {
  if (run.status !== "queued") return { kind: "claimed", run };
  const claimedAt = new Date();
  let outcome: Awaited<ReturnType<typeof guardedClaim>> | ExecutionBoundary<Run | null>;
  try {
    outcome = deps.sharedAdmission
      ? await guardedC5Claim(deps.db, run, claimedAt, deps.sharedAdmission)
      : await guardedClaim(deps.db, run, claimedAt);
  }
  catch (error) {
    if (isQaCorrectionRootOwnerRequired(error)
      || (is(deps.db, PgTransaction) && error instanceof QaCorrectionClaimRejected)) throw error;
    if (deps.sharedAdmission && error instanceof QaRemediationAdmissionHold) {
      return { kind: (isClaimDiscoveryHold(error, deps.db, captureQaCorrectionExecutionIdentity(run))
        || isC5PreInvocationRollback(error, deps.db, captureQaCorrectionExecutionIdentity(run), "claim")) ? "c5_held" : "c5_unknown" };
    }
    await deps.cancelRun(run.id, error instanceof Error ? error.message : "Heartbeat claim refused", false);
    return { kind: error instanceof QaCorrectionClaimRejected ? "correction_rejected" : "not_claimed" };
  }
  if (outcome.kind === "c5_held_not_invoked") {
    try { readC5NotInvokedProof(outcome.proof, deps.db, captureQaCorrectionExecutionIdentity(run), "claim"); }
    catch { return { kind: "c5_unknown" }; }
    return { kind: "c5_held" };
  }
  if (outcome.kind === "root_deferred") return { kind: "root_deferred" };
  if (outcome.kind === "not_claimed") return { kind: "not_claimed" };
  if (outcome.kind !== "performed") return outcome;
  const claimed = outcome.value;
  if (!claimed) return { kind: "not_claimed" };
  // [Task 6C] queue_run_started event (queued→running transition)
  await deps.recordQueueTransitionEvent({
    companyId: claimed.companyId,
    heartbeatRunId: claimed.id,
    wakeupRequestId: claimed.wakeupRequestId,
    issueId: claimed.issueId,
    eventType: "queue_run_started",
    layer: "heartbeat",
    decision: "running",
    reason: "claim_succeeded",
    reasonCode: "claim_succeeded",
    idempotencyKey: `queue-run-started:${claimed.id}`,
  });

  deps.publishLiveEvent({
    companyId: claimed.companyId,
    type: "heartbeat.run.status",
    payload: {
      runId: claimed.id,
      agentId: claimed.agentId,
      status: claimed.status,
      invocationSource: claimed.invocationSource,
      triggerDetail: claimed.triggerDetail,
      error: claimed.error ?? null,
      errorCode: claimed.errorCode ?? null,
      startedAt: claimed.startedAt ? new Date(claimed.startedAt).toISOString() : null,
      finishedAt: claimed.finishedAt ? new Date(claimed.finishedAt).toISOString() : null,
    },
  });

  await deps.setWakeupStatus(claimed.wakeupRequestId, "claimed", { claimedAt });
  return { kind: "claimed", run: claimed };
}

/** 병합 큐 walk 항목의 순서 키 — class 규칙은 quality/native-wake.ts 가 단일 출처다. */
export type MergedQueueRunCandidate = {
  run: Run;
  id: string;
  queueClass: number;
  queueRequestedAt: Date;
};
export type MergedQueueWakeCandidate = {
  id: string;
  queueClass: number;
  queueRequestedAt: Date;
};
export type QueueClaims = {
  c5QueueOptIn: boolean;
  /** 이 에이전트의 모든 queued run 과 순서 키(읽기 상한 없음 — 같은 미션 run 뒤의 wake 가 그 run 을 가릴 수 없게). */
  selectRuns: () => Promise<MergedQueueRunCandidate[]>;
  /** run-less queued wake 후보 — 읽기 상한 4×슬롯이 여기에만 걸린다. */
  selectWakeCandidates: (slots: number) => Promise<MergedQueueWakeCandidate[]>;
  /** walk 위치의 wake 하나를 승격한다(승격 실패 시 null). */
  promoteWake: (wakeId: string) => Promise<Run | null>;
  /** walk 뒤 꼬리: pause-resume 전달과 deferred owner wake, 오늘 순서 유지.
   *   readWindow 는 deferred owner wake 후보 읽기 상한(기본값: 오늘의 4×limit)이다 —
   *   증분 승격( limit=1 )이 읽기 창까지 4행으로 줄이지 않게 호출자가 따로 전달한다. */
  promoteTail: (limit: number, readWindow?: number) => Promise<Run[]>;
  claim: (run: Run) => Promise<ClaimOutcome>;
  publish: (run: Run) => void;
};
type MergedEntry = { id: string; queueClass: number; queueRequestedAt: Date; run?: Run };

/** Caller holds the agent-start lock; finite C5 queue progress is limited to its explicit owner opt-in.
 * [WAKE-STARVATION-1224 Stage B] queued run 과 run-less wake 를 (class, 원래 요청 시각, id) 순서로
 *   한 줄로 걸어 빈 슬롯을 채운다. 선두 항목의 사전-클레임 대기(backoff/차단/속도조절)는 pass 를
 *   멈추지 않고 건너뛴다(waiting); guard 거부·race 등 나머지 정지/refresh 규칙은 오늘과 같다.
 *   blocked_primary/pacing 대기가 슬롯 수에 차면 wake 승격(꼬리 포함)만 멈춘다 — 오늘의 보호
 *   (자리 수만큼 run 이 블록을 기다린다)를 유지하고 매 pass 쌓이지 않게 한다. retry_backoff 는
 *   승격을 제한하지 않는다. 이 pass 의 승격 수(시작 못한 항목 포함)는 시작 시점의 빈 슬롯을 넘지 않는다. */
export async function claimAvailableHeartbeatRuns(deps: QueueClaims, slots: number): Promise<Run[]> {
  const claimed: Run[] = [];
  const attempted = new Set<string>();
  const wakeAttempted = new Set<string>();
  const c5QueueOptIn = deps.c5QueueOptIn;
  let waitingBlocked = 0;
  let promotions = 0;
  let stopped = false;
  let refresh = false;
  let tailDone = false;
  // [rework r2 item 3 / rework r3 / S1-5] wake·꼬리 승격 중 던져진 첫 비-제어신호 오류(객체 래핑으로 throw undefined 구분).
  //   재던짐은 클레임된 run 이 없을 때만 한다 — claimed run 이 있는 채로 던지면 호출자의
  //   catch 경로가 run 을 running 인 채 실행 없이 버리고 pacing 자리까지 샌다. 병합 순서로
  //   wake 가 run 앞에 와도 하나의 실패 wake 가 뒤 항목을 막지 않게 하는 취지(r2)는 유지된다.
  let wakePromotionFailure: { error: unknown } | null = null;
  let tailPromotionFailed = false; // [S1-5] 꼬리 실패 전용 표시 — wakePromotionFailure 는 walk 중 실패로 채워질 수 있어 추론하지 않는다.

  const recordOutcome = (result: ClaimOutcome) => {
    if (result.kind === "claimed") { claimed.push(result.run); return; }
    if (result.kind === "waiting") {
      if (result.reason !== "retry_backoff") waitingBlocked += 1;
      return;
    }
    if (result.kind === "correction_rejected" || (c5QueueOptIn && result.kind === "c5_held")) refresh = true;
    else if (result.kind === "root_deferred" || result.kind === "c5_unknown"
      || (c5QueueOptIn && result.kind === "not_claimed")
      || (!c5QueueOptIn && result.kind === "c5_held")) stopped = true;
  };

  const claimItem = async (run: Run) => {
    if (attempted.has(run.id)) return;
    attempted.add(run.id);
    recordOutcome(await deps.claim(run));
  };

  const tryPromoteWake = async (wakeId: string) => {
    if (wakeAttempted.has(wakeId) || promotions >= slots || waitingBlocked >= slots) return;
    wakeAttempted.add(wakeId);
    let promoted: Run | null;
    try {
      promoted = await deps.promoteWake(wakeId);
    } catch (error) {
      // [rework r2 item 3] 기준은 run 을 먼저 시도한 뒤 wake 승격 단계에서 예외가 전파됐다.
      //   병합 순서로 wake 가 run 앞에 오므로 즉시 전파하면 하나의 반복 실패 wake(예: 교정
      //   wake)가 그 agent 의 이후 모든 queued run 을 막는다. QaCorrectionRootOwnerRequired 는
      //   의도적 제어 신호(세이브포인트는 교정 작업을 소유할 수 없다)이므로 기준처럼 즉시 전파하고,
      //   나머지 오류는 경고를 남기고 pass 를 계속 진행한 뒤 끝에서 클레임된 run 이 없을 때만
      //   재던진다(r3). 클레임 오류는 기준과 같이 여기서 잡지 않는다(claimQueuedRunWithRecoveryGuard
      //   의 결과 계약이 관리한다).
      if (isQaCorrectionRootOwnerRequired(error)) throw error;
      logger.warn({ err: error, wakeupRequestId: wakeId }, "heartbeat_queue_wake_promotion_failed");
      if (!wakePromotionFailure) wakePromotionFailure = { error };
      return;
    }
    if (!promoted) return;
    promotions += 1; // 시작하지 못한 승격 항목도 예산에 센다
    deps.publish(promoted);
    await claimItem(promoted);
  };

  const toEntry = (candidate: MergedQueueRunCandidate): MergedEntry => ({
    id: candidate.id, queueClass: candidate.queueClass, queueRequestedAt: candidate.queueRequestedAt, run: candidate.run,
  });
  const byQueueOrder = (a: MergedEntry, b: MergedEntry) => a.queueClass - b.queueClass
    || a.queueRequestedAt.getTime() - b.queueRequestedAt.getTime()
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const [runs, wakes] = await Promise.all([deps.selectRuns(), deps.selectWakeCandidates(slots)]);
  let entries: MergedEntry[] = [
    ...runs.map(toEntry),
    ...wakes.map((wake): MergedEntry => ({ id: wake.id, queueClass: wake.queueClass, queueRequestedAt: wake.queueRequestedAt })),
  ].sort(byQueueOrder);

  for (;;) {
    for (const entry of entries) {
      if (stopped || claimed.length >= slots) break;
      if (entry.run) await claimItem(entry.run);
      else await tryPromoteWake(entry.id);
    }
    if (stopped || claimed.length >= slots) break;
    if (refresh) {
      // [rework r2 item 1] correction_rejected/c5_held refresh: c5 opt-in 에서는 pass 시작 때 읽은
      //   run 목록만이 이번 한 바퀴의 대상이다(기준 동작 — 스냅샷 필터). 병합 walk 는 그 목록을 전부
      //   이미 시도했으므로 DB 재읽기는 pass 도중 생긴 run 을 잠금 안에 끌어들이기만 한다. c5
      //   opt-in 이 꺼진 경우는 기준처럼 queued run 을 DB 에서 다시 읽는다.
      const reRead = !c5QueueOptIn;
      refresh = false;
      if (reRead) {
        const fresh = (await deps.selectRuns()).filter((candidate) => !attempted.has(candidate.run.id));
        if (fresh.length) { entries = fresh.map(toEntry); continue; }
      }
    }
    if (tailDone) break;
    tailDone = true;
    // [rework r1] 꼬리도 한 번에 뭉치지 않고 하나씩 승격한다: promoteTail(1) 을 부르기 직전마다
    //   정지·빈 슬롯·blocked_primary/pacing 대기 상한(waitingBlocked < slots)·승격 상한을 다시
    //   평가한다. 검증자 P1: 상한을 묶음 시작에 한 번만 검사하면 빈 슬롯 2개 + 블록을 기다리는
    //   queued run 1개 + deferred owner wake 2개에서 run 3개가 블록을 기다리게 된다(상한 2 초과).
    //   promoteTail(1) 은 성공한 승격만 반환한다 — 전달된 pause 영수증은 receipt.delivery,
    //   승격된 deferred owner wake 는 runId 가 남아 다시 후보로 선택되지 않아 같은 항목이
    //   반복되지 않고(진행 보장), 비어 있으면 정지한다. 항목이 반복될 수 없는 경우에도
    //   promotions < slots 상한이 반복을 유한하게 묶는다. pause-resume 이 deferred owner wake
    //   보다 먼저라는 순서는 promoteTail 내부(heartbeat-queue-claim.ts)가 그대로 유지한다.
    for (;;) {
      if (stopped || claimed.length >= slots || promotions >= slots || waitingBlocked >= slots) break;
      // [rework r2 item 2] 읽기 창은 기준처럼 4×남은 슬롯으로 유지한다(증분 승격 limit=1 과 별개).
      //   창을 넘기지 않으면 막힌 deferred wake 4개 뒤의 claimable 5번째를 슬롯 2개에서 못 읽는다.
      // [S1-5] 꼬리 승격의 일시적 오류도 wake(r2 item 3)과 같은 격리: 제어 신호는 즉시 전파하고 나머지는
      //   경고 후 꼬리만 멈춘다 — refresh 재읽기는 tailPromotionFailed 가, 재던짐·반환은 exit 계약이 정한다.
      let run: Run | undefined;
      try {
        [run] = await deps.promoteTail(1, (slots - claimed.length) * 4);
      } catch (error) {
        if (isQaCorrectionRootOwnerRequired(error)) throw error;
        logger.warn({ err: error }, "heartbeat_queue_tail_promotion_failed");
        if (!wakePromotionFailure) wakePromotionFailure = { error };
        tailPromotionFailed = true;
        break;
      }
      if (!run) break;
      promotions += 1;
      deps.publish(run);
      await claimItem(run);
    }
    if (refresh && !tailPromotionFailed) continue; // tail 클레임 중 refresh — 다시 run 을 읽어 마저 시도한다(꼬리 승격 실패 후 재읽기는 막는다).
    break;
  }
  // [rework r3] claimed run 이 있으면 재던지지 않고 정상 반환한다: 호출자(startNextQueuedRunForAgent)
  //   의 catch 는 프로브만 반납하고 executeRun 루프에 도달하지 않으므로, 재던지면 이미 running 으로
  //   클레임된 run 이 실행 없이 버려지고 실행 경로에서만 놓아주는 pacing 자리(만료 없음)까지 샌다.
  //   경고는 tryPromoteWake 와 꼬리 가드(S1-5)에서 이미 기록한다. 클레임된 run 이 없을 때만 기준처럼
  //   첫 오류를 재던져, 호출자가 실패 승격(wake/꼬리)을 failed 로 처리하는 기존 보호(promoteOrphanCandidates 등)를 유지한다.
  if (wakePromotionFailure && claimed.length === 0) throw wakePromotionFailure.error;
  return claimed;
}
