import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Db } from "@paperwork/db";
import { HttpError } from "../errors.js";
import { accessService } from "../services/index.js";
import {
  executeMcpCollabTool, McpToolError, type McpCollabActorContext, type McpCollabToolDeps,
} from "../services/mcp-collab-tools.js";
import {
  jsonRpcRequestSchema, MCP_COLLAB_PROTOCOL_VERSION, MCP_COLLAB_SERVER_NAME,
  MCP_COLLAB_TOOL_DEFINITIONS, MUTATING_MCP_COLLAB_TOOLS,
} from "../services/mcp-collab-schemas.js";
import { assertCompanyAccess, assertCompanyWriteAccess, getActorInfo } from "./authz.js";

const toolsCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.unknown().optional(),
  _meta: z.record(z.unknown()).optional(),
}).strict();

type JsonRpcId = string | number | null | undefined;
function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}
function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
function actorContext(req: Request, companyId: string): McpCollabActorContext {
  const actor = getActorInfo(req);
  return {
    companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    agentId: actor.agentId,
  };
}

export interface McpCollabRouteDeps {
  executeMcpCollabTool?: typeof executeMcpCollabTool;
  accessService?: typeof accessService;
  toolDeps?: McpCollabToolDeps;
}

export function mcpCollabRoutes(db: Db, deps: McpCollabRouteDeps = {}) {
  const router = Router();
  const path = "/companies/:companyId/mcp/collab";

  router.get(path, (req, res) => {
    if (req.query?.token !== undefined) {
      res.status(400).json({ error: "query_token_forbidden" });
      return;
    }
    res.set("Allow", "POST").status(405).json({ error: "method_not_allowed", allow: "POST" });
  });

  router.post(path, async (req: Request, res: Response) => {
    if (req.query?.token !== undefined) {
      res.status(400).json({ error: "query_token_forbidden" });
      return;
    }
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const envelope = jsonRpcRequestSchema.safeParse(req.body);
    if (!envelope.success) {
      res.status(400).json(rpcError(null, -32600, "Invalid JSON-RPC 2.0 request"));
      return;
    }
    const { id, method, params } = envelope.data;

    if (id === undefined && method.startsWith("notifications/")) {
      res.status(202).end();
      return;
    }
    if (id === undefined) {
      res.status(200).json(rpcError(null, -32600, "Invalid Request: id is required for non-notification methods"));
      return;
    }

    if (method === "initialize") {
      res.status(200).json(rpcResult(id, {
        protocolVersion: MCP_COLLAB_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: MCP_COLLAB_SERVER_NAME, version: "1.0.0" },
      }));
      return;
    }
    if (method === "notifications/initialized") {
      res.status(202).json({ ok: true });
      return;
    }
    if (method === "ping") {
      res.status(200).json(rpcResult(id, {}));
      return;
    }
    if (method === "tools/list") {
      res.status(200).json(rpcResult(id, { tools: MCP_COLLAB_TOOL_DEFINITIONS }));
      return;
    }
    if (method !== "tools/call") {
      res.status(200).json(rpcError(id, -32601, "Method not found"));
      return;
    }

    const callParams = toolsCallParamsSchema.safeParse(params ?? {});
    if (!callParams.success) {
      res.status(200).json(rpcError(id, -32602, "Invalid tools/call params"));
      return;
    }
    const toolName = callParams.data.name;
    if (MUTATING_MCP_COLLAB_TOOLS.has(toolName)) {
      const access = (deps.accessService ?? accessService)(db);
      await assertCompanyWriteAccess(access, req, companyId);
    }

    try {
      const execute = deps.executeMcpCollabTool ?? executeMcpCollabTool;
      const output = await execute(
        db,
        actorContext(req, companyId),
        toolName,
        callParams.data.arguments ?? {},
        deps.toolDeps,
      );
      res.status(200).json(rpcResult(id, {
        content: [{ type: "text", text: JSON.stringify(output) }],
        isError: false,
      }));
    } catch (err) {
      if (err instanceof McpToolError) {
        res.status(200).json(rpcError(id, err.rpcCode, err.message));
        return;
      }
      if (err instanceof HttpError) {
        res.status(200).json(rpcError(id, err.status === 400 || err.status === 422 ? -32602 : -32000, err.message));
        return;
      }
      throw err;
    }
  });

  return router;
}
