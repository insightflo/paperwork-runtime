import { workflowStepRuns } from "@paperclipai/db";
import { CHECKPOINT_MAX_STEP_ATTEMPTS } from "./checkpoint-model-flag.js";
import { classifyStepActivation } from "./control-flow/edge-condition.js";
import type { WorkflowStep } from "./dag-engine.js";
import { normalizeRecord } from "./dag-metadata-helpers.js";
import { buildPredFactsMap, type ValidationVerdictObservation } from "./dag-readiness-facts.js";
import { buildStepRunMap } from "./dag-step-observation.js";
import { unlaunched } from "./failure-cascade-provenance.js";

type StepRun = typeof workflowStepRuns.$inferSelect;

export type StaleConsumerReadinessInput = {
  validationVerdictsByIssueId?: Map<string, ValidationVerdictObservation>;
  v1EnforcementEnabled?: boolean;
  issueStatusByIssueId?: Map<string, string>;
};

export type StaleSkippedRootEntry = {
  row: StepRun;
  staleUpstreamStepIds: string[];
  triggerCompletedAt: Date;
};

/** Returns non-failure, non-back-edge predecessor step IDs that drive forward consumer staleness. */
export function forwardConsumerPredecessorIds(step: WorkflowStep): string[] {
  return [...new Set([
    ...(step.dependencies ?? []),
    ...(step.dependsOn ?? []),
    ...(step.conditionalDependencies ?? [])
      .filter((e) => e.isBackEdge !== true && e.when !== "failure" && e.when !== "qa_request_changes")
      .map((e) => e.stepId),
  ].filter((id): id is string => typeof id === "string"))];
}

/** True only for unlaunched control-flow or failure-cascade skipped rows safe to reopen. */
export function isReopenableSkippedRow(row: StepRun): boolean {
  if (row.status !== "skipped" || row.completedAt === null || !unlaunched(row) || row.lastDispatchErrorAt !== null) {
    return false;
  }
  const meta = normalizeRecord(row.metadata);
  if (meta.toolInvocation != null || meta.toolQueue != null || meta.cacheHit != null) return false;
  return meta.controlFlowSkipped === true || meta.failureCascadeSkipped === true;
}

function hasStaleCandidateFor(
  steps: WorkflowStep[],
  stepRuns: readonly StepRun[],
  isCandidate: (row: StepRun) => boolean,
): boolean {
  const rowByStepId = new Map(stepRuns.map((row) => [row.stepId, row]));
  for (const step of steps) {
    if (step.type === "workflow") continue;
    const row = rowByStepId.get(step.id);
    if (!row || !row.completedAt || !isCandidate(row)) continue;
    const consumerMs = row.completedAt.getTime();
    if (forwardConsumerPredecessorIds(step).some((id) => {
      const pred = rowByStepId.get(id);
      return pred && pred.status === "completed" && pred.completedAt !== null && pred.completedAt.getTime() > consumerMs;
    })) {
      return true;
    }
  }
  return false;
}

/** O(steps) fast-path check before opening a transaction for stale completed consumers. */
export function hasAnyStaleCompletedCandidate(steps: WorkflowStep[], stepRuns: readonly StepRun[]): boolean {
  return hasStaleCandidateFor(steps, stepRuns, (row) => row.status === "completed");
}

/** O(steps) fast-path check before opening a transaction for stale skipped consumers. */
export function hasAnyStaleSkippedCandidate(steps: WorkflowStep[], stepRuns: readonly StepRun[]): boolean {
  return hasStaleCandidateFor(steps, stepRuns, isReopenableSkippedRow);
}

/** Identifies stale skipped sibling roots that are currently runnable under edge/v1 readiness facts. */
export function findStaleRunnableSkippedRoots(input: {
  steps: WorkflowStep[];
  rows: readonly StepRun[];
  protectedStepIds: ReadonlySet<string>;
  workflowChildIds: ReadonlySet<string>;
  excludedStepIds: ReadonlySet<string>;
  readiness?: StaleConsumerReadinessInput;
}): { roots: StaleSkippedRootEntry[]; cappedStepRunIds: string[]; cappedStepIds: Set<string> } {
  const rowByStepId = buildStepRunMap([...input.rows]);
  const predsByStepId = buildPredFactsMap(
    input.steps,
    rowByStepId,
    input.readiness?.validationVerdictsByIssueId,
    input.readiness?.v1EnforcementEnabled,
    input.readiness?.issueStatusByIssueId,
  );
  const roots: StaleSkippedRootEntry[] = [];
  const cappedStepRunIds: string[] = [];
  const cappedStepIds = new Set<string>();
  for (const step of input.steps) {
    if (
      step.type === "workflow"
      || input.protectedStepIds.has(step.id)
      || input.workflowChildIds.has(step.id)
      || input.excludedStepIds.has(step.id)
    ) {
      continue;
    }
    const row = rowByStepId.get(step.id);
    if (!row || !isReopenableSkippedRow(row)) continue;
    const consumerMs = row.completedAt!.getTime();
    const staleUpstreamStepIds: string[] = [];
    let maxTriggerMs = -Infinity;
    for (const predId of forwardConsumerPredecessorIds(step)) {
      const pred = rowByStepId.get(predId);
      if (!pred || pred.status !== "completed" || pred.completedAt === null) continue;
      const predMs = pred.completedAt.getTime();
      if (predMs > consumerMs) {
        staleUpstreamStepIds.push(predId);
        maxTriggerMs = Math.max(maxTriggerMs, predMs);
      }
    }
    if (staleUpstreamStepIds.length === 0) continue;
    if (!classifyStepActivation(step, predsByStepId).runnable) continue;
    if ((row.retryCount ?? 0) >= CHECKPOINT_MAX_STEP_ATTEMPTS) {
      cappedStepIds.add(step.id);
      cappedStepRunIds.push(row.id);
      continue;
    }
    roots.push({ row, staleUpstreamStepIds, triggerCompletedAt: new Date(maxTriggerMs) });
  }
  return { roots, cappedStepRunIds, cappedStepIds };
}
