import express, { type Request } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { Db } from "@paperwork/db";
import { errorHandler } from "../middleware/index.js";
import { mcpGatewayRoutes, type GatewayAdminStore, type McpGatewayRouteDeps } from "../routes/mcp-gateway.js";
import { mountGatewayAndPluginRoutes } from "../routes/mount-gateway-and-plugin-routes.js";
import {
  GatewayEngine, MCP_ACCESS_DENIED_CODE, TOKEN_REVOKED_CODE, type GatewayConnectionRow, type GatewayReply, type GatewayRequest,
} from "../services/mcp-gateway/gateway-engine.js";
import { createMemoryLegacySessionStore } from "../services/mcp-gateway/legacy-sessions.js";
import { namesOf } from "../services/mcp-gateway/names.js";
import { createRequestStateCodec, decodeRequestStateKey, requestDigest } from "../services/mcp-gateway/request-state.js";
import { RequestStateError, ResumptionCoordinator } from "../services/mcp-gateway/resumption-coordinator.js";
import { generateRawGatewayToken, hashGatewayToken, type GatewayConnectionInput, type GatewayTokenView } from "../services/mcp-gateway/store.js";
import { MAX_REQUEST_BYTES, type PooledUpstream, type UpstreamPool, type UpstreamTarget } from "../services/mcp-gateway/upstream-pool.js";

const KEY = Buffer.alloc(32, 7);
const CO = "co-1";
type Actor = Request["actor"];
const NONE: Actor = { type: "none" };
const ADMIN: Actor = { type: "board", source: "local_implicit", isInstanceAdmin: true };
const VIEWER: Actor = { type: "board", source: "session", userId: "u1", companyIds: [CO] };
const AGENT: Actor = { type: "agent", companyId: CO, agentId: "a1" };
const viewerAccess = { getMembership: async () => ({ status: "active", membershipRole: "viewer" }), canUser: async () => false };

type Token = GatewayTokenView & { tokenHash: string };
function memoryStore() {
  const connections = new Map<string, GatewayConnectionRow>();
  const tokens = new Map<string, Token>();
  let n = 0;
  const view = ({ tokenHash: _omit, ...rest }: Token): GatewayTokenView => rest;
  const issue = (name: string, agentId: string | null, expiresAt: Date | null) => {
    const token = generateRawGatewayToken();
    const row: Token = { id: `t${++n}`, companyId: CO, name, agentId, scopeJson: {}, expiresAt, tokenHash: hashGatewayToken(token), createdAt: new Date(0), revokedAt: null, lastUsedAt: null };
    tokens.set(row.id, row);
    return { token, record: view(row) };
  };
  const mine = (companyId: string) => [...tokens.values()].filter((t) => t.companyId === companyId);
  const store: GatewayAdminStore = {
    listConnections: async (companyId) => [...connections.values()].filter((r) => r.companyId === companyId && !r.deletedAt),
    createConnection: async (companyId, input: GatewayConnectionInput) => {
      const row = { id: `c${++n}`, companyId, ...input, endpointUrl: input.endpointUrl ?? null, command: input.command ?? null, argsJson: input.args ?? [],
        headerSecretRefsJson: input.headerSecretRefs ?? {}, envSecretRefsJson: input.envSecretRefs ?? {}, sourceCli: input.sourceCli ?? null,
        enabled: input.enabled ?? true, createdAt: new Date(0), updatedAt: new Date(0), deletedAt: null } as GatewayConnectionRow;
      connections.set(row.id, row);
      return row;
    },
    updateConnection: async (companyId, id, patch) => { const r = connections.get(id); if (!r || r.companyId !== companyId || r.deletedAt) return null; Object.assign(r, patch); return r; },
    deleteConnection: async (companyId, id) => { const r = connections.get(id); if (!r || r.companyId !== companyId || r.deletedAt) return false; r.deletedAt = new Date(); return true; },
    listTokens: async (companyId) => mine(companyId).map(view),
    createToken: async (_c, input) => issue(input.name, input.agentId ?? null, input.expiresAt ?? null),
    rotateToken: async (companyId, id) => { const old = tokens.get(id); if (!old || old.companyId !== companyId || old.revokedAt) return null; old.revokedAt = new Date(); return issue(old.name, old.agentId, old.expiresAt); },
    revokeToken: async (companyId, id) => { const old = tokens.get(id); if (!old || old.companyId !== companyId || old.revokedAt) return false; old.revokedAt = new Date(); return true; },
    lookupToken: async (raw) => { const hit = mine(CO).find((t) => t.tokenHash === hashGatewayToken(raw)); return hit && !hit.revokedAt && !(hit.expiresAt && hit.expiresAt.getTime() <= Date.now()) ? view(hit) : null; },
  };
  return { store, connections, tokens };
}

function stubEngine(result: unknown = { ok: true }) {
  const calls: GatewayRequest[] = [];
  const engine = {
    async handle(req: GatewayRequest): Promise<GatewayReply> { calls.push(req); return { status: 200, body: { jsonrpc: "2.0", id: 1, result } }; },
    async endSession() { /* stateless stub */ },
  } as unknown as GatewayEngine;
  return { engine, calls };
}

/** Mirrors `app.ts`: global 10mb JSON parser exposing `rawBody`, then `/api` with a terminal 404. */
function appWith(actor: Actor, deps: McpGatewayRouteDeps, shape: "router" | "app" = "router") {
  const app = express();
  app.use(express.json({ limit: "10mb", verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
  app.use((req, _res, next) => { req.actor = actor; next(); });
  if (shape === "app") {
    const api = express.Router();
    api.use(mountGatewayAndPluginRoutes(undefined as unknown as Db, { gateway: deps }));
    app.use("/api", api);
    app.use("/api", (_req, res) => { res.status(404).json({ error: "API route not found" }); });
  } else app.use(mcpGatewayRoutes(undefined, deps));
  app.use(errorHandler);
  return app;
}
const POST = (app: express.Express, url: string, body?: unknown) => request(app).post(url).type("json").send(body ?? {});
const ADMIN_TOKENS = `/companies/${CO}/mcp-gateway/tokens`;
const ready = (extra: McpGatewayRouteDeps = {}) => { const { store, tokens } = memoryStore(); const { engine, calls } = stubEngine(); return { store, tokens, engine, calls, deps: { store, engine, access: viewerAccess, ...extra } }; };

describe("request-state codec", () => {
  const codec = createRequestStateCodec({ secretKey: KEY });
  const digest = requestDigest("tools/call", { b: 1, a: [1, 2] });
  it("seals and reopens only for the same caller + digest within TTL", () => {
    expect(requestDigest("tools/call", { a: [1, 2], b: 1 })).toBe(digest); // canonical JSON
    const sealed = codec.seal({ caller: "tok", digest, ttlMs: 1000, state: { kind: "resend" } });
    expect(codec.open({ sealed, caller: "tok", digest })).toEqual({ kind: "resend" });
    expect(codec.open({ sealed, caller: "other", digest })).toBeNull();
    expect(codec.open({ sealed, caller: "tok", digest: "x" })).toBeNull();
    expect(codec.open({ sealed: `${sealed.slice(0, -2)}xx`, caller: "tok", digest })).toBeNull(); // tamper
    expect(codec.open({ sealed: "pwrs1.bad", caller: "tok", digest })).toBeNull();
  });
  it("fails closed on expiry and rejects misconfigured keys", () => {
    let now = 0;
    const clock = createRequestStateCodec({ secretKey: KEY, now: () => now });
    const sealed = clock.seal({ caller: "tok", digest, ttlMs: 10, state: { kind: "park", id: "x" } });
    now = 11;
    expect(clock.open({ sealed, caller: "tok", digest })).toBeNull();
    expect(() => createRequestStateCodec({ secretKey: Buffer.alloc(16) })).toThrow(/state_key_invalid/);
    expect(decodeRequestStateKey("00".repeat(32))?.length).toBe(32);
  });
});

describe("resumption coordinator (relay | park | resend)", () => {
  const codec = createRequestStateCodec({ secretKey: KEY });
  it("parks a duplicate in-flight call and resends the cached result without re-executing", async () => {
    const coordinator = new ResumptionCoordinator({ codec, sweepIntervalMs: 0 });
    const key = ["tools/call", { name: "srv__echo", arguments: { n: 1 } }] as const;
    let executions = 0;
    let release!: (value: unknown) => void;
    const first = coordinator.relay("tok", ...key, () => { executions++; return new Promise((r) => { release = r; }); });
    const parked = coordinator.begin("tok", ...key);
    expect(parked.kind).toBe("park");
    const waiting = parked.kind === "park" ? parked.wait() : Promise.resolve(null); // attach before the live call settles
    await Promise.resolve(); // the executor starts on a microtask
    release("done");
    expect(await first).toBe("done");
    const waited = await waiting;
    expect(waited).toMatchObject({ kind: "resend", result: "done" });
    const again = coordinator.begin("tok", ...key, waited!.seal());
    expect(again.kind).toBe("resend");
    expect(executions).toBe(1);
    expect(coordinator.counts.completed).toBe(1);
    coordinator.dispose();
  });
  it("rejects unusable sealed tokens and aborts on explicit cancel", async () => {
    const coordinator = new ResumptionCoordinator({ codec, sweepIntervalMs: 0 });
    expect(() => coordinator.begin("tok", "ping", {}, "garbage")).toThrow(RequestStateError);
    const signal = await new Promise<AbortSignal>((resolve) => {
      void coordinator.relay("tok", "tools/call", { a: 1 }, (s) => { resolve(s); return new Promise(() => undefined); });
    });
    expect(coordinator.cancel("tok", "tools/call", { a: 1 })).toBe(true);
    expect(signal.aborted).toBe(true);
    coordinator.dispose();
  });
});

/** Real `GatewayEngine` over an in-memory pool: one company, two connections. */
function engineWith(policy: GatewayRequest["principal"]["policy"], tools: Record<string, string[]> = { alpha: ["echo"], beta: ["echo"] }) {
  const pool = {
    acquire: async (target: UpstreamTarget): Promise<PooledUpstream> => {
      const names = namesOf(target.slug);
      return { names, tools: async () => { const list = (tools[target.slug] ?? []).map((name) => ({ name, inputSchema: { type: "object" } })); names.register(list.map((t) => t.name)); return list; },
        callTool: async (name: string) => ({ content: [{ type: "text", text: `${target.slug}:${name}` }] }), listResources: async () => [], close: async () => undefined,
      };
    },
  } as unknown as UpstreamPool;
  const codec = createRequestStateCodec({ secretKey: KEY });
  const rows = Object.keys(tools).map((slug, i) => ({ id: `c${i}`, slug, enabled: true, transport: "http", endpointUrl: `https://${slug}.example`, command: null, argsJson: [], headerSecretRefsJson: {}, envSecretRefsJson: {} })) as GatewayConnectionRow[];
  const engine = new GatewayEngine({ pool, coordinator: new ResumptionCoordinator({ codec, sweepIntervalMs: 0 }), legacySessions: createMemoryLegacySessionStore(),
    listConnections: async () => rows, resolveAgentPolicy: async () => policy, resolveSecretRef: async () => ""});
  const principal = { tokenId: "tok", companyId: CO, agentId: "a1", policy };
  const call = (method: string, params?: unknown) => engine.handle({ principal, view: { kind: "aggregate" }, body: { jsonrpc: "2.0", id: 1, method, params } });
  return { engine, call };
}

describe("gateway engine enforces evaluateAgentMcpAccess on every list/call", () => {
  it("allowlist exposes only allowed slugs and denies the rest with -32003", async () => {
    const { call } = engineWith({ mode: "allowlist", servers: ["alpha"] });
    const list = await call("tools/list");
    expect(list.body?.result).toMatchObject({ tools: [{ name: "alpha__echo" }] });
    expect((await call("tools/call", { name: "beta__echo" })).body?.error?.code).toBe(MCP_ACCESS_DENIED_CODE);
    expect((await call("tools/call", { name: "alpha__echo" })).body?.result).toMatchObject({ content: [{ text: "alpha:echo" }] });
  });
  it("denylist blocks listed slugs; a missing policy means unrestricted; malformed names never pass", async () => {
    const { call } = engineWith({ mode: "denylist", servers: ["beta"] });
    expect((await call("tools/call", { name: "beta__echo" })).body?.error?.code).toBe(MCP_ACCESS_DENIED_CODE);
    const open = engineWith(null);
    expect(((await open.call("tools/list")).body?.result as { tools: unknown[] }).tools).toHaveLength(2);
    expect((await open.call("tools/call", { name: "no-separator" })).body?.error?.code).toBe(MCP_ACCESS_DENIED_CODE);
  });
});

describe("routes: admin auth, token lifecycle, and gateway endpoint", () => {
  it("fails closed: anonymous 401, agent keys 403 on admin routes, non-admin viewers cannot mutate", async () => {
    const { deps } = ready();
    expect((await POST(appWith(NONE, deps), ADMIN_TOKENS, { name: "x" })).status).toBe(401);
    expect((await POST(appWith(AGENT, deps), ADMIN_TOKENS, { name: "x" })).status).toBe(403);
    expect((await POST(appWith(VIEWER, deps), ADMIN_TOKENS, { name: "x" })).status).toBe(403);
    expect((await request(appWith(VIEWER, deps)).get(ADMIN_TOKENS)).status).toBe(200); // read allowed
  });
  it("returns the raw token exactly once, never tokenHash; revoke/rotate/expiry all yield -32001", async () => {
    const { deps, tokens, calls } = ready();
    const app = appWith(ADMIN, deps);
    const created = await POST(app, ADMIN_TOKENS, { name: "ci" });
    expect(created.status).toBe(201);
    expect(created.body.token).toMatch(/^pw_mcp_/);
    expect(JSON.stringify(created.body)).not.toMatch(/tokenHash/);
    expect(JSON.stringify((await request(app).get(ADMIN_TOKENS)).body)).not.toMatch(/tokenHash|pw_mcp_/);
    expect((await POST(app, `/mcp/gateway/${created.body.token}`, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
    expect(calls[0]?.principal).toMatchObject({ tokenId: created.body.record.id, companyId: CO, policy: null });
    const rotated = await POST(app, `${ADMIN_TOKENS}/${created.body.record.id}/rotate`);
    expect(rotated.body.token).not.toBe(created.body.token);
    expect((await POST(app, `/mcp/gateway/${created.body.token}`, {})).body.error.code).toBe(TOKEN_REVOKED_CODE);
    const [old] = tokens.values();
    expect(old.revokedAt).not.toBeNull();
    await request(app).delete(`${ADMIN_TOKENS}/${rotated.body.record.id}`).expect(204);
    const rejected = await POST(app, `/mcp/gateway/${rotated.body.token}`, {});
    expect(rejected.status).toBe(401);
    expect(rejected.body.error.code).toBe(TOKEN_REVOKED_CODE);
    const { deps: expired } = ready();
    const past = await POST(appWith(ADMIN, expired), ADMIN_TOKENS, { name: "old", expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect((await POST(appWith(NONE, expired), `/mcp/gateway/${past.body.token}`, {})).body.error.code).toBe(TOKEN_REVOKED_CODE);
  });
  it("refuses query tokens, GET, and invalid view slugs; agent-bound tokens with an unresolvable policy fail closed", async () => {
    const { deps, engine } = ready();
    const app = appWith(ADMIN, deps);
    const { body } = await POST(app, ADMIN_TOKENS, { name: "n" });
    expect((await POST(app, `/mcp/gateway/${body.token}?token=leak`, {})).status).toBe(400);
    expect((await request(app).get(`/mcp/gateway/${body.token}`)).status).toBe(405);
    expect((await POST(app, `/mcp/gateway/${body.token}/Bad!Slug`, {})).status).toBe(404);
    const bound = await POST(app, ADMIN_TOKENS, { name: "agent", agentId: "11111111-1111-1111-1111-111111111111" });
    const seen: GatewayRequest[] = [];
    const spy = { ...engine, handle: async (req: GatewayRequest) => { seen.push(req); return { status: 200, body: { jsonrpc: "2.0", id: 1, result: {} } }; } } as GatewayEngine;
    await POST(appWith(NONE, { ...deps, engine: spy, resolveAgentPolicy: async () => null }), `/mcp/gateway/${bound.body.token}`, {});
    expect(seen[0]?.principal.policy).toEqual({ mode: "allowlist", servers: [] });
  });
});

describe("MAX_REQUEST_BYTES (8 MiB) and byte-identical mount precedence", () => {
  it("returns 413 above 8 MiB and passes smaller bodies, standalone and under the app.ts global parser", async () => {
    const { deps } = ready();
    const over = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(MAX_REQUEST_BYTES) } });
    expect(Buffer.byteLength(over)).toBeGreaterThan(MAX_REQUEST_BYTES);
    const { body } = await POST(appWith(ADMIN, deps), ADMIN_TOKENS, { name: "n" });
    expect((await POST(appWith(NONE, deps, "app"), `/api/mcp/gateway/${body.token}`, over)).status).toBe(413);
    expect((await POST(appWith(NONE, deps), `/mcp/gateway/${body.token}`, over)).status).toBe(413);
    expect((await POST(appWith(NONE, deps, "app"), `/api/mcp/gateway/${body.token}`, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
  });
  it("mounts gateway, admin, and collab routes at the former collab position ahead of the terminal 404", async () => {
    const { deps, calls } = ready();
    const { body } = await POST(appWith(ADMIN, deps), ADMIN_TOKENS, { name: "n" });
    const app = appWith(NONE, deps, "app");
    expect((await POST(app, `/api/mcp/gateway/${body.token}`, {})).status).toBe(200);
    expect(calls).toHaveLength(1);
    expect((await request(app).get(`/api/companies/${CO}/mcp-gateway/connections`)).status).toBe(401); // admin route
    expect((await POST(app, `/api/companies/${CO}/mcp/collab`, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401); // collab route
    expect((await POST(app, `/api/mcp/other/${body.token}`, {})).status).toBe(404); // terminal, not the gateway
  });
});
