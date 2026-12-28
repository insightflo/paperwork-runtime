import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPaperclipRuntimeBrief,
  inferOpenAiCompatibleBiller,
  joinPromptSections,
  renderTemplate,
  type AdapterExecutionResult,
  type ThinAdapterExecutionContext,
} from "@paperwork/adapter-utils";
import type { PiProcessTreeShutdown } from "@paperwork/adapter-utils/process-tree-terminator";
import { asString } from "@paperwork/adapter-utils/server-utils";
import type { parsePiJsonl } from "./parse.js";
import { buildPiPerCallTimeFuseErrorMeta, PI_PER_CALL_TIME_FUSE_ERROR_CODE } from "./per-call-time-fuse.js";
import type { PiTurnLoopGuardAbort } from "./turn-loop-guard.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROMPT_TEMPLATE =
  "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperwork work. Follow the Paperwork heartbeat procedure exactly. For assignments, use GET /api/agents/me/inbox-lite first. Fall back only to the company issues endpoint filtered by assigneeAgentId with statuses todo,in_progress,blocked. Do not improvise alternate issue query parameters such as status=open, assigneeId, or agentId. If no assignments are returned, exit the heartbeat.";
const LIFECYCLE_EVENTS = new Set(["turn_start", "turn_end", "tool_execution_start", "tool_execution_end"]);
const CODE_1302_RE = /"code"\s*:\s*"?1302"?/;
const RATE_LIMIT_429_1302_RE = /\b429\b[^\r\n]{0,300}?\b1302\b/i;
const RATE_LIMIT_429_RE = /\b429\b/i;
const RATE_LIMIT_TEXT_RE = /(rate limit reached for requests|rate_limit|too many requests)/i;
const OVERLOAD_RE = /(?:\b(?:503|529)\b|overloaded|service unavailable|temporarily unavailable)/i;
// [PROVIDER-OUTAGE-FAILOVER S1c] 계정 수준(자격/인증) 오류 패턴. 구조화된 parsed.errors 와
// 실패 run 의 stderr 에만 적용한다 — 모델 출력/stdout 산문에는 절대 적용하지 않는다.
const AUTH_REQUIRED_RE = /(?:invalid api key|api key (?:invalid|expired|missing|revoked)|unauthorized|authentication (?:failed|required)|\b401\b[^\r\n]{0,160}?(?:unauthorized|api key|authentication)|\b403\b[^\r\n]{0,160}?(?:forbidden|api key|authentication))/i;
const ENTITLEMENT_REQUIRED_RE = /(?:upgrade to pro to access this model|plan upgrade required|upgrade your (?:plan|subscription)|subscription (?:required|inactive)|plan (?:upgrade|required) to access)/i;

export function buildPiRuntimeResourceArgs(extensionPath?: string): string[] {
  const compiledExtensionPath = path.join(moduleDir, "tool-output-budget-extension.js");
  const sourceExtensionPath = path.join(moduleDir, "tool-output-budget-extension.ts");
  return ["--no-skills", "--extension", extensionPath ?? (existsSync(compiledExtensionPath) ? compiledExtensionPath : sourceExtensionPath)];
}

export function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

export function parseModelProvider(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  return trimmed.includes("/") ? trimmed.slice(0, trimmed.indexOf("/")).trim() || null : null;
}

export function parseModelId(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  return trimmed.includes("/") ? trimmed.slice(trimmed.indexOf("/") + 1).trim() || null : trimmed || null;
}

export function resolvePiBiller(env: Record<string, string>, provider: string | null): string {
  return inferOpenAiCompatibleBiller(env, null) ?? provider ?? "unknown";
}

export function hrElapsedMs(start: bigint): number {
  return Number((process.hrtime.bigint() - start) / 1_000_000n);
}

export function buildSessionPath(sessionsDir: string, agentId: string, timestamp: string): string {
  return path.join(sessionsDir, `${timestamp.replace(/[:.]/g, "-")}-${agentId}.jsonl`);
}

export function isPiLifecycleEventType(eventType: unknown): eventType is string {
  return typeof eventType === "string" && LIFECYCLE_EVENTS.has(eventType);
}

export function stdoutChunkHasLifecycleEvent(chunk: string): boolean {
  for (const line of chunk.split("\n")) {
    if (!line.includes('"type"')) continue;
    try {
      if (isPiLifecycleEventType((JSON.parse(line) as { type?: unknown }).type)) return true;
    } catch {}
  }
  return false;
}

function matchesRateLimit1302(text: string): boolean {
  return CODE_1302_RE.test(text) || RATE_LIMIT_429_1302_RE.test(text) || (RATE_LIMIT_429_RE.test(text) && RATE_LIMIT_TEXT_RE.test(text));
}

export function detectPiRateLimit1302(evidence: { errors: readonly string[]; stdout: string; stderr: string; exitCode?: number | null }): boolean {
  return classifyPiProviderErrorCode(evidence) === "provider_rate_limited";
}

export type PiProviderErrorCode =
  | "provider_rate_limited"
  | "provider_overloaded"
  | "provider_auth_required"
  | "provider_entitlement_required";

/** 계정 수준 오류는 parsed.errors(구조화 CLI 오류 이벤트)와 실패 run 의 stderr 에서만 판정한다. */
function classifyPiAccountErrorCode(text: string): "provider_auth_required" | "provider_entitlement_required" | undefined {
  // [OUTAGE-OCR-FOLLOWUPS] entitlement 문구를 먼저 본다: "403 Forbidden: upgrade to pro to access this model"
  // 처럼 인증 트리거(403/Unauthorized)와 entitlement 문구가 함께 나오면 entitlement 로 분류해야 한다.
  if (ENTITLEMENT_REQUIRED_RE.test(text)) return "provider_entitlement_required";
  if (AUTH_REQUIRED_RE.test(text)) return "provider_auth_required";
  return undefined;
}

function classifyPiAccountErrorFromEvidence(evidence: {
  errors: readonly string[];
  stderr: string;
  exitCode?: number | null;
}): "provider_auth_required" | "provider_entitlement_required" | undefined {
  for (const err of evidence.errors) {
    const code = classifyPiAccountErrorCode(err);
    if (code) return code;
  }
  if (evidence.exitCode == null || evidence.exitCode === 0) return undefined;
  for (const line of evidence.stderr.split(/\r?\n/)) {
    const code = classifyPiAccountErrorCode(line);
    if (code) return code;
  }
  return undefined;
}

export function classifyPiProviderErrorCode(evidence: {
  errors: readonly string[];
  stdout: string;
  stderr: string;
  exitCode?: number | null;
}): PiProviderErrorCode | undefined {
  // [PROVIDER-OUTAGE-FAILOVER S1c] 계정 수준 코드를 먼저 본다(stdout 스캔 경로를 재사용하지 않는다).
  const accountCode = classifyPiAccountErrorFromEvidence(evidence);
  if (accountCode) return accountCode;
  const match = (text: string): "provider_rate_limited" | "provider_overloaded" | undefined =>
    matchesRateLimit1302(text) ? "provider_rate_limited" : OVERLOAD_RE.test(text) ? "provider_overloaded" : undefined;
  for (const err of evidence.errors) {
    const code = match(err);
    if (code) return code;
  }
  if (evidence.exitCode == null || evidence.exitCode === 0) return undefined;
  for (const line of evidence.stderr.split(/\r?\n/)) {
    const code = match(line);
    if (code) return code;
  }
  for (const raw of evidence.stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line) as { type?: unknown; message?: unknown; success?: unknown; finalError?: unknown };
      const code = ev.type === "error"
        ? match(String(ev.message ?? ""))
        : ev.type === "auto_retry_end" && ev.success !== true
          ? match(String(ev.finalError ?? ""))
          : undefined;
      if (code) return code;
    } catch {}
  }
  return undefined;
}

export function buildStandalonePiPrompt(input: {
  ctx: ThinAdapterExecutionContext;
  resumeSessionId: string | null;
}): { userPrompt: string; systemPromptExtension: string; promptMetrics: Record<string, number> } {
  const { runId, agent, config, context } = input.ctx;
  const data = { agentId: agent.id, companyId: agent.companyId, runId, company: { id: agent.companyId }, agent, run: { id: runId, source: "on_demand" }, context };
  const heartbeat = renderTemplate(asString(config.promptTemplate, DEFAULT_PROMPT_TEMPLATE), data);
  const bootstrapTpl = asString(config.bootstrapPromptTemplate, "");
  const bootstrap = !input.resumeSessionId && bootstrapTpl.trim() ? renderTemplate(bootstrapTpl, data).trim() : "";
  const brief = buildPaperclipRuntimeBrief(context);
  const userPrompt = joinPromptSections([bootstrap, brief, heartbeat]);
  return {
    userPrompt,
    systemPromptExtension: heartbeat,
    promptMetrics: {
      systemPromptChars: heartbeat.length,
      promptChars: userPrompt.length,
      bootstrapPromptChars: bootstrap.length,
      sessionHandoffChars: brief.length,
      heartbeatPromptChars: heartbeat.length,
    },
  };
}

export function buildPiExecutionResult(input: {
  proc: { exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string };
  parsed: ReturnType<typeof parsePiJsonl>;
  turnLoopAbort: PiTurnLoopGuardAbort | null;
  processTreeShutdown: PiProcessTreeShutdown | null;
  sessionFile: string;
  cwd: string;
  timeoutSec: number;
  provider: string | null;
  biller: string;
  model: string;
  unknownSession: boolean;
}): AdapterExecutionResult {
  const { proc, parsed, turnLoopAbort, processTreeShutdown, sessionFile, cwd, timeoutSec, provider, biller, model, unknownSession } = input;
  const resolvedSessionId = unknownSession ? null : sessionFile;
  const sharedFields = {
    usage: {
      inputTokens: parsed.usage.inputTokens,
      outputTokens: parsed.usage.outputTokens,
      cachedInputTokens: parsed.usage.cachedInputTokens,
      ...(parsed.usage.peakTurnContextTokens !== undefined ? { peakTurnContextTokens: parsed.usage.peakTurnContextTokens } : {}),
      ...(parsed.usage.lastTurnContextTokens !== undefined ? { lastTurnContextTokens: parsed.usage.lastTurnContextTokens } : {}),
    },
    sessionId: resolvedSessionId,
    sessionParams: resolvedSessionId ? { sessionId: resolvedSessionId, cwd } : null,
    sessionDisplayId: resolvedSessionId,
    provider,
    biller,
    model,
    billingType: "unknown" as const,
    costUsd: parsed.usage.costUsd,
    costPricingStatus: parsed.costPricingStatus,
    resultJson: {
      stdout: proc.stdout,
      stderr: proc.stderr,
      ...(parsed.truncated
        ? { truncated: true, stopReason: parsed.lastStopReason ?? "length", toolCallCount: parsed.toolCalls.length }
        : {}),
    },
    summary: parsed.finalMessage ?? parsed.messages.join("\n\n").trim(),
  };
  if (proc.timedOut) {
    return {
      exitCode: proc.exitCode,
      signal: proc.signal,
      timedOut: true,
      errorMessage: `Timed out after ${timeoutSec}s`,
      errorCode: "timeout",
      clearSession: false,
      ...sharedFields,
    };
  }
  const structuredError = parsed.errors.join("; ");
  const noopExitSuccess = !structuredError && proc.exitCode === 0 && !proc.signal && parsed.messages.length === 0 && parsed.toolCalls.length === 0 && parsed.usage.outputTokens === 0;
  const forceFailure = Boolean(structuredError) || noopExitSuccess;
  const effectiveExitCode = forceFailure && (proc.exitCode === 0 || (proc.exitCode == null && !proc.signal)) ? 1 : proc.exitCode;
  const failed = (effectiveExitCode ?? 0) !== 0 || Boolean(proc.signal) || forceFailure;
  const providerErrorCode = !turnLoopAbort && !noopExitSuccess && !unknownSession && failed
    ? classifyPiProviderErrorCode({ errors: parsed.errors, stdout: proc.stdout, stderr: proc.stderr, exitCode: effectiveExitCode })
    : undefined;
  const errorCode = turnLoopAbort?.errorCode ?? (noopExitSuccess ? "pi_noop_stdin_eof" : unknownSession ? "unknown_session" : parsed.truncated ? "output_length_exceeded" : providerErrorCode);

  return {
    exitCode: effectiveExitCode,
    signal: proc.signal,
    timedOut: false,
    errorMessage: structuredError || (noopExitSuccess ? "Pi exited 0 without any assistant output (possible stdin EOF regression)" : failed ? (firstNonEmptyLine(proc.stderr) || `Pi exited with code ${effectiveExitCode ?? -1}`) : null),
    ...(errorCode ? { errorCode } : {}),
    ...(turnLoopAbort?.errorCode === PI_PER_CALL_TIME_FUSE_ERROR_CODE && processTreeShutdown ? { errorMeta: buildPiPerCallTimeFuseErrorMeta(processTreeShutdown) } : {}),
    ...sharedFields,
    clearSession: unknownSession,
  };
}
