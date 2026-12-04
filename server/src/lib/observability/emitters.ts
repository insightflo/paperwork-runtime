import { isTerminalHeartbeatRunStatus } from "../../services/heartbeat-run-status.js";
import { readLangfuseConfig } from "./config.js";
import { enqueueObservabilityScore, enqueueObservabilitySpan } from "./index.js";
import {
  deriveHeartbeatSpanId, deriveStepSpanId, deriveTraceId, deriveWorkflowSpanId, hash16, resolveTraceId,
} from "./ids.js";
import { redactAndCapField } from "./redact.js";
import type { SpanAttributeInput } from "./exporter.js";

const TERMINAL_STEP_STATUSES = new Set(["completed", "failed", "skipped", "cancelled"]);
const TERMINAL_WORKFLOW_STATUSES = new Set(["completed", "failed", "cancelled"]);
const MAX_EMITTED_DEDUP_KEYS = 2_048;
const emittedDedupKeys = new Set<string>();

function rememberDedupKey(key: string): boolean {
  if (emittedDedupKeys.has(key)) return false;
  if (emittedDedupKeys.size >= MAX_EMITTED_DEDUP_KEYS) {
    const oldest = emittedDedupKeys.values().next().value;
    if (oldest !== undefined) emittedDedupKeys.delete(oldest);
  }
  emittedDedupKeys.add(key);
  return true;
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const strOrUndef = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const numOrUndef = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

export interface ObservableWorkflowRun {
  id: string; companyId: string; missionId?: string | null; status: string;
  rootRunId?: string | null; parentStepRunId?: string | null; workflowId?: string | null;
  runLabel?: string | null; triggeredBy?: string | null;
  startedAt?: Date | null; completedAt?: Date | null; createdAt?: Date | null;
}

export interface ObservableStepRun {
  id: string; stepId: string; issueId?: string | null; status: string; agentName?: string | null;
  retryCount: number; iterationIndex: number; executionGeneration: number;
  lastDispatchErrorSummary?: string | null; startedAt?: Date | null; completedAt?: Date | null;
}

export interface GenerationSpanInput {
  traceId: string; spanId: string; parentSpanId?: string; name: string; sessionId: string; userId: string;
  startTimeMs: number | Date; endTimeMs: number | Date; system?: string; requestModel?: string; responseModel?: string;
  inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; costUsd?: number;
  input?: unknown; output?: unknown; originClass?: string | null; secretBlocked?: boolean;
  errorMessage?: string | null; attributes?: SpanAttributeInput;
}

export function emitGenerationSpan(params: GenerationSpanInput): void {
  if (!readLangfuseConfig().enabled) return;
  const isError = Boolean(params.errorMessage);
  const usageDetails =
    params.inputTokens !== undefined || params.outputTokens !== undefined || (params.cachedInputTokens ?? 0) > 0
      ? JSON.stringify({
          input: params.inputTokens ?? 0,
          output: params.outputTokens ?? 0,
          ...(params.cachedInputTokens && params.cachedInputTokens > 0 ? { cache_read_input_tokens: params.cachedInputTokens } : {}),
        })
      : undefined;
  const costDetails = typeof params.costUsd === "number" && Number.isFinite(params.costUsd)
    ? JSON.stringify({ total: params.costUsd })
    : undefined;
  const secretLocked = params.originClass === "secret" || params.secretBlocked === true;
  const redactionOpts = { originClass: params.originClass, secretBlocked: params.secretBlocked };

  enqueueObservabilitySpan({
    traceId: params.traceId,
    spanId: params.spanId,
    ...(params.parentSpanId ? { parentSpanId: params.parentSpanId } : {}),
    name: params.name,
    kind: 3,
    startTimeMs: params.startTimeMs,
    endTimeMs: params.endTimeMs,
    statusCode: isError ? 2 : 1,
    ...(isError && params.errorMessage ? { statusMessage: params.errorMessage } : {}),
    attributes: {
      "langfuse.observation.type": "generation",
      "langfuse.session.id": params.sessionId,
      "langfuse.user.id": params.userId,
      "langfuse.observation.level": isError ? "ERROR" : "DEFAULT",
      "gen_ai.system": params.system,
      "gen_ai.request.model": params.requestModel,
      "gen_ai.response.model": params.responseModel,
      "gen_ai.usage.input_tokens": params.inputTokens,
      "gen_ai.usage.output_tokens": params.outputTokens,
      "langfuse.observation.usage_details": usageDetails,
      "langfuse.observation.cost_details": costDetails,
      "langfuse.observation.input": redactAndCapField(params.input, redactionOpts),
      "langfuse.observation.output": secretLocked ? undefined : redactAndCapField(params.output, redactionOpts),
      ...params.attributes,
    },
  });
}

export function emitWorkflowRunObservability(run: ObservableWorkflowRun, stepRuns?: ObservableStepRun[]): void {
  if (!readLangfuseConfig().enabled || !TERMINAL_WORKFLOW_STATUSES.has(run.status)) return;
  const traceId = resolveTraceId({ rootRunId: run.rootRunId, workflowRunId: run.id, missionId: run.missionId, fallbackId: run.id });
  const sessionId = run.missionId ?? run.id;
  const workflowSpanId = deriveWorkflowSpanId(run.id);

  for (const step of stepRuns ?? []) {
    if (!TERMINAL_STEP_STATUSES.has(step.status)) continue;
    const stepCompletedMs = step.completedAt?.getTime() ?? run.completedAt?.getTime() ?? Date.now();
    if (!rememberDedupKey(`step:${step.id}:${step.status}:${stepCompletedMs}`)) continue;
    const isFailed = step.status === "failed";
    enqueueObservabilitySpan({
      traceId,
      spanId: deriveStepSpanId(step.id),
      parentSpanId: workflowSpanId,
      name: `workflow.step.${step.stepId}`,
      kind: 1,
      startTimeMs: step.startedAt ?? run.startedAt ?? stepCompletedMs,
      endTimeMs: stepCompletedMs,
      statusCode: isFailed ? 2 : 1,
      ...(isFailed && step.lastDispatchErrorSummary ? { statusMessage: step.lastDispatchErrorSummary } : {}),
      attributes: {
        "langfuse.observation.type": "span",
        "langfuse.session.id": sessionId,
        "langfuse.user.id": run.companyId,
        "langfuse.observation.level": isFailed ? "ERROR" : "DEFAULT",
        "paperwork.entity": "workflow_step_run",
        "paperwork.workflow_run_id": run.id,
        "paperwork.step_run_id": step.id,
        "paperwork.step_id": step.stepId,
        "paperwork.issue_id": step.issueId ?? undefined,
        "paperwork.agent_name": step.agentName ?? undefined,
        "paperwork.status": step.status,
        "paperwork.retry_count": step.retryCount,
        "paperwork.iteration_index": step.iterationIndex,
        "paperwork.execution_generation": step.executionGeneration,
        "langfuse.observation.output": redactAndCapField({
          status: step.status,
          retryCount: step.retryCount,
          ...(step.lastDispatchErrorSummary ? { errorSummary: step.lastDispatchErrorSummary } : {}),
        }),
      },
    });
  }

  const completedMs = run.completedAt?.getTime() ?? Date.now();
  if (!rememberDedupKey(`wf:${run.id}:${run.status}:${completedMs}`)) return;
  enqueueObservabilitySpan({
    traceId,
    spanId: workflowSpanId,
    ...(run.parentStepRunId ? { parentSpanId: deriveStepSpanId(run.parentStepRunId) } : {}),
    name: "workflow.run",
    kind: 1,
    startTimeMs: run.startedAt ?? run.createdAt ?? completedMs,
    endTimeMs: completedMs,
    statusCode: run.status === "failed" ? 2 : 1,
    attributes: {
      "langfuse.observation.type": "span",
      "langfuse.trace.name": `workflow:${run.runLabel ?? run.workflowId ?? run.id}`,
      "langfuse.session.id": sessionId,
      "langfuse.user.id": run.companyId,
      "langfuse.observation.level": run.status === "failed" ? "ERROR" : "DEFAULT",
      "paperwork.entity": "workflow_run",
      "paperwork.company_id": run.companyId,
      "paperwork.mission_id": run.missionId ?? undefined,
      "paperwork.workflow_run_id": run.id,
      "paperwork.workflow_id": run.workflowId ?? undefined,
      "paperwork.status": run.status,
      "paperwork.triggered_by": run.triggeredBy ?? undefined,
      "paperwork.step_count": stepRuns?.length,
      "langfuse.observation.output": redactAndCapField({
        status: run.status,
        ...(stepRuns ? { stepCount: stepRuns.length, failedSteps: stepRuns.filter((s) => s.status === "failed").length } : {}),
      }),
    },
  });
  enqueueObservabilityScore({
    id: `wf-outcome:${run.id}`,
    traceId,
    observationId: workflowSpanId,
    name: "workflow_outcome",
    value: run.status,
    dataType: "CATEGORICAL",
  });
}

export interface ObservableHeartbeatRun {
  id: string; companyId: string; agentId: string; issueId?: string | null; invocationSource: string;
  triggerDetail?: string | null; status: string; startedAt?: Date | null; finishedAt?: Date | null;
  createdAt?: Date | null; error?: string | null; errorCode?: string | null; exitCode?: number | null;
  workflowStepRunId?: string | null; usageJson?: Record<string, unknown> | null;
  resultJson?: Record<string, unknown> | null; stdoutExcerpt?: string | null;
  stderrExcerpt?: string | null; contextSnapshot?: Record<string, unknown> | null;
}

export function emitHeartbeatRunObservability(run: ObservableHeartbeatRun): void {
  const cfg = readLangfuseConfig();
  if (!cfg.enabled || !isTerminalHeartbeatRunStatus(run.status)) return;
  const ctx = asRecord(run.contextSnapshot);
  const execTarget = asRecord(ctx.paperclipExecutionTarget);
  const usage = asRecord(run.usageJson);
  const workflowRunId = strOrUndef(ctx.workflowRunId);
  const rootRunId = strOrUndef(ctx.rootRunId);
  const missionId = strOrUndef(ctx.missionId);
  const model = strOrUndef(usage.model) ?? strOrUndef(execTarget.model);
  const provider = strOrUndef(usage.provider) ?? strOrUndef(execTarget.provider);
  const adapterType = strOrUndef(execTarget.adapterType) ?? strOrUndef(ctx.adapterType);
  const endMs = run.finishedAt ?? new Date();

  emitGenerationSpan({
    traceId: resolveTraceId({ rootRunId, workflowRunId, missionId, heartbeatRunId: run.id, fallbackId: run.id }),
    spanId: deriveHeartbeatSpanId(run.id),
    parentSpanId: run.workflowStepRunId
      ? deriveStepSpanId(run.workflowStepRunId)
      : workflowRunId ? deriveWorkflowSpanId(workflowRunId) : undefined,
    name: "heartbeat.run",
    sessionId: missionId ?? workflowRunId ?? run.issueId ?? run.agentId,
    userId: run.companyId,
    startTimeMs: run.startedAt ?? run.createdAt ?? endMs,
    endTimeMs: endMs,
    system: provider ?? adapterType,
    requestModel: model,
    responseModel: model,
    inputTokens: numOrUndef(usage.inputTokens),
    outputTokens: numOrUndef(usage.outputTokens),
    cachedInputTokens: numOrUndef(usage.cachedInputTokens),
    costUsd: numOrUndef(usage.costUsd),
    input: { invocationSource: run.invocationSource, triggerDetail: run.triggerDetail, agentId: run.agentId, issueId: run.issueId },
    output: {
      status: run.status, errorCode: run.errorCode, exitCode: run.exitCode,
      ...(run.error ? { error: run.error } : {}),
      ...(cfg.captureContent ? { stdoutExcerpt: run.stdoutExcerpt, stderrExcerpt: run.stderrExcerpt, resultJson: run.resultJson } : {}),
    },
    errorMessage: run.status === "succeeded" ? null : (run.error ?? run.errorCode ?? run.status),
    attributes: {
      "paperwork.adapter_type": adapterType,
      "paperwork.agent_id": run.agentId,
      "paperwork.issue_id": run.issueId ?? undefined,
      "paperwork.heartbeat_run_id": run.id,
      "paperwork.workflow_step_run_id": run.workflowStepRunId ?? undefined,
      "paperwork.status": run.status,
      "paperwork.error_code": run.errorCode ?? undefined,
      "paperwork.exit_code": run.exitCode ?? undefined,
      "paperwork.invocation_source": run.invocationSource,
      "paperwork.biller": strOrUndef(usage.biller),
      "paperwork.billing_type": strOrUndef(usage.billingType),
    },
  });
}

export function emitQaVerdictScore(input: {
  idempotencyKey: string; workflowRunId: string; workflowStepRunId: string;
  heartbeatRunId?: string | null; verdict: string; comment?: string | null;
}): void {
  if (!readLangfuseConfig().enabled) return;
  enqueueObservabilityScore({
    id: `qa-verdict:${hash16(input.idempotencyKey)}`,
    traceId: deriveTraceId(input.workflowRunId),
    observationId: input.heartbeatRunId ? deriveHeartbeatSpanId(input.heartbeatRunId) : deriveStepSpanId(input.workflowStepRunId),
    name: "qa_verdict",
    value: input.verdict,
    dataType: "CATEGORICAL",
    ...(input.comment ? { comment: input.comment } : {}),
  });
}
