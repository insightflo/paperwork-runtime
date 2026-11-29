export type TruncateToolArgsOptions = {
  maxStringChars?: number;
  maxArrayItems?: number;
  maxDepth?: number;
  suffix?: string;
};

export type TruncateToolArgsResult = {
  value: unknown;
  truncatedFields: number;
  truncatedArrays: number;
  charsSaved: number;
};

const DEFAULT_MAX_STRING_CHARS = 512;
const DEFAULT_MAX_ARRAY_ITEMS = 20;
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_SUFFIX = "...[truncated]";
const MAX_DEPTH_MARKER = "[max-depth]";
const CIRCULAR_MARKER = "[circular]";
const UNSUPPORTED_OBJECT_MARKER = "[unsupported-object]";

type ResolvedTruncateToolArgsOptions = {
  maxStringChars: number;
  maxArrayItems: number;
  maxDepth: number;
  suffix: string;
};

type TruncationState = {
  truncatedFields: number;
  truncatedArrays: number;
  charsSaved: number;
};

export function truncateToolCallArgs(
  input: unknown,
  options: TruncateToolArgsOptions = {},
): TruncateToolArgsResult {
  const resolvedOptions = resolveOptions(options);
  const state: TruncationState = {
    truncatedFields: 0,
    truncatedArrays: 0,
    charsSaved: 0,
  };
  const value = cloneValue(input, 0, resolvedOptions, state, new WeakSet<object>());

  return {
    value,
    truncatedFields: state.truncatedFields,
    truncatedArrays: state.truncatedArrays,
    charsSaved: state.charsSaved,
  };
}

function resolveOptions(options: TruncateToolArgsOptions): ResolvedTruncateToolArgsOptions {
  return {
    maxStringChars: sanitizeLimit(options.maxStringChars, DEFAULT_MAX_STRING_CHARS),
    maxArrayItems: sanitizeLimit(options.maxArrayItems, DEFAULT_MAX_ARRAY_ITEMS),
    maxDepth: sanitizeLimit(options.maxDepth, DEFAULT_MAX_DEPTH),
    suffix: options.suffix ?? DEFAULT_SUFFIX,
  };
}

function sanitizeLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function cloneValue(
  value: unknown,
  depth: number,
  options: ResolvedTruncateToolArgsOptions,
  state: TruncationState,
  activeObjects: WeakSet<object>,
): unknown {
  if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") {
    state.truncatedFields += 1;
    return `[unsupported-${typeof value}]`;
  }
  if (typeof value === "string") return cloneString(value, options, state);
  if (Array.isArray(value)) return cloneArray(value, depth, options, state, activeObjects);
  if (isPlainObject(value)) return clonePlainObject(value, depth, options, state, activeObjects);
  if (typeof value === "object" && value !== null) {
    // Date/Map/Set/클래스 인스턴스는 입력과 가변 참조를 공유하거나 JSON.stringify 시
    // 식별성을 잃으므로, 정제 결과에는 마커만 남긴다.
    state.truncatedFields += 1;
    return UNSUPPORTED_OBJECT_MARKER;
  }
  return value;
}

function cloneString(
  value: string,
  options: ResolvedTruncateToolArgsOptions,
  state: TruncationState,
): string {
  if (value.length <= options.maxStringChars) return value;

  const truncated = options.maxStringChars >= options.suffix.length
    ? `${value.slice(0, options.maxStringChars - options.suffix.length)}${options.suffix}`
    : value.slice(0, options.maxStringChars);

  state.truncatedFields += 1;
  state.charsSaved += value.length - truncated.length;
  return truncated;
}

function cloneArray(
  value: unknown[],
  depth: number,
  options: ResolvedTruncateToolArgsOptions,
  state: TruncationState,
  activeObjects: WeakSet<object>,
): unknown {
  if (depth >= options.maxDepth) {
    state.truncatedFields += 1;
    return MAX_DEPTH_MARKER;
  }
  if (activeObjects.has(value)) return CIRCULAR_MARKER;

  activeObjects.add(value);
  try {
    const shouldTruncate = value.length > options.maxArrayItems;
    const keptItems = shouldTruncate ? options.maxArrayItems : value.length;
    const clone: unknown[] = new Array(keptItems);

    for (let index = 0; index < keptItems; index += 1) {
      if (index in value) {
        clone[index] = cloneValue(value[index], depth + 1, options, state, activeObjects);
      }
    }

    if (shouldTruncate) {
      state.truncatedArrays += 1;
      clone.push(`...(+${value.length - options.maxArrayItems} more items)`);
    }

    return clone;
  } finally {
    activeObjects.delete(value);
  }
}

function clonePlainObject(
  value: Record<string, unknown>,
  depth: number,
  options: ResolvedTruncateToolArgsOptions,
  state: TruncationState,
  activeObjects: WeakSet<object>,
): unknown {
  if (depth >= options.maxDepth) {
    state.truncatedFields += 1;
    return MAX_DEPTH_MARKER;
  }
  if (activeObjects.has(value)) return CIRCULAR_MARKER;

  activeObjects.add(value);
  try {
    const entries: Array<[string, unknown]> = [];
    for (const [key, entryValue] of Object.entries(value)) {
      entries.push([key, cloneValue(entryValue, depth + 1, options, state, activeObjects)]);
    }
    return Object.fromEntries(entries);
  } finally {
    activeObjects.delete(value);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
