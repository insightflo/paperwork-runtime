// server/src/routes/mount-gateway-and-plugin-routes.ts
// [파일 목적] 게이트웨이 계열 라우트를 한 번의 호출로 같은 미들웨어 위치에 순서대로 마운트한다.
import { Router } from "express";
import type { Db } from "@paperwork/db";
import { mcpCollabRoutes, type McpCollabRouteDeps } from "./mcp-collab.js";
import { pluginCliProxyRoutes, type PluginCliProxyRouteDeps } from "./plugin-cli-proxy.js";
import { mcpGatewayRoutes, type McpGatewayRouteDeps } from "./mcp-gateway.js";

export interface MountGatewayAndPluginRoutesDeps {
  gateway?: McpGatewayRouteDeps;
  collab?: McpCollabRouteDeps;
  pluginCli?: PluginCliProxyRouteDeps;
}

/**
 * Mount order — one router so `app.ts` keeps a single `api.use(...)` line at the exact
 * index `mcpCollabRoutes` held before BB W18-A2 (auth wrapper order and precedence are unchanged):
 *   1. `/mcp/gateway/:token[/:slug]` + `/companies/:companyId/mcp-gateway/*` (gateway)
 *   2. `/companies/:companyId/mcp/collab` (collab; unchanged relative to every other mount)
 *   3. `/plugins/cli/{contributions,execute}` (BB W19-C admin-guarded plugin CLI proxy) — never ahead of 1–2.
 */
export function mountGatewayAndPluginRoutes(db: Db, deps: MountGatewayAndPluginRoutesDeps = {}): Router {
  const router = Router();
  router.use(mcpGatewayRoutes(db, deps.gateway));
  router.use(mcpCollabRoutes(db, deps.collab));
  router.use(pluginCliProxyRoutes(db, deps.pluginCli));
  return router;
}
