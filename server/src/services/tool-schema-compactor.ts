export type ToolSchemaNode = Record<string, unknown>;

export interface CompactSchemaOptions {
  maxDescriptionChars?: number;
  stripExamples?: boolean;
  stripDefault?: boolean;
}

export interface CompactSchemaResult {
  schema: ToolSchemaNode;
  originalChars: number;
  compactedChars: number;
  savedChars: number;
  trimmedDescriptions: number;
  strippedKeys: number;
}

interface NormalizedCompactSchemaOptions {
  maxDescriptionChars: number;
  stripExamples: boolean;
  stripDefault: boolean;
}

interface CompactCounters {
  trimmedDescriptions: number;
  strippedKeys: number;
}

const DEFAULT_MAX_DESCRIPTION_CHARS = 120;

function isPlainObject(value: unknown): value is ToolSchemaNode {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function compactDescription(
  value: string,
  maxDescriptionChars: number,
): { value: string; trimmed: boolean } {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxDescriptionChars) {
    return { value: normalized, trimmed: false };
  }
  return {
    value: `${normalized.slice(0, maxDescriptionChars - 3)}...`,
    trimmed: true,
  };
}

function compactValue(
  value: unknown,
  options: NormalizedCompactSchemaOptions,
  counters: CompactCounters,
  insideProperties: boolean,
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => compactValue(entry, options, counters, insideProperties));
  }
  if (!isPlainObject(value)) return value;
  return compactObject(value, options, counters, insideProperties);
}

function compactObject(
  node: ToolSchemaNode,
  options: NormalizedCompactSchemaOptions,
  counters: CompactCounters,
  insideProperties: boolean,
): ToolSchemaNode {
  const compacted: ToolSchemaNode = {};

  for (const [key, value] of Object.entries(node)) {
    if (key === "$comment") {
      counters.strippedKeys += 1;
      continue;
    }
    if (insideProperties && key === "title") {
      counters.strippedKeys += 1;
      continue;
    }
    if (options.stripExamples && (key === "examples" || key === "example")) {
      counters.strippedKeys += 1;
      continue;
    }
    if (options.stripDefault && key === "default") {
      counters.strippedKeys += 1;
      continue;
    }

    if (key === "description" && typeof value === "string") {
      const description = compactDescription(value, options.maxDescriptionChars);
      compacted[key] = description.value;
      if (description.trimmed) counters.trimmedDescriptions += 1;
      continue;
    }

    if (key === "properties" && isPlainObject(value)) {
      const properties: ToolSchemaNode = {};
      for (const [propertyName, propertyValue] of Object.entries(value)) {
        properties[propertyName] = compactValue(propertyValue, options, counters, true);
      }
      compacted[key] = properties;
      continue;
    }

    compacted[key] = compactValue(value, options, counters, insideProperties);
  }

  return compacted;
}

export function compactToolSchema(
  schema: ToolSchemaNode,
  options: CompactSchemaOptions = {},
): CompactSchemaResult {
  const maxDescriptionChars = options.maxDescriptionChars ?? DEFAULT_MAX_DESCRIPTION_CHARS;
  if (!(maxDescriptionChars > 3)) {
    throw new RangeError("maxDescriptionChars must be greater than 3");
  }

  const normalizedOptions: NormalizedCompactSchemaOptions = {
    maxDescriptionChars,
    stripExamples: options.stripExamples !== false,
    stripDefault: options.stripDefault === true,
  };
  const counters: CompactCounters = { trimmedDescriptions: 0, strippedKeys: 0 };
  const originalChars = JSON.stringify(schema).length;
  const compacted = compactObject(schema, normalizedOptions, counters, false);
  const compactedChars = JSON.stringify(compacted).length;

  return {
    schema: compacted,
    originalChars,
    compactedChars,
    savedChars: Math.max(0, originalChars - compactedChars),
    trimmedDescriptions: counters.trimmedDescriptions,
    strippedKeys: counters.strippedKeys,
  };
}
