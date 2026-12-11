import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { errorHandler } from "../middleware/index.js";
import { mcpGatewayRoutes, type GatewayAdminStore } from "../routes/mcp-gateway.js";
import {
  GatewayEngine, TOKEN_REVOKED_CODE, type GatewayConnectionRow, type GatewayPrincipal, type GatewayReply, type JsonRpcEnvelope,
} from "../services/mcp-gateway/gateway-engine.js";
import { createMemoryLegacySessionStore, LEGACY_SESSION_LIMIT, MAX_INIT_CLIENT_BYTES } from "../services/mcp-gateway/legacy-sessions.js";
import { createRequestStateCodec } from "../services/mcp-gateway/request-state.js";
import { ResumptionCoordinator } from "../services/mcp-gateway/resumption-coordinator.js";
import { UpstreamPool } from "../services/mcp-gateway/upstream-pool.js";

const CO = "co-1";
const KEY = Buffer.alloc(32, 9);
const text = (reply: GatewayReply): string => (reply.body?.result as { content: Array<{ text: string }> }).content[0]!.text;
const until = async (ok: () => boolean): Promise<void> => { for (let i = 0; i < 400 && !ok(); i += 1) await new Promise((r) => setTimeout(r, 5)); expect(ok()).toBe(true); };

/** Deterministic upstream built only on the SDK server: stateless streamable HTTP over 127.0.0.1:0. */
interface Upstream { url: string; runs: { echo: number; slow: number }; release(): void; close(): Promise<void> }
async function startUpstream(label: string): Promise<Upstream> {
  const runs = { echo: 0, slow: 0 };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const build = (): McpServer => {
    const server = new McpServer({ name: `loopback-${label}`, version: "1.0.0" });
    server.registerTool("echo", { description: "echo", inputSchema: { msg: z.string() } }, async ({ msg }) => {
      runs.echo += 1;
      return { content: [{ type: "text", text: `${label}:${msg}` }] };
    });
    server.registerTool("slow", { description: "blocks until released", inputSchema: {} }, async () => {
      runs.slow += 1;
      await gate;
      return { content: [{ type: "text", text: `${label}:slow-done` }] };
    });
    return server;
  };
  const http: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => void transport.close());
        await build().connect(transport);
        await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
      })();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/mcp`, runs, release, close: () => new Promise((resolve) => { http.closeAllConnections(); http.close(() => resolve()); }) };
}

const row = (slug: string, url: string): GatewayConnectionRow => ({
  id: `id-${slug}`, companyId: CO, slug, displayName: slug, transport: "http", endpointUrl: url, command: null, argsJson: [],
  headerSecretRefsJson: {}, envSecretRefsJson: {}, sourceCli: null, enabled: true, createdAt: new Date(0), updatedAt: new Date(0), deletedAt: null,
} as GatewayConnectionRow);

let alpha: Upstream; let beta: Upstream; let pool: UpstreamPool; let coordinator: ResumptionCoordinator;
let engine: GatewayEngine; let sessions: ReturnType<typeof createMemoryLegacySessionStore>;
const principal: GatewayPrincipal = { tokenId: "tok-1", companyId: CO, agentId: null, policy: null };
const rpc = (method: string, params?: unknown, view: "aggregate" | string = "aggregate", sessionId?: string) =>
  engine.handle({ principal, view: view === "aggregate" ? { kind: "aggregate" } : { kind: "connection", slug: view }, sessionId, body: { jsonrpc: "2.0", id: 1, method, params } });
const call = (name: string, args: Record<string, unknown> = {}, requestState?: string, view?: string) =>
  rpc("tools/call", { name, arguments: args, ...(requestState ? { _meta: { requestState } } : {}) }, view);
const initParams = (pad = 0) => ({ protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "conformance", version: "1", pad: "x".repeat(pad) } });

beforeAll(async () => {
  [alpha, beta] = await Promise.all([startUpstream("alpha"), startUpstream("beta")]);
  pool = new UpstreamPool({ allowLoopbackHttp: true, callTimeoutMs: 10_000, connectTimeoutMs: 5_000 });
  coordinator = new ResumptionCoordinator({ codec: createRequestStateCodec({ secretKey: KEY }), sweepIntervalMs: 0 });
  sessions = createMemoryLegacySessionStore();
  engine = new GatewayEngine({
    pool, coordinator, legacySessions: sessions, resolveAgentPolicy: async () => null, resolveSecretRef: async () => "",
    listConnections: async () => [row("alpha", alpha.url), row("beta", beta.url)],
  });
});
afterAll(async () => { coordinator.dispose(); await pool.close(); await Promise.all([alpha.close(), beta.close()]); });

describe("aggregate and per-connection views over loopback upstreams", () => {
  it("namespaces tools as <slug>__<tool> and reverse-dispatches calls to the owning upstream", async () => {
    const names = ((await rpc("tools/list")).body?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name).sort();
    expect(names).toEqual(["alpha__echo", "alpha__slow", "beta__echo", "beta__slow"]);
    expect(text(await call("alpha__echo", { msg: "hi" }))).toBe("alpha:hi");
    expect(text(await call("beta__echo", { msg: "yo" }))).toBe("beta:yo");
  });
  it("narrows a connection view to one upstream and refuses foreign or unknown tools", async () => {
    const list = ((await rpc("tools/list", undefined, "beta")).body?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name).sort();
    expect(list).toEqual(["beta__echo", "beta__slow"]);
    expect((await call("alpha__echo", { msg: "x" }, undefined, "beta")).body?.error?.message).toMatch(/not found in this view/u);
    expect(text(await call("beta__echo", { msg: "ok" }, undefined, "beta"))).toBe("beta:ok");
  });
});

describe("relay | park | resend resumption", () => {
  it("parks a duplicate in-flight call and resends a completed one without executing the upstream twice", async () => {
    const first = call("alpha__slow");
    await until(() => alpha.runs.slow === 1);
    const duplicate = call("alpha__slow"); // reconnecting client re-delivers the same request
    await until(() => coordinator.counts.parked === 1);
    alpha.release();
    const [a, b] = await Promise.all([first, duplicate]);
    expect(text(a)).toBe("alpha:slow-done");
    expect(text(b)).toBe("alpha:slow-done");
    expect(alpha.runs.slow).toBe(1); // park shared the live call

    const state = ((a.body?.result as { _meta: { requestState: string } })._meta).requestState;
    const resent = await call("alpha__slow", {}, state);
    expect(text(resent)).toBe("alpha:slow-done");
    expect(alpha.runs.slow).toBe(1); // resend served from cache
    expect((await call("alpha__slow", {}, "not-a-real-token")).body?.error?.message).toMatch(/request_state_invalid/u);
    expect(alpha.runs.slow).toBe(1);
  });
});

describe("legacy sessions", () => {
  it("evicts the least recently used session beyond 256 per company", async () => {
    const ids: string[] = [];
    for (let i = 0; i < LEGACY_SESSION_LIMIT + 4; i += 1) {
      const id = (await rpc("initialize", initParams())).newSessionId;
      expect(id).toBeTruthy();
      ids.push(id!);
    }
    expect(sessions.size(CO)).toBe(LEGACY_SESSION_LIMIT);
    expect((await rpc("ping", undefined, "aggregate", ids[0])).status).toBe(404); // evicted
    expect((await rpc("ping", undefined, "aggregate", ids.at(-1))).status).toBe(200);
  });
  it("caps initialize client info at 16 KiB and rejects invalid shapes", async () => {
    expect((await rpc("initialize", initParams(MAX_INIT_CLIENT_BYTES))).body?.error?.code).toBe(-32602);
    expect((await rpc("initialize", initParams(1024))).body?.result).toMatchObject({ serverInfo: { name: "paperwork-mcp-gateway" } });
    expect((await rpc("initialize", { protocolVersion: "x" })).body?.error?.code).toBe(-32602);
  });
});

describe("revoked token mid-session", () => {
  it("answers -32001 with 401 once the token is revoked, even for an established session", async () => {
    let active = true;
    const store = { lookupToken: async () => (active ? { id: "tok-1", companyId: CO, agentId: null } : null) } as unknown as GatewayAdminStore;
    const app = express();
    app.use(express.json({ limit: "10mb" }));
    app.use(mcpGatewayRoutes(undefined, { store, engine, access: null, stateKey: KEY }));
    app.use(errorHandler);
    const post = (body: unknown, session?: string) => request(app).post("/mcp/gateway/pw_mcp_live").set(session ? { "mcp-session-id": session } : {}).send(body);
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams() });
    const session = init.headers["mcp-session-id"] as string;
    expect(session).toBeTruthy();
    const listed = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, session);
    expect(listed.status).toBe(200);
    expect(((listed.body as JsonRpcEnvelope).result as { tools: unknown[] }).tools).toHaveLength(4);
    active = false;
    const denied = await post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, session);
    expect(denied.status).toBe(401);
    expect(denied.body.error.code).toBe(TOKEN_REVOKED_CODE);
  });
});
