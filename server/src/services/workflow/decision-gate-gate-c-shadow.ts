import { and, desc, eq, ne } from "drizzle-orm";
import {
  heartbeatRuns, issueWorkProducts, workflowRuns,
  workflowStepOutputBindings, workflowStepRuns, workflowTransitionEvents, type Db,
} from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import {
  buildCheckpointEvidenceEnvelope,
  type CheckpointArtifact,
  type CheckpointEvidenceEnvelope,
} from "./checkpoint-evidence.js";
import {
  CHECKPOINT_MAX_STEP_ATTEMPTS,
  getDecisionGatePluginMode,
  getDecisionGateSharpMode,
  getEffectiveDecisionGateLiveMode,
} from "./checkpoint-model-flag.js";
import type { DecisionGateProvider } from "./decision-gate-plugin.js";
import { resolveConfiguredDecisionGateProvider } from "./decision-gate-provider.js";
import { evaluateDecisionGateWithSharpPromotion, verdictIdempotencyKey } from "./decision-gate-store.js";
import {
  extractDecisionGateSignatureFromEnvelope,
  type DecisionGateWorkflowMode,
} from "./decision-gate-signature.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { kindOf } from "./resume/preview-graph.js";
import { stepCheckpointAttemptFromRunStep } from "./step-checkpoint-identity.js";
import type { WorkflowStep } from "./dag-engine.js";

const MAX_FAILED_STEPS_PER_OBSERVATION = 5;

export interface ObserveGateCShadowInput {
  companyId: string;
  missionId: string | null;
  workflowRunId: string;
  trigger: "stuck" | "deadlock";
  provider?: DecisionGateProvider;
  timeoutMs?: number;
  now?: Date;
}

export interface ObserveGateCShadowResult {
  observed: number;
  skippedReason?: string;
}

type RunRow = typeof workflowRuns.$inferSelect;
type StepRunRow = typeof workflowStepRuns.$inferSelect;

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const resolveWorkflowMode = (mode: unknown): DecisionGateWorkflowMode | null =>
  mode === "static_dag" || mode === "dynamic_owner_plan" ? mode : null;

function extractStructuredError(metadata: Record<string, unknown>, heartbeatErrorCode: string | null) {
  const toolResult = asRecord(metadata.toolResult);
  const failure = asRecord(toolResult.failure);
  const data = asRecord(toolResult.data);
  const toolInvocation = asRecord(metadata.toolInvocation);
  return {
    code: nonEmptyString(heartbeatErrorCode)
      ?? nonEmptyString(failure.code)
      ?? nonEmptyString(data.reasonCode)
      ?? nonEmptyString(data.errorCode)
      ?? nonEmptyString(toolInvocation.dispatchError),
    category: nonEmptyString(failure.category),
  };
}

async function loadStepArtifacts(db: Db, companyId: string, stepRun: StepRunRow): Promise<CheckpointArtifact[]> {
  const artifacts: CheckpointArtifact[] = [];
  const seen = new Set<string>();
  const push = (id: string, stepId: string, row: {
    title: string; type: string; metadata: Record<string, unknown> | null; updatedAt: Date;
  }) => {
    if (seen.has(id)) return;
    seen.add(id);
    artifacts.push({
      stepId,
      title: row.title,
      type: row.type,
      sha256: nonEmptyString(asRecord(row.metadata).sha256),
      updatedAt: row.updatedAt.toISOString(),
    });
  };

  if (stepRun.issueId) {
    const issueRows = await db.select({
      id: issueWorkProducts.id, title: issueWorkProducts.title, type: issueWorkProducts.type,
      metadata: issueWorkProducts.metadata, updatedAt: issueWorkProducts.updatedAt,
    }).from(issueWorkProducts).where(and(
      eq(issueWorkProducts.companyId, companyId),
      eq(issueWorkProducts.issueId, stepRun.issueId),
      ne(issueWorkProducts.status, "archived"),
    )).limit(20);
    for (const row of issueRows) push(row.id, stepRun.stepId, row);
  }

  const boundRows = await db.select({
    id: issueWorkProducts.id, referencedStepId: workflowStepOutputBindings.referencedStepId,
    title: issueWorkProducts.title, type: issueWorkProducts.type,
    metadata: issueWorkProducts.metadata, updatedAt: issueWorkProducts.updatedAt,
  }).from(workflowStepOutputBindings)
    .innerJoin(issueWorkProducts, eq(issueWorkProducts.id, workflowStepOutputBindings.workProductId))
    .where(and(
      eq(workflowStepOutputBindings.companyId, companyId),
      eq(workflowStepOutputBindings.consumerStepRunId, stepRun.id),
      ne(issueWorkProducts.status, "archived"),
    )).limit(20);
  for (const row of boundRows) push(row.id, row.referencedStepId, row);

  return artifacts;
}

export async function buildGateCEvidenceForStep(
  db: Db,
  input: { run: RunRow; stepRun: StepRunRow; stepDef: WorkflowStep | undefined; now: Date },
): Promise<CheckpointEvidenceEnvelope> {
  const { run, stepRun, stepDef, now } = input;
  const [latestHeartbeat] = await db.select({
    id: heartbeatRuns.id, status: heartbeatRuns.status,
    errorCode: heartbeatRuns.errorCode, updatedAt: heartbeatRuns.updatedAt,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.workflowStepRunId, stepRun.id),
  )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);

  const metadata = asRecord(stepRun.metadata);
  const toolData = asRecord(asRecord(metadata.toolResult).data);
  const error = extractStructuredError(metadata, latestHeartbeat?.errorCode ?? null);
  const artifacts = await loadStepArtifacts(db, run.companyId, stepRun);

  const underCap = (stepRun.retryCount ?? 0) < CHECKPOINT_MAX_STEP_ATTEMPTS;
  const canContinue = underCap && (run.status === "running" || run.status === "failed");
  const canRerun = underCap && stepDef?.type !== "workflow";

  return buildCheckpointEvidenceEnvelope({
    toolResult: Array.isArray(toolData.checks) ? { data: { checks: toolData.checks } } : null,
    error: { code: error.code, message: null, category: error.category },
    state: {
      companyId: run.companyId, missionId: run.missionId, workflowRunId: run.id,
      workflowStepRunId: stepRun.id, stepId: stepRun.stepId, runStatus: run.status,
      stepStatus: stepRun.status, executionGeneration: stepRun.executionGeneration,
    },
    artifacts,
    liveness: {
      heartbeatRunId: latestHeartbeat?.id ?? null,
      lastHeartbeatAt: latestHeartbeat?.updatedAt?.toISOString() ?? null,
      isAlive: latestHeartbeat?.status === "running",
      now: now.toISOString(),
    },
    attempts: { retryCount: stepRun.retryCount ?? 0, priorOutcomes: [] },
    actions: {
      continue: {
        eligible: canContinue,
        path: `/api/workflow-runs/${encodeURIComponent(run.id)}/resume`,
        reason: canContinue ? "eligible via coarse resume" : "step_attempt_cap_or_run_status",
      },
      rerun_step: {
        eligible: canRerun,
        reason: canRerun ? "eligible via step rerun" : stepDef?.type === "workflow" ? "child_workflow_step" : "step_attempt_cap",
      },
      escalate: { eligible: true, reason: "always eligible fail-closed escalation" },
      wait: { eligible: false, reason: "no_v1_coarse_executor" },
      reopen_issue: { eligible: false, reason: "no_v1_coarse_executor" },
      adopt_artifacts: { eligible: false, reason: "no_v1_coarse_executor" },
      close: { eligible: false, reason: "no_v1_coarse_executor" },
    },
  });
}

export async function observeGateCShadowForRun(
  db: Db,
  input: ObserveGateCShadowInput,
): Promise<ObserveGateCShadowResult> {
  if (getEffectiveDecisionGateLiveMode(input.missionId) === "off") {
    return { observed: 0, skippedReason: "mode_off" };
  }
  if (getDecisionGatePluginMode(input.missionId) === "on" || getDecisionGateSharpMode(input.missionId) === "on") {
    logger.warn(
      { missionId: input.missionId, workflowRunId: input.workflowRunId, trigger: input.trigger },
      "P0-55b shadow-only clamp active: live decision gate mode 'on' clamped to 'shadow'",
    );
  }

  const resolved = input.provider
    ? { provider: input.provider, timeoutMs: input.timeoutMs ?? 8_000 }
    : resolveConfiguredDecisionGateProvider();
  if (!resolved) {
    logger.warn(
      { missionId: input.missionId, workflowRunId: input.workflowRunId, trigger: input.trigger },
      "Decision gate Gate C shadow skipped: Tier-2 provider not configured",
    );
    return { observed: 0, skippedReason: "provider_unconfigured" };
  }

  try {
    const [run] = await db.select().from(workflowRuns)
      .where(and(eq(workflowRuns.id, input.workflowRunId), eq(workflowRuns.companyId, input.companyId)))
      .limit(1);
    if (!run) return { observed: 0, skippedReason: "run_not_found" };

    const definition = await loadExecutionDefinition(db, run.id, { requireHistorical: false });
    const workflowMode = resolveWorkflowMode(definition.executionMode);
    if (!workflowMode) return { observed: 0, skippedReason: "unsupported_workflow_mode" };

    const stepsById = new Map(definition.steps.map((step) => [step.id, step]));
    const stepRows = await db.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.workflowRunId, run.id));

    const failedSteps = stepRows
      .filter((row) => row.status === "failed" && (row.retryCount ?? 0) < CHECKPOINT_MAX_STEP_ATTEMPTS)
      .sort((a, b) => compareCodeUnits(a.stepId, b.stepId))
      .slice(0, MAX_FAILED_STEPS_PER_OBSERVATION);

    const now = input.now ?? new Date();
    let observed = 0;

    for (const stepRun of failedSteps) {
      const attempt = stepCheckpointAttemptFromRunStep(run, stepRun);
      const idemKey = verdictIdempotencyKey("C", attempt);
      const [existing] = await db.select({ id: workflowTransitionEvents.id })
        .from(workflowTransitionEvents)
        .where(and(
          eq(workflowTransitionEvents.companyId, run.companyId),
          eq(workflowTransitionEvents.idempotencyKey, idemKey),
        )).limit(1);
      if (existing) continue;

      const stepDef = stepsById.get(stepRun.stepId);
      const stepKind = stepDef ? kindOf(stepDef) : null;
      const evidence = await buildGateCEvidenceForStep(db, { run, stepRun, stepDef, now });
      const sig = extractDecisionGateSignatureFromEnvelope({ gate: "C", evidence, stepKind, workflowMode });
      if (!sig.promotable) continue;

      await evaluateDecisionGateWithSharpPromotion({
        db, gate: "C", evidence, provider: resolved.provider, maxAttempts: CHECKPOINT_MAX_STEP_ATTEMPTS,
        attempt, stepKind, workflowMode, pluginMode: "shadow", timeoutMs: resolved.timeoutMs,
      });
      observed += 1;
    }
    return { observed };
  } catch (err) {
    logger.warn(
      { err, workflowRunId: input.workflowRunId, trigger: input.trigger },
      "Decision gate Gate C shadow observation failed (fail-open for deferral)",
    );
    return { observed: 0, skippedReason: "observation_error" };
  }
}
