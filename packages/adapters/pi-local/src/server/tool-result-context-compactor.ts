import { sliceUtf8Head, utf8Bytes, type ToolContentBlock } from "./tool-output-budget-cap.js";

export type ProgressiveCompactOptions = {
  enabled?: boolean;
  keepRecent?: number;
  triggerTotalBytes?: number;
  bucketSize?: number;
  tier1MaxBytes?: number;
  tier2MaxBytes?: number;
  env?: NodeJS.ProcessEnv;
};

type ProgressiveCompactConfig = Required<Omit<ProgressiveCompactOptions, "env">>;
type MessageRecord = Record<string, unknown>;
type SpillHandle = { id: string; line: string };

const DEFAULTS: ProgressiveCompactConfig = {
  enabled: true,
  keepRecent: 3,
  triggerTotalBytes: 24_000,
  bucketSize: 4,
  tier1MaxBytes: 1_500,
  tier2MaxBytes: 400,
};

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function resolveProgressiveCompactConfig(env: NodeJS.ProcessEnv = process.env): ProgressiveCompactConfig {
  return { ...DEFAULTS, enabled: env.PAPERWORK_PI_PROGRESSIVE_COMPACT !== "0" };
}

function resolveConfig(opts: ProgressiveCompactOptions = {}): ProgressiveCompactConfig {
  const base = resolveProgressiveCompactConfig(opts.env);
  return {
    enabled: opts.enabled ?? base.enabled,
    keepRecent: positiveInt(opts.keepRecent, base.keepRecent),
    triggerTotalBytes: positiveInt(opts.triggerTotalBytes, base.triggerTotalBytes),
    bucketSize: positiveInt(opts.bucketSize, base.bucketSize),
    tier1MaxBytes: positiveInt(opts.tier1MaxBytes, base.tier1MaxBytes),
    tier2MaxBytes: positiveInt(opts.tier2MaxBytes, base.tier2MaxBytes),
  };
}

function isRecord(value: unknown): value is MessageRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serializedBytes(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value === "string") return utf8Bytes(value);
  try {
    return utf8Bytes(JSON.stringify(value) ?? "undefined");
  } catch {
    return utf8Bytes(String(value));
  }
}

function toolResultBytes(message: MessageRecord): number {
  const content = message.content;
  if (!Array.isArray(content)) return serializedBytes(content);
  return content.reduce((total, block) => {
    const record = isRecord(block) ? block as ToolContentBlock : null;
    return total + (record?.type === "text" && typeof record.text === "string" ? utf8Bytes(record.text) : serializedBytes(block));
  }, 0);
}

function textParts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const record = isRecord(block) ? block as ToolContentBlock : null;
    return record?.type === "text" && typeof record.text === "string" ? [record.text] : [];
  });
}

function extractSpillHandle(text: string): SpillHandle | null {
  const match = text.match(/^\[Paperwork spill: id=([A-Za-z0-9_-]+),[^\n]*\]$/m);
  return match ? { id: match[1], line: match[0] } : null;
}

function findSpillHandle(content: unknown): SpillHandle | null {
  for (const part of textParts(content)) {
    const spill = extractSpillHandle(part);
    if (spill) return spill;
  }
  return null;
}

function previewWithSpill(text: string, maxBytes: number, spill: SpillHandle | null): string {
  if (!spill) return sliceUtf8Head(text, maxBytes);
  const headBytes = Math.max(1, maxBytes - utf8Bytes(spill.line) - 1);
  const head = sliceUtf8Head(text.replace(spill.line, ""), headBytes);
  return `${head}${head.endsWith("\n") ? "" : "\n"}${spill.line}`;
}

function compactTier1(message: MessageRecord, maxBytes: number): { message: MessageRecord; bytesSaved: number } {
  if (!Array.isArray(message.content)) return { message, bytesSaved: 0 };
  let changed = false;
  let bytesSaved = 0;
  const content = message.content.map((block) => {
    const record = isRecord(block) ? block as ToolContentBlock : null;
    if (record?.type !== "text" || typeof record.text !== "string") return block;
    const beforeBytes = utf8Bytes(record.text);
    if (beforeBytes <= maxBytes) return block;
    const text = previewWithSpill(record.text, maxBytes, extractSpillHandle(record.text));
    if (text === record.text) return block;
    changed = true;
    bytesSaved += Math.max(0, beforeBytes - utf8Bytes(text));
    return { ...record, text };
  });
  return changed ? { message: { ...message, content }, bytesSaved } : { message, bytesSaved: 0 };
}

function compactTier2(message: MessageRecord, maxBytes: number): { message: MessageRecord; bytesSaved: number } {
  const beforeBytes = toolResultBytes(message);
  if (beforeBytes <= maxBytes) return { message, bytesSaved: 0 };
  const joined = textParts(message.content).join("\n");
  const spill = findSpillHandle(message.content);
  const toolName = sliceUtf8Head(String(message.toolName ?? "unknown").replace(/[\r\n]+/g, " ").trim() || "unknown", 64);
  const text = message.isError === true
    ? `${sliceUtf8Head(joined.split(/\r?\n/, 1)[0] ?? "", 240)}${spill ? `\n${spill.line}` : ""}`
    : `[compacted ${toolName} result (${beforeBytes}B); spill=${spill?.id ?? "none"}]`;
  if (text === joined) return { message, bytesSaved: 0 };
  return {
    message: { ...message, content: [{ type: "text", text }] },
    bytesSaved: Math.max(0, beforeBytes - utf8Bytes(text)),
  };
}

export function compactToolResultMessages(
  messages: unknown[],
  opts: ProgressiveCompactOptions = {},
): { messages: unknown[]; compactedCount: number; bytesSaved: number } {
  const config = resolveConfig(opts);
  if (!config.enabled) return { messages, compactedCount: 0, bytesSaved: 0 };
  const toolResultIndexes = messages.flatMap((message, index) => (
    isRecord(message) && message.role === "toolResult" ? [index] : []
  ));
  const totalBytes = toolResultIndexes.reduce((total, index) => total + toolResultBytes(messages[index] as MessageRecord), 0);
  const olderCount = toolResultIndexes.length - config.keepRecent;
  if (olderCount <= 0 || totalBytes <= config.triggerTotalBytes) return { messages, compactedCount: 0, bytesSaved: 0 };

  const heavyCompaction = totalBytes > config.triggerTotalBytes * 2;
  let compactUpTo = Math.floor(olderCount / config.bucketSize) * config.bucketSize;
  if (heavyCompaction) compactUpTo = olderCount;
  if (compactUpTo <= 0) return { messages, compactedCount: 0, bytesSaved: 0 };

  let compactedCount = 0;
  let bytesSaved = 0;
  let changed = false;
  const next = messages.slice();
  const count = toolResultIndexes.length;
  const stableCount = heavyCompaction ? count : count - (olderCount % config.bucketSize);
  for (let position = 0; position < Math.min(compactUpTo, olderCount); position += 1) {
    const messageIndex = toolResultIndexes[position];
    const message = messages[messageIndex] as MessageRecord;
    const distance = stableCount - position;
    if (distance < 4) continue;
    const result = distance > 8
      ? compactTier2(message, config.tier2MaxBytes)
      : compactTier1(message, config.tier1MaxBytes);
    if (result.message === message) continue;
    next[messageIndex] = result.message;
    compactedCount += 1;
    bytesSaved += result.bytesSaved;
    changed = true;
  }
  return changed ? { messages: next, compactedCount, bytesSaved } : { messages, compactedCount: 0, bytesSaved: 0 };
}
