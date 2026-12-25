import type { Db } from "@paperwork/db";
import {
  agentWakeupRequests,
  heartbeatRuns,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperwork/db";
import { and, eq, inArray, lt } from "drizzle-orm";
import { classifyStepActivation } from "./control-flow/edge-condition.js";
import {
  getWorkflowLaunchSteps,
  wakeExistingWorkflowStepIssue,
} from "./dag-engine.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { buildPredFactsMap, buildStepRunMap } from "./reconciler-edge-helpers.js";
import { activateStepsWithNodeFallback } from "./workflow-core-client-s5.js";
import type { ReconciliationResult } from "./reconciler.js";
import { hasActiveWorkflowReworkIteration } from "./rework-liveness.js";
import { lifecycleInFlightClause } from "../heartbeat-finalization/lifecycle-active.js";
import { MISSION_RUNTIME_WORK_BLOCKING_STATUSES } from "../missions/mission-runtime-admission.js";

/** [S1-38 ended-run recheck] Narrows a reconciliation pass to one workflow run and one
 *  step. It only adds `workflowRuns.id = scope.workflowRunId` to the candidate WHERE and
 *  filters the pending steps to `scope.stepRunId`: every guard, the settling cutoff and
 *  the result shape stay exactly as they are, and without a scope the behaviour is
 *  identical to the periodic tick. A call right after a run ended is just one more caller
 *  of the same tick — no new authority, no new wake path. */
export type RunnableStepWakeupScope = { workflowRunId: string; stepRunId: string };

export async function reconcileRunnableWorkflowStepWakeups(
  db: Db,
  settlingMinutes: number = 5,
  scope?: RunnableStepWakeupScope,
): Promise<ReconciliationResult[]> {
  const settlingCutoff = new Date(Date.now() - settlingMinutes * 60 * 1000);
  const candidates = await db
    .select()
    .from(workflowRuns)
    .where(and(
      eq(workflowRuns.status, "running"),
      lt(workflowRuns.startedAt, settlingCutoff),
      ...(scope ? [eq(workflowRuns.id, scope.workflowRunId)] : []),
    ));

  const results: ReconciliationResult[] = [];
  for (const run of candidates) {
    try {
      // Execution admission already rejects completed/cancelled/paused missions. An
      // orphaned running workflow row under one must not be re-woken every reconciler
      // tick; leave lifecycle/orphan cleanup or mission resume to own that state.
      if (run.missionId) {
        const missionStatus = await db
          .select({ status: missions.status })
          .from(missions)
          .where(and(eq(missions.id, run.missionId), eq(missions.companyId, run.companyId)))
          .limit(1)
          .then((rows) => rows[0]?.status ?? null);
        if (missionStatus && MISSION_RUNTIME_WORK_BLOCKING_STATUSES.has(missionStatus)) continue;
      }
      if (await hasActiveWorkflowReworkIteration(db, {
        companyId: run.companyId,
        workflowRunId: run.id,
      })) continue;

      const runSteps = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, run.id));
      const pending = runSteps.filter((step) => step.status === "pending" && step.issueId
        && (!scope || step.id === scope.stepRunId));
      if (pending.length === 0) continue;

      const definition = await db
        .select()
        .from(workflowDefinitions)
        .where(eq(workflowDefinitions.id, run.workflowId))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!definition) continue;

      // [task5a2b] frozen graph: wake 가능성/launch 제한은 snapshot 이 결정한다. corrupt/missing 은
      //   어떤 wake 도 유발하지 않으며 기존 per-run catch 가 action:'failed' 로 보고한다.
      const execution = await loadExecutionDefinition(db, run.id, { requireHistorical: false });
      const steps = execution.steps;
      const stepById = new Map(steps.map((step) => [step.id, step]));
      const predsByStepId = buildPredFactsMap(steps, buildStepRunMap(runSteps));
      const dynamicOwnerPlan = execution.executionMode === "dynamic_owner_plan";
      const launchStepIds = dynamicOwnerPlan
        ? new Set(getWorkflowLaunchSteps(steps, { dynamicOwnerPlan }).map((step) => step.id))
        : undefined;

      const linkedIssueIds = pending
        .map((step) => step.issueId)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      const linkedIssueRows = linkedIssueIds.length > 0
        ? await db.select({ id: issues.id, status: issues.status }).from(issues).where(inArray(issues.id, linkedIssueIds))
        : [];
      const issueStatusById = new Map(linkedIssueRows.map((issue) => [issue.id, issue.status]));

      // [S5] tx 밖 pass — step 활성화 판정은 Rust activate 배치 1 spawn 으로 묶고,
      //   부재 시 Map miss 는 per-step TS 판정으로 보전한다.
      const activationsByStepId = await activateStepsWithNodeFallback(steps, predsByStepId);
      for (const stepRun of pending) {
        if (!stepRun.issueId) continue;
        if (issueStatusById.get(stepRun.issueId) !== "todo") continue;
        const step = stepById.get(stepRun.stepId);
        if (!step) continue;
        if (launchStepIds && !launchStepIds.has(step.id)) continue;
        const activation = activationsByStepId.get(step.id)
          ?? classifyStepActivation(step, predsByStepId);
        if (!activation.runnable) continue;
        // [finding 1] The generic runnable-step wakeup reconciler must never
        // bypass retry delay/fresh-session/idempotency. ANY workflowRetry
        // metadata (valid waiting/dispatching, due, or malformed) is owned by
        // the due-retry reconciler / normal DAG sync — never wake it here.
        const rawMeta = stepRun.metadata as Record<string, unknown> | null;
        if (rawMeta?.workflowRetry !== undefined && rawMeta.workflowRetry !== null) continue;
        // [T4 quality] quality-owned step(metadata.qualityActionId) 은 generic 재깨우기 금지:
        //   quality wake 이 skip/삼켜져 살아 있는 행이 없어도 acceptance 없는 generic 실행이
        //   되면 안 된다(fail-closed). 복구는 reconcileQualityIntents(native-reconciler tick
        //   연결)가 같은 delivery 함수로 수행한다.
        if (rawMeta?.qualityActionId !== undefined && rawMeta.qualityActionId !== null) continue;
        if (await hasActiveHeartbeat(db, stepRun.issueId)) continue;
        if (await hasActiveWakeup(db, run.companyId, stepRun.issueId, run.id)) continue;

        const queued = await wakeExistingWorkflowStepIssue({
          db, run, definition, step, stepRunId: stepRun.id, stepRunMetadata: stepRun.metadata, issueId: stepRun.issueId,
        });
        if (queued) {
          results.push({
            runId: run.id,
            action: "recovered",
            reason: `Queued missing workflow_resume wakeup for runnable step ${stepRun.stepId}`,
          });
        }
      }
    } catch (error) {
      results.push({ runId: run.id, action: "failed", reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}

async function hasActiveHeartbeat(db: Db, issueId: string) {
  return db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.issueId, issueId), await lifecycleInFlightClause(db)))
    .limit(1)
    .then((rows) => Boolean(rows[0]));
}

async function hasActiveWakeup(db: Db, companyId: string, issueId: string, workflowRunId: string) {
  return db
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.issueId, issueId),
      eq(agentWakeupRequests.workflowRunId, workflowRunId),
      inArray(agentWakeupRequests.status, ["queued", "claimed", "deferred_issue_execution"]),
    ))
    .limit(1)
    .then((rows) => Boolean(rows[0]));
}
