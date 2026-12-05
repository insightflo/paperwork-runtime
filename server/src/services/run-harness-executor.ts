import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Db } from "@paperwork/db";
import type { AdapterAgent, AdapterExecutionContext, AdapterExecutionResult, ServerAdapterModule } from "@paperwork/adapter-utils";
import { findServerAdapter } from "../adapters/index.js";
import { badRequest, conflict } from "../errors.js";
import { deriveHeartbeatSpanId, enqueueObservabilityScore, isLangfuseEnabled, resolveTraceId } from "../lib/observability/index.js";
import { truncateUtf8Safe } from "../lib/observability/redact.js";
import { logger } from "../middleware/logger.js";
import { costService } from "./costs.js";
import { ensureManagedRunScratchDir } from "./disk-retention/run-scratch.js";
import { globalProviderPacingTracker } from "./heartbeat-provider-pacing-tracker.js";
import {
  evaluateHarnessSpawnHeadroom, ISOLATED_ERROR_CODES, type PacingTrackerView,
  resolveMaxGroupsPerRun, validateDisjointWriteTargets,
} from "./run-harness-policy.js";
import { recordRunHarnessFanout } from "./run-harness-store.js";

const MAX_INLINE_SUMMARY_BYTES = 2048;
const CHILD_KILL_ESCALATION_MS = 2000;

export const harnessSliceSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/), title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(8000), writeTargets: z.array(z.string().trim().min(1).max(260)).max(16).default([]),
  maxTurns: z.number().int().min(1).max(24).optional(), timeoutSec: z.number().int().min(15).max(300).optional(),
}).strict();

export const harnessFanoutRequestSchema = z.object({
  groupId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(), routeDecisionId: z.string().uuid().optional(),
  slices: z.array(harnessSliceSchema).min(2).max(4),
}).strict();

export type HarnessSliceInput = z.infer<typeof harnessSliceSchema>;
export type HarnessFanoutRequest = z.infer<typeof harnessFanoutRequestSchema>;

export interface HarnessSliceResult {
  id: string; status: "succeeded" | "failed" | "isolated" | "aborted"; summary: string;
  outputPath: string; errorCode: string | null; durationMs: number;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number } | null;
}

export interface HarnessFanoutResponse {
  groupId: string; route: "split" | "forced_split" | "degrade_to_sharp"; degradedReason?: string; slices: HarnessSliceResult[];
}

interface ActiveFanoutEntry { groupId: string; agentId: string; controller: AbortController; childPids: Set<number>; }

const activeHarnessSliceRunIds = new Set<string>();
const activeSliceAgentByRunId = new Map<string, string>();
const activeFanoutsByParentRunId = new Map<string, ActiveFanoutEntry>();
const groupsUsedByParentRunId = new Map<string, number>();

export function isActiveHarnessSliceRun(runId: string): boolean { return activeHarnessSliceRunIds.has(runId); }
export function getParentFanoutGroupCount(parentRunId: string): number { return groupsUsedByParentRunId.get(parentRunId) ?? 0; }
export function getActiveHarnessSliceCountForAgent(agentId: string): number {
  let count = 0;
  for (const activeAgentId of activeSliceAgentByRunId.values()) if (activeAgentId === agentId) count += 1;
  return count;
}

function signalTrackedPid(pid: number, sig: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform !== "win32") { try { process.kill(-pid, sig); } catch { /* ignore */ } }
  try { process.kill(pid, sig); } catch { /* ignore */ }
}

function terminateTrackedChildPids(pids: ReadonlySet<number>): void {
  if (pids.size === 0) return;
  const snapshot = [...pids];
  for (const pid of snapshot) signalTrackedPid(pid, "SIGTERM");
  const timer = setTimeout(() => { for (const pid of snapshot) signalTrackedPid(pid, "SIGKILL"); }, CHILD_KILL_ESCALATION_MS);
  timer.unref();
}

export function abortRunHarnessFanouts(parentRunId: string, reason: string): boolean {
  const entry = activeFanoutsByParentRunId.get(parentRunId);
  if (entry) {
    if (!entry.controller.signal.aborted) entry.controller.abort(reason);
    terminateTrackedChildPids(entry.childPids);
  }
  if (reason === "parent_run_settled" || reason === "parent_run_cancelled") groupsUsedByParentRunId.delete(parentRunId);
  return Boolean(entry);
}

export function abortAllHarnessFanouts(reason: string): number {
  let aborted = 0;
  for (const entry of activeFanoutsByParentRunId.values()) {
    if (!entry.controller.signal.aborted) entry.controller.abort(reason);
    terminateTrackedChildPids(entry.childPids);
    aborted += 1;
  }
  groupsUsedByParentRunId.clear();
  return aborted;
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const clampInt = (value: number, min: number, max: number) => Math.max(min, Math.min(max, Math.floor(value)));

function buildSlicePrompt(slice: HarnessSliceInput, sliceScratchDir: string): string {
  const targets = slice.writeTargets.length > 0 ? slice.writeTargets.join(", ") : "READ_ONLY (no workspace edits)";
  return [
    `[Paperwork Depth-1 Slice] id=${slice.id} title=${slice.title}`,
    `Allowed writeTargets: ${targets}`,
    `Slice scratch dir: ${sliceScratchDir}`,
    "Do not edit files outside Allowed writeTargets. Complete this scoped task and summarize concrete results.",
    "",
    slice.prompt,
  ].join("\n");
}

function extractResultText(result: AdapterExecutionResult): string {
  if (typeof result.summary === "string" && result.summary.trim()) return result.summary.trim();
  const stdout = isPlainRecord(result.resultJson) && typeof result.resultJson.stdout === "string" ? result.resultJson.stdout.trim() : "";
  if (stdout) return stdout;
  if (typeof result.errorMessage === "string" && result.errorMessage.trim()) return result.errorMessage.trim();
  return result.exitCode === 0 ? "Slice completed." : `Slice exited with code ${result.exitCode ?? "unknown"}`;
}

function emitSliceTelemetry(
  costs: ReturnType<typeof costService>,
  p: {
    run: { id: string; companyId: string; issueId?: string | null }; ctx: Record<string, unknown>; agentId: string;
    groupId: string; sliceId: string; status: HarnessSliceResult["status"]; adapterType: string;
    pacingKey: { provider?: string | null; model?: string | null }; result: AdapterExecutionResult; usage: HarnessSliceResult["usage"];
  },
): void {
  const hasUsage = (p.usage && (p.usage.inputTokens > 0 || p.usage.outputTokens > 0 || p.usage.cachedInputTokens > 0))
    || (typeof p.result.costUsd === "number" && p.result.costUsd > 0);
  if (hasUsage) {
    const provider = p.result.provider?.trim() || p.pacingKey.provider || p.adapterType;
    void costs.createEventIfAbsent(p.run.companyId, {
      agentId: p.agentId, issueId: p.run.issueId ?? null, heartbeatRunId: p.run.id, billingCode: "run_harness_slice",
      projectId: typeof p.ctx.projectId === "string" && p.ctx.projectId.trim() ? p.ctx.projectId.trim() : null,
      automaticDedupeKey: `run-harness-slice:${p.groupId}:${p.sliceId}`,
      provider, biller: p.result.biller?.trim() || provider, billingType: p.result.billingType ?? "unknown",
      model: p.result.model?.trim() || p.pacingKey.model || "unknown",
      inputTokens: p.usage?.inputTokens ?? 0, cachedInputTokens: p.usage?.cachedInputTokens ?? 0, outputTokens: p.usage?.outputTokens ?? 0,
      costCents: typeof p.result.costUsd === "number" && Number.isFinite(p.result.costUsd) && p.result.costUsd > 0 ? Math.round(p.result.costUsd * 100) : 0,
      occurredAt: new Date(),
    }).catch((err) => logger.warn({ err, runId: p.run.id, sliceId: p.sliceId }, "Failed to record run harness slice cost"));
  }
  try {
    if (!isLangfuseEnabled()) return;
    enqueueObservabilityScore({
      id: `run-harness-slice:${p.groupId}:${p.sliceId}`,
      traceId: resolveTraceId({
        workflowRunId: typeof p.ctx.workflowRunId === "string" ? p.ctx.workflowRunId : undefined,
        missionId: typeof p.ctx.missionId === "string" ? p.ctx.missionId : undefined,
        heartbeatRunId: p.run.id, fallbackId: p.run.id,
      }),
      observationId: deriveHeartbeatSpanId(p.run.id),
      name: `run_harness_slice:${p.sliceId}`, value: p.status, dataType: "CATEGORICAL",
    });
  } catch { /* non-blocking observability */ }
}

export interface ExecuteRunHarnessFanoutDeps {
  findAdapter?: (adapterType: string) => ServerAdapterModule | null;
  pacingTracker?: PacingTrackerView & Pick<typeof globalProviderPacingTracker, "acquire" | "release" | "recordSuccess" | "recordAdapterFailure">;
  ensureScratchDir?: typeof ensureManagedRunScratchDir;
  costs?: ReturnType<typeof costService>;
  maxGroupsPerRun?: number;
  signal?: AbortSignal;
}

export async function executeRunHarnessFanout(
  db: Db,
  input: {
    run: { id: string; companyId: string; agentId: string; issueId?: string | null; contextSnapshot?: unknown };
    agent: AdapterAgent & { runtimeConfig?: unknown };
    request: HarnessFanoutRequest;
    routeHint?: "split" | "forced_split";
  },
  deps: ExecuteRunHarnessFanoutDeps = {},
): Promise<HarnessFanoutResponse> {
  const { run, agent, request } = input;
  if (activeFanoutsByParentRunId.has(run.id)) throw conflict("A fanout group is already running for this heartbeat run", { code: "fanout_already_active" });
  const ctx = isPlainRecord(run.contextSnapshot) ? run.contextSnapshot : {};
  const parentWorkspace = isPlainRecord(ctx.paperclipWorkspace) ? ctx.paperclipWorkspace : {};
  const rawConfig = isPlainRecord(agent.adapterConfig) ? agent.adapterConfig : {};
  const parentCwd = (typeof parentWorkspace.cwd === "string" && parentWorkspace.cwd.trim())
    || (typeof rawConfig.cwd === "string" && rawConfig.cwd.trim()) || process.cwd();

  const validation = validateDisjointWriteTargets(parentCwd, request.slices);
  if (!validation.ok) throw badRequest(validation.message, { code: validation.code, conflicts: validation.conflicts });

  const groupId = request.groupId ?? `grp-${randomUUID().slice(0, 8)}`;
  const safeGroupId = groupId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const groupsUsed = groupsUsedByParentRunId.get(run.id) ?? 0;
  const pacingTracker = deps.pacingTracker ?? globalProviderPacingTracker;
  const headroom = evaluateHarnessSpawnHeadroom({
    run, agent: agent as Parameters<typeof evaluateHarnessSpawnHeadroom>[0]["agent"], requestedCount: request.slices.length,
    activeHarnessSliceCountForAgent: getActiveHarnessSliceCountForAgent(agent.id),
    parentFanoutGroupCount: groupsUsed, maxGroupsPerRun: deps.maxGroupsPerRun ?? resolveMaxGroupsPerRun(), pacingTracker,
  });
  if (headroom.degradedReason) return { groupId, route: "degrade_to_sharp", degradedReason: headroom.degradedReason, slices: [] };

  const effectiveAdapterType = headroom.pacingTarget.key.adapterType ?? agent.adapterType ?? "";
  const adapter = (deps.findAdapter ?? findServerAdapter)(effectiveAdapterType);
  if (!adapter) throw badRequest(`Unsupported adapter type for harness fanout: ${effectiveAdapterType || "unknown"}`, { code: "unsupported_adapter" });

  const parentRunScratchDir = typeof parentWorkspace.runScratchDir === "string" && parentWorkspace.runScratchDir.trim()
    ? parentWorkspace.runScratchDir.trim()
    : await (deps.ensureScratchDir ?? ensureManagedRunScratchDir)({ companyId: run.companyId, runId: run.id });

  const controller = new AbortController();
  const entry: ActiveFanoutEntry = { groupId, agentId: agent.id, controller, childPids: new Set() };
  activeFanoutsByParentRunId.set(run.id, entry);
  groupsUsedByParentRunId.set(run.id, groupsUsed + 1);

  const onParentSignalAbort = () => abortRunHarnessFanouts(run.id, String(deps.signal?.reason ?? "client_disconnected"));
  if (deps.signal) {
    if (deps.signal.aborted) onParentSignalAbort();
    else deps.signal.addEventListener("abort", onParentSignalAbort, { once: true });
  }

  const costs = deps.costs ?? costService(db);
  const concurrency = Math.max(1, Math.min(request.slices.length, headroom.allowedToSpawn));
  const results: HarnessSliceResult[] = new Array(request.slices.length);
  let nextIdx = 0;

  const runOneSlice = async (slice: HarnessSliceInput): Promise<HarnessSliceResult> => {
    const sliceScratchDir = path.join(parentRunScratchDir, "slices", safeGroupId, slice.id);
    const outputPath = path.join(sliceScratchDir, "result.md");
    await fs.mkdir(sliceScratchDir, { recursive: true });
    if (controller.signal.aborted) {
      await fs.writeFile(outputPath, "Aborted before slice execution.\n", "utf8").catch(() => {});
      return { id: slice.id, status: "aborted", summary: "Aborted before slice execution.", outputPath, errorCode: "aborted", durationMs: 0, usage: null };
    }
    const sliceRunId = randomUUID();
    const startedMs = Date.now();
    activeHarnessSliceRunIds.add(sliceRunId);
    activeSliceAgentByRunId.set(sliceRunId, agent.id);
    const childEnv = isPlainRecord(rawConfig.env) ? { ...rawConfig.env } : {};
    delete childEnv.PAPERCLIP_API_KEY;
    delete childEnv.PAPERWORK_API_KEY;
    const fallbackModel = typeof ctx.fallbackModel === "string" && ctx.fallbackModel.trim() ? ctx.fallbackModel.trim() : null;
    const sliceConfig: Record<string, unknown> = {
      ...rawConfig,
      ...(headroom.pacingTarget.key.provider && !rawConfig.provider ? { provider: headroom.pacingTarget.key.provider } : {}),
      ...(fallbackModel ? { model: fallbackModel } : headroom.pacingTarget.key.model && !rawConfig.model ? { model: headroom.pacingTarget.key.model } : {}),
      env: childEnv, ephemeralSession: true, graceSec: 10, cwd: parentCwd, bootstrapPromptTemplate: "",
      maxTurns: clampInt(slice.maxTurns ?? 16, 1, 24), timeoutSec: clampInt(slice.timeoutSec ?? 180, 15, 300),
      promptTemplate: buildSlicePrompt(slice, sliceScratchDir),
    };
    const sliceContext: Record<string, unknown> = {
      paperworkRunHarnessDepth: 1, paperworkRunHarnessEnabled: false, ephemeralSession: true, freshSessionOnly: true,
      paperclipWorkspace: { ...parentWorkspace, cwd: parentCwd, runScratchDir: sliceScratchDir },
    };
    let result: AdapterExecutionResult;
    let spawnedPid: number | null = null;
    pacingTracker.acquire(sliceRunId, headroom.pacingTarget.key, agent.id);
    try {
      const execCtx: AdapterExecutionContext & { signal?: AbortSignal } = {
        runId: sliceRunId, agent: { ...agent, adapterType: effectiveAdapterType, adapterConfig: sliceConfig },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: sliceConfig, context: sliceContext, authToken: undefined, signal: controller.signal,
        onLog: async () => {}, onSpawn: async (meta) => { if (spawnedPid !== null) entry.childPids.delete(spawnedPid); spawnedPid = meta.pid; entry.childPids.add(meta.pid); },
      };
      result = await adapter.execute(execCtx);
    } catch (err) {
      result = { exitCode: 1, signal: null, timedOut: false, errorMessage: err instanceof Error ? err.message : String(err), errorCode: controller.signal.aborted ? "aborted" : "adapter_failed" };
    } finally {
      if (spawnedPid !== null) entry.childPids.delete(spawnedPid);
      pacingTracker.release(sliceRunId);
      activeHarnessSliceRunIds.delete(sliceRunId);
      activeSliceAgentByRunId.delete(sliceRunId);
    }
    const durationMs = Math.max(0, Date.now() - startedMs);
    const fullText = extractResultText(result);
    await fs.writeFile(outputPath, `${fullText}\n`, "utf8").catch((err) => logger.warn({ err, outputPath }, "Failed to write slice result.md"));
    const aborted = controller.signal.aborted && (result.errorCode === "aborted" || result.signal === "SIGTERM" || result.signal === "SIGKILL");
    const succeeded = !aborted && (result.exitCode ?? 0) === 0 && !result.timedOut && !result.errorMessage;
    const errorCode = aborted ? "aborted" : succeeded ? null : (result.timedOut ? "timeout" : (result.errorCode ?? "adapter_failed"));
    const status: HarnessSliceResult["status"] = aborted ? "aborted" : succeeded ? "succeeded" : (errorCode && ISOLATED_ERROR_CODES.has(errorCode) ? "isolated" : "failed");
    if (succeeded) pacingTracker.recordSuccess(headroom.pacingTarget.key);
    else if (!aborted) pacingTracker.recordAdapterFailure(headroom.pacingTarget.key, result);
    const usage = result.usage ? { inputTokens: result.usage.inputTokens ?? 0, outputTokens: result.usage.outputTokens ?? 0, cachedInputTokens: result.usage.cachedInputTokens ?? 0 } : null;
    emitSliceTelemetry(costs, { run, ctx, agentId: agent.id, groupId, sliceId: slice.id, status, adapterType: effectiveAdapterType, pacingKey: headroom.pacingTarget.key, result, usage });
    return { id: slice.id, status, summary: truncateUtf8Safe(fullText, MAX_INLINE_SUMMARY_BYTES), outputPath, errorCode, durationMs, usage };
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (nextIdx < request.slices.length) { const idx = nextIdx++; results[idx] = await runOneSlice(request.slices[idx]!); }
    }));
  } finally {
    if (deps.signal) deps.signal.removeEventListener("abort", onParentSignalAbort);
    activeFanoutsByParentRunId.delete(run.id);
  }

  const response: HarnessFanoutResponse = { groupId, route: input.routeHint ?? "split", slices: results };
  void recordRunHarnessFanout(db, { companyId: run.companyId, agentId: agent.id, runId: run.id, summary: response })
    .catch((err) => logger.warn({ err, runId: run.id, groupId }, "Failed to record run harness fanout activity"));
  return response;
}
