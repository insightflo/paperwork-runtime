/**
 * Workflow Reconciler
 *
 * Handles automatic reconciliation of workflow state after failures or interruptions.
 * Replaces PluginContext with direct database access via Drizzle.
 */

import { type Db, workflowRuns, workflowStepRuns } from "@paperwork/db";
import { eq, and, lt, gte, inArray, or, sql } from "drizzle-orm";
import { reconcileDeadlockedWorkflowRuns } from "./deadlock-reconciler.js";
import { reconcileRunnableWorkflowStepWakeups } from "./runnable-step-wakeups-reconciler.js";
import { reconcileDueWorkflowStepRetries } from "./retry-reconciler.js";
import { reconcileGraceWaitingControlNodes } from "./grace-waiting-control-node-reconciler.js";
import { reconcileWorkflowChildStepWaits } from "./workflow-child-execution.js";
import { reconcileUnmaterializedChildStartTimeout } from "./workflow-child-start-recovery-timeout.js";
import { hasActiveWorkflowReworkIteration } from "./rework-liveness.js";
import { isChildStartContention, isChildStartDatabaseTimeout } from "./workflow-child-start-contention.js";
// [run-terminal-boundary v1] stuck 강제 종결의 경계 우회 + 커밋 후 부작용 즉시 실행(플래그 게이팅은 호출자 책임).
import { settleStuckFailureCascade } from "./failure-cascade-finalization.js";
import { liveStepRunClause } from "./step-run-liveness.js";
import { isRunTerminalBoundaryV1Enabled } from "./run-terminal-boundary-flag.js";
import { settleTerminalToolQueueClaims } from "./tool-queue-terminal-settlement.js";
import { reconcileGateACheckpointStalls } from "./decision-gate-a-evaluator.js";
import { reconcilePendingDecisionGateOutcomes } from "./decision-gate-outcome-backprop.js";
import { hasPendingHumanWaitEngineCard, reconcileHumanWaitResumableRuns } from "./human-wait-engine-card.js";

const DEFAULT_ORPHAN_STEP_RECONCILE_INTERVAL_MS = 3_600_000;
let lastOrphanStepReconcileAtMs: number | null = null;

function resolveOrphanStepMaintenanceIntervalMs(override?: number): number {
  const value = override ?? Number(process.env.PAPERCLIP_ORPHAN_STEP_MAINTENANCE_INTERVAL_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_ORPHAN_STEP_RECONCILE_INTERVAL_MS;
}

export { reconcileDeadlockedWorkflowRuns } from "./deadlock-reconciler.js";
export { createNativeWorkflowReconciler, type CreateNativeWorkflowReconcilerOptions, type NativeWorkflowReconciler, type NativeWorkflowReconcilerLogger, type NativeWorkflowReconcilerState } from "./native-reconciler.js";
export { reconcileRunnableWorkflowStepWakeups } from "./runnable-step-wakeups-reconciler.js";
export { reconcileGraceWaitingControlNodes } from "./grace-waiting-control-node-reconciler.js";
export { reconcileWorkflowChildStepWaits } from "./workflow-child-execution.js";
export { reconcileDueWorkflowStepRetries } from "./retry-reconciler.js";

/**
 * Reconciliation result for a single workflow run.
 */
export interface ReconciliationResult {
  runId: string;
  action: "recovered" | "failed" | "skipped" | "deferred";
  reason?: string;
}

/**
 * Reconciles all stuck workflow runs.
 *
 * [주의] stuck 판정은 status='running' 이고 startedAt 이 (now - timeoutMinutes) 보다
 *        오래된 run. workflow_runs 에 updatedAt 이 없어 startedAt(시작시각) 기준이다.
 *        단 startedAt 하나로 끝나지 않는다 — 같은 시간 창 안에 (1) heartbeat/열린 이슈
 *        실행 생존(liveStepRunClause), (2) 사람 대기 엔진 카드, (3) step 진행이 있으면
 *        보호한다. (3)은 running/queued/completed 행의 started_at 또는 completed 행의
 *        completed_at 이 cutoff 이후인 경우로, heartbeat·이슈 어느 쪽도 없는 tool step
 *        도 창 안에서 시작/완료되고 있으면 실패 처리하지 않는다(사고 dabffa24: 시작 6초 만에
 *        정산 실패). 창 안에 어떤 시작·완료도 없는 run(스킵 재오픈 직후 첫 step 시작 전 포함)은
 *        여전히 stuck 실패 처리 대상이다 — 장기 실행 워크플로우라면 timeoutMinutes 를 늘릴 것.
 *
 * @param db - Database instance.
 * @param timeoutMinutes - Timeout in minutes before considering a run stuck.
 * @returns List of reconciliation results.
 */
export async function reconcileStuckWorkflowRuns(
  db: Db,
  timeoutMinutes: number = 60,
): Promise<ReconciliationResult[]> {
  const timeout = new Date(Date.now() - timeoutMinutes * 60 * 1000);
  // [run-terminal-boundary v1] 플래그는 pass 당 1회 읽는다 — legacy 경로의 추가 I/O 를 이 한 번으로 제한한다.
  const boundaryEnabled = await isRunTerminalBoundaryV1Enabled(db);

  const stuckRuns = await db
    .select()
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.status, "running"),
        lt(workflowRuns.startedAt, timeout),
      ),
    );

  const results: ReconciliationResult[] = [];

  for (const run of stuckRuns) {
    try {
      // [descope v1] 링크 자식 분기는 전용 모듈이 분류한다 — 자체 변이는 없고 커밋 결과만 보고받는다
      //   ('settled'=커밋 승리, 'skipped'=소유/경합/무효/타임아웃 양보). materialized/일반 run 은 'native'.
      const childStartTimeout = await reconcileUnmaterializedChildStartTimeout(db, {
        childRunId: run.id,
        companyId: run.companyId,
        nativeTimeoutCutoff: timeout,
      });
      if (childStartTimeout === "skipped") {
        results.push({
          runId: run.id,
          action: "skipped",
          reason: "Linked child start is owned or not yet actionable; bounded start recovery owns it",
        });
        continue;
      }
      if (childStartTimeout === "settled") {
        results.push({
          runId: run.id,
          action: "recovered",
          reason: "Unmaterialized linked child start timed out",
        });
        continue;
      }
      // 'native' — materialized 자식/일반 run. 아래의 기존 native liveness 검사로 fall through.
      if (await hasActiveWorkflowReworkIteration(db, {
        companyId: run.companyId,
        workflowRunId: run.id,
      })) {
        results.push({
          runId: run.id,
          action: "skipped",
          reason: "Native control-flow rework iteration is actively executing",
        });
        continue;
      }

      // [P0-25] 실행 생존은 step run 자체가 비종결일 때만 인정한다 — terminal(failed/skipped) step 의
      //   열린 이슈가 run 을 영구 stuck 으로 붙잡는 결함의 수정. 공용 조각은 step-run-liveness.ts.
      const activeStep = await db
        .select({ id: workflowStepRuns.id })
        .from(workflowStepRuns)
        .where(
          and(
            eq(workflowStepRuns.workflowRunId, run.id),
            await liveStepRunClause(db),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);

      if (activeStep) {
        results.push({
          runId: run.id,
          action: "skipped",
          reason: "Active workflow step execution is still running",
        });
        continue;
      }

      // Check if any step runs are still pending
      const pendingSteps = await db
        .select()
        .from(workflowStepRuns)
        .where(
          and(
            eq(workflowStepRuns.workflowRunId, run.id),
            eq(workflowStepRuns.status, "pending"),
          ),
        );

      // [APPROVAL-GATE-1224 사람 대기 면제] pending human_wait 단계의 엔진 카드가 pending/resolved 면
      //   stuck 실패 처리에서 제외한다(카드 없으면 기존대로 실패 — 게이트 미도달).
      if (await hasPendingHumanWaitEngineCard(db, { companyId: run.companyId, workflowRunId: run.id,
        pendingSteps: pendingSteps.map((s) => ({ stepId: s.stepId, executionGeneration: s.executionGeneration })) })) {
        results.push({ runId: run.id, action: "skipped", reason: "Run is waiting on a human decision" });
        continue;
      }

      // [run-terminal-boundary v1] 경계 종결과 선점평가가 같은 stepRun 사실을 소비한다(1회 적재).
      const boundaryStepRuns = boundaryEnabled
        ? await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, run.id))
        : [];

      // [S1-13] 창 안 step 진행 보호 — 두 스냅숏(pendingSteps/boundaryStepRuns) 적재 뒤,
      //   settleStuckFailureCascade 직전에 1회의 bounded 조회로 판정한다. 창 안에 시작한
      //   스텝은 조회가 잡고, 조회 뒤에 시작한 스텝은 스냅숏 불일치로 stale_observation 처리된다
      //   (아무것도 쓰지 않는다). skipped/cancelled/failed 행은 진행이 아니다. 재디스패치는
      //   started_at 을 갱신하지 않으므로(현 실행의 시작각 유지) 이 조건으로 run 을 못 살린다.
      const progressingStep = await db
        .select({ id: workflowStepRuns.id })
        .from(workflowStepRuns)
        .where(and(
          eq(workflowStepRuns.workflowRunId, run.id),
          or(
            and(
              inArray(workflowStepRuns.status, ["running", "queued", "completed"]),
              gte(workflowStepRuns.startedAt, timeout),
            ),
            and(
              eq(workflowStepRuns.status, "completed"),
              gte(workflowStepRuns.completedAt, timeout),
            ),
          ),
        ))
        .limit(1)
        .then((rows) => rows[0] ?? null);

      if (progressingStep) {
        results.push({
          runId: run.id,
          action: "skipped",
          reason: "Workflow run has step progress inside the stuck window",
        });
        continue;
      }

      results.push(await settleStuckFailureCascade(db, {
        run,
        pendingSteps,
        boundaryStepRuns,
        boundaryEnabled,
      }));
    } catch (error) {
      // [설계 §3] 경합(55P03/40P01/40001)은 실패가 아니다 — bounded skipped, 실행 행 무변경.
      // 57014 는 타임아웃 진단 — 회복/실패 정산 근거로 쓰지 않고 skipped 로 양보한다.
      if (isChildStartContention(error) || isChildStartDatabaseTimeout(error)) {
        results.push({
          runId: run.id,
          action: "skipped",
          reason: "stuck pass lost a lock race or hit a statement timeout; execution rows unchanged",
        });
        continue;
      }
      results.push({
        runId: run.id,
        action: "failed",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return results;
}

/**
 * Reconciles orphan workflow step runs (step runs without a valid workflow run).
 *
 * @param db - Database instance.
 * @returns Number of orphan step runs cleaned up.
 */
export async function reconcileOrphanStepRuns(db: Db): Promise<number> {
  // [주의] orphan 은 참조 run 이 삭제된 dangling step_run 만 해당(cascade 밖). 과거엔 terminal
  //   run 의 step_run 까지 DELETE 해 기록이 사라지는 회귀가 있었다.
  const orphanStepRuns = await db
    .select({ id: workflowStepRuns.id })
    .from(workflowStepRuns)
    .where(sql`
      NOT EXISTS (
        SELECT 1 FROM ${workflowRuns}
        WHERE ${workflowRuns.id} = ${workflowStepRuns.workflowRunId}
      )
    `);

  let cleaned = 0;
  for (const stepRun of orphanStepRuns) {
    try {
      await db
        .delete(workflowStepRuns)
        .where(eq(workflowStepRuns.id, stepRun.id));
      cleaned++;
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      // A concurrent cleanup can make a single orphan delete fail; keep scanning.
    }
  }

  return cleaned;
}

/**
 * Full reconciliation workflow.
 *
 * Runs all reconciliation checks and returns a summary.
 *
 * @param db - Database instance.
 * @param options - Reconciliation options.
 */
export async function reconcileWorkflow(
  db: Db,
  options: { timeoutMinutes?: number; orphanStepMaintenanceIntervalMs?: number; orphanStepMaintenanceNow?: Date } = {},
): Promise<{
    retryReconciliationsReleased: number;
    runnableStepWakeupsQueued: number;
    deadlockedRunsRecovered: number;
    stuckRunsRecovered: number;
    orphanStepsCleaned: number;
    terminalToolQueueClaimsSettled: number;
    graceWaitingControlNodesReevaluated: number;
    workflowChildWaitsReconciled: number;
    gateAStallsEvaluated: number;
    decisionGateOutcomesSettled: number;
    humanWaitRunsResumed: number;
  }> {
  const timeoutMinutes = options.timeoutMinutes ?? 60;

  const retryResults = await reconcileDueWorkflowStepRetries(db);
  const runnableWakeupResults = await reconcileRunnableWorkflowStepWakeups(db);
  // [APPROVAL-GATE-1224] 사람 응답 반영/sweep 취소 run 을 deadlock·stuck 보다 먼저 이어준다(5b 재무장 선행).
  const humanWaitResumeResults = await reconcileHumanWaitResumableRuns(db);
  const deadlockedResults = await reconcileDeadlockedWorkflowRuns(db);
  // [workflow child step] stuck-run 회복 "이전"에 자식 대기 회복을 실행한다(fix round P1-7):
  //   방금 종말한 자식은 stuck force-fail 보다 먼저 completion 으로 치유된다.
  const workflowChildWaitResults = await reconcileWorkflowChildStepWaits(db);
  const stuckResults = await reconcileStuckWorkflowRuns(db, timeoutMinutes);
  const nowMs = (options.orphanStepMaintenanceNow ?? new Date()).getTime();
  const orphanStepMaintenanceDue = lastOrphanStepReconcileAtMs === null
    || nowMs - lastOrphanStepReconcileAtMs >= resolveOrphanStepMaintenanceIntervalMs(options.orphanStepMaintenanceIntervalMs);
  let orphanStepsCleaned = 0;
  if (orphanStepMaintenanceDue) {
    lastOrphanStepReconcileAtMs = nowMs;
    orphanStepsCleaned = await reconcileOrphanStepRuns(db);
  }
  const terminalToolQueueClaimsSettled = await settleTerminalToolQueueClaims(db);
  const graceWaitResults = await reconcileGraceWaitingControlNodes(db);
  let gateAStallsEvaluated = 0;
  try {
    gateAStallsEvaluated = (await reconcileGateACheckpointStalls(db)).evaluated;
  } catch { /* best-effort Gate A stall sweep */ }
  let decisionGateOutcomesSettled = 0;
  try {
    decisionGateOutcomesSettled = await reconcilePendingDecisionGateOutcomes(db);
  } catch { /* best-effort backprop sweep */ }

  return {
    retryReconciliationsReleased: retryResults.filter((r) => r.action === "recovered").length,
    runnableStepWakeupsQueued: runnableWakeupResults.filter((r) => r.action === "recovered").length,
    deadlockedRunsRecovered: deadlockedResults.filter((r) => r.action === "recovered").length,
    stuckRunsRecovered: stuckResults.filter((r) => r.action === "recovered").length,
    orphanStepsCleaned, terminalToolQueueClaimsSettled,
    graceWaitingControlNodesReevaluated: graceWaitResults.filter((r) => r.action === "recovered").length,
    workflowChildWaitsReconciled: workflowChildWaitResults.filter((r) => r.action === "recovered").length,
    gateAStallsEvaluated,
    decisionGateOutcomesSettled,
    humanWaitRunsResumed: humanWaitResumeResults.synced,
  };
}
