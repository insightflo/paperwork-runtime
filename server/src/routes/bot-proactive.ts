import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperwork/db";
import { badRequest } from "../errors.js";
import { accessService, logActivity } from "../services/index.js";
import {
  archiveCollabChannel,
  executeProactiveIdea,
  listProactiveFeed,
  listProactiveGoals,
  listProactiveIdeas,
  restoreCollabChannel,
  restorePausedEnterpriseBot,
} from "../services/bot-proactive-projection.js";
import {
  assertCompanyAccess,
  assertCompanyAdminAccess,
  assertCompanyWriteAccess,
  getActorInfo,
} from "./authz.js";
import { voiceRealtimeRoutes } from "./voice-realtime.js";

const uuidSchema = z.string().uuid();
const executeIdeaSchema = z.object({
  channelId: z.string().uuid().optional(),
  targetAgentId: z.string().uuid().optional(),
  priority: z.enum(["low", "medium", "high", "critical"]).optional(),
}).strict();

function uuidParam(req: Request, name: string) {
  const raw = req.params[name];
  const value = Array.isArray(raw) ? "" : raw ?? "";
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw badRequest(`Invalid ${name}`);
  return parsed.data;
}

function parseLimit(value: unknown) {
  if (value === undefined) return undefined;
  if (Array.isArray(value) || typeof value !== "string" || !/^\d+$/.test(value)) {
    throw badRequest("Invalid limit");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw badRequest("Invalid limit");
  return parsed;
}

export function botProactiveRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);

  function companyIdAfterReadAuth(req: Request) {
    assertCompanyAccess(req, req.params.companyId as string);
    return uuidParam(req, "companyId");
  }

  async function companyIdAfterWriteAuth(req: Request) {
    await assertCompanyWriteAccess(access, req, req.params.companyId as string);
    return uuidParam(req, "companyId");
  }

  async function companyIdAfterAdminAuth(req: Request) {
    await assertCompanyAdminAccess(access, req, req.params.companyId as string);
    return uuidParam(req, "companyId");
  }

  async function logMutation(
    req: Request,
    companyId: string,
    action: string,
    entityType: string,
    entityId: string,
    details: Record<string, unknown>,
  ) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action,
      entityType,
      entityId,
      details,
    });
  }

  router.get("/companies/:companyId/bot-workspace/feed", async (req, res) => {
    const companyId = companyIdAfterReadAuth(req);
    res.json(await listProactiveFeed(db, companyId, parseLimit(req.query.limit)));
  });

  router.get("/companies/:companyId/bot-workspace/goals", async (req, res) => {
    const companyId = companyIdAfterReadAuth(req);
    res.json(await listProactiveGoals(db, companyId, parseLimit(req.query.limit)));
  });

  router.get("/companies/:companyId/bot-workspace/ideas", async (req, res) => {
    const companyId = companyIdAfterReadAuth(req);
    res.json(await listProactiveIdeas(db, companyId, parseLimit(req.query.limit)));
  });

  router.post("/companies/:companyId/bot-workspace/ideas/:ideaId/execute", async (req, res) => {
    const companyId = await companyIdAfterWriteAuth(req);
    const ideaId = uuidParam(req, "ideaId");
    const parsed = executeIdeaSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest("Invalid execute payload");
    const result = await executeProactiveIdea(db, companyId, ideaId, getActorInfo(req), parsed.data);
    res.status(201).json(result);
  });

  router.post("/companies/:companyId/collab-channels/:channelId/archive", async (req, res) => {
    const companyId = await companyIdAfterAdminAuth(req);
    const channelId = uuidParam(req, "channelId");
    const channel = await archiveCollabChannel(db, companyId, channelId);
    await logMutation(req, companyId, "collab.channel.archived", "collab_channel", channelId, {
      channelId,
    });
    res.json(channel);
  });

  router.post("/companies/:companyId/collab-channels/:channelId/restore", async (req, res) => {
    const companyId = await companyIdAfterAdminAuth(req);
    const channelId = uuidParam(req, "channelId");
    const channel = await restoreCollabChannel(db, companyId, channelId);
    await logMutation(req, companyId, "collab.channel.restored", "collab_channel", channelId, {
      channelId,
    });
    res.json(channel);
  });

  const handleRestoreBot = async (req: Request, res: import("express").Response) => {
    const companyId = await companyIdAfterAdminAuth(req);
    const botId = uuidParam(req, "botId");
    const bot = await restorePausedEnterpriseBot(db, companyId, botId);
    await logMutation(req, companyId, "enterprise_bot.restored", "enterprise_bot", botId, {
      botId,
    });
    res.json(bot);
  };
  router.post("/companies/:companyId/enterprise-bots/bots/:botId/restore", handleRestoreBot);
  router.post("/companies/:companyId/bots/:botId/restore", handleRestoreBot);
  router.use(voiceRealtimeRoutes(db));

  return router;
}
