import { and, eq, inArray, ne } from "drizzle-orm";
import { workflowStepRuns, workflowTransitionEvents, type Db } from "@paperclipai/db";
import type { WorkflowExecutionContext, WorkflowStep } from "./dag-engine.js";
import { buildStepRunMap, toConditionalStepObservation } from "./dag-step-observation.js";
import { buildPredFactsMap, type ValidationVerdictObservation } from "./dag-readiness-facts.js";
import { normalizeRecord } from "./dag-metadata-helpers.js";
import { classifyStepActivation, resolveEdges, type StepActivation } from "./control-flow/edge-condition.js";
import { activateStepsWithNodeFallback } from "./workflow-core-client-s5.js";
import { reviveConditionalSkip } from "./conditional-skip-settlement.js";
import { reloadWorkflowStepRunsForSameRun } from "./workproduct-dependency-gate.js";
import { buildWorkflowStepRunMetadata } from "./workflow-step-run-maintenance.js";
import { unlaunched } from "./failure-cascade-provenance.js";
import { DECISION_GATE_LAYER } from "./decision-gate-store.js";

type StepRun = typeof workflowStepRuns.$inferSelect;

type TransitionEvent = typeof workflowTransitionEvents.$inferSelect;

/**
 * [P0-18 never-executed proof] skipped sentinel 와 현재 null pointer 만으로는 실행 이력이
 * 없었다는 사실을 증명하지 못한다. 이 행의 유일한 durable 전이가 정확한 pending→skipped
 * 현재 버전이고, 실행/재바인딩/세대 리셋을 남기는 다른 어떤 transition event 도 없을 때만
 * never-executed 로 인정한다. 불완전한 이력은 부활하지 않고 fail-closed 로 남는다.
 */
export function hasNeverExecutedControlFlowSkipLineage(events: TransitionEvent[], row: StepRun): boolean {
  const metadata = normalizeRecord(row.metadata);
  if (row.status !== "skipped" || metadata.controlFlowSkipped !== true || !unlaunched(row)
    || row.lastDispatchErrorAt !== null || metadata.toolInvocation != null
    || metadata.toolQueue != null || metadata.cacheHit != null) return false;
  const rowEvents = events.filter((event) => event.workflowStepRunId === row.id && event.layer !== DECISION_GATE_LAYER);
  if (rowEvents.length !== 1) return false;
  const event = rowEvents[0]!;
  const payload = normalizeRecord(event.payload);
  return event.eventType === "workflow_step_status_transition"
    && event.layer === "workflow_sync"
    && event.workflowRunId === row.workflowRunId
    && event.issueId === row.issueId
    && event.fromStatus === "pending"
    && event.toStatus === "skipped"
    && payload.priorStatus === "pending"
    && payload.transitionVersion === row.statusTransitionVersion
    && event.idempotencyKey === `wf-step-status:${row.id}:skipped:${row.statusTransitionVersion}`
    && event.wakeupRequestId === null
    && event.heartbeatRunId === null;
}

export type ControlFlowSkipRevivalPassResult = {
  stepRuns: StepRun[];
  proofLost: boolean;
};

/**
 * Revive only skipped rows whose current edge facts are executable again.
 * The sentinel itself is never sufficient authority: legitimate false-branch
 * skips remain closed because classifyStepActivation keeps them non-runnable.
 */
export async function reviveRunnableControlFlowSkippedSteps(input: {
  db: Db;
  context: WorkflowExecutionContext;
  stepRuns: StepRun[];
  validationVerdictsByIssueId: Map<string, ValidationVerdictObservation>;
  v1EnforcementEnabled: boolean;
  issueStatusByIssueId?: Map<string, string>;
  onlyEdgeStepIds?: ReadonlySet<string>;
}): Promise<ControlFlowSkipRevivalPassResult> {
  if (input.context.run.status === "cancelled") {
    return { stepRuns: input.stepRuns, proofLost: false };
  }

  let stepRuns = input.stepRuns;
  let proofLost = false;
  const reviveRunMap = buildStepRunMap(stepRuns);
  // Revive consumes the same v1 fact snapshot as launch so a predecessor that
  // is not dispatch-ready cannot accidentally reopen downstream work first.
  let revivePredsByStepId = buildPredFactsMap(
    input.context.steps,
    reviveRunMap,
    input.validationVerdictsByIssueId,
    input.v1EnforcementEnabled,
    input.issueStatusByIssueId,
  );
  // Batch activation through the Node/Rust fallback once, then invalidate the
  // batch whenever a revival changes predecessor facts.
  let reviveActivations: Map<string, StepActivation> | null = null;
  let revivedAny = false;
  const onlyEdgeStepIds = input.onlyEdgeStepIds;
  const candidateIds = input.context.steps.flatMap((step) => {
    const row = reviveRunMap.get(step.id);
    return row && row.status === "skipped" && normalizeRecord(row.metadata).controlFlowSkipped === true ? [row.id] : [];
  });
  const lineageEvents = candidateIds.length === 0 ? [] : await input.db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, input.context.run.companyId),
    eq(workflowTransitionEvents.workflowRunId, input.context.run.id),
    inArray(workflowTransitionEvents.workflowStepRunId, candidateIds),
    ne(workflowTransitionEvents.layer, DECISION_GATE_LAYER),
  ));

  for (const step of input.context.steps) {
    const stepRun = reviveRunMap.get(step.id);
    if (!stepRun || stepRun.status !== "skipped" || normalizeRecord(stepRun.metadata).controlFlowSkipped !== true) continue;
    if (onlyEdgeStepIds && !resolveEdges(step).some((edge) => onlyEdgeStepIds.has(edge.stepId))) continue;
    reviveActivations ??= await activateStepsWithNodeFallback(input.context.steps, revivePredsByStepId);
    const activation = reviveActivations.get(step.id) ?? classifyStepActivation(step, revivePredsByStepId);
    if (!activation.runnable || !hasNeverExecutedControlFlowSkipLineage(lineageEvents, stepRun)) continue;

    const nextMetadata = { ...buildWorkflowStepRunMetadata(step, stepRun.metadata), controlFlowSkipped: false };
    const result = await reviveConditionalSkip(input.db, {
      observedRun: input.context.run,
      target: stepRun,
      nextMetadata,
      observedPredecessors: stepRuns
        .filter((predecessor) => predecessor.id !== stepRun.id)
        .map(toConditionalStepObservation),
      invalidateGeneration: input.v1EnforcementEnabled,
    });
    if (result.kind !== "settled") {
      // The CAS proof was lost after the snapshot was taken. Reload authority and
      // stop this sync's derived passes; a later sync re-evaluates fresh state.
      proofLost = true;
      stepRuns = await reloadWorkflowStepRunsForSameRun(input.db, stepRuns);
      break;
    }

    revivedAny = true;
    // Keep later candidates on the authoritative observation returned by the CAS
    // write; otherwise a revived predecessor still looks skipped and causes a
    // false proof loss on the next row.
    stepRun.status = "pending";
    stepRun.startedAt = null;
    stepRun.completedAt = null;
    stepRun.dispatchReadyAt = null;
    stepRun.evidenceReadyAt = null;
    stepRun.dispatchOwnerWakeupRequestId = null;
    stepRun.dispatchOwnerHeartbeatRunId = null;
    stepRun.executionGeneration = result.executionGeneration;
    stepRun.statusTransitionVersion = result.statusTransitionVersion;
    stepRun.metadata = nextMetadata;
    revivePredsByStepId = buildPredFactsMap(
      input.context.steps,
      reviveRunMap,
      input.validationVerdictsByIssueId,
      input.v1EnforcementEnabled,
      input.issueStatusByIssueId,
    );
    reviveActivations = null;
  }

  if (revivedAny) {
    stepRuns = await input.db.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.workflowRunId, input.context.run.id));
  }
  return { stepRuns, proofLost };
}

/**
 * Finalization guard: true when a control-flow-skipped row is executable under
 * the current edge facts. Such a row is stale recovery residue, not completed work.
 */
export function hasRunnableControlFlowSkippedStep(input: {
  steps: WorkflowStep[];
  stepRuns: StepRun[];
  validationVerdictsByIssueId?: Map<string, ValidationVerdictObservation>;
  v1EnforcementEnabled?: boolean;
  issueStatusByIssueId?: Map<string, string>;
  dynamicLaunchStepIds?: Set<string>;
}): boolean {
  const stepRunMap = buildStepRunMap(input.stepRuns);
  const predsByStepId = buildPredFactsMap(
    input.steps,
    stepRunMap,
    input.validationVerdictsByIssueId,
    input.v1EnforcementEnabled,
    input.issueStatusByIssueId,
  );
  return input.steps.some((step) => {
    if (input.dynamicLaunchStepIds && !input.dynamicLaunchStepIds.has(step.id)) return false;
    const stepRun = stepRunMap.get(step.id);
    if (!stepRun || stepRun.status !== "skipped" || normalizeRecord(stepRun.metadata).controlFlowSkipped !== true) return false;
    return classifyStepActivation(step, predsByStepId).runnable;
  });
}
