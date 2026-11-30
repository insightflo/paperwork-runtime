import { createHash } from "node:crypto";

type ToolContentBlock = Record<string, unknown> & {
  type?: unknown;
  text?: unknown;
  data?: unknown;
  mimeType?: unknown;
};

export type PiToolOutputBudgets = {
  textBytes: number;
  structuredTextBytes: number;
  imageBytes: number;
};

export const DEFAULT_PI_TOOL_OUTPUT_TEXT_BYTES = 6_000;
export const DEFAULT_PI_TOOL_STRUCTURED_TEXT_BYTES = 6_000;
export const DEFAULT_PI_TOOL_IMAGE_BYTES = 12_000;

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function positiveIntEnv(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = env[key];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 256) return fallback;
  return Math.floor(parsed);
}

export function resolvePiToolOutputBudgets(
  env: Record<string, string | undefined> = process.env,
): PiToolOutputBudgets {
  return {
    textBytes: positiveIntEnv(env, "PAPERCLIP_PI_TOOL_OUTPUT_MAX_BYTES", DEFAULT_PI_TOOL_OUTPUT_TEXT_BYTES),
    structuredTextBytes: positiveIntEnv(
      env,
      "PAPERCLIP_PI_TOOL_STRUCTURED_TEXT_MAX_BYTES",
      DEFAULT_PI_TOOL_STRUCTURED_TEXT_BYTES,
    ),
    imageBytes: positiveIntEnv(env, "PAPERCLIP_PI_TOOL_IMAGE_MAX_BYTES", DEFAULT_PI_TOOL_IMAGE_BYTES),
  };
}

export function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code < 0xd800 || code > 0xdbff) break;
    end -= 1;
  }
  return text.slice(0, end);
}

export function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (utf8Bytes(text.slice(mid)) <= maxBytes) high = mid;
    else low = mid + 1;
  }
  let start = low;
  if (
    start > 0 &&
    start < text.length &&
    text.charCodeAt(start) >= 0xdc00 &&
    text.charCodeAt(start) <= 0xdfff &&
    text.charCodeAt(start - 1) >= 0xd800 &&
    text.charCodeAt(start - 1) <= 0xdbff
  ) {
    start += 1;
  }
  return text.slice(start);
}

function truncationMarker(originalBytes: number, omittedBytes: number): string {
  return `\n\n[Paperclip output budget: original ${originalBytes} bytes; omitted ${omittedBytes} bytes from the middle.]\n\n`;
}

export function capUtf8Text(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const originalBytes = utf8Bytes(text);
  if (originalBytes <= maxBytes) return { text, truncated: false };
  if (maxBytes <= 64) {
    return { text: sliceUtf8Head(text, maxBytes), truncated: true };
  }

  let marker = truncationMarker(originalBytes, 0);
  let head = "";
  let tail = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const available = Math.max(0, maxBytes - utf8Bytes(marker));
    const headBytes = Math.floor(available * 0.6);
    const tailBytes = Math.max(0, available - headBytes);
    head = sliceUtf8Head(text, headBytes);
    tail = sliceUtf8Tail(text, tailBytes);
    const omittedBytes = Math.max(0, originalBytes - utf8Bytes(head) - utf8Bytes(tail));
    const nextMarker = truncationMarker(originalBytes, omittedBytes);
    if (nextMarker === marker) break;
    marker = nextMarker;
  }
  const finalAvailable = Math.max(0, maxBytes - utf8Bytes(marker));
  const finalHeadBytes = Math.floor(finalAvailable * 0.6);
  head = sliceUtf8Head(text, finalHeadBytes);
  tail = sliceUtf8Tail(text, Math.max(0, finalAvailable - finalHeadBytes));
  return { text: `${head}${marker}${tail}`, truncated: true };
}

function imageOmissionNote(mimeType: unknown, dataBytes: number): string {
  const mime = typeof mimeType === "string" && mimeType.trim().length > 0 ? mimeType : "unknown mime type";
  return `[Paperclip output budget] omitted ${dataBytes} bytes of inline image data (${mime}). The file remains available on disk; inspect metadata or create a smaller crop if visual inspection is required.`;
}

function capContentBlock(block: unknown, budgets: PiToolOutputBudgets): { block: unknown; changed: boolean } {
  if (typeof block !== "object" || block === null || Array.isArray(block)) {
    return { block, changed: false };
  }
  const record = block as ToolContentBlock;
  if (record.type === "text" && typeof record.text === "string") {
    const capped = capUtf8Text(record.text, budgets.textBytes);
    if (!capped.truncated) return { block, changed: false };
    return { block: { ...record, text: capped.text }, changed: true };
  }
  if (record.type === "image" && typeof record.data === "string") {
    const dataBytes = utf8Bytes(record.data);
    if (dataBytes <= budgets.imageBytes) return { block, changed: false };
    return {
      block: { type: "text", text: imageOmissionNote(record.mimeType, dataBytes) },
      changed: true,
    };
  }
  return { block, changed: false };
}

function capStructuredValue(value: unknown, budgets: PiToolOutputBudgets, depth = 0): unknown {
  if (typeof value === "string") return capUtf8Text(value, budgets.structuredTextBytes).text;
  if (depth >= 8) return "[Paperclip output budget: omitted deeply nested value]";
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const capped = capStructuredValue(entry, budgets, depth + 1);
      if (capped !== entry) changed = true;
      return capped;
    });
    return changed ? next : value;
  }
  if (typeof value !== "object" || value === null) return value;

  const record = value as Record<string, unknown>;
  const preserveInlineImageData = record.type === "image" && typeof record.data === "string";
  if (preserveInlineImageData) {
    const dataBytes = utf8Bytes(record.data as string);
    if (dataBytes > budgets.imageBytes) return imageOmissionNote(record.mimeType, dataBytes);
  }
  let changed = false;
  const entries = Object.entries(record).map(([key, entry]) => {
    const capped = key === "data" && preserveInlineImageData
      ? entry
      : capStructuredValue(entry, budgets, depth + 1);
    if (capped !== entry) changed = true;
    return [key, capped] as const;
  });
  const next = Object.fromEntries(entries);
  if (
    changed &&
    typeof record.output === "string" &&
    next.output !== record.output &&
    typeof next.truncated === "boolean"
  ) {
    next.truncated = true;
  }
  return changed ? next : value;
}

const PI_TOOL_OUTPUT_DEDUP_MIN_BYTES = 256;

type PiToolResultEvent = { toolName?: unknown; content?: unknown; structuredContent?: unknown; isError?: unknown };
type PiToolResultPatch = { content?: unknown; structuredContent?: unknown };
type PiToolResultHandler = (event: PiToolResultEvent) => Promise<PiToolResultPatch | undefined>;

export function resolvePiToolOutputDedupEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.PAPERCLIP_PI_TOOL_OUTPUT_DEDUP?.trim().toLowerCase();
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
  return `[Paperclip output budget: duplicate of earlier ${tool} result above; ${omittedBytes} identical bytes omitted]`;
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
      return { content: [{ type: "text", text: duplicateNote(toolName, fingerprint.bytes) }] };
    }
    seen.add(fingerprint.key);
    return budgetPatch ?? undefined;
  };
}

export function budgetToolResultPayload(
  result: { content?: unknown; structuredContent?: unknown },
  budgets: PiToolOutputBudgets = resolvePiToolOutputBudgets(),
): { content?: unknown; structuredContent?: unknown } | null {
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

  if (!contentChanged && !structuredChanged) return null;
  const patch: { content?: unknown; structuredContent?: unknown } = {};
  if (contentChanged) patch.content = content;
  if (structuredChanged || (contentChanged && hadStructuredContent)) {
    patch.structuredContent = structuredContent;
  }
  return patch;
}

type PiExtensionApi = {
  on(eventName: "tool_result", handler: PiToolResultHandler): void;
};

export default function paperclipToolOutputBudget(pi: PiExtensionApi): void {
  pi.on("tool_result", createPiToolOutputBudgetHandler(resolvePiToolOutputBudgets(), resolvePiToolOutputDedupEnabled()));
}
