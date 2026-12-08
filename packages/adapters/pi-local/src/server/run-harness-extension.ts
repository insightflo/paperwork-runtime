import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const ROUTE_TIMEOUT_MS = 15_000;
export const FANOUT_TIMEOUT_MS = 500_000;
const HARNESS_TOOL_NAMES = new Set(["harness_route", "harness_fanout"]);

export interface PiToolContentTextBlock {
  type: "text";
  text: string;
}

export interface PiToolExecuteResult {
  content: PiToolContentTextBlock[];
  details?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: Record<string, unknown>;
  executionMode?: "sequential" | "parallel";
  defaultActive?: boolean;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate?: unknown,
    ctx?: unknown,
  ): Promise<PiToolExecuteResult>;
}

export interface PiToolResultEvent {
  toolName?: string;
  content?: unknown;
  structuredContent?: unknown;
  details?: unknown;
  isError?: boolean;
}

export interface PiToolResultOverride {
  content?: Array<PiToolContentTextBlock | Record<string, unknown>>;
  details?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface PiHarnessExtensionApi {
  registerTool(definition: PiToolDefinition): void;
  on(
    eventName: "tool_result",
    handler: (event: PiToolResultEvent, ctx?: unknown) => Promise<PiToolResultOverride | undefined>,
  ): (() => void) | void;
}

export interface PiRunHarnessExtensionDeps {
  env?: Record<string, string | undefined>;
  fetch?: typeof globalThis.fetch;
  routeTimeoutMs?: number;
  fanoutTimeoutMs?: number;
}

interface ResolvedPiRunHarnessConfig {
  runId: string;
  apiBaseUrl: string;
  apiKey: string;
}

const HARNESS_ROUTE_PARAMETERS: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    taskSummary: { type: "string", minLength: 1, maxLength: 1000 },
    subtaskCount: { type: "integer", minimum: 1, maximum: 8, default: 1 },
    independentTargets: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 260 }, default: [] },
    consecutiveErrors: { type: "integer", minimum: 0, maximum: 50, default: 0 },
    estimatedMinutes: { type: "number", minimum: 0, maximum: 240 },
  },
  required: ["taskSummary"],
};

const HARNESS_FANOUT_PARAMETERS: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    groupId: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,64}$" },
    routeDecisionId: { type: "string", pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" },
    slices: {
      type: "array",
      minItems: 2,
      maxItems: 4,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,32}$" },
          title: { type: "string", minLength: 1, maxLength: 120 },
          prompt: { type: "string", minLength: 1, maxLength: 8000 },
          writeTargets: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 260 }, default: [] },
          maxTurns: { type: "integer", minimum: 1, maximum: 40 },
          timeoutSec: { type: "integer", minimum: 15, maximum: 480 },
        },
        required: ["id", "title", "prompt"],
      },
    },
  },
  required: ["slices"],
};

function readNonEmptyEnv(env: Record<string, string | undefined>, primary: string, legacy?: string): string | null {
  const raw = env[primary]?.trim() || (legacy ? env[legacy]?.trim() : "");
  return raw && raw.length > 0 ? raw : null;
}

function normalizeApiBase(rawUrl: string | null): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return trimmed.endsWith("/api") ? trimmed : `${trimmed}/api`;
}

function resolvePiRunHarnessConfig(env: Record<string, string | undefined> = process.env): ResolvedPiRunHarnessConfig | null {
  const enabledFlag = env.PAPERWORK_RUN_HARNESS_ENABLED?.trim().toLowerCase();
  if (enabledFlag === "0" || enabledFlag === "false") return null;

  const rawDepth = env.PAPERWORK_RUN_HARNESS_DEPTH?.trim();
  const depth = rawDepth ? Number(rawDepth) : 0;
  if (!Number.isFinite(depth) || depth !== 0) return null;

  const runId = readNonEmptyEnv(env, "PAPERWORK_RUN_ID", "PAPERCLIP_RUN_ID");
  const apiBaseUrl = normalizeApiBase(
    readNonEmptyEnv(env, "PAPERWORK_API_BASE_URL", "PAPERCLIP_API_BASE_URL") ??
      readNonEmptyEnv(env, "PAPERWORK_API_URL", "PAPERCLIP_API_URL"),
  );
  const apiKey = readNonEmptyEnv(env, "PAPERWORK_API_KEY", "PAPERCLIP_API_KEY");
  if (!runId || !apiBaseUrl || !apiKey) return null;
  return { runId, apiBaseUrl, apiKey };
}

export function shouldEnablePiRunHarness(env: Record<string, string | undefined> = process.env): boolean {
  return resolvePiRunHarnessConfig(env) !== null;
}

export function resolvePiRunHarnessExtensionPath(): string {
  const compiledPath = path.join(moduleDir, "run-harness-extension.js");
  const sourcePath = path.join(moduleDir, "run-harness-extension.ts");
  return existsSync(compiledPath) ? compiledPath : sourcePath;
}

async function postHarnessJson(input: {
  fetchImpl: typeof globalThis.fetch;
  config: ResolvedPiRunHarnessConfig;
  endpoint: "route" | "fanout";
  params: Record<string, unknown>;
  signal: AbortSignal | undefined;
  timeoutMs: number;
}): Promise<PiToolExecuteResult> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(input.signal?.reason);
  if (input.signal?.aborted) controller.abort(input.signal.reason);
  else input.signal?.addEventListener("abort", onParentAbort, { once: true });

  const timer = setTimeout(() => controller.abort(new Error(`harness_${input.endpoint} timed out`)), input.timeoutMs);
  timer.unref?.();

  try {
    const url = `${input.config.apiBaseUrl}/heartbeat-runs/${encodeURIComponent(input.config.runId)}/harness/${input.endpoint}`;
    const response = await input.fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${input.config.apiKey}`,
        "X-Paperwork-Run-Id": input.config.runId,
        "X-Paperwork-Harness-Depth": "0",
      },
      body: JSON.stringify(input.params ?? {}),
      signal: controller.signal,
    });
    const rawText = await response.text();
    let parsed: unknown;
    try {
      parsed = rawText ? JSON.parse(rawText) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      return {
        content: [{ type: "text", text: rawText || `HTTP ${response.status} ${response.statusText}`.trim() }],
        ...(parsed !== undefined ? { details: parsed } : {}),
        isError: true,
      };
    }
    return {
      content: [{ type: "text", text: parsed !== undefined ? JSON.stringify(parsed) : rawText }],
      ...(parsed !== undefined ? { details: parsed } : {}),
    };
  } catch (err) {
    return {
      content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      isError: true,
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}

function appendNudgeBlock(content: unknown, nudgeText: string): Array<PiToolContentTextBlock | Record<string, unknown>> {
  const nudge: PiToolContentTextBlock = { type: "text", text: nudgeText };
  if (Array.isArray(content)) return [...(content as Array<PiToolContentTextBlock | Record<string, unknown>>), nudge];
  if (typeof content === "string" && content.length > 0) return [{ type: "text", text: content }, nudge];
  return [nudge];
}

export function createPiRunHarnessExtension(
  deps: PiRunHarnessExtensionDeps = {},
): (pi: PiHarnessExtensionApi) => boolean {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const routeTimeoutMs = deps.routeTimeoutMs ?? ROUTE_TIMEOUT_MS;
  const fanoutTimeoutMs = deps.fanoutTimeoutMs ?? FANOUT_TIMEOUT_MS;

  return (pi: PiHarnessExtensionApi): boolean => {
    const config = resolvePiRunHarnessConfig(env);
    if (!config) return false;

    let consecutiveErrors = 0;

    pi.registerTool({
      name: "harness_route",
      label: "Harness Route",
      description: "Evaluate whether to continue directly (sharp) or split into 2..4 bounded depth-1 parallel slices.",
      promptSnippet: "Evaluate whether to run sharp or split into bounded depth-1 parallel slices.",
      promptGuidelines: ["Execute quick/medium tasks directly; call harness_route (with estimatedMinutes) only for large >=8m/heavy-context multi-target work or after >=2 consecutive tool errors."],
      parameters: HARNESS_ROUTE_PARAMETERS,
      executionMode: "sequential",
      execute: async (_toolCallId, params, signal) => {
        consecutiveErrors = 0;
        return postHarnessJson({ fetchImpl, config, endpoint: "route", params, signal, timeoutMs: routeTimeoutMs });
      },
    });

    pi.registerTool({
      name: "harness_fanout",
      label: "Harness Fanout",
      description: "Execute 2..4 independent disjoint-target slices concurrently in isolated depth-1 scratch directories.",
      promptSnippet: "Execute 2..4 independent disjoint-target slices concurrently in isolated scratch dirs.",
      promptGuidelines: ["Only call harness_fanout when harness_route returned split/forced_split; never overlap writeTargets, never spawn raw CLI subshells, and honor fallbackAction: \"continue_inline_sharp\" if returned."],
      parameters: HARNESS_FANOUT_PARAMETERS,
      executionMode: "sequential",
      execute: async (_toolCallId, params, signal) => {
        consecutiveErrors = 0;
        return postHarnessJson({ fetchImpl, config, endpoint: "fanout", params, signal, timeoutMs: fanoutTimeoutMs });
      },
    });

    pi.on("tool_result", async (event) => {
      if (typeof event.toolName === "string" && HARNESS_TOOL_NAMES.has(event.toolName)) {
        consecutiveErrors = 0;
        return undefined;
      }
      if (event.isError !== true) {
        consecutiveErrors = 0;
        return undefined;
      }
      consecutiveErrors += 1;
      if (consecutiveErrors < 2 || (consecutiveErrors - 2) % 3 !== 0) return undefined;
      const nudgeText = `[Paperwork run harness] ${consecutiveErrors} consecutive tool errors observed; consider calling harness_route (consecutiveErrors=${consecutiveErrors}) to evaluate a clean split.`;
      return {
        content: appendNudgeBlock(event.content, nudgeText),
        // Preserve structuredContent so pi 1.5.2 runner.js does not delete it when content is patched.
        ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
        ...(event.details !== undefined ? { details: event.details } : {}),
        ...(event.isError !== undefined ? { isError: event.isError } : {}),
      };
    });

    return true;
  };
}

export default function paperworkRunHarnessExtension(pi: PiHarnessExtensionApi): void {
  createPiRunHarnessExtension()(pi);
}
