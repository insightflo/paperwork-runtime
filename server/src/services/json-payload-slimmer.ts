export interface SlimPayloadOptions {
  maxStringChars?: number;
  maxArrayItems?: number;
  maxDepth?: number;
  dropNullish?: boolean;
}

export interface SlimPayloadResult {
  value: unknown;
  truncatedStrings: number;
  truncatedArrays: number;
  prunedDepthNodes: number;
  droppedKeys: number;
}

const DEFAULT_MAX_STRING_CHARS = 500;
const DEFAULT_MAX_ARRAY_ITEMS = 20;
const DEFAULT_MAX_DEPTH = 6;
const MAX_DEPTH_PRUNED = "[max-depth-pruned]";

interface NormalizedSlimPayloadOptions {
  maxStringChars: number;
  maxArrayItems: number;
  maxDepth: number;
  dropNullish: boolean;
}

interface SlimPayloadStats {
  truncatedStrings: number;
  truncatedArrays: number;
  prunedDepthNodes: number;
  droppedKeys: number;
}

function normalizeLimit(value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

function normalizeOptions(options: SlimPayloadOptions): NormalizedSlimPayloadOptions {
  return {
    maxStringChars: normalizeLimit(options.maxStringChars, DEFAULT_MAX_STRING_CHARS, 4),
    maxArrayItems: normalizeLimit(options.maxArrayItems, DEFAULT_MAX_ARRAY_ITEMS, 1),
    maxDepth: normalizeLimit(options.maxDepth, DEFAULT_MAX_DEPTH, 1),
    dropNullish: options.dropNullish === true,
  };
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function slimJsonPayload(input: unknown, options: SlimPayloadOptions = {}): SlimPayloadResult {
  const limits = normalizeOptions(options);
  const stats: SlimPayloadStats = {
    truncatedStrings: 0,
    truncatedArrays: 0,
    prunedDepthNodes: 0,
    droppedKeys: 0,
  };

  function slimValue(value: unknown, depth: number): unknown {
    if (typeof value === "string") {
      if (value.length <= limits.maxStringChars) return value;
      stats.truncatedStrings += 1;
      return `${value.slice(0, limits.maxStringChars - 3)}...`;
    }

    if (isUnknownArray(value)) {
      if (depth > limits.maxDepth) {
        stats.prunedDepthNodes += 1;
        return MAX_DEPTH_PRUNED;
      }

      const extraItems = Math.max(0, value.length - limits.maxArrayItems);
      const slimmedItems = value
        .slice(0, limits.maxArrayItems)
        .map((item) => slimValue(item, depth + 1));

      if (extraItems > 0) {
        stats.truncatedArrays += 1;
        slimmedItems.push(`...[+${extraItems} more items]`);
      }

      return slimmedItems;
    }

    if (isObjectRecord(value)) {
      if (depth > limits.maxDepth) {
        stats.prunedDepthNodes += 1;
        return MAX_DEPTH_PRUNED;
      }

      const entries: Array<[string, unknown]> = [];
      for (const [key, childValue] of Object.entries(value)) {
        if (limits.dropNullish && (childValue === null || childValue === undefined)) {
          stats.droppedKeys += 1;
          continue;
        }
        entries.push([key, slimValue(childValue, depth + 1)]);
      }
      return Object.fromEntries(entries);
    }

    return value;
  }

  return {
    value: slimValue(input, 0),
    ...stats,
  };
}
