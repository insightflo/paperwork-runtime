import { createHash } from "node:crypto";

export const DEFAULT_MAX_DESCRIPTION_CHARS = 160;

const MIN_MAX_DESCRIPTION_CHARS = 24;
const TRUNCATION_SUFFIX = "...";

export interface ToolSchemaDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  required?: string[];
}

export interface CompactedToolSchemaResult {
  tools: ToolSchemaDefinition[];
  droppedCount: number;
  savedDescriptionChars: number;
  schemaFingerprint: string;
}

export interface CompactToolSchemasOptions {
  allowedNames?: ReadonlySet<string> | string[];
  maxDescriptionChars?: number;
}

function normalizeMaxDescriptionChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_DESCRIPTION_CHARS;
  return Math.max(MIN_MAX_DESCRIPTION_CHARS, Math.floor(value));
}

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function truncateDescription(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const prefixLength = Math.max(0, maxChars - TRUNCATION_SUFFIX.length);
  return `${value.slice(0, prefixLength).trimEnd()}${TRUNCATION_SUFFIX}`;
}

function normalizeAllowedNames(
  allowedNames: ReadonlySet<string> | string[] | undefined,
): string[] | null {
  if (allowedNames === undefined) return null;
  const values = Array.isArray(allowedNames) ? allowedNames : Array.from(allowedNames);
  return Array.from(new Set(values)).sort();
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${entries.join(",")}}`;
}

export function computeToolSchemaFingerprint(
  tools: ToolSchemaDefinition[],
  opts: CompactToolSchemasOptions = {},
): string {
  const canonical = canonicalJson({
    tools,
    allowedNames: normalizeAllowedNames(opts.allowedNames),
    maxDescriptionChars: normalizeMaxDescriptionChars(opts.maxDescriptionChars),
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

export function compactToolSchemas(
  tools: ToolSchemaDefinition[],
  opts: CompactToolSchemasOptions = {},
): CompactedToolSchemaResult {
  const normalizedAllowedNames = normalizeAllowedNames(opts.allowedNames);
  const allowedNames = normalizedAllowedNames === null ? null : new Set(normalizedAllowedNames);
  const maxDescriptionChars = normalizeMaxDescriptionChars(opts.maxDescriptionChars);
  const compactedTools: ToolSchemaDefinition[] = [];
  let droppedCount = 0;
  let savedDescriptionChars = 0;

  for (const tool of tools) {
    if (allowedNames && !allowedNames.has(tool.name)) {
      droppedCount += 1;
      continue;
    }

    const compactedTool: ToolSchemaDefinition = { ...tool };
    if (typeof tool.description === "string") {
      const normalizedDescription = collapseWhitespace(tool.description);
      const compactedDescription = truncateDescription(normalizedDescription, maxDescriptionChars);
      compactedTool.description = compactedDescription;
      savedDescriptionChars += Math.max(0, tool.description.length - compactedDescription.length);
    }
    compactedTools.push(compactedTool);
  }

  return {
    tools: compactedTools,
    droppedCount,
    savedDescriptionChars,
    schemaFingerprint: computeToolSchemaFingerprint(tools, opts),
  };
}

export interface ToolSchemaCompactionCache {
  getOrCompact(
    tools: ToolSchemaDefinition[],
    opts?: CompactToolSchemasOptions,
  ): CompactedToolSchemaResult;
  size(): number;
  clear(): void;
  has(fingerprint: string): boolean;
}

export function createToolSchemaCompactionCache(maxEntries = 64): ToolSchemaCompactionCache {
  const entries = new Map<string, CompactedToolSchemaResult>();
  const boundedMaxEntries = Math.max(1, Math.floor(maxEntries));

  return {
    getOrCompact(tools, opts = {}) {
      const fingerprint = computeToolSchemaFingerprint(tools, opts);
      const cached = entries.get(fingerprint);
      if (cached) return structuredClone(cached);

      const compacted = compactToolSchemas(tools, opts);
      entries.set(fingerprint, structuredClone(compacted));
      if (entries.size > boundedMaxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      return structuredClone(compacted);
    },
    size: () => entries.size,
    clear: () => entries.clear(),
    has: (fingerprint) => entries.has(fingerprint),
  };
}
