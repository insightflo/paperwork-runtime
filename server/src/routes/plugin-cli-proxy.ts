// server/src/routes/plugin-cli-proxy.ts
// [파일 목적] 회사 admin/board 전용 플러그인 CLI 프록시 (contributions 조회 + execute 위임).
// [보안] admin 가드(401/403) · 회사별 슬라이딩 윈도우 rate limit(429) · 원본 args 미로깅 audit · 연결 종료 시 abort.
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { plugins, type Db } from "@paperwork/db";
import { HttpError, badRequest, conflict, notFound } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { accessService } from "../services/index.js";
import { assertCompanyAccess, assertCompanyAdminAccess, getActorInfo, type CompanyAdminAccessChecker } from "./authz.js";

export interface PluginCliRegistryEntry {
  pluginKey: string;
  displayName: string;
  status: string;
  manifestJson: unknown;
}

export interface PluginCliExecuteInput {
  companyId: string;
  pluginKey: string;
  command: string;
  args: string[];
  signal: AbortSignal;
}

export interface PluginCliExecuteResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface PluginCliAuditRecord {
  actorId: string;
  companyId: string;
  pluginId: string;
  command: string;
  durationMs: number;
  outcome: "ok" | "error" | "aborted" | "rejected";
}

export interface PluginCliProxyRouteDeps {
  access?: CompanyAdminAccessChecker;
  listPlugins?: () => Promise<PluginCliRegistryEntry[]>;
  executor?: (input: PluginCliExecuteInput) => Promise<PluginCliExecuteResult>;
  audit?: (record: PluginCliAuditRecord) => void;
  now?: () => number;
  rateLimit?: { max: number; windowMs: number };
}

export const PLUGIN_CLI_MAX_ARGS = 64;
export const PLUGIN_CLI_MAX_ARG_LENGTH = 4096;
const DEFAULT_RATE_LIMIT = { max: 30, windowMs: 60_000 };

const executeBodySchema = z.object({
  companyId: z.string().min(1).max(128),
  pluginId: z.string().min(1).max(200),
  command: z.string().min(1).max(200),
  args: z.array(z.string().max(PLUGIN_CLI_MAX_ARG_LENGTH)).max(PLUGIN_CLI_MAX_ARGS).default([]),
}).strict();
const companyQuerySchema = z.object({ companyId: z.string().min(1).max(128) });

/** 매니페스트의 `cliCommands`만 읽는다(비밀값 필드는 절대 복사하지 않는다). */
function readCommands(manifest: unknown): Array<{ name: string; summary: string; usage: string }> {
  const raw = (manifest as { cliCommands?: unknown } | null)?.cliCommands;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ name: string; summary: string; usage: string }> = [];
  for (const entry of raw) {
    const e = entry as { name?: unknown; summary?: unknown; usage?: unknown } | null;
    if (!e || typeof e.name !== "string" || e.name.length === 0) continue;
    out.push({
      name: e.name,
      summary: typeof e.summary === "string" ? e.summary : "",
      usage: typeof e.usage === "string" ? e.usage : "",
    });
  }
  return out;
}

function createCompanyRateLimiter(config: { max: number; windowMs: number }, now: () => number) {
  const hits = new Map<string, number[]>();
  return (companyId: string): number | null => {
    const t = now();
    const recent = (hits.get(companyId) ?? []).filter((at) => t - at < config.windowMs);
    if (recent.length >= config.max) {
      hits.set(companyId, recent);
      return Math.max(1, Math.ceil((recent[0]! + config.windowMs - t) / 1000));
    }
    recent.push(t);
    hits.set(companyId, recent);
    return null;
  };
}

export function pluginCliProxyRoutes(db: Db, deps: PluginCliProxyRouteDeps = {}) {
  const router = Router();
  const access = deps.access ?? accessService(db);
  const now = deps.now ?? Date.now;
  const audit = deps.audit ?? ((record: PluginCliAuditRecord) => logger.info({ pluginCliAudit: record }, "plugin cli proxy"));
  const checkRate = createCompanyRateLimiter(deps.rateLimit ?? DEFAULT_RATE_LIMIT, now);
  const listPlugins = deps.listPlugins ?? (async () =>
    (await db.select({ pluginKey: plugins.pluginKey, status: plugins.status, manifestJson: plugins.manifestJson }).from(plugins))
      .map((row) => ({
        pluginKey: row.pluginKey,
        displayName: row.manifestJson.displayName ?? row.pluginKey,
        status: row.status,
        manifestJson: row.manifestJson,
      })));

  async function guard(req: Request, companyId: string) {
    assertCompanyAccess(req, companyId); // 401 (unauth) / 403 (cross-company)
    await assertCompanyAdminAccess(access, req, companyId); // 403 (non-admin, non-board)
  }

  router.get("/plugins/cli/contributions", async (req: Request, res: Response) => {
    const query = companyQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("companyId is required");
    await guard(req, query.data.companyId);
    const entries = await listPlugins();
    res.json({
      contributions: entries
        .filter((entry) => entry.status !== "uninstalled")
        .map((entry) => ({
          pluginId: entry.pluginKey,
          displayName: entry.displayName,
          status: entry.status,
          commands: readCommands(entry.manifestJson),
        })),
    });
  });

  router.post("/plugins/cli/execute", async (req: Request, res: Response) => {
    const body = executeBodySchema.safeParse(req.body);
    const rawCompanyId = (req.body as { companyId?: unknown } | undefined)?.companyId;
    await guard(req, body.success ? body.data.companyId : typeof rawCompanyId === "string" ? rawCompanyId : "");
    if (!body.success) throw badRequest("Invalid plugin CLI request", body.error.errors.map((e) => ({ path: e.path, message: e.message })));
    const { companyId, pluginId, command, args } = body.data;

    const retryAfter = checkRate(companyId);
    if (retryAfter !== null) {
      res.set("Retry-After", String(retryAfter)).status(429).json({ error: "Plugin CLI rate limit exceeded" });
      return;
    }

    const started = now();
    const actorId = getActorInfo(req).actorId;
    let outcome: PluginCliAuditRecord["outcome"] = "rejected";
    const controller = new AbortController();
    // Node >=16 emits req "close" once the body is consumed; the response "close" without a finished
    // write is the reliable client-disconnect signal.
    const onClose = () => { if (!res.writableFinished) controller.abort(); };
    res.on("close", onClose);
    try {
      const plugin = (await listPlugins()).find((entry) => entry.pluginKey === pluginId);
      if (!plugin) throw notFound("Plugin not found");
      if (plugin.status !== "ready") throw conflict(`Plugin is not enabled (status: ${plugin.status})`);
      if (!readCommands(plugin.manifestJson).some((entry) => entry.name === command)) throw notFound("Plugin command not found");
      if (!deps.executor) throw new HttpError(501, "Plugin CLI execution is not configured");
      const result = await deps.executor({ companyId, pluginKey: plugin.pluginKey, command, args, signal: controller.signal });
      outcome = controller.signal.aborted ? "aborted" : "ok";
      if (!controller.signal.aborted) res.json({ exitCode: result.exitCode, stdout: result.stdout ?? "", stderr: result.stderr ?? "" });
    } catch (error) {
      outcome = controller.signal.aborted ? "aborted" : error instanceof HttpError && error.status < 500 ? "rejected" : "error";
      if (controller.signal.aborted) return;
      throw error;
    } finally {
      res.off("close", onClose);
      audit({ actorId, companyId, pluginId, command, durationMs: Math.max(0, now() - started), outcome });
    }
  });

  return router;
}
