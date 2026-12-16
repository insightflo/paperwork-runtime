import { describe, expect, it, vi } from "vitest";
import {
  executeLazyGatewayTool,
  GATEWAY_CALL_TOOL_NAME,
  GATEWAY_SEARCH_TOOL_NAME,
  isLazyGatewayVirtualTool,
  projectLazyToolsList,
  resolveLazyToolConfigFromEnv,
  shouldActivateLazyMode,
} from "../services/mcp-gateway/lazy-tool-bridge.js";
import type { IndexableGatewayTool } from "../services/mcp-gateway/tool-bm25-index.js";

type ExecOpts = Parameters<typeof executeLazyGatewayTool>[0];
type SearchPayload = { totalAvailable: number; returned: number; tools: Array<Record<string, unknown>> };

const tool = (
  name: string,
  description = `${name} description`,
  extra: Partial<IndexableGatewayTool> = {},
): IndexableGatewayTool => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
  ...extra,
});
const catalogOf = (count: number) => Array.from({ length: count }, (_, index) => tool(`server_${index}__tool`));
const execute = (overrides: Partial<ExecOpts> = {}) => executeLazyGatewayTool({
  toolName: GATEWAY_SEARCH_TOOL_NAME,
  rawArgs: { query: "" },
  viewKind: "aggregate",
  hasRealGatewaySlug: false,
  getAllowedCatalog: async () => [],
  invokeTargetTool: async () => ({}),
  ...overrides,
});
const search = async (catalog: readonly IndexableGatewayTool[], query: string, limit?: number) => {
  const result = await execute({ rawArgs: { query, ...(limit === undefined ? {} : { limit }) }, getAllowedCatalog: async () => catalog });
  const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
  return JSON.parse(text) as SearchPayload;
};
const activation = (totalTools: number, overrides: Partial<Parameters<typeof shouldActivateLazyMode>[0]> = {}) => ({
  viewKind: "aggregate" as const,
  totalTools,
  hasRealGatewaySlug: false,
  config: {},
  ...overrides,
});

describe("lazy gateway activation and projection", () => {
  it("keeps <=15 tools eager and projects only virtual tools over the threshold", () => {
    expect(shouldActivateLazyMode(activation(15))).toBe(false);
    expect(shouldActivateLazyMode(activation(16))).toBe(true);
    expect(isLazyGatewayVirtualTool(GATEWAY_SEARCH_TOOL_NAME)).toBe(true);
    expect(isLazyGatewayVirtualTool(GATEWAY_CALL_TOOL_NAME)).toBe(true);
    expect(isLazyGatewayVirtualTool("gateway__search_tools_extra")).toBe(false);

    const eagerTools = catalogOf(15);
    expect(projectLazyToolsList({ allTools: eagerTools, ...activation(eagerTools.length) })).toBe(eagerTools);
    const lazyTools = catalogOf(16);
    const projected = projectLazyToolsList({ allTools: lazyTools, ...activation(lazyTools.length) });
    expect(projected.map((entry) => entry.name)).toEqual([GATEWAY_SEARCH_TOOL_NAME, GATEWAY_CALL_TOOL_NAME]);
  });

  it("keeps connection views eager and refuses direct virtual execution there", async () => {
    const tools = catalogOf(16);
    const connection = activation(tools.length, { viewKind: "connection" });
    expect(shouldActivateLazyMode(connection)).toBe(false);
    expect(projectLazyToolsList({ allTools: tools, ...connection })).toBe(tools);
    await expect(execute({ viewKind: "connection" })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("aggregate"),
    });
  });

  it("yields the gateway namespace to a real slug=gateway connection", async () => {
    const tools = catalogOf(16);
    const collision = activation(tools.length, { hasRealGatewaySlug: true });
    expect(shouldActivateLazyMode(collision)).toBe(false);
    expect(projectLazyToolsList({ allTools: tools, ...collision })).toBe(tools);
    await expect(execute({ hasRealGatewaySlug: true })).rejects.toMatchObject({ code: -32602 });
  });

  it("normalizes pinned slugs and exposes matching pinned tools beside the virtual pair", () => {
    const pinned = tool("paperwork_collab__ask", "Ask the collaboration server");
    const other = tool("paperwork__ask", "A different server tool");
    const allTools = [pinned, other, ...catalogOf(14)];
    const projected = projectLazyToolsList({
      allTools,
      ...activation(allTools.length, { config: { pinnedSlugs: ["paperwork-collab"] } }),
    });
    expect(projected.map((entry) => entry.name)).toEqual([
      "paperwork_collab__ask",
      GATEWAY_SEARCH_TOOL_NAME,
      GATEWAY_CALL_TOOL_NAME,
    ]);
    expect(resolveLazyToolConfigFromEnv({
      PAPERWORK_MCP_GATEWAY_PINNED_SLUGS: "paperwork-collab",
    }).pinnedSlugs).toEqual(["paperwork_collab"]);
    expect(resolveLazyToolConfigFromEnv({}).threshold).toBe(15);
    expect(resolveLazyToolConfigFromEnv({ PAPERWORK_MCP_GATEWAY_LAZY_THRESHOLD: "0" }).enabled).toBe(false);
  });
});

describe("executeLazyGatewayTool", () => {
  it("preserves endpoint_* tools, input schemas, and _meta.unavailable in search results", async () => {
    const endpoint = tool("endpoint_alpha__status", "Read device status", {
      inputSchema: { type: "object", properties: { verbose: { type: "boolean" } }, required: ["verbose"] },
      _meta: { unavailable: ["endpoint"] },
    });
    const payload = await search([endpoint], "status", 1);
    expect(payload.totalAvailable).toBe(1);
    expect(payload.returned).toBe(1);
    expect(payload.tools[0]).toMatchObject({
      name: endpoint.name,
      description: endpoint.description,
      inputSchema: endpoint.inputSchema,
      _meta: endpoint._meta,
    });
  });

  it("never reintroduces denied servers because search reads only the allowed catalog", async () => {
    const allowed = tool("allowed__search_docs", "Search documentation");
    const getAllowedCatalog = vi.fn(async () => [allowed]);
    const result = await execute({ rawArgs: { query: "docs" }, getAllowedCatalog });
    const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
    const payload = JSON.parse(text) as SearchPayload;
    expect(getAllowedCatalog).toHaveBeenCalledTimes(1);
    expect(payload.tools.map((entry) => entry.name)).toEqual(["allowed__search_docs"]);
    expect(payload.tools.map((entry) => entry.name)).not.toContain("denied__search_docs");
  });

  it("normalizes null arguments and forwards _meta.requestState to the real dispatcher", async () => {
    const invokeTargetTool: ExecOpts["invokeTargetTool"] = vi.fn(async (params) => ({ echo: params }));
    const rawMeta = { requestState: "request-state-token", trace: { id: 7 } };
    const result = await execute({
      toolName: GATEWAY_CALL_TOOL_NAME,
      rawArgs: { name: "github__create_issue", arguments: null },
      rawMeta,
      invokeTargetTool,
    });
    expect(invokeTargetTool).toHaveBeenCalledWith({
      name: "github__create_issue",
      arguments: {},
      _meta: rawMeta,
    });
    expect(result).toEqual({
      echo: { name: "github__create_issue", arguments: {}, _meta: rawMeta },
    });
  });

  it("blocks recursive virtual calls and non-plain target arguments before dispatch", async () => {
    for (const targetName of [GATEWAY_CALL_TOOL_NAME, GATEWAY_SEARCH_TOOL_NAME]) {
      const invokeTargetTool = vi.fn(async () => ({}));
      await expect(execute({
        toolName: GATEWAY_CALL_TOOL_NAME,
        rawArgs: { name: targetName },
        invokeTargetTool,
      })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("Recursive") });
      expect(invokeTargetTool).not.toHaveBeenCalled();
    }
    const invokeTargetTool = vi.fn(async () => ({}));
    await expect(execute({
      toolName: GATEWAY_CALL_TOOL_NAME,
      rawArgs: { name: "github__create_issue", arguments: [] },
      invokeTargetTool,
    })).rejects.toMatchObject({ code: -32602 });
    expect(invokeTargetTool).not.toHaveBeenCalled();
  });
});
