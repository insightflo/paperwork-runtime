import { createHash } from "node:crypto";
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

function createPiToolOutputBudgetHandler(budgets: PiToolOutputBudgets, dedupEnabled: boolean): PiToolResultHandler {
  const seen = new Set<string>();
  return async (event) => {
    const budgetPatch = budgetToolResultPayload(event, budgets);
    if (!dedupEnabled || event.isError === true) return budgetPatch ?? undefined;
    const content = budgetPatch?.content ?? event.content;
    const structuredContent = budgetPatch && Object.prototype.hasOwnProperty.call(budgetPatch, "structuredContent")
      ? budgetPatch.structuredContent
      : event.structuredContent;
    const toolName = typeof event.toolName === "string" && event.toolName.trim().length > 0 ? event.toolName : "unknown";
    const fingerprint = duplicateFingerprint(toolName, content, structuredContent, structuredContent !== undefined);
    if (!fingerprint || fingerprint.bytes < PI_TOOL_OUTPUT_DEDUP_MIN_BYTES) return budgetPatch ?? undefined;
    if (seen.has(fingerprint.key)) {
      const dupPatch: PiToolResultPatch = {
        content: [{ type: "text", text: duplicateNote(toolName, fingerprint.bytes) }],
      };
      if (budgetPatch && Object.prototype.hasOwnProperty.call(budgetPatch, "details")) {
        dupPatch.details = budgetPatch.details;
      }
      return dupPatch;
    }
    seen.add(fingerprint.key);
    return budgetPatch ?? undefined;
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
};

export default function paperclipToolOutputBudget(pi: PiExtensionApi): void {
  if (typeof pi?.on !== "function") return;
  const nestedCliGuard = createNestedCliSpawnGuardHandler();
  const oversightSleepGuard = createOversightSleepGuardHandler();
  pi.on("tool_call", async (event) => {
    return (await nestedCliGuard(event)) ?? (await oversightSleepGuard(event));
  });
  pi.on("tool_result", createPiToolOutputBudgetHandler(resolvePiToolOutputBudgets(), resolvePiToolOutputDedupEnabled()));
}
