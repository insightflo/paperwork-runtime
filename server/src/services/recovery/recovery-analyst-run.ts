import { and, eq } from "drizzle-orm";
import { recoveryAnalyses, type Db } from "@paperwork/db";
import type { RecoveryOption } from "@paperwork/shared/validators/recovery-option";
import { logger } from "../../middleware/logger.js";
import { instanceSettingsService } from "../instance-settings.js";
import {
  callOpenAiCompatibleStructured,
  type LlmStructuredTransport,
} from "../workflow/llm-structured-provider.js";
import { getRecoveryCapability } from "./recovery-capability-table.js";
import { RECOVERY_RISK_TABLE, revalidateRecoveryOptionRisk } from "./recovery-risk-table.js";
import {
  collectRecoveryAnalystInput,
  type RecoveryAnalysisTarget,
  type RecoveryAnalystInput,
} from "./recovery-analyst-collect.js";
import { emitGenerationSpan } from "../../lib/observability/emitters.js";
import { deriveRecoveryAnalystSpanId, deriveWorkflowSpanId, readLangfuseConfig, resolveTraceId } from "../../lib/observability/index.js";

const BUDGET_MS = 300_000;
const HUMAN_NEEDED_ACTIONS = new Set(["cancel_mission", "modify_execution_input", "expand_cms_destination"]);
const TRANSIENT = /(timed?_?out|timeout|429|rate.?limit|5\d\d|network|econn|temporar|transient|unavailable)/i;
const DETERMINISTIC = /(cms|selector|provenance|intent|permission|forbidden|unauthor|schema|validation|400|401|403|404|409|422|duplicate|unique)/i;

export type RecoveryAnalystValidationDrop = { optionId?: string; reason: string };
export type RecoveryAnalystValidationResult = {
  options: RecoveryOption[];
  dropped: RecoveryAnalystValidationDrop[];
};

function dropReason(candidate: unknown): string | undefined {
  const parsed = revalidateRecoveryOptionRisk(candidate);
  if (parsed.status === "invalid") return parsed.code;
  const option = parsed.option;
  if (parsed.risk.status !== "registered") return "unregistered_action";
  const capability = getRecoveryCapability(option.action.type);
  if (capability.status === "unregistered") return "unregistered_action";
  if (capability.registration.executor !== option.executor || parsed.risk.executor !== option.executor) return "executor_mismatch";
  if (capability.registration.riskClass !== option.risk || !capability.registration.oneShot) return "capability_mismatch";
  if (option.needsHuman && !HUMAN_NEEDED_ACTIONS.has(option.action.type)) return "needs_human_forbidden";
  return undefined;
}

function restartAllowed(option: RecoveryOption, input: RecoveryAnalystInput): boolean {
  if (option.action.type !== "restart-workflow-from-start") return true;
  const evidence = `${input.failure.errorCode} ${input.failure.status} ${input.failure.summary ?? ""}`;
  return TRANSIENT.test(evidence) && !DETERMINISTIC.test(evidence);
}

export function validateShadowRecoveryOptions(
  candidates: unknown[],
  input: RecoveryAnalystInput,
): RecoveryAnalystValidationResult {
  const options: RecoveryOption[] = [];
  const dropped: RecoveryAnalystValidationDrop[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates.slice(0, 12)) {
    const candidateId = typeof candidate === "object" && candidate !== null && "optionId" in candidate
      ? String((candidate as { optionId?: unknown }).optionId ?? "") : undefined;
    const reason = dropReason(candidate);
    if (reason) {
      dropped.push({ ...(candidateId ? { optionId: candidateId } : {}), reason });
      continue;
    }
    const option = revalidateRecoveryOptionRisk(candidate);
    if (option.status !== "valid") continue;
    const valid = option.option;
    const semanticReason = seen.has(valid.optionId) ? "duplicate_option_id"
      : valid.cause.fingerprint !== input.failure.fingerprint ? "fingerprint_mismatch"
      : !restartAllowed(valid, input) ? "restart_not_allowed"
      : undefined;
    if (semanticReason) {
      dropped.push({ optionId: valid.optionId, reason: semanticReason });
      continue;
    }
    seen.add(valid.optionId);
    options.push(valid);
  }
  return { options, dropped };
}

export function buildRecoveryAnalystPrompt(input: RecoveryAnalystInput) {
  const systemPrompt = [
    "You are a read-only recovery analyst for human operators.",
    "Write cause.summary, expectedOutcome, and whyThisResolvesCause in concise plain Korean (1-2 sentences) citing concrete technical/business failure evidence (HTTP status, missing URL/resource, tool error, QA reason).",
    "Never use internal system jargon: 오너 언블록 앵커, 원천 RES-, 오너에게 지시합니다, owner-action.",
    "Produce only JSON matching the schema. Never execute actions.",
    "For every option: cite cause evidence, explain why prior attempts failed, verify the executable path, self-validate it, and explain whyThisResolvesCause.",
    "Discard any option that cannot explain how it resolves the cause.",
    "needsHuman may be true only for cancellation, cost, input correction, priority, or scope-expansion decisions.",
    "restart-workflow-from-start is allowed only for nondeterministic/transient upstream failure; never for deterministic selector, provenance, intent-lock, validation, or permission causes.",
    "Each option must contain exactly: optionId opt-<hash8>; cause{summary,fingerprint,evidenceRefs}; previousAttempts[{action,at ISO datetime,failedBecause,evidenceRefs}]; action{type,args}; preconditions; expectedOutcome; risk low|high; executor system|owner|operator; needsHuman; whyThisResolvesCause; cost{runs,tokens,externalCalls}. No extra keys.",
    `Registered action types and mandatory server risk/executor: ${Object.entries(RECOVERY_RISK_TABLE).map(([type, row]) => `${type}:${row.riskClass}/${row.executor}`).join(", ")}`,
    `The required cause fingerprint is exactly: ${input.failure.fingerprint}`,
  ].join(" ");
  const userContent = JSON.stringify({
    task: "Analyze the failed mission step and return at most 5 recovery options.",
    failureFingerprint: input.failure.fingerprint,
    maskedEvidence: input,
  });
  const jsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["options"],
    properties: {
      options: {
        type: "array",
        maxItems: 5,
        items: { type: "object" },
      },
    },
  } satisfies Record<string, unknown>;
  return { systemPrompt, userContent, jsonSchema, schemaName: "recovery_options" };
}

type ModelConfig = { baseUrl?: string; model?: string; apiKey?: string };
type RecoveryAnalystDeps = LlmStructuredTransport & {
  shadow?: boolean;
  modelConfig?: ModelConfig;
  resolveModelConfig?: () => Promise<ModelConfig>;
  collectInput?: typeof collectRecoveryAnalystInput;
  callModel?: typeof callOpenAiCompatibleStructured;
  now?: () => number;
};

export type RecoveryAnalysisRunResult = {
  status: "completed" | "failed" | "skipped";
  deduplicated: boolean;
  analysisId?: string;
  fingerprint?: string;
  optionCount?: number;
  options?: RecoveryOption[];
  error?: string;
};

function errorText(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 1_000);
}

function hasSqlState(error: unknown, code: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if ((current as { code?: unknown }).code === code) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function isMissingParentRace(error: unknown): boolean {
  return hasSqlState(error, "23503");
}

async function resolveConfiguredModel(db: Db, deps: RecoveryAnalystDeps): Promise<ModelConfig> {
  if (deps.modelConfig) return deps.modelConfig;
  if (deps.resolveModelConfig) return deps.resolveModelConfig();
  return instanceSettingsService(db).getRecoveryAnalystRuntimeConfig();
}

const DEDUP_STATUS: Record<string, "completed" | "failed"> = { completed: "completed", failed: "failed" };

function buildDedupResult(
  row: { id: string; status: string; options: unknown } | undefined, fingerprint: string,
): RecoveryAnalysisRunResult {
  const status = (row ? DEDUP_STATUS[row.status] : undefined) ?? "skipped";
  if (row?.status !== "completed" || !Array.isArray(row.options)) {
    return { status, deduplicated: true, analysisId: row?.id, fingerprint };
  }
  const options = row.options
    .map((item) => revalidateRecoveryOptionRisk(item))
    .filter((checked): checked is Extract<typeof checked, { status: "valid" }> => checked.status === "valid")
    .map((checked) => checked.option);
  return { status, deduplicated: true, analysisId: row.id, fingerprint, options, optionCount: options.length };
}

export async function runRecoveryAnalysis(
  db: Db, target: RecoveryAnalysisTarget, deps: RecoveryAnalystDeps = {},
): Promise<RecoveryAnalysisRunResult> {
  const collect = deps.collectInput ?? collectRecoveryAnalystInput;
  const callModel = deps.callModel ?? callOpenAiCompatibleStructured;
  const now = deps.now ?? (() => performance.now());
  try {
    const started = now();
    const input = await collect(db, target);
    if (!input) return { status: "skipped", deduplicated: false, error: "failure_context_not_found" };
    const fingerprint = input.failure.fingerprint;
    const existing = await db.select({ id: recoveryAnalyses.id, status: recoveryAnalyses.status, options: recoveryAnalyses.options })
      .from(recoveryAnalyses)
      .where(and(eq(recoveryAnalyses.missionId, target.missionId), eq(recoveryAnalyses.fingerprint, fingerprint))).limit(1);
    if (existing.length > 0) return buildDedupResult(existing[0], fingerprint);
    const modelConfig = await resolveConfiguredModel(db, deps);
    const modelName = modelConfig.model ?? "unconfigured";
    const [claim] = await db.insert(recoveryAnalyses).values({
      companyId: target.companyId, missionId: target.missionId, workflowRunId: input.target.workflowRunId,
      fingerprint, options: [], model: modelName, durationMs: 0, status: "running", shadow: deps.shadow !== false,
    }).onConflictDoNothing().returning({ id: recoveryAnalyses.id });
    if (!claim) {
      const [row] = await db.select({ id: recoveryAnalyses.id, status: recoveryAnalyses.status, options: recoveryAnalyses.options }).from(recoveryAnalyses)
        .where(and(eq(recoveryAnalyses.missionId, target.missionId), eq(recoveryAnalyses.fingerprint, fingerprint))).limit(1);
      return buildDedupResult(row, fingerprint);
    }

    const finish = async (fields: Partial<typeof recoveryAnalyses.$inferInsert>) => {
      await db.update(recoveryAnalyses).set({ ...fields, updatedAt: new Date() }).where(eq(recoveryAnalyses.id, claim.id));
    };
    const callStartMs = Date.now();
    let promptUserContent: string | undefined;
    const emitRecoverySpan = (meta: {
      responseModel?: string; usage?: unknown; options?: RecoveryOption[];
      droppedCount?: number; errorMessage?: string;
    }) => {
      const cfg = readLangfuseConfig();
      if (!cfg.enabled) return;
      const usage = meta.usage && typeof meta.usage === "object" ? meta.usage as Record<string, unknown> : {};
      emitGenerationSpan({
        traceId: resolveTraceId({ workflowRunId: input.target.workflowRunId, missionId: target.missionId, fallbackId: claim.id }),
        spanId: deriveRecoveryAnalystSpanId(claim.id),
        parentSpanId: input.target.workflowRunId ? deriveWorkflowSpanId(input.target.workflowRunId) : undefined,
        name: "llm.recovery_analyst",
        sessionId: target.missionId ?? input.target.workflowRunId,
        userId: target.companyId,
        startTimeMs: callStartMs,
        endTimeMs: Date.now(),
        system: "openai-compat",
        requestModel: modelConfig.model,
        responseModel: meta.responseModel ?? modelConfig.model,
        inputTokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined,
        outputTokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined,
        input: cfg.captureContent && promptUserContent
          ? { missionId: target.missionId, workflowRunId: input.target.workflowRunId, fingerprint, shadow: deps.shadow !== false, userContent: promptUserContent }
          : { missionId: target.missionId, workflowRunId: input.target.workflowRunId, fingerprint, shadow: deps.shadow !== false },
        output: cfg.captureContent && meta.options
          ? { status: meta.errorMessage ? "failed" : "completed", options: meta.options, droppedCount: meta.droppedCount ?? 0 }
          : { status: meta.errorMessage ? "failed" : "completed", optionCount: meta.options?.length ?? 0, droppedCount: meta.droppedCount ?? 0 },
        errorMessage: meta.errorMessage ?? null,
        attributes: {
          "paperwork.llm_kind": "recovery_analyst", "paperwork.analysis_id": claim.id,
          "paperwork.mission_id": target.missionId, "paperwork.workflow_run_id": input.target.workflowRunId,
          "paperwork.fingerprint": fingerprint, "paperwork.shadow": deps.shadow !== false,
          "paperwork.option_count": meta.options?.length ?? 0, "paperwork.dropped_option_count": meta.droppedCount ?? 0,
        },
      });
    };
    try {
      if (!modelConfig.baseUrl || !modelConfig.apiKey || !modelConfig.model) throw new Error("structured_llm_not_configured");
      const elapsedMs = now() - started;
      if (elapsedMs >= BUDGET_MS) throw new Error("recovery_analysis_budget_exceeded");
      const prompt = buildRecoveryAnalystPrompt(input);
      promptUserContent = prompt.userContent;
      const completion = await callModel({
        baseUrl: modelConfig.baseUrl, apiKey: modelConfig.apiKey, model: modelConfig.model,
        timeoutMs: Math.max(1, Math.ceil(BUDGET_MS - elapsedMs)), maxRetries: 0,
        systemPrompt: prompt.systemPrompt, userContent: prompt.userContent, jsonSchema: prompt.jsonSchema,
        schemaName: prompt.schemaName, responseFormatMode: "json_object", stream: false,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.sleepImpl ? { sleepImpl: deps.sleepImpl } : {}),
      });
      const object = completion.parsedJson !== null && typeof completion.parsedJson === "object"
        ? completion.parsedJson as { options?: unknown } : {};
      const validation = validateShadowRecoveryOptions(Array.isArray(object.options) ? object.options : [], input);
      const durationMs = Math.max(0, Math.round(now() - started));
      if (validation.dropped.length > 0) {
        logger.info({ missionId: target.missionId, fingerprint, dropped: validation.dropped }, "shadow recovery analyst dropped invalid options");
      }
      await finish({ options: validation.options, model: completion.model || modelConfig.model, durationMs, status: "completed", error: null });
      emitRecoverySpan({ responseModel: completion.model || modelConfig.model, usage: completion.usage, options: validation.options, droppedCount: validation.dropped.length });
      return { status: "completed", deduplicated: false, analysisId: claim.id, fingerprint, optionCount: validation.options.length, options: validation.options };
    } catch (error) {
      const durationMs = Math.max(0, Math.round(now() - started));
      const msg = errorText(error);
      await finish({ durationMs, status: "failed", error: msg }).catch(() => undefined);
      emitRecoverySpan({ errorMessage: msg });
      logger.warn({ err: error, missionId: target.missionId, fingerprint }, "shadow recovery analysis failed");
      return { status: "failed", deduplicated: false, analysisId: claim.id, fingerprint, error: msg };
    }
  } catch (error) {
    if (isMissingParentRace(error)) {
      logger.warn({ err: error, missionId: target.missionId }, "shadow recovery analysis parent disappeared before claim");
      return { status: "skipped", deduplicated: false, error: "parent_deleted" };
    }
    logger.warn({ err: error, missionId: target.missionId }, "shadow recovery analysis aborted before claim");
    return { status: "failed", deduplicated: false, error: errorText(error) };
  }
}

export function triggerRecoveryAnalysisLive(db: Db, target: RecoveryAnalysisTarget): void {
  void runRecoveryAnalysis(db, target, { shadow: false }).catch((error) => {
    logger.warn({ err: error, missionId: target.missionId }, "live recovery analysis trigger failed");
  });
}

export function triggerRecoveryAnalysisShadow(db: Db, target: RecoveryAnalysisTarget): void {
  void runRecoveryAnalysis(db, target, { shadow: true }).catch((error) => {
    logger.warn({ err: error, missionId: target.missionId }, "shadow recovery analysis trigger failed");
  });
}
