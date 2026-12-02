import { Router } from "express";
import { secretService } from "../services/secrets.js";
import { REDACTED_EVENT_VALUE, sanitizeRecord } from "../redaction.js";
import { isSensitiveToolEnvKey } from "../services/tool-env-sensitivity.js";
import { toolProgressRoutes } from "./tool-progress.js";
import type { Db } from "@paperclipai/db";
import {
  createToolDefinitionSchema,
  testToolSchema,
  updateToolDefinitionSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { conflict, notFound, unprocessable } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { toolService } from "../services/tools/registry.js";
import { assertHttpArtifactAssertionFloor } from "../services/tools/response-contract-floor.js";
import { executeToolTest, type ToolTestDispatcher, type ToolTestExecutor } from "../services/tools/test-executor.js";
import type { createHttpHandlerLifetime } from "../services/http-handler-lifetime.js";
import { accessService } from "../services/access.js";
import { assertBoard, assertCompanyAccess, assertCompanyAdminAccess, getActorInfo } from "./authz.js";

type ToolDefinitionRoutesOptions = {
  strictSecretsMode?: boolean;
  toolDispatcher?: ToolTestDispatcher;
  executeTest?: ToolTestExecutor;
  httpHandlerLifetime?: ReturnType<typeof createHttpHandlerLifetime>;
};

export const REDACTED_PLACEHOLDER_CODE = "redacted_placeholder_not_allowed";

/**
 * Complete, cycle-safe scan for the mask sentinel at any string leaf.
 * Explicit stack (no recursion-depth cap) so deep adapter configs are always walked in full
 * and can never fail open.
 */
function containsRedactedPlaceholder(value: unknown): boolean {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      if (current.includes(REDACTED_EVENT_VALUE)) return true;
      continue;
    }
    if (typeof current !== "object" || current === null) continue;
    if (seen.has(current)) continue;
    seen.add(current);
    const children = Array.isArray(current) ? current : Object.values(current as Record<string, unknown>);
    for (const child of children) stack.push(child);
  }
  return false;
}

/**
 * [purpose] Fail closed before any DB write when a caller echoes a masked GET payload back.
 * A "***REDACTED***" leaf would otherwise overwrite the real stored secret.
 */
function assertNoRedactedPlaceholder(adapterConfig: unknown) {
  if (!containsRedactedPlaceholder(adapterConfig)) return;
  throw unprocessable(
    `adapterConfig must not contain redacted placeholder literals ('${REDACTED_EVENT_VALUE}'); omit unchanged secret fields or provide the real secretId/value`,
    { code: REDACTED_PLACEHOLDER_CODE },
  );
}

async function requireCompanyTool(db: Db, companyId: string, toolId: string) {
  const tool = await toolService.getDefinitionById(db, toolId);
  if (!tool || tool.companyId !== companyId) {
    throw notFound("Tool not found");
  }
  return tool;
}

function assertMutableTool(tool: Awaited<ReturnType<typeof requireCompanyTool>>) {
  if (tool.adapterConfig.source === "tool-registry") {
    throw conflict("Source-managed tools must be changed at their source.");
  }
}

function isToolNameConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; constraint?: unknown };
  return candidate.code === "23505"
    && (candidate.constraint === undefined || candidate.constraint === "tool_definitions_company_id_name_key");
}

function throwToolNameConflict(error: unknown, name: string): never {
  if (isToolNameConflict(error)) {
    throw conflict(`Tool "${name}" already exists.`);
  }
  throw error;
}

export function toolDefinitionRoutes(db: Db, options: ToolDefinitionRoutesOptions = {}) {
  const { toolDispatcher, executeTest = executeToolTest, strictSecretsMode = false } = options;
  const access = accessService(db);
  const secrets = secretService(db);
  const maskTool = (tool: { adapterConfig: Record<string, unknown> }) => {
    const adapterConfig = sanitizeRecord(tool.adapterConfig);
    if (adapterConfig.env && typeof adapterConfig.env === "object" && !Array.isArray(adapterConfig.env)) {
      const env = { ...adapterConfig.env as Record<string, unknown> };
      for (const [key, binding] of Object.entries(env)) {
        let sensitive = true;
        try {
          sensitive = isSensitiveToolEnvKey(key);
        } catch {
          sensitive = true;
        }
        if (!sensitive) continue;
        if (typeof binding === "string") {
          env[key] = REDACTED_EVENT_VALUE;
        } else if (binding && typeof binding === "object" && !Array.isArray(binding)) {
          const plain = binding as Record<string, unknown>;
          if (plain.type === "plain" && typeof plain.value === "string") {
            env[key] = { ...plain, value: REDACTED_EVENT_VALUE };
          }
        }
      }
      adapterConfig.env = env;
    }
    return { ...tool, adapterConfig };
  };
  const router = Router();
  router.use(toolProgressRoutes(db, { httpHandlerLifetime: options.httpHandlerLifetime }));

  router.get("/companies/:companyId/tools", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    res.json((await toolService.listDefinitions(db, { companyId })).map(maskTool));
  });

  router.post("/companies/:companyId/tools", validate(createToolDefinitionSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyAdminAccess(access, req, companyId);
    assertHttpArtifactAssertionFloor(req.body);
    if (req.body.adapterConfig !== undefined) {
      req.body.adapterConfig = await secrets.normalizeAdapterConfigForPersistence(
        companyId, req.body.adapterConfig, { strictMode: strictSecretsMode },
      );
    }
    let tool;
    try {
      tool = await toolService.createDefinition(db, { ...req.body, companyId });
    } catch (error) {
      throwToolNameConflict(error, req.body.name);
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "company.tool_created",
      entityType: "tool_definition",
      entityId: tool.id,
      details: {
        name: tool.name,
        adapterType: tool.adapterType,
        enabled: tool.enabled,
      },
    });
    res.status(201).json(maskTool(tool));
  });

  router.patch("/companies/:companyId/tools/:toolId", validate(updateToolDefinitionSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    const toolId = req.params.toolId as string;
    await assertCompanyAdminAccess(access, req, companyId);
    assertNoRedactedPlaceholder(req.body.adapterConfig);
    const existing = await requireCompanyTool(db, companyId, toolId);
    const detachesSourceOwnership =
      existing.adapterConfig.source === "tool-registry"
      && ["builtin", "http", "mcp"].includes(req.body.adapterType)
      && Boolean(req.body.adapterConfig)
      && (req.body.adapterConfig.source === undefined || req.body.adapterConfig.source === "");
    if (!detachesSourceOwnership) {
      assertMutableTool(existing);
    }
    if (req.body.adapterConfig !== undefined) {
      assertHttpArtifactAssertionFloor({
        adapterType: req.body.adapterType ?? existing.adapterType,
        adapterConfig: req.body.adapterConfig,
      });
      req.body.adapterConfig = await secrets.normalizeAdapterConfigForPersistence(
        companyId, req.body.adapterConfig, { strictMode: strictSecretsMode },
      );
    }
    let tool;
    try {
      tool = await toolService.updateDefinition(db, toolId, req.body);
    } catch (error) {
      throwToolNameConflict(error, req.body.name ?? existing.name);
    }
    if (!tool) {
      throw notFound("Tool not found");
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "company.tool_updated",
      entityType: "tool_definition",
      entityId: tool.id,
      details: {
        name: tool.name,
        adapterType: tool.adapterType,
        enabled: tool.enabled,
        changedKeys: Object.keys(req.body),
      },
    });
    res.json(maskTool(tool));
  });

  router.delete("/companies/:companyId/tools/:toolId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const toolId = req.params.toolId as string;
    await assertCompanyAdminAccess(access, req, companyId);
    const existing = await requireCompanyTool(db, companyId, toolId);
    assertMutableTool(existing);
    const deleted = await toolService.deleteDefinition(db, toolId);
    if (!deleted) {
      throw notFound("Tool not found");
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "company.tool_deleted",
      entityType: "tool_definition",
      entityId: existing.id,
      details: {
        name: existing.name,
        adapterType: existing.adapterType,
      },
    });
    res.json({ ok: true });
  });

  router.post(
    "/companies/:companyId/tools/:toolId/test",
    validate(testToolSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const toolId = req.params.toolId as string;
      await assertCompanyAdminAccess(access, req, companyId);
      const tool = await requireCompanyTool(db, companyId, toolId);
      const outcome = await executeTest({
        db,
        companyId,
        tool,
        input: req.body.input,
        dispatcher: toolDispatcher,
      });
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "company.tool_tested",
        entityType: "tool_definition",
        entityId: tool.id,
        details: {
          name: tool.name,
          adapterType: tool.adapterType,
          ok: outcome.ok,
          httpStatus: outcome.httpStatus,
        },
      });
      res.json(outcome);
    },
  );

  return router;
}
