import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperwork/db";
import { badRequest, unauthorized } from "../errors.js";
import { accessService } from "../services/access.js";
import {
  deleteVoiceRealtimeConfig,
  getVoiceRealtimeConfigView,
  testVoiceRealtimeConfig,
  upsertVoiceRealtimeConfig,
} from "../services/voice-realtime-config.js";
import {
  completeVoiceSession,
  createVoiceSession,
  listVoiceSessions,
} from "../services/voice-realtime-sessions.js";
import { assertCompanyAccess, assertCompanyAdminAccess, getActorInfo } from "./authz.js";

const uuidSchema = z.string().uuid();

const upsertConfigBodySchema = z.object({
  enabled: z.boolean().optional(),
  livekitUrl: z.string().max(2048).nullable().optional(),
  defaultModel: z.string().trim().min(1).max(120).optional(),
  livekitApiKey: z.string().max(512).nullable().optional(),
  livekitApiSecret: z.string().max(512).nullable().optional(),
  openaiApiKey: z.string().max(512).nullable().optional(),
  clearLivekitApiKey: z.boolean().optional(),
  clearLivekitApiSecret: z.boolean().optional(),
  clearOpenaiApiKey: z.boolean().optional(),
}).strict();

const createSessionBodySchema = z.object({
  channelId: z.string().uuid().nullable().optional(),
  threadId: z.string().uuid().nullable().optional(),
  agentId: z.string().uuid().nullable().optional(),
  model: z.string().trim().min(1).max(120).nullable().optional(),
  participantName: z.string().trim().min(1).max(120).nullable().optional(),
}).strict();

const completeSessionBodySchema = z.object({
  status: z.enum(["completed", "failed", "cancelled"]).optional(),
  durationSec: z.number().int().min(0).max(86_400).optional(),
  inputAudioTokens: z.number().int().min(0).max(100_000_000).optional(),
  outputAudioTokens: z.number().int().min(0).max(100_000_000).optional(),
  inputTextTokens: z.number().int().min(0).max(100_000_000).optional(),
  outputTextTokens: z.number().int().min(0).max(100_000_000).optional(),
  costCents: z.number().int().min(0).max(100_000_000).optional(),
  summaryMarkdown: z.string().max(16_000).nullable().optional(),
}).strict();

function uuidParam(req: Request, name: string): string {
  const raw = req.params[name];
  const value = Array.isArray(raw) ? "" : raw ?? "";
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw badRequest(`Invalid ${name}`);
  return parsed.data;
}

function parseLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) || typeof value !== "string" || !/^\d+$/.test(value)) {
    throw badRequest("Invalid limit");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw badRequest("Invalid limit");
  return parsed;
}

export function voiceRealtimeRoutes(db: Db): Router {
  const router = Router();
  const access = accessService(db);

  async function requireAdminCompanyId(req: Request): Promise<string> {
    if (req.actor.type === "none") throw unauthorized();
    const companyId = uuidParam(req, "companyId");
    await assertCompanyAdminAccess(access, req, companyId);
    return companyId;
  }

  function requireMemberCompanyId(req: Request): string {
    const rawCompanyId = Array.isArray(req.params.companyId) ? "" : req.params.companyId ?? "";
    assertCompanyAccess(req, rawCompanyId);
    return uuidParam(req, "companyId");
  }

  function secretActor(req: Request) {
    const actor = getActorInfo(req);
    return { userId: actor.actorType === "user" ? actor.actorId : null, agentId: actor.agentId };
  }

  router.get("/companies/:companyId/voice-realtime/config", async (req, res) => {
    const companyId = await requireAdminCompanyId(req);
    res.json(await getVoiceRealtimeConfigView(db, companyId));
  });

  router.put("/companies/:companyId/voice-realtime/config", async (req, res) => {
    const companyId = await requireAdminCompanyId(req);
    const body = upsertConfigBodySchema.parse(req.body ?? {});
    res.json(await upsertVoiceRealtimeConfig(db, companyId, body, secretActor(req)));
  });

  router.delete("/companies/:companyId/voice-realtime/config", async (req, res) => {
    const companyId = await requireAdminCompanyId(req);
    res.json(await deleteVoiceRealtimeConfig(db, companyId, secretActor(req)));
  });

  router.post("/companies/:companyId/voice-realtime/config/test", async (req, res) => {
    const companyId = await requireAdminCompanyId(req);
    res.json(await testVoiceRealtimeConfig(db, companyId));
  });

  router.get("/companies/:companyId/voice-realtime/sessions", async (req, res) => {
    const companyId = requireMemberCompanyId(req);
    res.json(await listVoiceSessions(db, companyId, parseLimit(req.query.limit)));
  });

  router.post("/companies/:companyId/voice-realtime/sessions", async (req, res) => {
    const companyId = requireMemberCompanyId(req);
    const body = createSessionBodySchema.parse(req.body ?? {});
    const actor = getActorInfo(req);
    const result = await createVoiceSession(db, companyId, actor.actorId, body, {
      actorType: actor.actorType,
      runId: actor.runId,
    });
    res.status(201).json(result);
  });

  router.post("/companies/:companyId/voice-realtime/sessions/:sessionId/complete", async (req, res) => {
    const companyId = requireMemberCompanyId(req);
    const sessionId = uuidParam(req, "sessionId");
    const body = completeSessionBodySchema.parse(req.body ?? {});
    const actor = getActorInfo(req);
    const result = await completeVoiceSession(db, companyId, sessionId, actor.actorId, body, {
      actorType: actor.actorType,
      runId: actor.runId,
    });
    res.json(result);
  });

  return router;
}
