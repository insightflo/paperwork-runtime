import { z } from "zod";
import { readPaperworkEnv } from "@paperclipai/shared/env-compat";
import {
  formatEvidenceSummaryLines,
  type CheckpointCoarseAction,
  type CheckpointEvidenceEnvelope,
} from "./checkpoint-evidence.js";
import type { DecisionGateProvider } from "./decision-gate-plugin.js";
import { decisionGateActionSchema } from "./decision-gate-promotion.js";
import { normalizeProposedOptions, PROPOSED_OPTIONS_JSON_SCHEMA } from "./decision-gate-a-options.js";
import { emitGenerationSpan } from "../../lib/observability/emitters.js";
import { deriveDecisionGateSpanId, deriveStepSpanId, readLangfuseConfig, resolveTraceId } from "../../lib/observability/index.js";

const DEFAULT_TIMEOUT_MS = 8_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_TOKENS_GATE_A = 640;
const MAX_TOKENS_GATE_C = 256;

const ACTIONS: readonly CheckpointCoarseAction[] = [
  "continue", "rerun_step", "reopen_issue", "adopt_artifacts", "close", "wait", "escalate",
];

export interface DecisionGateProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  providerId: string;
}

export class DecisionGateProviderError extends Error {
  constructor(
    readonly code: "unavailable" | "invalid_response" | "unsafe_request" | "unsafe_response",
    detail?: string,
  ) {
    super(detail ? `${code}:${detail}` : code);
    this.name = "DecisionGateProviderError";
  }
}

const providerVerdictSchema = z.object({
  action: decisionGateActionSchema,
  reason: z.string().trim().min(1).max(240),
  confidence: z.number().finite().min(0).max(1).nullable().optional(),
  backoffMinutes: z.number().finite().positive().nullable().optional(),
  proposedActionSummary: z.string().trim().max(240).nullable().optional()
    .transform((value) => (value && value.length > 0 ? value : undefined)),
  proposedOptions: z.array(z.unknown()).max(10).nullable().optional(),
}).strict();

const VERDICT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["action", "reason", "confidence", "backoffMinutes", "proposedActionSummary", "proposedOptions"],
  properties: {
    action: { type: "string", enum: [...ACTIONS] },
    reason: { type: "string" },
    confidence: { type: ["number", "null"] },
    backoffMinutes: { type: ["number", "null"] },
    proposedActionSummary: { type: ["string", "null"] },
    proposedOptions: PROPOSED_OPTIONS_JSON_SCHEMA,
  },
} as const;

const SYSTEM_PROMPT =
  "You are a workflow checkpoint decision gate. Choose strictly one eligible action from availableActions "
  + "based only on the structured evidence. If uncertain or no non-escalation action is clearly safe and eligible, "
  + "choose escalate. Return strict JSON matching the provided schema.";

const GATE_A_PROMPT_SUFFIX =
  " For gate A, if you choose escalate, include 2-4 universal proposedOptions (exactly one recommended: true) "
  + "with concise label and outcomeSummary, or null if not escalating.";

const nonEmpty = (value: string | undefined): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const readObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function clampTimeoutMs(raw: string | undefined): number {
  const value = nonEmpty(raw);
  if (!value) return DEFAULT_TIMEOUT_MS;
  const parsed = Number(value);
  return Number.isFinite(parsed)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.trunc(parsed)))
    : DEFAULT_TIMEOUT_MS;
}

function sanitizeProviderId(raw: string): string {
  const cleaned = raw
    .replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S*/g, "")
    .replace(/[\s\x00-\x1f\x7f]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : "openai-compat:unknown";
}

function containsKey(value: unknown, key: string): boolean {
  if (typeof value === "string") return value.includes(key);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([k, child]) => k.includes(key) || containsKey(child, key));
}

export function resolveDecisionGateProviderConfig(
  env: NodeJS.ProcessEnv = process.env,
): DecisionGateProviderConfig | null {
  const baseUrlRaw = nonEmpty(readPaperworkEnv("PAPERWORK_DECISION_GATE_PROVIDER_BASE_URL", undefined, env))
    ?? nonEmpty(readPaperworkEnv("PAPERWORK_LLM_STRUCTURED_BASE_URL", undefined, env));
  const apiKey = nonEmpty(readPaperworkEnv("PAPERWORK_DECISION_GATE_PROVIDER_API_KEY", undefined, env))
    ?? nonEmpty(readPaperworkEnv("PAPERWORK_LLM_STRUCTURED_API_KEY", undefined, env));
  const model = nonEmpty(readPaperworkEnv("PAPERWORK_DECISION_GATE_PROVIDER_MODEL", undefined, env))
    ?? nonEmpty(readPaperworkEnv("PAPERWORK_LLM_STRUCTURED_MODEL", undefined, env));
  if (!baseUrlRaw || !apiKey || !model) return null;
  if (/[\r\n]/.test(apiKey) || baseUrlRaw.includes(apiKey) || model.includes(apiKey)) return null;

  let parsedUrl: URL;
  try { parsedUrl = new URL(baseUrlRaw); } catch { return null; }
  if ((parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:")
    || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    return null;
  }

  const explicitProviderId = nonEmpty(readPaperworkEnv("PAPERWORK_DECISION_GATE_PROVIDER_ID", undefined, env));
  if (explicitProviderId && explicitProviderId.includes(apiKey)) return null;
  const providerId = sanitizeProviderId(explicitProviderId ?? `openai-compat:${model}`);
  if (providerId.includes(apiKey)) return null;

  return {
    baseUrl: parsedUrl.href.replace(/\/$/, ""),
    apiKey,
    model,
    timeoutMs: clampTimeoutMs(readPaperworkEnv("PAPERWORK_DECISION_GATE_TIMEOUT_MS", undefined, env)),
    providerId,
  };
}

export function createHttpDecisionGateProvider(
  config: DecisionGateProviderConfig,
  deps?: { fetchImpl?: typeof fetch },
): DecisionGateProvider {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  return {
    id: config.providerId,
    async decide(input) {
      const startTimeMs = Date.now();
      const st = input.evidence.state;
      const eligibleActions = input.evidence.availableActions.filter((a) => a.eligible).map((a) => a.action);
      const retryCount = input.evidence.attempts.retryCount;
      const execGen = st.executionGeneration ?? 0;
      const emitDecisionSpan = (meta: {
        verdict?: { action: string; confidence?: number; reason?: string };
        responseModel?: string; usage?: Record<string, unknown>; error?: string; unsafe?: boolean;
      }) => {
        const cfg = readLangfuseConfig();
        if (!cfg.enabled) return;
        const usage = meta.usage ?? {};
        emitGenerationSpan({
          traceId: resolveTraceId({ workflowRunId: st.workflowRunId, missionId: st.missionId, fallbackId: st.workflowStepRunId }),
          spanId: deriveDecisionGateSpanId(input.gate, st.workflowStepRunId, execGen, retryCount),
          parentSpanId: deriveStepSpanId(st.workflowStepRunId),
          name: `llm.decision_gate.${input.gate}`,
          sessionId: st.missionId ?? st.workflowRunId,
          userId: st.companyId,
          startTimeMs,
          endTimeMs: Date.now(),
          system: config.providerId,
          requestModel: config.model,
          responseModel: meta.responseModel ?? config.model,
          inputTokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined,
          outputTokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined,
          secretBlocked: meta.unsafe === true,
          input: cfg.captureContent && !meta.unsafe
            ? input.evidence
            : { gate: input.gate, stepId: st.stepId, stepStatus: st.stepStatus, errorCode: input.evidence.error.code, eligibleActions },
          output: meta.unsafe ? undefined : (meta.verdict ?? (meta.error ? { error: meta.error } : undefined)),
          errorMessage: meta.error ?? null,
          attributes: {
            "paperwork.llm_kind": "decision_gate", "paperwork.gate": input.gate,
            "paperwork.step_id": st.stepId, "paperwork.step_run_id": st.workflowStepRunId,
            "paperwork.workflow_run_id": st.workflowRunId, "paperwork.decision_action": meta.verdict?.action,
            "paperwork.decision_confidence": meta.verdict?.confidence,
            "paperwork.error_code": input.evidence.error.code ?? meta.error,
          },
        });
      };

      const summary = formatEvidenceSummaryLines(input.evidence).join("\n");
      const structured = JSON.stringify({
        gate: input.gate,
        maxAttempts: input.maxAttempts,
        ...input.evidence,
      });
      const messages = [
        { role: "system", content: input.gate === "A" ? `${SYSTEM_PROMPT}${GATE_A_PROMPT_SUFFIX}` : SYSTEM_PROMPT },
        { role: "user", content: `${summary}\n\n${structured}` },
      ];
      if (containsKey(messages, config.apiKey)) {
        emitDecisionSpan({ error: "unsafe_request", unsafe: true });
        throw new DecisionGateProviderError("unsafe_request");
      }

      const body = JSON.stringify({
        model: config.model,
        temperature: 0,
        stream: false,
        max_tokens: input.gate === "A" ? MAX_TOKENS_GATE_A : MAX_TOKENS_GATE_C,
        messages,
        response_format: {
          type: "json_schema",
          json_schema: { name: "decision_gate_verdict", strict: true, schema: VERDICT_JSON_SCHEMA },
        },
      });

      let response: Response;
      try {
        response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
          body,
          signal: input.signal,
          redirect: "error",
        });
      } catch (err) {
        const detail = err instanceof Error ? err.name : "fetch_failed";
        emitDecisionSpan({ error: `unavailable:${detail}` });
        throw new DecisionGateProviderError("unavailable", detail);
      }

      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        emitDecisionSpan({ error: `unavailable:http_${response.status}` });
        throw new DecisionGateProviderError("unavailable", `http_${response.status}`);
      }

      let envelope: Record<string, unknown>;
      try { envelope = readObject(await response.json()); } catch {
        emitDecisionSpan({ error: "invalid_response:json_decode" });
        throw new DecisionGateProviderError("invalid_response", "json_decode");
      }
      if (containsKey(envelope, config.apiKey)) {
        emitDecisionSpan({ error: "unsafe_response", unsafe: true });
        throw new DecisionGateProviderError("unsafe_response");
      }

      const choice = Array.isArray(envelope.choices) ? readObject(envelope.choices[0]) : {};
      const message = readObject(choice.message);
      const responseModel = typeof envelope.model === "string" ? envelope.model : undefined;
      const usage = readObject(envelope.usage);
      if (typeof message.content !== "string" || message.refusal || choice.finish_reason === "length") {
        emitDecisionSpan({ responseModel, usage, error: "invalid_response:missing_content" });
        throw new DecisionGateProviderError("invalid_response", "missing_content");
      }

      let rawVerdict: unknown;
      try { rawVerdict = JSON.parse(message.content.trim()); } catch {
        emitDecisionSpan({ responseModel, usage, error: "invalid_response:verdict_json" });
        throw new DecisionGateProviderError("invalid_response", "verdict_json");
      }
      if (containsKey(rawVerdict, config.apiKey)) {
        emitDecisionSpan({ responseModel, usage, error: "unsafe_response", unsafe: true });
        throw new DecisionGateProviderError("unsafe_response");
      }

      const parsed = providerVerdictSchema.safeParse(rawVerdict);
      if (!parsed.success) {
        emitDecisionSpan({ responseModel, usage, error: "invalid_response:schema_validation" });
        throw new DecisionGateProviderError("invalid_response", "schema_validation");
      }

      const proposedOptions = normalizeProposedOptions(parsed.data.proposedOptions);
      const verdict = {
        action: parsed.data.action,
        reason: parsed.data.reason,
        ...(parsed.data.confidence != null ? { confidence: parsed.data.confidence } : {}),
        ...(parsed.data.backoffMinutes != null ? { backoffMinutes: parsed.data.backoffMinutes } : {}),
        ...(parsed.data.proposedActionSummary != null ? { proposedActionSummary: parsed.data.proposedActionSummary } : {}),
        ...(proposedOptions ? { proposedOptions } : {}),
      };
      emitDecisionSpan({ verdict, responseModel, usage });
      return verdict;
    },
  };
}

export function resolveConfiguredDecisionGateProvider(deps?: {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): { provider: DecisionGateProvider; timeoutMs: number } | null {
  const config = resolveDecisionGateProviderConfig(deps?.env);
  if (!config) return null;
  return {
    provider: createHttpDecisionGateProvider(config, { fetchImpl: deps?.fetchImpl }),
    timeoutMs: config.timeoutMs,
  };
}
