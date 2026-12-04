import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import {
  heartbeatRuns, issues, issueWorkProducts, missions, workflowRuns,
  workflowStepOutputBindings, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperclipai/db";
import { z } from "zod";
import { readPaperworkEnv } from "@paperclipai/shared/env-compat";
import { logger } from "../../middleware/logger.js";
import { TERMINAL_MISSION_STATUSES } from "../missions/mission-runtime-manager.js";
import { loadMissionLatestCompletedRunProof } from "../missions/operator-decision-mission-scope.js";
import { classifyNonRestartableFailure } from "../missions/human-card-options-contract.js";
import { getWorkflowStepToolNames } from "../missions/tool-step-failure.js";
import {
  buildCheckpointEvidenceEnvelope, type CheckpointArtifact,
  type CheckpointEvidenceEnvelope, type CheckpointPriorOutcome,
} from "./checkpoint-evidence.js";
import { CHECKPOINT_PAUSE_METADATA_KEY, CHECKPOINT_PAUSE_SCHEMA_VERSION } from "./checkpoint-boot-resume.js";
import {
  CHECKPOINT_MAX_STEP_ATTEMPTS, CHECKPOINT_PAUSE_TTL_HOURS,
  getDecisionGateAMode, getDecisionGateSharpMode, getEffectiveDecisionGateAMode,
} from "./checkpoint-model-flag.js";
import { loadProtectedPublishedStepIds, type CheckpointTx } from "./checkpoint-stale-consumer.js";
import type { WorkflowStep } from "./dag-engine.js";
import { executeGateAVerdict } from "./decision-gate-a-executor.js";
import type { DecisionGateProvider } from "./decision-gate-plugin.js";
import { resolveConfiguredDecisionGateProvider } from "./decision-gate-provider.js";
import { extractDecisionGateSignatureFromEnvelope, type DecisionGateWorkflowMode } from "./decision-gate-signature.js";
import { evaluateDecisionGateWithSharpPromotion, verdictIdempotencyKey } from "./decision-gate-store.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { kindOf } from "./resume/preview-graph.js";
import { isStepRunAwaitingRetry } from "./retry-policy.js";
import { hasActiveWorkflowReworkIteration } from "./rework-liveness.js";
import { stepCheckpointAttemptFromRunStep } from "./step-checkpoint-identity.js";
import { liveStepRunClause } from "./step-run-liveness.js";

const MAX_RUNS_PER_SWEEP = 50;
const MAX_STEPS_PER_RUN = 5;
const checkpointPauseSchema = z.object({ schemaVersion: z.literal(CHECKPOINT_PAUSE_SCHEMA_VERSION), pausedAt: z.string().datetime() }).passthrough();
type RunRow = typeof workflowRuns.$inferSelect;
type StepRunRow = typeof workflowStepRuns.$inferSelect;

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});
const nonEmptyString = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const compareCodeUnits = (l: string, r: string): number => (l < r ? -1 : l > r ? 1 : 0);
const resolveWorkflowMode = (m: unknown): DecisionGateWorkflowMode | null => (m === "static_dag" || m === "dynamic_owner_plan" ? m : null);

function supportedRetryStepType(step: WorkflowStep | undefined): boolean {
  if (!step) return false;
  const t = typeof step.type === "string" ? step.type.trim().toLowerCase() : "";
  if (t === "if" || t === "complete" || t === "workflow") return false;
  return t === "" || t === "agent" || (t === "tool" && getWorkflowStepToolNames(step).length > 0);
}

function isGateAEnvPotentiallyEnabled(): boolean {
  const master = ["1", "true"].includes((readPaperworkEnv("PAPERWORK_CHECKPOINT_MODEL_ENABLED") ?? "").trim().toLowerCase())
    || (readPaperworkEnv("PAPERWORK_CHECKPOINT_MODEL_CANARY_MISSIONS") ?? "").trim().length > 0;
  const mode = (readPaperworkEnv("PAPERWORK_DECISION_GATE_A_MODE") ?? "").trim().toLowerCase();
  const sharp = (readPaperworkEnv("PAPERWORK_DECISION_GATE_SHARP_MODE") ?? "").trim().toLowerCase();
  return master && (mode === "shadow" || mode === "on") && (sharp === "shadow" || sharp === "on");
}

function readCheckpointPauseDate(run: RunRow): Date | null {
  const parsed = checkpointPauseSchema.safeParse(asRecord(run.metadata)[CHECKPOINT_PAUSE_METADATA_KEY]);
  if (!parsed.success) return null;
  const dt = new Date(parsed.data.pausedAt);
  return Number.isFinite(dt.getTime()) ? dt : null;
}

function resolvePauseStartedAt(run: RunRow, stepRows: readonly StepRunRow[]): Date {
  const explicit = readCheckpointPauseDate(run);
  if (explicit) return explicit;
  const failedAts = stepRows.filter((r) => r.status === "failed" && r.completedAt !== null).map((r) => r.completedAt!.getTime());
  return failedAts.length > 0 ? new Date(Math.min(...failedAts)) : (run.completedAt ?? run.startedAt ?? run.createdAt);
}

async function loadStepArtifacts(db: Db, companyId: string, stepRun: StepRunRow): Promise<CheckpointArtifact[]> {
  const artifacts: CheckpointArtifact[] = [];
  const seen = new Set<string>();
  const push = (id: string, stepId: string, row: { title: string; type: string; url?: string | null; metadata: Record<string, unknown> | null; updatedAt: Date }) => {
    if (seen.has(id)) return;
    seen.add(id);
    const uri = nonEmptyString(row.url) ?? nonEmptyString(asRecord(row.metadata).uri);
    artifacts.push({ stepId, title: row.title, type: row.type, ...(uri ? { uri } : {}), sha256: nonEmptyString(asRecord(row.metadata).sha256), updatedAt: row.updatedAt.toISOString() });
  };
  if (stepRun.issueId) {
    const rows = await db.select({ id: issueWorkProducts.id, title: issueWorkProducts.title, type: issueWorkProducts.type, url: issueWorkProducts.url, metadata: issueWorkProducts.metadata, updatedAt: issueWorkProducts.updatedAt })
      .from(issueWorkProducts).where(and(eq(issueWorkProducts.companyId, companyId), eq(issueWorkProducts.issueId, stepRun.issueId), ne(issueWorkProducts.status, "archived"))).limit(20);
    for (const row of rows) push(row.id, stepRun.stepId, row);
  }
  const bound = await db.select({ id: issueWorkProducts.id, referencedStepId: workflowStepOutputBindings.referencedStepId, title: issueWorkProducts.title, type: issueWorkProducts.type, url: issueWorkProducts.url, metadata: issueWorkProducts.metadata, updatedAt: issueWorkProducts.updatedAt })
    .from(workflowStepOutputBindings).innerJoin(issueWorkProducts, eq(issueWorkProducts.id, workflowStepOutputBindings.workProductId))
    .where(and(eq(workflowStepOutputBindings.companyId, companyId), eq(workflowStepOutputBindings.consumerStepRunId, stepRun.id), ne(issueWorkProducts.status, "archived"))).limit(20);
  for (const row of bound) push(row.id, row.referencedStepId, row);
  return artifacts;
}

async function checkMissionAndFence(db: Db, run: RunRow): Promise<{ missionOpen: boolean; completedRunFence: boolean }> {
  if (!run.missionId) return { missionOpen: true, completedRunFence: false };
  const [mission] = await db.select({ status: missions.status }).from(missions).where(and(eq(missions.id, run.missionId), eq(missions.companyId, run.companyId))).limit(1);
  return {
    missionOpen: Boolean(mission && !TERMINAL_MISSION_STATUSES.has(mission.status)),
    completedRunFence: Boolean(await loadMissionLatestCompletedRunProof(db, run.companyId, run.missionId)),
  };
}

/** Builds the universal 8-item CheckpointEvidenceEnvelope for a stalled Gate A step. */
export async function buildGateAEvidenceForStep(
  db: Db,
  input: { run: RunRow; stepRun: StepRunRow; stepDef: WorkflowStep | undefined; steps: WorkflowStep[]; runSteps?: readonly StepRunRow[]; issueBlocked?: boolean; now: Date },
): Promise<CheckpointEvidenceEnvelope> {
  const { run, stepRun, stepDef, now } = input;
  const hbRows = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, updatedAt: heartbeatRuns.updatedAt, finishedAt: heartbeatRuns.finishedAt, logSha256: heartbeatRuns.logSha256, resultJson: heartbeatRuns.resultJson })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.workflowStepRunId, stepRun.id))).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(5);

  const latestHb = hbRows[0], metadata = asRecord(stepRun.metadata), failure = asRecord(asRecord(metadata.toolResult).failure), toolData = asRecord(asRecord(metadata.toolResult).data);
  const structuredCode = nonEmptyString(latestHb?.errorCode) ?? nonEmptyString(failure.code) ?? nonEmptyString(toolData.reasonCode) ?? nonEmptyString(toolData.errorCode) ?? nonEmptyString(asRecord(metadata.toolInvocation).dispatchError) ?? (stepRun.status !== "failed" && input.issueBlocked ? "issue_blocked" : null);
  const priorOutcomes: CheckpointPriorOutcome[] = hbRows.length > 0
    ? hbRows.map((hb, idx) => ({ attempt: hbRows.length - idx, status: hb.status, errorCode: hb.errorCode ?? null, resultSha256: nonEmptyString(asRecord(hb.resultJson).sha256) ?? hb.logSha256 ?? null, finishedAt: hb.finishedAt?.toISOString() ?? null }))
    : (Array.isArray(metadata.workflowRetryAttempts) ? metadata.workflowRetryAttempts.slice(-5) : []).filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object")).map((e, idx) => ({
      attempt: typeof e.retryNumber === "number" ? e.retryNumber : idx + 1, status: "failed", errorCode: null, resultSha256: null, finishedAt: nonEmptyString(e.failedAt),
    }));

  const [artifacts, fence, protectedStepIds] = await Promise.all([
    loadStepArtifacts(db, run.companyId, stepRun), checkMissionAndFence(db, run),
    loadProtectedPublishedStepIds(db as unknown as CheckpointTx, { companyId: run.companyId, steps: input.steps, rows: input.runSteps ?? [stepRun] }),
  ]);
  const open = stepRun.status === "failed" && (stepRun.retryCount ?? 0) < CHECKPOINT_MAX_STEP_ATTEMPTS && fence.missionOpen && !fence.completedRunFence && classifyNonRestartableFailure(structuredCode) === null && !protectedStepIds.has(stepRun.stepId);
  const canContinue = open && (run.status === "running" || run.status === "failed");
  const canRerun = open && stepDef?.type !== "workflow";
  const canWait = open && run.status === "running" && supportedRetryStepType(stepDef) && !isStepRunAwaitingRetry(stepRun.metadata, now);

  return buildCheckpointEvidenceEnvelope({
    toolResult: Array.isArray(toolData.checks) ? { data: { checks: toolData.checks } } : null,
    error: { code: structuredCode, message: stepRun.lastDispatchErrorSummary ?? nonEmptyString(failure.message) ?? null, category: nonEmptyString(failure.category) },
    state: { companyId: run.companyId, missionId: run.missionId, workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId, runStatus: run.status, stepStatus: stepRun.status, executionGeneration: stepRun.executionGeneration },
    artifacts,
    liveness: { heartbeatRunId: latestHb?.id ?? null, lastHeartbeatAt: latestHb?.updatedAt?.toISOString() ?? null, isAlive: latestHb?.status === "running", now: now.toISOString() },
    attempts: { retryCount: stepRun.retryCount ?? 0, priorOutcomes },
    actions: {
      continue: { eligible: canContinue, path: `/api/workflow-runs/${encodeURIComponent(run.id)}/resume`, reason: canContinue ? "eligible via coarse resume" : "ineligible_or_fenced" },
      rerun_step: { eligible: canRerun, reason: canRerun ? "eligible via step rerun" : "ineligible_or_fenced" },
      wait: { eligible: canWait, reason: canWait ? "eligible via backoff wait" : "ineligible_or_fenced" },
      escalate: { eligible: true, reason: "always eligible fail-closed escalation" },
      reopen_issue: { eligible: false, reason: "no_gate_a_coarse_executor" },
      adopt_artifacts: { eligible: false, reason: "no_gate_a_coarse_executor" },
      close: { eligible: false, reason: "destructive_close_requires_human_card" },
    },
  });
}

export interface ReconcileGateAOptions { provider?: DecisionGateProvider; timeoutMs?: number; now?: Date; limitRuns?: number }

/** Universal reconciler pass evaluating Gate A checkpoint stalls in shadow or live "on" mode. */
export async function reconcileGateACheckpointStalls(db: Db, options?: ReconcileGateAOptions): Promise<{ evaluated: number; executed: number; skipped: number }> {
  if (!isGateAEnvPotentiallyEnabled()) return { evaluated: 0, executed: 0, skipped: 0 };
  const now = options?.now ?? new Date();
  const limitRuns = Math.max(1, Math.min(MAX_RUNS_PER_SWEEP, Math.trunc(options?.limitRuns ?? MAX_RUNS_PER_SWEEP)));
  const candidateRuns = await db.select().from(workflowRuns).where(and(
    inArray(workflowRuns.status, ["running", "failed"]),
    or(
      sql`EXISTS (SELECT 1 FROM ${workflowStepRuns} sr WHERE sr.workflow_run_id = ${workflowRuns.id} AND sr.status = 'failed')`,
      sql`coalesce(${workflowRuns.metadata}, '{}'::jsonb) ? ${CHECKPOINT_PAUSE_METADATA_KEY}`,
      sql`EXISTS (SELECT 1 FROM ${workflowStepRuns} sr INNER JOIN ${issues} i ON i.id = sr.issue_id WHERE sr.workflow_run_id = ${workflowRuns.id} AND sr.status IN ('pending', 'running') AND i.status = 'blocked')`,
    ),
  )).orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id)).limit(limitRuns);
  if (candidateRuns.length === 0) return { evaluated: 0, executed: 0, skipped: 0 };

  const liveClause = await liveStepRunClause(db);
  const ttlMs = CHECKPOINT_PAUSE_TTL_HOURS * 3_600_000;
  let evaluated = 0, executed = 0, skipped = 0;

  for (const run of candidateRuns) {
    const rawMode = getDecisionGateAMode(run.missionId), effectiveMode = getEffectiveDecisionGateAMode(run.missionId);
    if (effectiveMode === "off") {
      if (rawMode !== "off" && getDecisionGateSharpMode(run.missionId) === "off") logger.warn({ missionId: run.missionId, workflowRunId: run.id }, "Gate A clamped to off because sharp mode is off");
      skipped += 1; continue;
    }
    if (rawMode === "on" && effectiveMode === "shadow") logger.warn({ missionId: run.missionId, workflowRunId: run.id }, "Gate A 'on' clamped to 'shadow' without EXECUTE_ENABLED=1");
    if (await hasActiveWorkflowReworkIteration(db, { companyId: run.companyId, workflowRunId: run.id })) { skipped += 1; continue; }

    const stepRows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, run.id));
    if (stepRows.some((s) => isStepRunAwaitingRetry(s.metadata, now))) { skipped += 1; continue; }
    if (run.status === "running") {
      const [active] = await db.select({ id: workflowStepRuns.id }).from(workflowStepRuns).where(and(eq(workflowStepRuns.workflowRunId, run.id), liveClause)).limit(1);
      if (active) { skipped += 1; continue; }
    }
    const pauseStartedAt = resolvePauseStartedAt(run, stepRows);
    if (now.getTime() - pauseStartedAt.getTime() > ttlMs) { skipped += 1; continue; }
    const fence = await checkMissionAndFence(db, run);
    if (!fence.missionOpen || fence.completedRunFence) { skipped += 1; continue; }
    const definition = await loadExecutionDefinition(db, run.id, { requireHistorical: false });
    const workflowMode = resolveWorkflowMode(definition.executionMode);
    if (!workflowMode) { skipped += 1; continue; }

    const issueIds = [...new Set(stepRows.map((s) => s.issueId).filter((id): id is string => Boolean(id)))];
    const blockedIssueIds = new Set<string>(issueIds.length === 0 ? [] : (await db.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, run.companyId), inArray(issues.id, issueIds), eq(issues.status, "blocked")))).map((b) => b.id));
    const hasPause = readCheckpointPauseDate(run) !== null;
    const candidates = stepRows
      .filter((s) => s.status === "failed" || ((s.status === "pending" || s.status === "running") && Boolean(s.issueId && blockedIssueIds.has(s.issueId))) || (hasPause && (s.status === "running" || s.status === "pending")))
      .sort((a, b) => compareCodeUnits(a.stepId, b.stepId)).slice(0, MAX_STEPS_PER_RUN);

    const stepsById = new Map(definition.steps.map((s) => [s.id, s]));
    for (const stepRun of candidates) {
      const attempt = stepCheckpointAttemptFromRunStep(run, stepRun);
      if ((stepRun.iterationIndex ?? 0) > 0) {
        const [gateC] = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, run.companyId), eq(workflowTransitionEvents.idempotencyKey, verdictIdempotencyKey("C", attempt)))).limit(1);
        if (gateC) { skipped += 1; continue; }
      }
      const [existing] = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, run.companyId), eq(workflowTransitionEvents.idempotencyKey, verdictIdempotencyKey("A", attempt)))).limit(1);
      if (existing) { skipped += 1; continue; }

      const stepDef = stepsById.get(stepRun.stepId);
      const evidence = await buildGateAEvidenceForStep(db, { run, stepRun, stepDef, steps: definition.steps, runSteps: stepRows, issueBlocked: Boolean(stepRun.issueId && blockedIssueIds.has(stepRun.issueId)), now });
      if ((stepRun.retryCount ?? 0) >= CHECKPOINT_MAX_STEP_ATTEMPTS) {
        if (effectiveMode === "on") {
          const res = await executeGateAVerdict(db, {
            run, stepRun, steps: definition.steps, stepDef, evidence, attempt, now, pauseStartedAt, capped: true,
            verdict: { action: "escalate", reason: "checkpoint_step_attempt_cap_exceeded", providerId: "gate-a:cap-fuse", latencyMs: 0, shadow: false },
          });
          if (res.executed) executed += 1;
        } else skipped += 1;
        continue;
      }
      const stepKind = stepDef ? kindOf(stepDef) : null;
      const sig = extractDecisionGateSignatureFromEnvelope({ gate: "A", evidence, stepKind, workflowMode });
      if (!sig.promotable) { skipped += 1; continue; }
      const resolved = options?.provider ? { provider: options.provider, timeoutMs: options.timeoutMs ?? 8_000 } : resolveConfiguredDecisionGateProvider();
      if (!resolved) { skipped += 1; continue; }

      const verdict = await evaluateDecisionGateWithSharpPromotion({
        db, gate: "A", evidence, provider: resolved.provider, maxAttempts: CHECKPOINT_MAX_STEP_ATTEMPTS,
        attempt, stepKind, workflowMode, pluginMode: effectiveMode, timeoutMs: resolved.timeoutMs,
      });
      evaluated += 1;
      if (effectiveMode === "on") {
        const res = await executeGateAVerdict(db, { run, stepRun, steps: definition.steps, stepDef, evidence, verdict, attempt, now, pauseStartedAt });
        if (res.executed) executed += 1;
      }
    }
  }
  return { evaluated, executed, skipped };
}
