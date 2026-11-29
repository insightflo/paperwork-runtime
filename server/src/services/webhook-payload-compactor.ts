export type CompactWebhookOptions = {
  dropUrlSuffixKeys?: boolean;
  maxStringChars?: number;
  maxDepth?: number;
  keepUrlKeys?: readonly string[];
};

export type CompactWebhookResult = {
  value: unknown;
  droppedKeys: number;
  truncatedStrings: number;
  charsSaved: number;
};

const DEFAULT_MAX_STRING_CHARS = 400;
const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_KEEP_URL_KEYS: readonly string[] = ["html_url", "url"];
const TRUNCATION_SUFFIX = "...[truncated]";
const MAX_DEPTH_MARKER = "[max-depth]";
const CIRCULAR_MARKER = "[circular]";

type ResolvedCompactWebhookOptions = {
  dropUrlSuffixKeys: boolean;
  maxStringChars: number;
  maxDepth: number;
  keepUrlKeys: ReadonlySet<string>;
};

type CompactWebhookStats = {
  droppedKeys: number;
  truncatedStrings: number;
};

export function compactWebhookPayload(
  payload: unknown,
  options: CompactWebhookOptions = {},
): CompactWebhookResult {
  const resolvedOptions = resolveOptions(options);
  const stats: CompactWebhookStats = {
    droppedKeys: 0,
    truncatedStrings: 0,
  };
  const value = cloneValue(payload, 1, resolvedOptions, stats, new WeakSet<object>());

  return {
    value,
    droppedKeys: stats.droppedKeys,
    truncatedStrings: stats.truncatedStrings,
    charsSaved: Math.max(0, safeJsonLen(payload) - safeJsonLen(value)),
  };
}

function resolveOptions(options: CompactWebhookOptions): ResolvedCompactWebhookOptions {
  const keepUrlKeys = options.keepUrlKeys ?? DEFAULT_KEEP_URL_KEYS;
  return {
    dropUrlSuffixKeys: options.dropUrlSuffixKeys ?? true,
    maxStringChars: sanitizeLimit(options.maxStringChars, DEFAULT_MAX_STRING_CHARS),
    maxDepth: sanitizeLimit(options.maxDepth, DEFAULT_MAX_DEPTH),
    keepUrlKeys: new Set(keepUrlKeys.map((key) => key.toLowerCase())),
  };
}

function sanitizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function cloneValue(
  value: unknown,
  depth: number,
  options: ResolvedCompactWebhookOptions,
  stats: CompactWebhookStats,
  activeObjects: WeakSet<object>,
): unknown {
  if (typeof value === "string") return cloneString(value, options, stats);
  if (Array.isArray(value)) return cloneArray(value, depth, options, stats, activeObjects);
  if (isPlainObject(value)) return cloneObject(value, depth, options, stats, activeObjects);
  return value;
}

function cloneString(
  value: string,
  options: ResolvedCompactWebhookOptions,
  stats: CompactWebhookStats,
): string {
  if (value.length <= options.maxStringChars) return value;

  stats.truncatedStrings += 1;
  if (options.maxStringChars >= TRUNCATION_SUFFIX.length) {
    return `${value.slice(0, options.maxStringChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
  }
  return value.slice(0, options.maxStringChars);
}

function cloneArray(
  value: unknown[],
  depth: number,
  options: ResolvedCompactWebhookOptions,
  stats: CompactWebhookStats,
  activeObjects: WeakSet<object>,
): unknown {
  if (depth > options.maxDepth) return MAX_DEPTH_MARKER;
  if (activeObjects.has(value)) return CIRCULAR_MARKER;

  activeObjects.add(value);
  try {
    const clone: unknown[] = new Array(value.length);
    for (let index = 0; index < value.length; index += 1) {
      if (index in value) {
        clone[index] = cloneValue(value[index], depth + 1, options, stats, activeObjects);
      }
    }
    return clone;
  } finally {
    activeObjects.delete(value);
  }
}

function cloneObject(
  value: Record<string, unknown>,
  depth: number,
  options: ResolvedCompactWebhookOptions,
  stats: CompactWebhookStats,
  activeObjects: WeakSet<object>,
): unknown {
  if (depth > options.maxDepth) return MAX_DEPTH_MARKER;
  if (activeObjects.has(value)) return CIRCULAR_MARKER;

  activeObjects.add(value);
  try {
    const entries: Array<[string, unknown]> = [];
    for (const [key, childValue] of Object.entries(value)) {
      if (options.dropUrlSuffixKeys && shouldDropUrlKey(key, options.keepUrlKeys)) {
        stats.droppedKeys += 1;
        continue;
      }
      entries.push([key, cloneValue(childValue, depth + 1, options, stats, activeObjects)]);
    }
    return Object.fromEntries(entries);
  } finally {
    activeObjects.delete(value);
  }
}

function shouldDropUrlKey(key: string, keepUrlKeys: ReadonlySet<string>): boolean {
  const normalizedKey = key.toLowerCase();
  if (keepUrlKeys.has(normalizedKey)) return false;
  return normalizedKey === "_links" || normalizedKey.endsWith("_url") || normalizedKey.endsWith("_urls");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function safeJsonLen(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" ? serialized.length : 0;
  } catch {
    return 0;
  }
}
