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
}

interface CompactToolSchemasOptions {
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

function toAllowedNameSet(allowedNames: ReadonlySet<string> | string[]): Set<string> {
  if (Array.isArray(allowedNames)) return new Set(allowedNames);
  const names = new Set<string>();
  allowedNames.forEach((name) => names.add(name));
  return names;
}

export function compactToolSchemas(
  tools: ToolSchemaDefinition[],
  opts: CompactToolSchemasOptions = {},
): CompactedToolSchemaResult {
  const allowedNames = opts.allowedNames === undefined ? null : toAllowedNameSet(opts.allowedNames);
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
  };
}
