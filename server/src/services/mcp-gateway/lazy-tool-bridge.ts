// Virtual lazy MCP tool bridge: aggregate-only search/call facade with ACL catalog reuse.
import { normalizeSlug, slugOfExposedName } from "./names.js";
import { searchGatewayToolsBm25, type IndexableGatewayTool } from "./tool-bm25-index.js";

export const GATEWAY_SEARCH_TOOL_NAME = "gateway__search_tools";
export const GATEWAY_CALL_TOOL_NAME = "gateway__call_tool";

const INVALID_PARAMS = -32602;
const DEFAULT_THRESHOLD = 15;
const DEFAULT_SEARCH_LIMIT = 8;
const MIN_SEARCH_LIMIT = 1;
const MAX_SEARCH_LIMIT = 25;

export interface LazyToolConfig {
  enabled?: boolean;
  threshold?: number;
  pinnedSlugs?: readonly string[];
  defaultSearchLimit?: number;
}

export class LazyGatewayToolError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = "LazyGatewayToolError";
  }
}

const invalidParams = (message: string) => new LazyGatewayToolError(INVALID_PARAMS, message);

export function resolveLazyToolConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LazyToolConfig {
  const rawThreshold = env.PAPERWORK_MCP_GATEWAY_LAZY_THRESHOLD?.trim().toLowerCase();
  const numericThreshold = rawThreshold === undefined || rawThreshold === "" ? undefined : Number(rawThreshold);
  const disabled = rawThreshold === "false" || numericThreshold === 0;
  const pinnedSlugs = [...new Set((env.PAPERWORK_MCP_GATEWAY_PINNED_SLUGS ?? "").split(",").flatMap((value) => {
    const trimmed = value.trim();
    return trimmed ? [normalizeSlug(trimmed)] : [];
  }))];
  const positiveThreshold = numericThreshold !== undefined && Number.isFinite(numericThreshold) && numericThreshold > 0
    ? Math.max(1, Math.trunc(numericThreshold)) : DEFAULT_THRESHOLD;
  return {
    enabled: !disabled,
    threshold: numericThreshold === 0 ? 0 : positiveThreshold,
    pinnedSlugs,
  };
}

export function isLazyGatewayVirtualTool(name: string): boolean {
  return name === GATEWAY_SEARCH_TOOL_NAME || name === GATEWAY_CALL_TOOL_NAME;
}

/** True when an enabled real upstream connection owns the reserved `gateway` namespace. */
export function hasRealGatewayConnection(connections: readonly { slug: string }[]): boolean {
  return connections.some((connection) => connection.slug === "gateway");
}

export function shouldActivateLazyMode(opts: {
  viewKind: "aggregate" | "connection";
  totalTools: number;
  hasRealGatewaySlug: boolean;
  config: LazyToolConfig;
}): boolean {
  return opts.config.enabled !== false
    && opts.viewKind === "aggregate"
    && !opts.hasRealGatewaySlug
    && opts.totalTools > (opts.config.threshold ?? DEFAULT_THRESHOLD);
}

export const GATEWAY_SEARCH_TOOL_DEF: IndexableGatewayTool = {
  name: GATEWAY_SEARCH_TOOL_NAME,
  description: "Search the MCP gateway tool catalog with BM25 and return full tool schemas.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Tool search query; empty returns deterministic catalog order." },
      limit: { type: "number", minimum: MIN_SEARCH_LIMIT, maximum: MAX_SEARCH_LIMIT, default: DEFAULT_SEARCH_LIMIT },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export const GATEWAY_CALL_TOOL_DEF: IndexableGatewayTool = {
  name: GATEWAY_CALL_TOOL_NAME,
  description: "Call an allowed MCP gateway tool by its exposed name after finding it with gateway__search_tools.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exposed tool name, for example github__create_issue." },
      arguments: {
        anyOf: [{ type: "object" }, { type: "null" }],
        description: "Tool arguments object; null is normalized to an empty object.",
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

export function projectLazyToolsList(opts: {
  allTools: readonly IndexableGatewayTool[];
  viewKind: "aggregate" | "connection";
  hasRealGatewaySlug: boolean;
  config: LazyToolConfig;
}): readonly IndexableGatewayTool[] {
  if (!shouldActivateLazyMode({ ...opts, totalTools: opts.allTools.length })) return opts.allTools;
  const pinnedSlugs = new Set((opts.config.pinnedSlugs ?? [])
    .filter((slug) => slug.trim().length > 0)
    .map((slug) => normalizeSlug(slug)));
  const pinned = opts.allTools.filter((tool) => {
    const slug = slugOfExposedName(tool.name);
    return slug !== null && pinnedSlugs.has(slug) && !isLazyGatewayVirtualTool(tool.name);
  });
  return [...pinned, GATEWAY_SEARCH_TOOL_DEF, GATEWAY_CALL_TOOL_DEF];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (value == null) return {};
  if (!isPlainObject(value)) throw invalidParams(`${label} must be a plain object`);
  return value;
}

function searchLimit(value: unknown, configuredDefault?: number): number {
  const fallback = typeof configuredDefault === "number" && Number.isFinite(configuredDefault)
    ? configuredDefault : DEFAULT_SEARCH_LIMIT;
  if (value === undefined) return Math.min(MAX_SEARCH_LIMIT, Math.max(MIN_SEARCH_LIMIT, Math.trunc(fallback)));
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalidParams(`${GATEWAY_SEARCH_TOOL_NAME} limit must be a finite number`);
  }
  return Math.min(MAX_SEARCH_LIMIT, Math.max(MIN_SEARCH_LIMIT, Math.trunc(value)));
}

function searchableTool(tool: IndexableGatewayTool, score: number): Record<string, unknown> {
  return {
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
    ...(tool._meta !== undefined ? { _meta: tool._meta } : {}),
    score,
  };
}

export async function executeLazyGatewayTool(opts: {
  toolName: string;
  rawArgs: unknown;
  rawMeta?: Record<string, unknown>;
  viewKind: "aggregate" | "connection";
  hasRealGatewaySlug: boolean;
  defaultSearchLimit?: number;
  getAllowedCatalog: () => Promise<readonly IndexableGatewayTool[]>;
  invokeTargetTool: (params: {
    name: string;
    arguments: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  }) => Promise<unknown>;
}): Promise<unknown> {
  if (opts.viewKind !== "aggregate" || opts.hasRealGatewaySlug) {
    throw invalidParams("Lazy gateway virtual tools are unavailable outside the aggregate virtual gateway view");
  }
  const args = objectValue(opts.rawArgs, `${opts.toolName} arguments`);

  if (opts.toolName === GATEWAY_SEARCH_TOOL_NAME) {
    const query = args.query;
    if (query !== undefined && typeof query !== "string") {
      throw invalidParams(`${GATEWAY_SEARCH_TOOL_NAME} query must be a string`);
    }
    const limit = searchLimit(args.limit, opts.defaultSearchLimit);
    const catalog = await opts.getAllowedCatalog();
    const matches = searchGatewayToolsBm25(catalog, query ?? "", { limit });
    const tools = matches.map(({ tool, score }) => searchableTool(tool, score));
    const payload = { totalAvailable: catalog.length, returned: tools.length, tools };
    return { content: [{ type: "text", text: JSON.stringify(payload) }] };
  }

  if (opts.toolName === GATEWAY_CALL_TOOL_NAME) {
    const targetName = args.name;
    if (typeof targetName !== "string" || targetName.trim().length === 0) {
      throw invalidParams(`${GATEWAY_CALL_TOOL_NAME} name must be a non-empty string`);
    }
    if (isLazyGatewayVirtualTool(targetName)) {
      throw invalidParams("Recursive lazy gateway virtual tool calls are forbidden");
    }
    const normalizedArgs = objectValue(args.arguments, `${GATEWAY_CALL_TOOL_NAME} target arguments`);
    return opts.invokeTargetTool({
      name: targetName,
      arguments: normalizedArgs,
      ...(opts.rawMeta ? { _meta: opts.rawMeta } : {}),
    });
  }

  throw invalidParams("Unknown lazy gateway virtual tool");
}
