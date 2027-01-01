import { createHash } from "node:crypto";
import { createBroadScanToolCallGuardHandler } from "./broad-scan-tool-call-guard.js";
import {
  createNestedCliSpawnGuardHandler,
  type PiToolCallHandler,
} from "./nested-cli-spawn-guard.js";
import { createOversightSleepGuardHandler } from "./oversight-sleep-guard.js";
import {
  capContentBlock,
  capDetailsValue,
  capStructuredValue,
  capUtf8Text,
  DEFAULT_PI_TOOL_DETAILS_TEXT_BYTES,
  DEFAULT_PI_TOOL_IMAGE_BYTES,
  DEFAULT_PI_TOOL_OUTPUT_TEXT_BYTES,
  DEFAULT_PI_TOOL_STRUCTURED_TEXT_BYTES,
  type PiToolOutputBudgets,
  sliceUtf8Head,
  sliceUtf8Tail,
  type ToolContentBlock,
  utf8Bytes,
} from "./tool-output-budget-cap.js";
import type { PiToolDefinition } from "./run-harness-extension.js";
import { compactToolResultMessages } from "./tool-result-context-compactor.js";
import { cleanupSpillDirectory, createToolOutputSpillStore, formatSpillMarker, validateSpillDirectory } from "./tool-output-spill-store.js";

export {
  capDetailsValue,
  capUtf8Text,
  DEFAULT_PI_TOOL_DETAILS_TEXT_BYTES,
  DEFAULT_PI_TOOL_IMAGE_BYTES,
  DEFAULT_PI_TOOL_OUTPUT_TEXT_BYTES,
  DEFAULT_PI_TOOL_STRUCTURED_TEXT_BYTES,
  type PiToolOutputBudgets,
  sliceUtf8Head,
  sliceUtf8Tail,
};

function positiveIntEnv(
  env: Record<string, string | undefined>,
  paperworkKey: string,
  legacyKey: string,
  fallback: number,
): number {
  const raw = env[paperworkKey]?.trim() ? env[paperworkKey] : env[legacyKey];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 256) return fallback;
  return Math.floor(parsed);
}

export function resolvePiToolOutputBudgets(
  env: Record<string, string | undefined> = process.env,
): PiToolOutputBudgets {
  return {
    textBytes: positiveIntEnv(
      env,
      "PAPERWORK_PI_TOOL_OUTPUT_MAX_BYTES",
      "PAPERCLIP_PI_TOOL_OUTPUT_MAX_BYTES",
      DEFAULT_PI_TOOL_OUTPUT_TEXT_BYTES,
    ),
    structuredTextBytes: positiveIntEnv(
      env,
      "PAPERWORK_PI_TOOL_STRUCTURED_TEXT_MAX_BYTES",
      "PAPERCLIP_PI_TOOL_STRUCTURED_TEXT_MAX_BYTES",
      DEFAULT_PI_TOOL_STRUCTURED_TEXT_BYTES,
    ),
    imageBytes: positiveIntEnv(
      env,
      "PAPERWORK_PI_TOOL_IMAGE_MAX_BYTES",
      "PAPERCLIP_PI_TOOL_IMAGE_MAX_BYTES",
      DEFAULT_PI_TOOL_IMAGE_BYTES,
    ),
    detailsTextBytes: positiveIntEnv(
      env,
      "PAPERWORK_PI_TOOL_DETAILS_MAX_BYTES",
      "PAPERCLIP_PI_TOOL_DETAILS_MAX_BYTES",
      DEFAULT_PI_TOOL_DETAILS_TEXT_BYTES,
    ),
  };
}

const PI_TOOL_OUTPUT_DEDUP_MIN_BYTES = 256;

type PiToolResultEvent = {
  toolName?: unknown;
  content?: unknown;
  structuredContent?: unknown;
  details?: unknown;
  isError?: unknown;
};
type PiToolResultPatch = {
  content?: unknown;
  structuredContent?: unknown;
  details?: unknown;
};
type PiToolResultHandler = (event: PiToolResultEvent) => Promise<PiToolResultPatch | undefined>;
type PiContextEvent = { messages?: unknown };
type PiContextHandler = (event: PiContextEvent) => { messages: unknown[] } | undefined;

export function resolvePiToolOutputDedupEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env.PAPERWORK_PI_TOOL_OUTPUT_DEDUP ?? env.PAPERCLIP_PI_TOOL_OUTPUT_DEDUP)?.trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

function jsonForHash(value: unknown): string {
  return JSON.stringify(value) ?? "undefined";
}

function contentBytesForDedup(content: unknown): number {
  if (Array.isArray(content)) {
    return content.reduce((total, block) => {
      const record = typeof block === "object" && block !== null && !Array.isArray(block)
        ? block as ToolContentBlock
        : null;
      const text = record?.type === "text" && typeof record.text === "string" ? record.text : jsonForHash(block);
      return total + utf8Bytes(text);
    }, 0);
  }
  if (typeof content === "string") return utf8Bytes(content);
  return content === undefined ? 0 : utf8Bytes(jsonForHash(content));
}

function duplicateFingerprint(
  toolName: string,
  content: unknown,
  structuredContent: unknown,
  hasStructuredContent: boolean,
): { key: string; bytes: number } | null {
  try {
    const contentFingerprint = jsonForHash(content);
    const structuredFingerprint = hasStructuredContent ? jsonForHash(structuredContent) : "<absent>";
    const bytes = contentBytesForDedup(content) + (hasStructuredContent ? utf8Bytes(structuredFingerprint) : 0);
    const key = createHash("sha256").update(jsonForHash([toolName, contentFingerprint, structuredFingerprint])).digest("hex");
    return { key, bytes };
  } catch {
    return null;
  }
}

function duplicateNote(toolName: string, omittedBytes: number): string {
  const tool = sliceUtf8Head(toolName.trim() || "unknown", 32);
  return `[Paperwork output budget: duplicate of earlier ${tool} result above; ${omittedBytes} identical bytes omitted]`;
}

type SpillStore = ReturnType<typeof createToolOutputSpillStore>;

function resolveSpillStore(env: Record<string, string | undefined> = process.env): { spillDir: string; store: SpillStore } | null {
  if (env.PAPERWORK_PI_TOOL_SPILL === "0") return null;
  const spillDir = env.PAPERWORK_PI_SPILL_DIR;
  if (!spillDir || !validateSpillDirectory(spillDir)) return null;
  return { spillDir, store: createToolOutputSpillStore({ spillDir }) };
}

function spillOversizedTextBlocks(
  content: unknown, budgets: PiToolOutputBudgets, spillStore: SpillStore | null, toolName: string,
): { content: unknown; changed: boolean } {
  if (!spillStore || toolName === "read_spill" || !Array.isArray(content)) return { content, changed: false };
  let changed = false;
  const next = content.map((block) => {
    const record = typeof block === "object" && block !== null && !Array.isArray(block) ? block as ToolContentBlock : null;
    if (record?.type !== "text" || typeof record.text !== "string" || utf8Bytes(record.text) <= budgets.textBytes) return block;
    const info = spillStore.writeSpill(record.text, { toolName });
    if (!info) return block;
    const marker = formatSpillMarker(info);
    const preview = capUtf8Text(record.text, Math.max(1, budgets.textBytes - utf8Bytes(marker) - 2)).text;
    changed = true;
    return { ...record, text: `${preview}\n\n${marker}` };
  });
  return { content: changed ? next : content, changed };
}

function createPiToolOutputBudgetHandler(
  budgets: PiToolOutputBudgets, dedupEnabled: boolean, spillStore: SpillStore | null = null,
): PiToolResultHandler {
  const seen = new Set<string>();
  return async (event) => {
    const toolName = typeof event.toolName === "string" && event.toolName.trim().length > 0 ? event.toolName : "unknown";
    const spilled = spillOversizedTextBlocks(event.content, budgets, spillStore, toolName);
    const spillEvent = spilled.changed ? { ...event, content: spilled.content } : event;
    const budgetPatch = budgetToolResultPayload(spillEvent, budgets);
    let resultPatch = budgetPatch;
    if (spilled.changed) {
      resultPatch = { ...(budgetPatch ?? {}) };
      if (!Object.prototype.hasOwnProperty.call(resultPatch, "content")) resultPatch.content = spilled.content;
      if (event.structuredContent !== undefined && !Object.prototype.hasOwnProperty.call(resultPatch, "structuredContent")) resultPatch.structuredContent = event.structuredContent;
      if (event.details !== undefined && !Object.prototype.hasOwnProperty.call(resultPatch, "details")) resultPatch.details = event.details;
    }
    if (!dedupEnabled || event.isError === true) return resultPatch ?? undefined;
    const content = resultPatch?.content ?? event.content;
    const structuredContent = resultPatch && Object.prototype.hasOwnProperty.call(resultPatch, "structuredContent")
      ? resultPatch.structuredContent
      : event.structuredContent;
    const fingerprint = duplicateFingerprint(toolName, content, structuredContent, structuredContent !== undefined);
    if (!fingerprint || fingerprint.bytes < PI_TOOL_OUTPUT_DEDUP_MIN_BYTES) return resultPatch ?? undefined;
    if (seen.has(fingerprint.key)) {
      const dupPatch: PiToolResultPatch = {
        content: [{ type: "text", text: duplicateNote(toolName, fingerprint.bytes) }],
      };
      if (resultPatch && Object.prototype.hasOwnProperty.call(resultPatch, "details")) {
        dupPatch.details = resultPatch.details;
      }
      return dupPatch;
    }
    seen.add(fingerprint.key);
    return resultPatch ?? undefined;
  };
}

export function budgetToolResultPayload(
  result: { content?: unknown; structuredContent?: unknown; details?: unknown },
  budgets: PiToolOutputBudgets = resolvePiToolOutputBudgets(),
): PiToolResultPatch | null {
  let contentChanged = false;
  let content = result.content;
  if (Array.isArray(result.content)) {
    const nextContent = result.content.map((block) => {
      const capped = capContentBlock(block, budgets);
      if (capped.changed) contentChanged = true;
      return capped.block;
    });
    if (contentChanged) content = nextContent;
  }

  const hadStructuredContent = Object.prototype.hasOwnProperty.call(result, "structuredContent");
  const structuredContent = hadStructuredContent
    ? capStructuredValue(result.structuredContent, budgets)
    : undefined;
  const structuredChanged = hadStructuredContent && structuredContent !== result.structuredContent;

  const hadDetails = Object.prototype.hasOwnProperty.call(result, "details") && result.details !== undefined;
  const details = hadDetails ? capDetailsValue(result.details, budgets) : undefined;
  const detailsChanged = hadDetails && details !== result.details;

  if (!contentChanged && !structuredChanged && !detailsChanged) return null;
  const patch: PiToolResultPatch = {};
  if (contentChanged) patch.content = content;
  if (structuredChanged || (contentChanged && hadStructuredContent)) {
    patch.structuredContent = structuredContent;
  }
  if (detailsChanged) patch.details = details;
  return patch;
}

type PiExtensionApi = {
  on(eventName: "tool_call", handler: PiToolCallHandler): void;
  on(eventName: "tool_result", handler: PiToolResultHandler): void;
  on(eventName: "context", handler: PiContextHandler): void;
  on(eventName: "session_shutdown", handler: () => void): void;
  registerTool?(definition: PiToolDefinition): void;
};

export default function paperclipToolOutputBudget(pi: PiExtensionApi): void {
  if (typeof pi?.on !== "function") return;
  const nestedCliGuard = createNestedCliSpawnGuardHandler();
  const oversightSleepGuard = createOversightSleepGuardHandler();
  const broadScanGuard = createBroadScanToolCallGuardHandler(process.env);
  pi.on("tool_call", async (event) => {
    return (await nestedCliGuard(event)) ?? (await oversightSleepGuard(event)) ?? (await broadScanGuard(event));
  });
  const spill = resolveSpillStore();
  const budgets = resolvePiToolOutputBudgets();
  pi.on("tool_result", createPiToolOutputBudgetHandler(budgets, resolvePiToolOutputDedupEnabled(), spill?.store ?? null));
  pi.on("context", (event) => {
    if (!Array.isArray(event.messages)) return undefined;
    const compacted = compactToolResultMessages(event.messages);
    return compacted.compactedCount > 0 ? { messages: compacted.messages } : undefined;
  });
  if (!spill) return;
  if (typeof pi.registerTool === "function") {
    pi.registerTool({
      name: "read_spill",
      label: "Read Spill",
      description: "Read a run-scoped spilled tool output by id with line pagination or search.",
      parameters: {
        type: "object", additionalProperties: false, required: ["id"],
        properties: { id: { type: "string" }, offsetLine: { type: "integer", minimum: 1 }, limitLines: { type: "integer", minimum: 1 }, query: { type: "string" }, maxBytes: { type: "integer", minimum: 256, maximum: 16_384 } },
      },
      execute: async (_toolCallId, params) => {
        const res = spill.store.readSpill(params as Parameters<SpillStore["readSpill"]>[0]);
        return { content: [{ type: "text", text: res.ok ? res.text : res.error }], isError: !res.ok };
      },
    });
  }
  pi.on("session_shutdown", () => cleanupSpillDirectory(spill.spillDir));
}
