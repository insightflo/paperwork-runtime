// server/src/routes/mcp-gateway.ts
// [파일 목적] MCP 게이트웨이 라우트 — `/companies/:companyId/mcp-gateway/*` 관리 CRUD·임포터·토큰
//   발급/교체/폐기와 `/mcp/gateway/:token` 스트리밍 HTTP JSON-RPC 엔드포인트. 회사 범위 접근 검사 필수.
import { Router, json, type NextFunction, type Request, type Response } from "express";
import { and, eq } from "drizzle-orm";
import { agents, type Db } from "@paperwork/db";
import { z } from "zod";
import { HttpError, notFound, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import type { AgentMcpAccessPolicy } from "../services/agent-mcp-access-policy.js";
import { McpEgressError } from "../services/mcp-gateway/egress-policy.js";
import {
  createGatewayEngine, parseAgentMcpPolicy, parseView, resolveGatewayStateKey, TOKEN_REVOKED_CODE, type GatewayEngine, type GatewayRequest,
} from "../services/mcp-gateway/gateway-engine.js";
import { parseCliMcpConfig, parseClaudeProjectConfig } from "../services/mcp-gateway/importers/four-cli.js";
import type { ImportSource, ParsedEntry, ParsedFile } from "../services/mcp-gateway/importers/parse.js";
import { normalizeSlug, uniqueSlug } from "../services/mcp-gateway/names.js";
import * as store from "../services/mcp-gateway/store.js";
import { MAX_REQUEST_BYTES, type UpstreamPoolOptions } from "../services/mcp-gateway/upstream-pool.js";
import { accessService, logActivity, type LogActivityInput } from "../services/index.js";
import { assertBoard, assertCompanyAccess, assertCompanyAdminAccess, type CompanyAdminAccessChecker } from "./authz.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const secretRefs = z.record(z.string(), z.string().regex(UUID)); // refs only: raw secrets are never accepted here
const connectionSchema = z.object({
  slug: z.string().min(1), displayName: z.string().min(1), transport: z.enum(["http", "sse", "stdio"]),
  endpointUrl: z.string().nullable().optional(), command: z.string().nullable().optional(), args: z.array(z.string()).optional(),
  headerSecretRefs: secretRefs.optional(), envSecretRefs: secretRefs.optional(), enabled: z.boolean().optional(),
});
const tokenSchema = z.object({
  name: z.string().min(1), agentId: z.string().regex(UUID).nullable().optional(),
  scope: z.record(z.string(), z.unknown()).optional(), expiresAt: z.string().datetime().nullable().optional(),
});
const IMPORT_SOURCES = ["claude-user", "claude-project", "mcp-json", "codex-config", "opencode", "gemini"] as const satisfies readonly ImportSource[];
const importSchema = z.object({ source: z.enum(IMPORT_SOURCES), text: z.string().min(1).max(512 * 1024) });
const importApplySchema = importSchema.extend({ names: z.array(z.string().min(1)).min(1).max(64), allowStdio: z.boolean().optional() });
export interface GatewayAdminStore {
  listConnections(companyId: string): Promise<store.GatewayConnectionRow[]>;
  createConnection(companyId: string, input: store.GatewayConnectionInput): Promise<store.GatewayConnectionRow>;
  updateConnection(companyId: string, id: string, patch: Partial<store.GatewayConnectionInput>): Promise<store.GatewayConnectionRow | null>;
  deleteConnection(companyId: string, id: string): Promise<boolean>;
  listTokens(companyId: string): Promise<store.GatewayTokenView[]>;
  createToken(companyId: string, input: store.CreateGatewayTokenInput): Promise<{ token: string; record: store.GatewayTokenView }>;
  rotateToken(companyId: string, id: string): Promise<{ token: string; record: store.GatewayTokenView } | null>;
  revokeToken(companyId: string, id: string): Promise<boolean>;
  lookupToken(rawToken: string): Promise<store.GatewayTokenView | null>;
}
export interface McpGatewayRouteDeps {
  /** Defaults to the Drizzle store bound to `db`; tests inject an in-memory store. */
  store?: GatewayAdminStore;
  engine?: GatewayEngine;
  resolveAgentPolicy?: (companyId: string, agentId: string | null) => Promise<AgentMcpAccessPolicy | null>;
  access?: CompanyAdminAccessChecker | null;
  egress?: UpstreamPoolOptions;
  stateKey?: Buffer | null;
  log?: (input: LogActivityInput) => Promise<void>;
}

function drizzleStore(db: Db, policy: store.GatewayPolicyOptions): GatewayAdminStore {
  return {
    listConnections: (c) => store.listGatewayConnections(db, c),
    createConnection: (c, input) => store.createGatewayConnection(db, c, input, policy),
    updateConnection: (c, id, patch) => store.updateGatewayConnection(db, c, id, patch, policy),
    deleteConnection: (c, id) => store.softDeleteGatewayConnection(db, c, id),
    listTokens: (c) => store.listGatewayTokens(db, c),
    createToken: (c, input) => store.createGatewayToken(db, c, input),
    rotateToken: (c, id) => store.rotateGatewayToken(db, c, id),
    revokeToken: (c, id) => store.revokeGatewayToken(db, c, id),
    lookupToken: (raw) => store.lookupActiveGatewayToken(db, raw),
  };
}
function agentPolicyResolver(db: Db): NonNullable<McpGatewayRouteDeps["resolveAgentPolicy"]> {
  return async (companyId, agentId) => {
    if (!agentId) return null;
    const [agent] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents).limit(1)
      .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
    return parseAgentMcpPolicy(agent?.adapterConfig?.mcpAccessPolicy);
  };
}
// Promises rejected inside handlers reach errorHandler.
const handle = (fn: (req: Request, res: Response) => void | Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { Promise.resolve().then(() => fn(req, res)).catch(next); };
// Express 5 types repeated params as string | string[]; these routes use single named params only.
const single = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] ?? "" : value ?? "");
const boardActorId = (req: Request): string => (req.actor.type === "board" ? req.actor.userId : undefined) ?? "local-board";
const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", id: null, error: { code, message } });
const isTooLarge = (err: unknown): boolean => typeof err === "object" && err !== null && "type" in err && (err as { type?: string }).type === "entity.too.large";
/** Store-level guard failures (SSRF/stdio policy, slug shape) are client errors, never 500s. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (error) {
    if (error instanceof McpEgressError) throw unprocessable(`mcp_gateway_egress_blocked:${error.code}`);
    if (error instanceof Error && error.message.startsWith("mcp_gateway_")) throw unprocessable(error.message);
    throw error;
  }
}
function parseImport(source: ImportSource, text: string): ParsedFile {
  return source === "mcp-json" ? parseClaudeProjectConfig(text) : parseCliMcpConfig(source === "codex-config" ? "codex" : source, text);
}
/** Imported entries carry header/env NAMES only; secret refs are wired later by an admin via PATCH. */
function toConnectionInput(entry: ParsedEntry, taken: Set<string>, allowStdio: boolean): store.GatewayConnectionInput | null {
  if (entry.malformed || entry.policyStatus === "blocked" || (entry.policyStatus === "requires_stdio_opt_in" && !allowStdio)) return null;
  const slug = uniqueSlug(normalizeSlug(entry.name), taken);
  taken.add(slug);
  return { slug, displayName: entry.name, transport: entry.transport, endpointUrl: entry.url, command: entry.command, args: entry.args, sourceCli: entry.source };
}
export function mcpGatewayRoutes(db?: Db, deps: McpGatewayRouteDeps = {}) {
  const router = Router();
  const admin = "/companies/:companyId/mcp-gateway";
  const gatewayStore = deps.store ?? (db ? drizzleStore(db, deps.egress ?? {}) : null);
  const access = deps.access === undefined ? (db ? accessService(db) : null) : deps.access;
  const audit = deps.log ?? (db ? (input: LogActivityInput) => logActivity(db, input) : async () => undefined);
  const stateKey = deps.stateKey === undefined ? resolveGatewayStateKey(process.env) : deps.stateKey;
  const engine = deps.engine ?? (db && stateKey ? createGatewayEngine(db, { stateKey, egress: deps.egress }) : null);
  const resolveAgentPolicy = deps.resolveAgentPolicy ?? (db ? agentPolicyResolver(db) : async () => null);
  const requireStore = (): GatewayAdminStore => gatewayStore ?? (() => { throw new HttpError(503, "mcp_gateway_unavailable"); })();
  /** Board + company access for reads; company admin/owner for mutations. Sets `res.locals.companyId`. */
  const guard = (adminRequired: boolean) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      const companyId = single(req.params.companyId);
      assertCompanyAccess(req, companyId); // 401 anonymous, 403 cross-company agent
      if (adminRequired) {
        if (!access) throw new HttpError(503, "mcp_gateway_unavailable"); // no membership checker → mutations fail closed
        await assertCompanyAdminAccess(access, req, companyId);
      } else assertBoard(req);
      res.locals.companyId = companyId;
      next();
    } catch (error) { next(error); }
  };
  const record = (req: Request, companyId: string, action: string, entityType: string, entityId: string, details?: Record<string, unknown>) =>
    audit({ companyId, actorType: "user", actorId: boardActorId(req), action, entityType, entityId, details });
  const local = (res: Response): string => res.locals.companyId;

  // ---- admin: connections ----
  router.get(`${admin}/connections`, guard(false), handle(async (_req, res) => {
    res.json({ connections: await requireStore().listConnections(local(res)) });
  }));
  router.post(`${admin}/connections`, guard(true), validate(connectionSchema), handle(async (req, res) => {
    const row = await guarded(() => requireStore().createConnection(local(res), req.body));
    await record(req, local(res), "mcp_gateway.connection.create", "mcp_gateway_connection", row.id, { slug: row.slug, transport: row.transport });
    res.status(201).json(row);
  }));
  router.patch(`${admin}/connections/:id`, guard(true), validate(connectionSchema.partial()), handle(async (req, res) => {
    const row = await guarded(() => requireStore().updateConnection(local(res), single(req.params.id), req.body));
    if (!row) throw notFound("Gateway connection not found");
    await record(req, local(res), "mcp_gateway.connection.update", "mcp_gateway_connection", row.id, { slug: row.slug });
    res.json(row);
  }));
  router.delete(`${admin}/connections/:id`, guard(true), handle(async (req, res) => {
    const id = single(req.params.id);
    if (!(await requireStore().deleteConnection(local(res), id))) throw notFound("Gateway connection not found");
    await record(req, local(res), "mcp_gateway.connection.delete", "mcp_gateway_connection", id);
    res.status(204).end();
  }));
  // ---- admin: importer (preview never persists; apply re-parses server-side and only allowed entries) ----
  router.post(`${admin}/import/preview`, guard(true), validate(importSchema), handle(async (req, res) => {
    res.json(parseImport(req.body.source, req.body.text));
  }));
  router.post(`${admin}/import/apply`, guard(true), validate(importApplySchema), handle(async (req, res) => {
    const { source, text, names, allowStdio = false } = req.body;
    const parsed = parseImport(source, text);
    const taken = new Set((await requireStore().listConnections(local(res))).map((row) => row.slug));
    const created: store.GatewayConnectionRow[] = [];
    const skipped: Array<{ name: string; reason: string }> = names
      .filter((name: string) => !parsed.entries.some((entry) => entry.name === name)).map((name: string) => ({ name, reason: "not_found_in_source" }));
    for (const entry of parsed.entries) {
      if (!names.includes(entry.name)) continue;
      const input = toConnectionInput(entry, taken, allowStdio);
      if (!input) { skipped.push({ name: entry.name, reason: entry.policyReason ?? entry.policyStatus }); continue; }
      created.push(await guarded(() => requireStore().createConnection(local(res), input)));
    }
    await record(req, local(res), "mcp_gateway.import.apply", "mcp_gateway_import", source, { created: created.map((row) => row.slug), skipped: skipped.length });
    res.status(201).json({ malformed: parsed.malformed, created, skipped });
  }));
  // ---- admin: tokens (raw value is returned exactly once; only its hash is persisted) ----
  router.get(`${admin}/tokens`, guard(false), handle(async (_req, res) => {
    res.json({ tokens: await requireStore().listTokens(local(res)) });
  }));
  router.post(`${admin}/tokens`, guard(true), validate(tokenSchema), handle(async (req, res) => {
    const issued = await requireStore().createToken(local(res), { ...req.body, expiresAt: req.body.expiresAt ? new Date(req.body.expiresAt) : null });
    await record(req, local(res), "mcp_gateway.token.create", "mcp_gateway_token", issued.record.id, { name: issued.record.name });
    res.status(201).json(issued);
  }));
  router.post(`${admin}/tokens/:id/rotate`, guard(true), handle(async (req, res) => {
    const issued = await requireStore().rotateToken(local(res), single(req.params.id));
    if (!issued) throw notFound("Active gateway token not found");
    await record(req, local(res), "mcp_gateway.token.rotate", "mcp_gateway_token", issued.record.id, { name: issued.record.name });
    res.json(issued);
  }));
  router.delete(`${admin}/tokens/:id`, guard(true), handle(async (req, res) => {
    const id = single(req.params.id);
    if (!(await requireStore().revokeToken(local(res), id))) throw notFound("Active gateway token not found");
    await record(req, local(res), "mcp_gateway.token.revoke", "mcp_gateway_token", id);
    res.status(204).end();
  }));
  // ---- gateway: streamable HTTP JSON-RPC (token in path; query tokens are refused) ----
  const gateway = "/mcp/gateway/:token";
  /** Query tokens leak through logs; the 8 MiB cap is measured on the raw bytes the global parser exposes. */
  const rejected = (req: Request, res: Response): boolean => {
    if (req.query?.token !== undefined) { res.status(400).json({ error: "query_token_forbidden" }); return true; }
    const raw = (req as unknown as { rawBody?: Buffer }).rawBody;
    const bytes = raw ? raw.length : Buffer.byteLength(JSON.stringify(req.body ?? null));
    if (bytes > MAX_REQUEST_BYTES) { res.status(413).json({ error: "payload_too_large", limit: MAX_REQUEST_BYTES }); return true; }
    return false;
  };
  const principalOf = async (rawToken: string): Promise<GatewayRequest["principal"] | null> => {
    const token = await requireStore().lookupToken(rawToken);
    if (!token) return null;
    const agentId = token.agentId ?? null;
    // An agent-bound token whose policy cannot be resolved fails closed to a deny-all allowlist.
    const policy = agentId ? (await resolveAgentPolicy(token.companyId, agentId).catch(() => null)) ?? { mode: "allowlist" as const, servers: [] } : null;
    return { tokenId: token.id, companyId: token.companyId, agentId, policy };
  };
  const dispatch = async (req: Request, res: Response) => {
    if (rejected(req, res)) return;
    const view = parseView(single(req.params.slug));
    if (!view) { res.status(404).json(rpcError(-32602, "Invalid connection view")); return; }
    if (!engine) { res.status(503).json({ error: "mcp_gateway_disabled" }); return; }
    const principal = await principalOf(single(req.params.token));
    if (!principal) { res.status(401).json(rpcError(TOKEN_REVOKED_CODE, "Gateway token revoked, expired, or unknown")); return; }
    const sessionId = req.header("mcp-session-id") ?? null;
    if (req.method === "DELETE") { await engine.endSession({ principal, view, sessionId, body: req.body }); res.status(204).end(); return; }
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); }); // client disconnect aborts parked/in-flight work
    const reply = await engine.handle({ principal, view, sessionId, body: req.body, signal: controller.signal });
    if (reply.newSessionId) res.set("mcp-session-id", reply.newSessionId);
    res.status(reply.status);
    if (reply.body) res.json(reply.body); else res.end();
  };
  // No-op after the global 10mb parser; standalone it parses with the exact 8 MiB limit (413 → clean JSON below).
  const gatewayBody = json({ limit: MAX_REQUEST_BYTES });
  for (const path of [gateway, `${gateway}/:slug`]) {
    router.get(path, (_req, res) => { res.set("Allow", "POST, DELETE").status(405).json({ error: "method_not_allowed", allow: "POST, DELETE" }); });
    router.post(path, gatewayBody, handle(dispatch));
    router.delete(path, gatewayBody, handle(dispatch));
  }
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (isTooLarge(err)) return res.status(413).json({ error: "payload_too_large", limit: MAX_REQUEST_BYTES });
    next(err);
  });
  return router;
}
