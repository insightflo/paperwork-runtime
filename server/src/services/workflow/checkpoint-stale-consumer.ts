import { and, eq, inArray, sql } from "drizzle-orm";
import { effectIntents, missions, toolDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents, type Db } from "@paperclipai/db";
import { conflict, HttpError } from "../../errors.js";
import { TERMINAL_MISSION_STATUSES } from "../missions/mission-runtime-manager.js";
import { loadMissionLatestCompletedRunProof } from "../missions/operator-decision-mission-scope.js";
import { CMS_PUBLISH_EFFECT_KIND } from "./cms-publish-intent.js";
import { CHECKPOINT_MAX_STEP_ATTEMPTS } from "./checkpoint-model-flag.js";
import type { WorkflowStep } from "./dag-engine.js";
import { normalizeRecord } from "./dag-metadata-helpers.js";
import { isDeliveryRelevantStep } from "./delivery-verification-gate.js";
import { lockUnreplacedRun } from "./run-replacement-guard.js";
import { workflowChildStepIds } from "./workflow-step-run-maintenance.js";
import {
  findStaleRunnableSkippedRoots, forwardConsumerPredecessorIds, hasAnyStaleCompletedCandidate, hasAnyStaleSkippedCandidate,
  type StaleConsumerReadinessInput, type StaleSkippedRootEntry,
} from "./checkpoint-stale-skip.js";
export { forwardConsumerPredecessorIds, type StaleConsumerReadinessInput, type StaleSkippedRootEntry };

export type StepRun = typeof workflowStepRuns.$inferSelect;
export type WorkflowRun = typeof workflowRuns.$inferSelect;
export type CheckpointTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type CheckpointReopenAction = "auto_sync_stale" | "continue" | "rerun_step";
export type StaleConsumerEntry = { row: StepRun; staleUpstreamStepIds: string[]; triggerCompletedAt: Date };
export type StaleConsumerAnalysis = {
  staleConsumers: StaleConsumerEntry[]; staleSkippedRoots: StaleSkippedRootEntry[];
  skippedDownstream: StepRun[]; cappedStepRunIds: string[];
};
export type InvalidateStaleConsumersOutcome = { stepRuns: StepRun[]; reopenedStepRunIds: string[]; clearedSkippedStepRunIds: string[]; cappedStepRunIds: string[] };

export const CHECKPOINT_REOPEN_CLEAR_KEYS = [
  "toolResult", "toolInvocation", "toolQueue", "cacheHit", "concurrencyBlocked",
  "controlFlowSkipped", "failureCascadeSkipped", "ownerToolRetry", "retentionDeleted",
  "workflowRetryExhaustion", "artifactExecution", "toolArtifactRequest", "toolArtifactReceipt",
  "controlNodeResult", "controlNodeError", "controlNodeGraceWait",
  "structuralGateVerdict", "structuralGateProducerToken", "semanticQaVerdict",
] as const;

export function forwardDownstreamStepIds(
  steps: WorkflowStep[], roots: ReadonlySet<string>, stopAtStepIds?: ReadonlySet<string>,
): Set<string> {
  const children = new Map<string, string[]>();
  for (const step of steps) {
    const parents = [...new Set([...(step.dependencies ?? []), ...(step.dependsOn ?? []),
      ...(step.conditionalDependencies ?? []).filter((e) => e.isBackEdge !== true).map((e) => e.stepId),
    ].filter((id): id is string => typeof id === "string"))];
    for (const parent of parents) children.set(parent, [...children.get(parent) ?? [], step.id]);
  }
  const seen = new Set<string>(), queue = [...roots];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child) || stopAtStepIds?.has(child)) continue;
      seen.add(child); queue.push(child);
    }
  }
  return seen;
}

export async function assertMissionOpenForCheckpointReopen(tx: CheckpointTx, run: WorkflowRun): Promise<void> {
  if (run.status !== "running" && run.status !== "failed") {
    throw conflict(`workflow_run_resume_not_allowed: status ${run.status} is not resumable`);
  }
  if (!run.missionId) return;
  const [mission] = await tx.select({ status: missions.status }).from(missions)
    .where(and(eq(missions.id, run.missionId), eq(missions.companyId, run.companyId))).for("update");
  if (!mission || TERMINAL_MISSION_STATUSES.has(mission.status)) {
    throw conflict("checkpoint_mission_terminal_reopen_rejected");
  }
  if (await loadMissionLatestCompletedRunProof(tx as unknown as Db, run.companyId, run.missionId)) {
    throw conflict("checkpoint_mission_completed_run_fence_rejected");
  }
}

export async function loadProtectedPublishedStepIds(tx: CheckpointTx, input: { companyId: string; steps: WorkflowStep[]; rows: readonly StepRun[] }): Promise<Set<string>> {
  const completedRows = input.rows.filter((row) => row.status === "completed");
  if (completedRows.length === 0) return new Set();
  const stepById = new Map(input.steps.map((step) => [step.id, step]));
  const protectedIds = new Set<string>();
  const toolNames = [...new Set(completedRows.flatMap((row) => {
    const step = stepById.get(row.stepId);
    const names = step ? (step.toolNames ?? step.tools ?? (step.toolName ? [step.toolName] : [])) : [];
    return names.filter((n): n is string => typeof n === "string" && n.trim().length > 0);
  }))];
  const companyTools = toolNames.length === 0 ? [] : await tx.select({ name: toolDefinitions.name, adapterConfig: toolDefinitions.adapterConfig })
    .from(toolDefinitions).where(and(eq(toolDefinitions.companyId, input.companyId), inArray(toolDefinitions.name, toolNames)));
  for (const row of completedRows) {
    const step = stepById.get(row.stepId);
    if ((step && isDeliveryRelevantStep(step, companyTools))
      || normalizeRecord(normalizeRecord(normalizeRecord(row.metadata).artifactExecution).contract).role === "publication") {
      protectedIds.add(row.stepId);
    }
  }
  const attemptRunIds = [...new Set(completedRows.map((r) => r.lastDispatchRequestId).filter((id): id is string => typeof id === "string" && id.length > 0))];
  if (attemptRunIds.length > 0) {
    const published = await tx.select({ attemptRunId: effectIntents.attemptRunId }).from(effectIntents).where(and(
      eq(effectIntents.companyId, input.companyId), eq(effectIntents.effectKind, CMS_PUBLISH_EFFECT_KIND),
      inArray(effectIntents.status, ["applied", "intent"]), inArray(effectIntents.attemptRunId, attemptRunIds)));
    const publishedAttempts = new Set(published.map((item) => item.attemptRunId).filter(Boolean));
    for (const row of completedRows) if (row.lastDispatchRequestId && publishedAttempts.has(row.lastDispatchRequestId)) protectedIds.add(row.stepId);
  }
  return protectedIds;
}

export function findStaleCompletedConsumers(input: {
  steps: WorkflowStep[]; rows: readonly StepRun[]; protectedStepIds: ReadonlySet<string>; readiness?: StaleConsumerReadinessInput;
}): StaleConsumerAnalysis {
  const stepById = new Map(input.steps.map((step) => [step.id, step]));
  const rowByStepId = new Map(input.rows.map((row) => [row.stepId, row]));
  const workflowChildIds = workflowChildStepIds(input.steps);
  const forwardChildren = new Map<string, string[]>();
  for (const step of input.steps) {
    for (const predId of forwardConsumerPredecessorIds(step)) {
      forwardChildren.set(predId, [...forwardChildren.get(predId) ?? [], step.id]);
    }
  }
  const staleConsumers: StaleConsumerEntry[] = [];
  const reopenedIds = new Set<string>();
  const cappedStepIds = new Set<string>();
  const cappedStepRunIds: string[] = [];
  const queue: StaleConsumerEntry[] = [];
  for (const step of input.steps) {
    if (step.type === "workflow" || input.protectedStepIds.has(step.id)) continue;
    const row = rowByStepId.get(step.id);
    if (!row || row.status !== "completed" || row.completedAt === null) continue;
    const consumerMs = row.completedAt.getTime();
    const staleUpstreamStepIds: string[] = [];
    let maxTriggerMs = -Infinity;
    for (const predId of forwardConsumerPredecessorIds(step)) {
      const pred = rowByStepId.get(predId);
      if (!pred || pred.status !== "completed" || pred.completedAt === null) continue;
      if (pred.completedAt.getTime() > consumerMs) {
        staleUpstreamStepIds.push(predId);
        maxTriggerMs = Math.max(maxTriggerMs, pred.completedAt.getTime());
      }
    }
    if (staleUpstreamStepIds.length === 0) continue;
    if ((row.retryCount ?? 0) >= CHECKPOINT_MAX_STEP_ATTEMPTS) {
      cappedStepIds.add(step.id); cappedStepRunIds.push(row.id); continue;
    }
    const entry: StaleConsumerEntry = { row, staleUpstreamStepIds, triggerCompletedAt: new Date(maxTriggerMs) };
    staleConsumers.push(entry); reopenedIds.add(step.id); queue.push(entry);
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const childStepId of forwardChildren.get(current.row.stepId) ?? []) {
      if (reopenedIds.has(childStepId) || cappedStepIds.has(childStepId)) continue;
      const childStep = stepById.get(childStepId), childRow = rowByStepId.get(childStepId);
      if (!childStep || !childRow || childStep.type === "workflow" || input.protectedStepIds.has(childStepId)) continue;
      if (childRow.status !== "completed") continue;
      if ((childRow.retryCount ?? 0) >= CHECKPOINT_MAX_STEP_ATTEMPTS) {
        cappedStepIds.add(childStepId); cappedStepRunIds.push(childRow.id); continue;
      }
      const entry: StaleConsumerEntry = { row: childRow, staleUpstreamStepIds: [current.row.stepId], triggerCompletedAt: current.triggerCompletedAt };
      staleConsumers.push(entry); reopenedIds.add(childStepId); queue.push(entry);
    }
  }
  const staleSkipped = findStaleRunnableSkippedRoots({
    steps: input.steps, rows: input.rows, protectedStepIds: input.protectedStepIds, workflowChildIds,
    excludedStepIds: new Set([...reopenedIds, ...cappedStepIds]), readiness: input.readiness,
  });
  for (const id of staleSkipped.cappedStepIds) cappedStepIds.add(id);
  cappedStepRunIds.push(...staleSkipped.cappedStepRunIds);
  if (reopenedIds.size === 0 && staleSkipped.roots.length === 0) {
    return { staleConsumers, staleSkippedRoots: [], skippedDownstream: [], cappedStepRunIds };
  }
  const skipClearRoots = new Set([...reopenedIds, ...staleSkipped.roots.map((e) => e.row.stepId)]);
  const stopAt = new Set([...input.protectedStepIds, ...workflowChildIds, ...cappedStepIds]);
  const downstream = forwardDownstreamStepIds(input.steps, skipClearRoots, stopAt);
  const rootSkippedIds = new Set(staleSkipped.roots.map((e) => e.row.id));
  const skippedDownstream = [
    ...staleSkipped.roots.map((e) => e.row),
    ...input.rows.filter((row) => {
      if (rootSkippedIds.has(row.id) || !downstream.has(row.stepId) || row.status !== "skipped") return false;
      if (input.protectedStepIds.has(row.stepId) || workflowChildIds.has(row.stepId)) return false;
      const meta = normalizeRecord(row.metadata);
      return meta.controlFlowSkipped === true || meta.failureCascadeSkipped === true;
    }),
  ];
  return { staleConsumers, staleSkippedRoots: staleSkipped.roots, skippedDownstream, cappedStepRunIds };
}

export async function insertCheckpointTransitionEvent(
  tx: CheckpointTx,
  input: { run: Pick<WorkflowRun, "id" | "companyId" | "missionId">; eventType: string; idempotencyKey: string; payload: Record<string, unknown>; stepRunId?: string | null },
): Promise<void> {
  await tx.insert(workflowTransitionEvents).values({
    companyId: input.run.companyId, missionId: input.run.missionId ?? null, workflowRunId: input.run.id,
    workflowStepRunId: input.stepRunId ?? null, eventType: input.eventType, layer: "checkpoint_model",
    decision: input.eventType, reasonCode: input.eventType, idempotencyKey: input.idempotencyKey, payload: input.payload,
  }).onConflictDoNothing();
}

export async function reopenCheckpointRow(
  tx: CheckpointTx,
  input: { row: StepRun; step?: WorkflowStep; action: CheckpointReopenAction; reason?: string; incrementRetry: boolean; bumpGeneration: boolean; now: Date },
): Promise<boolean> {
  const retryCount = input.row.retryCount ?? 0;
  if (retryCount >= CHECKPOINT_MAX_STEP_ATTEMPTS) return false;
  const next = { ...normalizeRecord(input.row.metadata) };
  for (const key of CHECKPOINT_REOPEN_CLEAR_KEYS) delete next[key];
  next.checkpointReopen = { schemaVersion: 1, action: input.action, at: input.now.toISOString(), ...(input.reason ? { reason: input.reason } : {}) };
  if (input.incrementRetry || input.row.issueId !== null) {
    next.workflowRetry = {
      state: "waiting", retryNumber: retryCount + 1, maxRetries: CHECKPOINT_MAX_STEP_ATTEMPTS,
      nextEligibleAt: input.now.toISOString(), sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: null,
    };
  } else delete next.workflowRetry;
  if (input.step?.type === "if" && input.row.status === "completed") {
    next.controlNodeReevaluation = { schemaVersion: 1, reason: "stale_checkpoint_consumer", resetAt: input.now.toISOString() };
  }
  const patch: Partial<typeof workflowStepRuns.$inferInsert> = {
    status: "pending", startedAt: null, completedAt: null, dispatchReadyAt: null, evidenceReadyAt: null,
    dispatchOwnerWakeupRequestId: null, dispatchOwnerHeartbeatRunId: null, lastDispatchRequestId: null,
    lastDispatchAttemptAt: null, lastDispatchAcceptedAt: null, lastDispatchErrorAt: null, lastDispatchErrorSummary: null, metadata: next,
  };
  if (input.incrementRetry) patch.retryCount = sql`${workflowStepRuns.retryCount} + 1` as unknown as number;
  if (input.bumpGeneration) patch.executionGeneration = sql`${workflowStepRuns.executionGeneration} + 1` as unknown as number;
  const [changed] = await tx.update(workflowStepRuns).set(patch).where(and(
    eq(workflowStepRuns.id, input.row.id), eq(workflowStepRuns.workflowRunId, input.row.workflowRunId),
    eq(workflowStepRuns.status, input.row.status), eq(workflowStepRuns.executionGeneration, input.row.executionGeneration),
    eq(workflowStepRuns.retryCount, retryCount),
  )).returning({ id: workflowStepRuns.id });
  if (!changed) throw new Error("checkpoint_step_reopen_cas_lost");
  return true;
}

export async function invalidateStaleCheckpointConsumers(
  db: Db, input: { run: WorkflowRun; steps: WorkflowStep[]; stepRuns: StepRun[]; readiness?: StaleConsumerReadinessInput; now?: Date },
): Promise<InvalidateStaleConsumersOutcome> {
  const empty = (): InvalidateStaleConsumersOutcome => ({ stepRuns: input.stepRuns, reopenedStepRunIds: [], clearedSkippedStepRunIds: [], cappedStepRunIds: [] });
  if (!hasAnyStaleCompletedCandidate(input.steps, input.stepRuns) && !hasAnyStaleSkippedCandidate(input.steps, input.stepRuns)) return empty();
  const now = input.now ?? new Date(), stepById = new Map(input.steps.map((step) => [step.id, step]));
  return db.transaction(async (tx) => {
    let locked: WorkflowRun | null;
    try {
      locked = await lockUnreplacedRun(tx as unknown as Db, input.run.id, input.run.companyId);
      if (!locked) return empty();
      await assertMissionOpenForCheckpointReopen(tx, locked);
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) return empty();
      throw error;
    }
    const rows = await tx.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, locked.id)).orderBy(workflowStepRuns.id).for("update");
    const protectedStepIds = await loadProtectedPublishedStepIds(tx, { companyId: locked.companyId, steps: input.steps, rows });
    const analysis = findStaleCompletedConsumers({ steps: input.steps, rows, protectedStepIds, readiness: input.readiness });
    if (analysis.staleConsumers.length === 0 && analysis.skippedDownstream.length === 0) {
      if (analysis.cappedStepRunIds.length > 0) {
        const capId = analysis.cappedStepRunIds[0]!, capRow = rows.find((r) => r.id === capId);
        await insertCheckpointTransitionEvent(tx, {
          run: locked, stepRunId: capId, eventType: "workflow_checkpoint_stale_consumer_capped",
          idempotencyKey: `checkpoint-stale-capped:${locked.id}:${capId}:${capRow?.executionGeneration ?? 0}:${capRow?.retryCount ?? 0}`,
          payload: { schemaVersion: 1, cappedStepRunIds: analysis.cappedStepRunIds, maxStepAttempts: CHECKPOINT_MAX_STEP_ATTEMPTS },
        });
      }
      return { stepRuns: rows, reopenedStepRunIds: [], clearedSkippedStepRunIds: [], cappedStepRunIds: analysis.cappedStepRunIds };
    }
    const reopenedStepRunIds: string[] = [], clearedSkippedStepRunIds: string[] = [], cappedStepRunIds = [...analysis.cappedStepRunIds];
    for (const skippedRow of analysis.skippedDownstream) {
      const cleared = await reopenCheckpointRow(tx, { row: skippedRow, step: stepById.get(skippedRow.stepId),
        action: "auto_sync_stale", reason: "stale_upstream_downstream_skip_clear", incrementRetry: false, bumpGeneration: true, now });
      if (cleared) clearedSkippedStepRunIds.push(skippedRow.id); else cappedStepRunIds.push(skippedRow.id);
    }
    for (const entry of analysis.staleConsumers) {
      const reopened = await reopenCheckpointRow(tx, { row: entry.row, step: stepById.get(entry.row.stepId),
        action: "auto_sync_stale", reason: "stale_upstream", incrementRetry: true, bumpGeneration: true, now });
      if (!reopened) { cappedStepRunIds.push(entry.row.id); continue; }
      reopenedStepRunIds.push(entry.row.id);
      await insertCheckpointTransitionEvent(tx, {
        run: locked, stepRunId: entry.row.id, eventType: "workflow_checkpoint_stale_consumer_reopened",
        idempotencyKey: `checkpoint-stale-reopen:${locked.id}:${entry.row.id}:${entry.row.executionGeneration + 1}:${entry.triggerCompletedAt.toISOString()}`,
        payload: { schemaVersion: 1, stepId: entry.row.stepId, staleUpstreamStepIds: entry.staleUpstreamStepIds,
          triggerCompletedAt: entry.triggerCompletedAt.toISOString(), clearedSkippedStepRunIds, cappedStepRunIds,
          retryCount: (entry.row.retryCount ?? 0) + 1, executionGeneration: entry.row.executionGeneration + 1 },
      });
    }
    const firstRoot = analysis.staleSkippedRoots[0];
    if (clearedSkippedStepRunIds.length > 0 && reopenedStepRunIds.length === 0 && firstRoot) {
      await insertCheckpointTransitionEvent(tx, {
        run: locked, stepRunId: firstRoot.row.id, eventType: "workflow_checkpoint_stale_skip_cleared",
        idempotencyKey: `checkpoint-stale-skip-clear:${locked.id}:${firstRoot.row.id}:${firstRoot.row.executionGeneration + 1}:${firstRoot.triggerCompletedAt.toISOString()}`,
        payload: {
          schemaVersion: 1, staleSkippedStepIds: analysis.staleSkippedRoots.map((e) => e.row.stepId),
          clearedSkippedStepRunIds, cappedStepRunIds, triggerCompletedAt: firstRoot.triggerCompletedAt.toISOString(),
        },
      });
    }
    const reloaded = await tx.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, locked.id)).orderBy(workflowStepRuns.id);
    return { stepRuns: reloaded, reopenedStepRunIds, clearedSkippedStepRunIds, cappedStepRunIds: [...new Set(cappedStepRunIds)] };
  });
}
