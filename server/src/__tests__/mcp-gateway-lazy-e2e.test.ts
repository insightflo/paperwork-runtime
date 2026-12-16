import { describe, expect, it } from "vitest";
import { evaluateAgentMcpAccess, type AgentMcpAccessPolicy } from "../services/agent-mcp-access-policy.js";
import type { DropInBridge } from "../services/mcp-gateway/dropin-command-bridge.js";
import { GatewayEngine, type GatewayRequest, type View } from "../services/mcp-gateway/gateway-engine.js";
import { GATEWAY_CALL_TOOL_NAME, GATEWAY_SEARCH_TOOL_NAME, type LazyToolConfig } from "../services/mcp-gateway/lazy-tool-bridge.js";
import { createMemoryLegacySessionStore } from "../services/mcp-gateway/legacy-sessions.js";
import { namesOf } from "../services/mcp-gateway/names.js";
import { createRequestStateCodec } from "../services/mcp-gateway/request-state.js";
import { ResumptionCoordinator } from "../services/mcp-gateway/resumption-coordinator.js";
import type { GatewayConnectionRow } from "../services/mcp-gateway/store.js";
import type { IndexableGatewayTool } from "../services/mcp-gateway/tool-bm25-index.js";
import type { PooledUpstream, UpstreamPool } from "../services/mcp-gateway/upstream-pool.js";

const KEY = Buffer.alloc(32, 7);
const CO = "co-1";
const INVALID_PARAMS = -32602;
const MCP_ACCESS_DENIED = -32003;
const allow = (...servers: string[]): AgentMcpAccessPolicy => ({ mode: "allowlist", servers });
const AGGREGATE: View = { kind: "aggregate" };

type Spec = IndexableGatewayTool;
type ToolMap = Record<string, Spec[]>;
type SearchPayload = { totalAvailable: number; returned: number; tools: Array<Record<string, unknown>> };
const spec = (name: string, extra: Partial<Spec> = {}): Spec => ({
  name,
  description: `${name} description`,
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
  ...extra,
});
const many = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => spec(`${prefix}${index}`));
const endpointTool = (): Spec => ({ name: "endpoint_dev__status", description: "Read device status", inputSchema: { type: "object", properties: {} } });
const resultOf = (reply: Awaited<ReturnType<GatewayEngine["handle"]>>) => reply.body?.result as { tools?: Array<{ name: string }>; _meta?: Record<string, unknown>; content?: Array<{ text: string }>; [key: string]: unknown };
const namesIn = (reply: Awaited<ReturnType<GatewayEngine["handle"]>>) => (resultOf(reply).tools ?? []).map((tool) => tool.name);
const searchPayload = (reply: Awaited<ReturnType<GatewayEngine["handle"]>>) => JSON.parse(resultOf(reply).content?.[0]?.text ?? "{}") as SearchPayload;

function lazyCatalog(): ToolMap {
  return {
    paperwork_collab: [spec("ask"), ...many("core", 5)],
    alpha: [spec("search_docs", { description: "Search documentation", inputSchema: { type: "object", properties: { terms: { type: "string" } }, required: ["terms"] }, _meta: { owner: "search" } }), ...many("alpha", 5)],
    beta: [spec("search_docs"), ...many("beta", 5)],
  };
}

function fixture(toolMap: ToolMap, opts: {
  policy: AgentMcpAccessPolicy | null;
  lazyTools?: LazyToolConfig;
  unavailable?: readonly string[];
  dropIn?: boolean;
}) {
  const rows = Object.keys(toolMap).map((slug, index) => ({ id: `c${index}`, slug, enabled: true, transport: "http", endpointUrl: `https://${slug}.example`, command: null, argsJson: [], headerSecretRefsJson: {}, envSecretRefsJson: {} })) as GatewayConnectionRow[];
  const calls: Array<{ slug: string; name: string; args: unknown }> = [];
  const pool = {
    acquire: async (target: { slug: string }): Promise<PooledUpstream> => {
      if (opts.unavailable?.includes(target.slug)) throw new Error("offline");
      const names = namesOf(target.slug);
      return {
        names,
        tools: async () => {
          const tools = (toolMap[target.slug] ?? []).map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, ...(tool._meta ? { _meta: tool._meta } : {}) }));
          names.register(tools.map((tool) => tool.name));
          return tools;
        },
        callTool: async (name: string, args: unknown) => {
          calls.push({ slug: target.slug, name, args });
          return { content: [{ type: "text", text: `${target.slug}:${name}` }] };
        },
        listResources: async () => [],
        close: async () => undefined,
      } as PooledUpstream;
    },
  } as unknown as UpstreamPool;
  const endpoint = endpointTool();
  const dropInBridge: DropInBridge = {
    owns: (name) => name.startsWith("endpoint_dev__"),
    listTools: async (principal) => evaluateAgentMcpAccess(principal.policy, "endpoint_dev").allowed ? [endpoint] : [],
    call: async () => ({ result: { content: [{ type: "text", text: "endpoint:ok" }] } }),
  };
  const engine = new GatewayEngine({
    pool,
    coordinator: new ResumptionCoordinator({ codec: createRequestStateCodec({ secretKey: KEY }), sweepIntervalMs: 0 }),
    legacySessions: createMemoryLegacySessionStore(),
    listConnections: async () => rows,
    resolveAgentPolicy: async () => opts.policy,
    resolveSecretRef: async () => "",
    ...(opts.dropIn ? { dropInBridge } : {}),
    ...(opts.lazyTools ? { lazyTools: opts.lazyTools } : {}),
  });
  const principal: GatewayRequest["principal"] = { tokenId: "tok", companyId: CO, agentId: "a1", policy: opts.policy };
  const call = (method: string, params?: unknown, view: View = AGGREGATE) => engine.handle({ principal, view, body: { jsonrpc: "2.0", id: 1, method, params } });
  return { call, calls };
}

describe("GatewayEngine lazy tool end-to-end JSON-RPC behavior", () => {
  it("keeps catalogs at or below the threshold eager with no virtual tools", async () => {
    const fx = fixture({ alpha: many("tool", 4) }, { policy: allow("alpha") });
    const list = await fx.call("tools/list");
    expect(namesIn(list)).toEqual(["alpha__tool0", "alpha__tool1", "alpha__tool2", "alpha__tool3"]);
    expect(namesIn(list)).not.toContain(GATEWAY_SEARCH_TOOL_NAME);
    expect(namesIn(list)).not.toContain(GATEWAY_CALL_TOOL_NAME);
  });

  it("projects only normalized pinned tools plus the virtual pair while preserving top-level unavailable metadata", async () => {
    const fx = fixture({ ...lazyCatalog(), down: many("down", 6) }, {
      policy: allow("paperwork_collab", "alpha", "beta", "endpoint_dev", "down"),
      lazyTools: { pinnedSlugs: ["paperwork-collab"], threshold: 15 },
      unavailable: ["down"],
      dropIn: true,
    });
    const list = resultOf(await fx.call("tools/list"));
    expect((list.tools ?? []).map((tool) => tool.name)).toEqual([
      "paperwork_collab__ask", "paperwork_collab__core0", "paperwork_collab__core1", "paperwork_collab__core2",
      "paperwork_collab__core3", "paperwork_collab__core4", GATEWAY_SEARCH_TOOL_NAME, GATEWAY_CALL_TOOL_NAME,
    ]);
    expect(list._meta?.unavailable).toEqual(["down"]);
  });

  it("searches only the policy-allowed catalog with BM25 order, original inputSchema, and tool _meta", async () => {
    const fx = fixture(lazyCatalog(), {
      policy: allow("paperwork_collab", "alpha", "endpoint_dev"),
      lazyTools: { threshold: 15, defaultSearchLimit: 5 },
      dropIn: true,
    });
    const reply = await fx.call("tools/call", { name: GATEWAY_SEARCH_TOOL_NAME, arguments: { query: "documentation" } });
    expect(reply.body?.error).toBeUndefined();
    const payload = searchPayload(reply);
    expect(payload.totalAvailable).toBe(13);
    expect(payload.returned).toBeLessThanOrEqual(5);
    expect(payload.tools[0]?.name).toBe("alpha__search_docs");
    expect(payload.tools[0]?.inputSchema).toEqual({ type: "object", properties: { terms: { type: "string" } }, required: ["terms"] });
    expect(payload.tools[0]?._meta).toEqual({ owner: "search" });
    expect(payload.tools.map((tool) => tool.name)).not.toContain("beta__search_docs");
    expect(payload.tools.some((tool) => String(tool.name).startsWith("beta__"))).toBe(false);
    const defaulted = await fx.call("tools/call", { name: GATEWAY_SEARCH_TOOL_NAME, arguments: { query: "description" } });
    expect(searchPayload(defaulted).returned).toBe(5);
  });

  it("calls an allowed upstream tool through the lazy facade with argument normalization and resumption state", async () => {
    const fx = fixture({ alpha: [spec("echo"), ...many("alpha", 5)], beta: [spec("echo"), ...many("beta", 5)] }, {
      policy: allow("alpha", "endpoint_dev"),
      lazyTools: { threshold: 3 },
      dropIn: true,
    });
    const args = { name: "alpha__echo", arguments: null };
    const first = await fx.call("tools/call", { name: GATEWAY_CALL_TOOL_NAME, arguments: args });
    expect(first.body?.error).toBeUndefined();
    expect(resultOf(first).content?.[0]?.text).toBe("alpha:echo");
    expect(fx.calls[0]).toEqual({ slug: "alpha", name: "echo", args: {} });
    const requestState = (resultOf(first)._meta as Record<string, unknown> | undefined)?.requestState;
    expect(typeof requestState).toBe("string");
    const resent = await fx.call("tools/call", { name: GATEWAY_CALL_TOOL_NAME, arguments: args, _meta: { requestState } });
    expect(resent.body?.error).toBeUndefined();
    expect(fx.calls).toHaveLength(1);
    const recursive = await fx.call("tools/call", { name: GATEWAY_CALL_TOOL_NAME, arguments: { name: GATEWAY_SEARCH_TOOL_NAME } });
    expect(recursive.body?.error?.code).toBe(INVALID_PARAMS);
    const denied = await fx.call("tools/call", { name: GATEWAY_CALL_TOOL_NAME, arguments: { name: "beta__echo" } });
    expect(denied.body?.error?.code).toBe(MCP_ACCESS_DENIED);
    const endpoint = await fx.call("tools/call", { name: GATEWAY_CALL_TOOL_NAME, arguments: { name: "endpoint_dev__status" } });
    expect(resultOf(endpoint).content?.[0]?.text).toBe("endpoint:ok");
  });

  it("keeps a single-connection view eager and blocks virtual view escape with -32602", async () => {
    const fx = fixture({ alpha: many("tool", 16), beta: many("tool", 6) }, { policy: allow("alpha", "beta") });
    const view: View = { kind: "connection", slug: "alpha" };
    const list = await fx.call("tools/list", undefined, view);
    expect(namesIn(list)).toHaveLength(16);
    expect(namesIn(list).every((name) => name.startsWith("alpha__"))).toBe(true);
    for (const name of [GATEWAY_SEARCH_TOOL_NAME, GATEWAY_CALL_TOOL_NAME]) {
      const reply = await fx.call("tools/call", { name, arguments: {} }, view);
      expect(reply.body?.error?.code).toBe(INVALID_PARAMS);
    }
  });

  it("lets a real slug=gateway connection own the gateway namespace on list and call", async () => {
    const fx = fixture({
      gateway: [spec("search_tools", { description: "real upstream search" }), spec("call_tool")],
      alpha: many("tool", 16),
    }, { policy: allow("gateway", "alpha"), lazyTools: { threshold: 2 } });
    const list = resultOf(await fx.call("tools/list"));
    expect((list.tools ?? []).some((tool) => tool.name === "alpha__tool0")).toBe(true);
    expect((list.tools ?? []).find((tool) => tool.name === GATEWAY_SEARCH_TOOL_NAME)?.description).toBe("real upstream search");
    const reply = await fx.call("tools/call", { name: GATEWAY_SEARCH_TOOL_NAME, arguments: { query: "x" } });
    expect(reply.body?.error).toBeUndefined();
    expect(resultOf(reply).content?.[0]?.text).toBe("gateway:search_tools");
    expect(fx.calls).toContainEqual({ slug: "gateway", name: "search_tools", args: { query: "x" } });
  });
});
