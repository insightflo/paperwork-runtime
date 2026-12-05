import type { AdapterExecutionResult } from "@paperwork/adapter-utils";
import { emitGenerationSpan } from "../lib/observability/emitters.js";
import {
  deriveHeartbeatSpanId,
  enqueueObservabilityScore,
  isLangfuseEnabled,
  resolveTraceId,
} from "../lib/observability/index.js";
import { logger } from "../middleware/logger.js";
import { costService } from "./costs.js";

export interface SlicePromptInput {
  id: string;
  title: string;
  prompt: string;
  writeTargets: readonly string[];
}

export interface SliceTelemetryInput {
  run: { id: string; companyId: string; agentId?: string; issueId?: string | null };
  ctx: Record<string, unknown>;
  agentId: string;
  groupId: string;
  sliceId: string;
  sliceRunId: string;
  status: "succeeded" | "failed" | "isolated" | "aborted";
  errorCode: string | null;
  adapterType: string;
  pacingKey: { provider?: string | null; model?: string | null };
  startedAtMs: number;
  finishedAtMs: number;
  result: AdapterExecutionResult;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null;
}

const strOrUndef = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

export function buildSlicePrompt(slice: SlicePromptInput, sliceScratchDir: string): string {
  const targets = slice.writeTargets.length > 0 ? slice.writeTargets.join(", ") : "READ_ONLY (no workspace edits)";
  return [
    `[Paperwork Depth-1 Slice] id=${slice.id} title=${slice.title}`,
    `Allowed writeTargets: ${targets}`,
    `Slice scratch dir: ${sliceScratchDir}`,
    "Do not edit files outside Allowed writeTargets. Complete this scoped task and summarize concrete results.",
    "Prefer targeted rg/grep and line-range reads rather than reading huge files end-to-end repeatedly; stay within your turn budget; NEVER spawn raw agent CLIs like pi -p/codex/claude via bash.",
    "",
    slice.prompt,
  ].join("\n");
}

export function emitSliceTelemetry(costs: ReturnType<typeof costService>, p: SliceTelemetryInput): void {
  const provider = p.result.provider?.trim() || p.pacingKey.provider || p.adapterType;
  const model = p.result.model?.trim() || p.pacingKey.model || undefined;
  const hasUsage = (p.usage && (p.usage.inputTokens > 0 || p.usage.outputTokens > 0 || p.usage.cachedInputTokens > 0))
    || (typeof p.result.costUsd === "number" && p.result.costUsd > 0);
  if (hasUsage) {
    void costs.createEventIfAbsent(p.run.companyId, {
      agentId: p.agentId,
      issueId: p.run.issueId ?? null,
      heartbeatRunId: p.run.id,
      billingCode: "run_harness_slice",
      projectId: strOrUndef(p.ctx.projectId) ?? null,
      automaticDedupeKey: `run-harness-slice:${p.run.id}:${p.groupId}:${p.sliceId}`,
      provider,
      biller: p.result.biller?.trim() || provider,
      billingType: p.result.billingType ?? "unknown",
      model: model ?? "unknown",
      inputTokens: p.usage?.inputTokens ?? 0,
      cachedInputTokens: p.usage?.cachedInputTokens ?? 0,
      outputTokens: p.usage?.outputTokens ?? 0,
      costCents: typeof p.result.costUsd === "number" && Number.isFinite(p.result.costUsd) && p.result.costUsd > 0
        ? Math.round(p.result.costUsd * 100)
        : 0,
      occurredAt: new Date(p.finishedAtMs),
    }).catch((err) => logger.warn({ err, runId: p.run.id, sliceId: p.sliceId }, "Failed to record run harness slice cost"));
  }

  try {
    if (!isLangfuseEnabled()) return;
    const rootRunId = strOrUndef(p.ctx.rootRunId);
    const workflowRunId = strOrUndef(p.ctx.workflowRunId);
    const missionId = strOrUndef(p.ctx.missionId);
    const traceId = resolveTraceId({ rootRunId, workflowRunId, missionId, heartbeatRunId: p.run.id, fallbackId: p.run.id });
    const parentSpanId = deriveHeartbeatSpanId(p.run.id);

    emitGenerationSpan({
      traceId,
      spanId: deriveHeartbeatSpanId(p.sliceRunId),
      parentSpanId,
      name: "run_harness.slice",
      sessionId: missionId ?? workflowRunId ?? p.run.issueId ?? p.run.agentId ?? p.agentId,
      userId: p.run.companyId,
      startTimeMs: p.startedAtMs,
      endTimeMs: p.finishedAtMs,
      system: provider,
      requestModel: model,
      responseModel: model,
      inputTokens: p.usage?.inputTokens,
      outputTokens: p.usage?.outputTokens,
      cachedInputTokens: p.usage?.cachedInputTokens,
      costUsd: typeof p.result.costUsd === "number" && Number.isFinite(p.result.costUsd) ? p.result.costUsd : undefined,
      errorMessage: p.status === "succeeded" ? undefined : (p.result.errorMessage?.trim() || p.errorCode || p.status),
      attributes: {
        "paperwork.heartbeat_run_id": p.run.id,
        "paperwork.slice_group_id": p.groupId,
        "paperwork.slice_id": p.sliceId,
        "paperwork.slice_status": p.status,
        "paperwork.error_code": p.errorCode ?? undefined,
      },
    });

    enqueueObservabilityScore({
      id: `run-harness-slice:${p.run.id}:${p.groupId}:${p.sliceId}`,
      traceId,
      observationId: parentSpanId,
      name: `run_harness_slice:${p.sliceId}`,
      value: p.status,
      dataType: "CATEGORICAL",
    });
  } catch { /* non-blocking observability */ }
}
