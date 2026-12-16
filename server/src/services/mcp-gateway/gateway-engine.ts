// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/engine/gateway.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
// Central MCP gateway engine (v1): JSON-RPC over streamable HTTP, `<slug>__<tool>` names, agent policy, resumption.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { LATEST_PROTOCOL_VERSION, McpError, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { agents, type Db } from "@paperwork/db";
import { z } from "zod";
import { evaluateAgentMcpAccess, filterAllowedMcpServers, type AgentMcpAccessPolicy } from "../agent-mcp-access-policy.js";
import { secretService } from "../secrets.js";
import type { DropInBridge } from "./dropin-command-bridge.js";
import { executeLazyGatewayTool, hasRealGatewayConnection, isLazyGatewayVirtualTool, LazyGatewayToolError, projectLazyToolsList, resolveLazyToolConfigFromEnv, type LazyToolConfig } from "./lazy-tool-bridge.js";
import { createLegacySessionStore, initializeClient, type LegacySessionStore } from "./legacy-sessions.js";
import { isValidSlug, slugOfExposedName } from "./names.js";
import { redactSecretValues, resolveEnvRefs, resolveHeaderRefs } from "./param-headers.js";
import { createRequestStateCodec } from "./request-state.js";
import { RequestStateError, ResumptionCoordinator, type BeginOutcome } from "./resumption-coordinator.js";
import { listGatewayConnections, type GatewayConnectionRow } from "./store.js";
import type { IndexableGatewayTool } from "./tool-bm25-index.js";
import { UpstreamError, UpstreamPool, type UpstreamPoolOptions, type UpstreamTarget } from "./upstream-pool.js";

export { MAX_REQUEST_BYTES } from "./upstream-pool.js";
export const TOKEN_REVOKED_CODE = -32001;
export const MCP_ACCESS_DENIED_CODE = -32003;
const INVALID_PARAMS = -32602;
const INTERNAL = -32000;
const SERVER_INFO = { name: "paperwork-mcp-gateway", version: "1.0.0" };
const CAPABILITIES = { tools: { listChanged: false }, resources: { listChanged: false } };
const DENY_ALL: AgentMcpAccessPolicy = { mode: "allowlist", servers: [] };
const validMode = (mode: unknown): mode is AgentMcpAccessPolicy["mode"] => mode === "allow_all" || mode === "allowlist" || mode === "denylist";
export type View = { kind: "aggregate" } | { kind: "connection"; slug: string }; export type JsonRpcId = string | number | null;
export interface JsonRpcEnvelope { jsonrpc: "2.0"; id: JsonRpcId; result?: unknown; error?: { code: number; message: string } }
export interface GatewayPrincipal { tokenId: string; companyId: string; agentId: string | null; policy: AgentMcpAccessPolicy | null }
/** `sessionId` is the `mcp-session-id` header value sent by legacy session clients. */
export interface GatewayRequest { principal: GatewayPrincipal; view: View; sessionId?: string | null; body: unknown; signal?: AbortSignal }
/** `newSessionId` is present only when `initialize` created a session (the response `mcp-session-id` header). */
export interface GatewayReply { status: number; body?: JsonRpcEnvelope; newSessionId?: string }
export interface GatewayEngineDeps {
  pool: UpstreamPool; coordinator: ResumptionCoordinator; legacySessions: LegacySessionStore;
  listConnections(companyId: string): Promise<GatewayConnectionRow[]>;
  resolveAgentPolicy(companyId: string, agentId: string | null): Promise<AgentMcpAccessPolicy | null>;
  resolveSecretRef(companyId: string, secretId: string): Promise<string>;
  /** Optional: exposes online endpoints' drop-in commands as virtual `endpoint_<device>__<command>` tools (aggregate view only). */
  dropInBridge?: DropInBridge; lazyTools?: LazyToolConfig;
  sessionIdleMs?: number; now?: () => number; log?: (event: string, detail?: Record<string, unknown>) => void;
}
type ToolCatalog = { tools: IndexableGatewayTool[]; unavailable: string[]; connections: GatewayConnectionRow[] };
type RealCallParams = { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
const optionalId = z.union([z.string(), z.number(), z.null()]).optional();
const requestSchema = z.object({ jsonrpc: z.literal("2.0"), id: optionalId, method: z.string().min(1), params: z.unknown().optional() });
const initializeSchema = z.object({ protocolVersion: z.string(), capabilities: z.record(z.string(), z.unknown()),
  clientInfo: z.object({ name: z.string(), version: z.string() }).passthrough() });
const callParamsSchema = z.object({ name: z.string().min(1), arguments: z.record(z.string(), z.unknown()).optional(),
  _meta: z.object({ requestState: z.string().max(4096).optional() }).optional() }).passthrough();
const rpcResult = (id: JsonRpcId, result: unknown): JsonRpcEnvelope => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: JsonRpcId, code: number, message: string): JsonRpcEnvelope => ({ jsonrpc: "2.0", id, error: { code, message } });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** `undefined` → aggregate; a slug path segment (or `connection:<slug>`) → connection view; else invalid. */
export function parseView(raw: string | undefined): View | null {
  if (raw === undefined || raw === "" || raw === "aggregate") return { kind: "aggregate" };
  const slug = raw.startsWith("connection:") ? raw.slice("connection:".length) : raw;
  return isValidSlug(slug) ? { kind: "connection", slug } : null;
}
export const viewKey = (view: View): string => (view.kind === "aggregate" ? "aggregate" : `connection:${view.slug}`);
const failCode = (error: unknown): string => error instanceof UpstreamError ? error.code : error instanceof McpError ? `mcp_${error.code}`
  : error instanceof RequestStateError ? error.code : "upstream_failed";
/** Upstream failures become JSON-RPC errors with every resolved secret value redacted. */
function upstreamFailure(error: unknown, secrets: string[]): { code: number; message: string } {
  const message = redactSecretValues(error instanceof Error ? error.message : String(error), secrets).slice(0, 300);
  if (error instanceof McpError) return { code: error.code === INVALID_PARAMS ? INVALID_PARAMS : INTERNAL, message };
  if (error instanceof RequestStateError || error instanceof UpstreamError) return { code: INTERNAL, message: `${failCode(error)}: ${message}` };
  return { code: INTERNAL, message: error instanceof Error && error.name === "AbortError" ? "Upstream call cancelled" : message };
}
function toolContent(result: unknown, requestState: string) {
  const value = isRecord(result) ? result : { content: [{ type: "text", text: JSON.stringify(result) }] };
  return { ...value, _meta: { ...(isRecord(value._meta) ? value._meta : {}), requestState } };
}
/** `agents.adapterConfig.mcpAccessPolicy`; anything malformed fails closed to a deny-all allowlist. */
export function parseAgentMcpPolicy(value: unknown): AgentMcpAccessPolicy {
  if (!isRecord(value)) return DENY_ALL;
  const { mode, servers } = value as { mode?: unknown; servers?: unknown[] };
  const validServers = Array.isArray(servers) && servers.every((server) => typeof server === "string");
  return validMode(mode) && validServers ? { mode, servers } : DENY_ALL;
}
/** Fail-closed: explicit gateway key, else the secrets master key, else null (gateway disabled). */
export function resolveGatewayStateKey(env: NodeJS.ProcessEnv): Buffer | null {
  for (const name of ["PAPERWORK_MCP_GATEWAY_STATE_KEY", "PAPERWORK_SECRETS_MASTER_KEY", "PAPERCLIP_SECRETS_MASTER_KEY"]) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const decoded = /^[A-Fa-f0-9]{64}$/u.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64").length === 32 ? Buffer.from(raw, "base64") : Buffer.from(raw, "utf8");
    return decoded.length === 32 ? decoded : null;
  }
  return null;
}

export class GatewayEngine {
  private readonly now: () => number; private readonly sessionIdleMs: number; private readonly lazyTools: LazyToolConfig;
  constructor(private readonly deps: GatewayEngineDeps) {
    this.now = deps.now ?? Date.now;
    this.sessionIdleMs = deps.sessionIdleMs ?? 30 * 60_000;
    this.lazyTools = deps.lazyTools ?? resolveLazyToolConfigFromEnv();
  }
  async handle(req: GatewayRequest): Promise<GatewayReply> {
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) return { status: 400, body: rpcError(null, -32600, "Invalid Request") };
    const { id, method, params } = parsed.data;
    if (id === undefined) return { status: 202 }; // notification
    if (method === "initialize") return this.initialize(req, id, params);
    if (req.sessionId && !(await this.session(req))) return { status: 404, body: rpcError(id, INTERNAL, "Session not found") };
    if (method === "ping") return { status: 200, body: rpcResult(id, {}) };
    if (method === "notifications/initialized") return { status: 202 };
    if (method === "tools/list") return this.toolsList(req, id);
    if (method === "tools/call") return this.toolsCall(req, id, params);
    if (method === "resources/list") return this.resourcesList(req, id);
    return { status: 200, body: rpcError(id, -32601, "Method not found") };
  }
  /** Ends a legacy session (streamable-HTTP `DELETE` carrying `mcp-session-id`). */
  async endSession(req: GatewayRequest): Promise<void> { if (req.sessionId && (await this.session(req, false))) await this.deps.legacySessions.drop(req.sessionId); }
  /** Sessions are bound to the same company AND token; unknown or foreign ids are "not found". */
  private async session(req: GatewayRequest, touch = true) {
    const { sessionId, principal } = req;
    if (!sessionId) return null;
    const record = await this.deps.legacySessions.find(sessionId);
    if (!record || record.companyId !== principal.companyId || record.tokenId !== principal.tokenId) return null;
    if (touch) {
      const at = this.now();
      await this.deps.legacySessions.touch(sessionId, at).catch(() => undefined);
      await this.deps.legacySessions.sweep(at - this.sessionIdleMs).catch(() => undefined);
    }
    return record;
  }
  private async initialize(req: GatewayRequest, id: JsonRpcId, params: unknown): Promise<GatewayReply> {
    const parsed = initializeSchema.safeParse(params);
    const client = initializeClient(params); // rejects invalid shape or > 16 KiB of client info
    if (!parsed.success || !client) return { status: 200, body: rpcError(id, INVALID_PARAMS, "Invalid initialize params or client info exceeds 16 KiB") };
    const { principal } = req;
    const existing = req.sessionId ? await this.session(req) : null;
    const sessionId = req.sessionId ?? randomUUID();
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(parsed.data.protocolVersion) ? parsed.data.protocolVersion : LATEST_PROTOCOL_VERSION;
    await this.deps.legacySessions.save(sessionId, { companyId: principal.companyId, tokenId: principal.tokenId, viewKey: viewKey(req.view), protocolVersion,
      capabilities: client.capabilities, clientInfo: client.clientInfo, lastUsed: this.now() });
    const body = rpcResult(id, { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO });
    return existing ? { status: 200, body } : { status: 200, body, newSessionId: sessionId };
  }
  /** Enabled, non-deleted connections of the company, narrowed by the agent policy and the view. */
  private async allowedConnections(req: GatewayRequest): Promise<GatewayConnectionRow[]> {
    const rows = (await this.deps.listConnections(req.principal.companyId)).filter((row) => row.enabled);
    const allowed = filterAllowedMcpServers(rows.map((row) => ({ name: row.slug, row })), req.principal.policy ?? undefined).map((entry) => entry.row);
    const slug = req.view.kind === "connection" ? req.view.slug : null;
    return allowed.filter((row) => slug === null || row.slug === slug);
  }
  /** Resolves `company_secrets` refs into in-memory header/env values, then acquires the pooled client. */
  private async upstream(req: GatewayRequest, row: GatewayConnectionRow) {
    const { companyId } = req.principal;
    const ref = (secretId: string) => this.deps.resolveSecretRef(companyId, secretId);
    const [headers, env] = await Promise.all([resolveHeaderRefs(row.headerSecretRefsJson, ref), resolveEnvRefs(row.envSecretRefsJson, ref)]);
    return this.deps.pool.acquire({ id: row.id, slug: row.slug, companyId, transport: row.transport, endpointUrl: row.endpointUrl,
      command: row.command, args: row.argsJson, headers, env });
  }
  /** Collects the exact policy-allowed upstream + drop-in catalog used by both `tools/list` and lazy search. */
  private async catalog(req: GatewayRequest): Promise<ToolCatalog> {
    const connections = await this.allowedConnections(req);
    const tools: IndexableGatewayTool[] = [];
    const unavailable: string[] = [];
    for (const row of connections) {
      try {
        const upstream = await this.upstream(req, row);
        for (const tool of await upstream.tools()) tools.push({ name: upstream.names.name(tool.name),
          description: tool.description, inputSchema: tool.inputSchema, ...(isRecord(tool._meta) ? { _meta: tool._meta } : {}) });
      } catch (error) {
        unavailable.push(row.slug); this.deps.log?.("upstream-unavailable", { slug: row.slug, code: failCode(error) });
      }
    }
    const bridge = this.deps.dropInBridge;
    if (bridge && req.view.kind === "aggregate") {
      try { tools.push(...(await bridge.listTools(req.principal)) as IndexableGatewayTool[]); } catch {
        unavailable.push("endpoint");
        this.deps.log?.("upstream-unavailable", { slug: "endpoint", code: "dropin_list_failed" });
      }
    }
    return { tools, unavailable, connections };
  }
  /** Lists `<slug>__<tool>` for every reachable connection; unreachable ones are reported in `_meta.unavailable`. */
  private async toolsList(req: GatewayRequest, id: JsonRpcId): Promise<GatewayReply> {
    const catalog = await this.catalog(req);
    const tools = projectLazyToolsList({ allTools: catalog.tools, viewKind: req.view.kind,
      hasRealGatewaySlug: hasRealGatewayConnection(catalog.connections), config: this.lazyTools });
    const meta = catalog.unavailable.length ? { _meta: { unavailable: catalog.unavailable } } : {};
    return { status: 200, body: rpcResult(id, { tools, ...meta }) };
  }
  private async toolsCall(req: GatewayRequest, id: JsonRpcId, params: unknown): Promise<GatewayReply> {
    const parsed = callParamsSchema.safeParse(params);
    if (!parsed.success) return { status: 200, body: rpcError(id, INVALID_PARAMS, "Invalid tools/call params") };
    const connections = await this.allowedConnections(req);
    const hasRealGatewaySlug = hasRealGatewayConnection(connections);
    if (isLazyGatewayVirtualTool(parsed.data.name) && !hasRealGatewaySlug) {
      try {
        const result = await executeLazyGatewayTool({ toolName: parsed.data.name, rawArgs: parsed.data.arguments,
          rawMeta: parsed.data._meta as Record<string, unknown> | undefined, viewKind: req.view.kind, hasRealGatewaySlug,
          defaultSearchLimit: this.lazyTools.defaultSearchLimit, getAllowedCatalog: async () => (await this.catalog(req)).tools,
          invokeTargetTool: async (target) => {
            const inner = await this.callRealTool(req, id, target, connections);
            if (inner.error) throw new LazyGatewayToolError(inner.error.code, inner.error.message);
            return inner.result;
          } });
        return { status: 200, body: rpcResult(id, result) };
      } catch (error) {
        if (error instanceof LazyGatewayToolError) return { status: 200, body: rpcError(id, error.code, error.message) };
        throw error;
      }
    }
    return { status: 200, body: await this.callRealTool(req, id, parsed.data, connections) };
  }
  /** Executes a non-lazy exposed tool through drop-in dispatch or the upstream ACL/resumption/redaction path. */
  private async callRealTool(req: GatewayRequest, id: JsonRpcId, params: RealCallParams, preloaded?: readonly GatewayConnectionRow[]): Promise<JsonRpcEnvelope> {
    const { principal } = req;
    const slug = slugOfExposedName(params.name);
    const connections = preloaded ?? await this.allowedConnections(req);
    const bridge = this.deps.dropInBridge; // a real connection that owns the slug always wins over the virtual endpoint namespace
    if (bridge?.owns(params.name) && req.view.kind === "aggregate" && !connections.some((row) => row.slug === slug)) {
      const out = await bridge.call(principal, params.name, params.arguments ?? {}, req.signal);
      return out.error ? rpcError(id, out.error.code, out.error.message) : rpcResult(id, out.result);
    }
    const decision = slug ? evaluateAgentMcpAccess(principal.policy, slug) : { allowed: false, reason: "invalid_server_name" };
    if (!decision.allowed || (req.view.kind === "connection" && req.view.slug !== slug)) {
      return rpcError(id, decision.allowed ? INVALID_PARAMS : MCP_ACCESS_DENIED_CODE,
        decision.allowed ? "Tool not found in this view" : `MCP access denied: ${decision.reason}`);
    }
    const row = connections.find((candidate) => candidate.slug === slug);
    if (!row) return rpcError(id, INVALID_PARAMS, "Unknown connection");
    const key = { connection: slug, name: params.name, arguments: params.arguments ?? {} };
    let outcome: BeginOutcome;
    try {
      const requestState = typeof params._meta?.requestState === "string" ? params._meta.requestState : undefined;
      outcome = this.deps.coordinator.begin(principal.tokenId, "tools/call", key, requestState);
    } catch (error) {
      if (error instanceof RequestStateError) return rpcError(id, INVALID_PARAMS, `requestState rejected: ${error.code}`);
      throw error;
    }
    const parked = outcome.kind === "park" ? outcome.wait(req.signal) : null; // attach before any await: a fast-settling live call must not be missed
    const secrets = Object.values({ ...row.headerSecretRefsJson, ...row.envSecretRefsJson })
      .map((secretId) => this.deps.resolveSecretRef(principal.companyId, secretId).catch(() => ""));
    try {
      const upstream = await this.upstream(req, row);
      await upstream.tools(); // a fresh pooled client starts with an empty name registry; populate before reverse dispatch
      if (outcome.kind === "resend") return rpcResult(id, toolContent(outcome.result, outcome.seal()));
      if (parked) { // a null settle (live call failed, not aborted) falls through to one fresh relay
        const settled = await parked;
        if (settled) return rpcResult(id, toolContent(settled.result, settled.seal()));
        if (req.signal?.aborted) return rpcError(id, INTERNAL, "Request cancelled");
      }
      const upstreamName = upstream.names.resolve(params.name) ?? params.name;
      const result = await this.deps.coordinator.relay(principal.tokenId, "tools/call", key, (signal) => upstream.callTool(upstreamName, params.arguments, signal));
      return rpcResult(id, toolContent(result, outcome.seal()));
    } catch (error) {
      const failure = upstreamFailure(error, (await Promise.all(secrets)).filter((value) => value.length > 0));
      return rpcError(id, failure.code, failure.message);
    }
  }
  private async resourcesList(req: GatewayRequest, id: JsonRpcId): Promise<GatewayReply> {
    const resources: Array<{ uri: string; name: string }> = [];
    for (const row of await this.allowedConnections(req)) {
      try {
        const upstream = await this.upstream(req, row);
        for (const resource of await upstream.listResources(req.signal)) resources.push({ uri: upstream.names.id(resource.uri), name: `${row.slug}__${resource.name}` });
      } catch (error) {
        this.deps.log?.("upstream-unavailable", { slug: row.slug, code: failCode(error) });
      }
    }
    return { status: 200, body: rpcResult(id, { resources }) };
  }
}

/** Production wiring: Drizzle stores, `company_secrets` refs, per-agent policy from `agents.adapterConfig`. */
export function createGatewayEngine(db: Db, opts: { stateKey: Buffer; egress?: UpstreamPoolOptions; dropInBridge?: DropInBridge; lazyTools?: LazyToolConfig }): GatewayEngine {
  const resolveSecretRef = (companyId: string, secretId: string) => secretService(db).resolveSecretValue(companyId, secretId, "latest");
  return new GatewayEngine({
    pool: new UpstreamPool(opts.egress),
    coordinator: new ResumptionCoordinator({ codec: createRequestStateCodec({ secretKey: opts.stateKey }) }),
    legacySessions: createLegacySessionStore(db),
    listConnections: (companyId) => listGatewayConnections(db, companyId),
    resolveAgentPolicy: async (companyId, agentId) => {
      if (!agentId) return null;
      const [agent] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId))).limit(1);
      return parseAgentMcpPolicy(agent?.adapterConfig?.mcpAccessPolicy);
    },
    resolveSecretRef,
    dropInBridge: opts.dropInBridge,
    lazyTools: opts.lazyTools,
  });
}
