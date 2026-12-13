// collab-channels REST routes: company-scoped channel/thread/huddle APIs.
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { and, eq, isNull } from "drizzle-orm";
import { collabChannels, collabMessages, collabThreads, type Db } from "@paperwork/db";
import { exceptionHuddleDecisionSchema, exceptionHuddleStatusSchema } from "@paperwork/shared/validators/exception-huddle";
import { assertCompanyAccess, assertCompanyAdminAccess, assertCompanyWriteAccess, getActorInfo } from "./authz.js";
import { badRequest, forbidden, notFound } from "../errors.js";
import { accessService, logActivity } from "../services/index.js";
import { collabChannelsService } from "../services/collab-channels.js";
import { parseCollabListLimitQuery } from "../services/collab-channel-queries.js";
import { parseCollabSearchQuery, searchCollabMessages } from "../services/collab-message-search.js";
import { conveneExceptionHuddle, decideExceptionHuddle, getExceptionHuddle, postExceptionHuddleTurn } from "../services/missions/exception-huddle-service.js";
import { listMissionExceptionHuddles } from "../services/missions/exception-huddle-queries.js";
import { getExceptionHuddleTelemetrySummary } from "../services/missions/exception-huddle-summary-service.js";
import { listExceptionHuddleAuditEntries } from "../services/missions/exception-huddle-audit-query.js";
import { executePlannedExceptionHuddleDecision } from "../services/missions/exception-huddle-decision-executor.js";

type ChannelRow = typeof collabChannels.$inferSelect;
type ThreadRow = typeof collabThreads.$inferSelect;
type MessageRow = typeof collabMessages.$inferSelect;

const iso = (value: Date) => value.toISOString();
const serializeChannel = (row: ChannelRow) => ({
  id: row.id, companyId: row.companyId, slug: row.slug, name: row.name, description: row.description, memberAgentIds: row.memberAgentIds, leadAgentId: row.leadAgentId, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
});
const serializeThread = (row: ThreadRow) => ({
  id: row.id, companyId: row.companyId, channelId: row.channelId, title: row.title, status: row.status, ownerAgentId: row.ownerAgentId, assignmentCount: row.assignmentCount, replyCount: row.replyCount, createdByActorType: row.createdByActorType, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
});
const serializeMessage = (row: MessageRow) => ({
  id: row.id, companyId: row.companyId, channelId: row.channelId, threadId: row.threadId, authorType: row.authorType, authorId: row.authorId, actionKind: row.actionKind, targetAgentId: row.targetAgentId, body: row.body, expectsReply: row.expectsReply, metadata: row.metadata ?? null, createdAt: iso(row.createdAt),
});

const createChannelSchema = z.object({
  name: z.string().min(1), description: z.string().optional(),
  memberAgentIds: z.array(z.string().uuid()).min(1), leadAgentId: z.string().uuid().nullable().optional(),
});
const createThreadSchema = z.object({
  title: z.string().min(1), body: z.string().min(1), targetAgentId: z.string().uuid().nullable().optional(),
});
const choiceOptionSchema = z.object({
  id: z.string().trim().min(1).max(64), label: z.string().trim().min(1).max(120), value: z.string().trim().min(1).max(200),
}).strict();
const postMessageSchema = z.object({
  body: z.string().min(1), actionKind: z.enum(["message", "user_steer"]).optional(),
  targetAgentId: z.string().uuid().nullable().optional(), choices: z.array(choiceOptionSchema).max(8).optional(),
});

const uuid = z.string().uuid();
const conveneHuddleSchema = z.object({
  missionId: uuid, workflowRunId: uuid, sourceStepId: z.string().trim().min(1), sourceIssueId: uuid.nullish(),
  ownerAgentId: uuid, producerAgentId: uuid, validatorAgentId: uuid,
  workProductLinks: z.array(z.string().min(1)).default([]), failureSummary: z.string().trim().min(1),
  errorCode: z.string().nullish(), errorSummary: z.string().nullish(), verdict: z.string().nullish(),
  stepRole: z.string().nullish(), failureKind: z.string().nullish(), qaFailureCount: z.number().int().nullish(),
}).strict();
const huddleTurnSchema = z.object({ actorAgentId: uuid.optional(), body: z.string().trim().min(1) }).strict();
const huddleDecisionSchema = z.object({ actorAgentId: uuid.optional(), decision: exceptionHuddleDecisionSchema }).strict();

const singleTrimmedQueryParam = (value: unknown, name: string) => {
  if (value === undefined) return undefined;
  if (Array.isArray(value) || typeof value !== "string") throw badRequest(`Invalid ${name}`);
  return value.trim() || undefined;
};
const positiveIntegerQueryParam = (value: unknown, name: string) => {
  if (value === undefined) return undefined;
  const parsed = Array.isArray(value) || typeof value !== "string" ? NaN : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw badRequest(`Invalid ${name}`);
  return parsed;
};

export function collabChannelsRoutes(db: Db) {
  const router = Router();
  const svc = collabChannelsService(db);
  const access = accessService(db);

  /** [활동 기록] 변이 라우트 공통 — actor 정보를 구조화 활동 로그로 남긴다. */
  function logMutation(req: Request, action: string, entityType: string, entityId: string, details: Record<string, unknown>) {
    const actor = getActorInfo(req);
    return logActivity(db, {
      companyId: req.params.companyId as string,
      actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
      action, entityType, entityId, details,
    });
  }

  function parseBody<S extends z.ZodTypeAny>(schema: S, req: Request, res: Response): z.infer<S> | null {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation error", details: parsed.error.errors });
      return null;
    }
    return parsed.data;
  }

  function resolveHuddleActor(req: Request, requestedAgentId: string | undefined) {
    const actor = getActorInfo(req);
    if (actor.actorType === "agent") {
      if (requestedAgentId && requestedAgentId !== actor.agentId) {
        throw forbidden("Agent cannot act as another agent");
      }
      return actor.agentId;
    }
    return requestedAgentId ?? null;
  }

  router.get("/companies/:companyId/collab-channels", async (req, res) => {
    const { companyId } = req.params as Record<string, string>;
    assertCompanyAccess(req, companyId);
    res.json((await svc.listChannels(companyId)).map(serializeChannel));
  });

  router.get("/companies/:companyId/collab-channels/search", async (req, res) => {
    const { companyId } = req.params as Record<string, string>;
    assertCompanyAccess(req, companyId);
    const parsed = parseCollabSearchQuery({
      q: req.query.q, limit: req.query.limit, sinceHours: req.query.sinceHours,
      channelId: req.query.channelId, threadId: req.query.threadId,
    });
    if (parsed.channelId && !uuid.safeParse(parsed.channelId).success) throw badRequest("Invalid channelId");
    if (parsed.threadId && !uuid.safeParse(parsed.threadId).success) throw badRequest("Invalid threadId");
    const activeChannels = await db.select({ id: collabChannels.id }).from(collabChannels)
      .where(and(eq(collabChannels.companyId, companyId), isNull(collabChannels.archivedAt)));
    const allowedChannelIds = activeChannels.map((row) => row.id);
    if (parsed.channelId && !allowedChannelIds.includes(parsed.channelId)) throw notFound("Channel not found");
    const hits = await searchCollabMessages(db, companyId, { ...parsed, allowedChannelIds });
    res.json({ messages: hits.map((hit) => ({ ...hit, createdAt: iso(hit.createdAt) })) });
  });

  router.post("/companies/:companyId/collab-channels", async (req, res) => {
    const { companyId } = req.params as Record<string, string>;
    await assertCompanyWriteAccess(access, req, companyId);
    const input = parseBody(createChannelSchema, req, res); if (!input) return;
    const actor = getActorInfo(req);
    const channel = await svc.createChannel(companyId, {
      ...input,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
    });
    await logMutation(req, "collab.channel.created", "collab_channel", channel.id, { name: channel.name, slug: channel.slug });
    res.status(201).json(serializeChannel(channel));
  });

  router.get("/companies/:companyId/collab-channels/:channelId/threads", async (req, res) => {
    const { companyId, channelId } = req.params as Record<string, string>;
    assertCompanyAccess(req, companyId);
    const limit = parseCollabListLimitQuery(req.query.limit);
    res.json((await svc.listThreads(companyId, channelId, { limit })).map(serializeThread));
  });

  router.post("/companies/:companyId/collab-channels/:channelId/threads", async (req, res) => {
    const { companyId, channelId } = req.params as Record<string, string>;
    await assertCompanyWriteAccess(access, req, companyId);
    const input = parseBody(createThreadSchema, req, res); if (!input) return;
    const actor = getActorInfo(req);
    const thread = await svc.createThread(companyId, channelId, {
      ...input, authorType: actor.actorType, authorId: actor.actorId,
    });
    await logMutation(req, "collab.thread.created", "collab_thread", thread.id, { channelId, title: thread.title });
    res.status(201).json(serializeThread(thread));
  });

  router.get("/companies/:companyId/collab-channels/:channelId/threads/:threadId/messages", async (req, res) => {
    const { companyId, channelId, threadId } = req.params as Record<string, string>;
    assertCompanyAccess(req, companyId);
    const limit = parseCollabListLimitQuery(req.query.limit);
    res.json((await svc.listMessages(companyId, channelId, threadId, { limit })).map(serializeMessage));
  });

  router.post("/companies/:companyId/collab-channels/:channelId/threads/:threadId/messages", async (req, res) => {
    const { companyId, channelId, threadId } = req.params as Record<string, string>;
    await assertCompanyWriteAccess(access, req, companyId);
    const input = parseBody(postMessageSchema, req, res); if (!input) return;
    const actor = getActorInfo(req);
    const message = await svc.postMessage(companyId, channelId, threadId, {
      ...input, authorType: actor.actorType, authorId: actor.actorId,
    });
    await logMutation(req, "collab.message.posted", "collab_message", message.id, { channelId, threadId, actionKind: message.actionKind });
    res.status(201).json(serializeMessage(message));
  });

  router.post("/companies/:companyId/collab-channels/:channelId/threads/:threadId/resume", async (req, res) => {
    const { companyId, channelId, threadId } = req.params as Record<string, string>;
    await assertCompanyWriteAccess(access, req, companyId);
    const actor = getActorInfo(req);
    const thread = await svc.resumeThread(companyId, channelId, threadId, actor.actorType === "user" ? actor.actorId : null);
    await logMutation(req, "collab.thread.resumed", "collab_thread", thread.id, { channelId });
    res.json(serializeThread(thread));
  });

  router.post("/companies/:companyId/collab-channels/:channelId/threads/:threadId/interrupt", async (req, res) => {
    const { companyId, channelId, threadId } = req.params as Record<string, string>;
    await assertCompanyWriteAccess(access, req, companyId);
    const actor = getActorInfo(req);
    const result = await svc.interruptThread(companyId, channelId, threadId, actor.actorType);
    await logMutation(req, "collab.thread.interrupted", "collab_thread", result.thread.id, {
      channelId, actorType: actor.actorType, cancelledWakeups: result.cancelledWakeups, scope: result.scope,
    });
    res.json({ thread: serializeThread(result.thread), cancelledWakeups: result.cancelledWakeups, scope: result.scope });
  });

  router.get("/companies/:companyId/collab-channels/missions/:missionId/huddles", async (req, res) => {
    const { companyId, missionId } = req.params as Record<string, string>;
    assertCompanyAccess(req, companyId);
    const parsedStatus = req.query.status === undefined ? undefined : exceptionHuddleStatusSchema.safeParse(req.query.status);
    if (parsedStatus && !parsedStatus.success) { res.status(400).json({ error: "Invalid huddle status filter" }); return; }
    const rawLimit = req.query.limit;
    const limit = typeof rawLimit === "string" && /^\d+$/.test(rawLimit) ? Number(rawLimit) : undefined;
    if (rawLimit !== undefined && (limit === undefined || !Number.isSafeInteger(limit) || limit <= 0)) {
      res.status(400).json({ error: "Invalid huddle limit filter" });
      return;
    }
    const status = parsedStatus?.success ? parsedStatus.data : undefined;
    const result = await listMissionExceptionHuddles(db, { companyId, missionId, status, limit });
    res.status(200).json({ missionId, counts: result.counts, items: result.items });
  });

  router.post("/companies/:companyId/collab-channels/huddles", async (req, res) => {
    const { companyId } = req.params as Record<string, string>;
    await assertCompanyWriteAccess(access, req, companyId);
    const input = parseBody(conveneHuddleSchema, req, res); if (!input) return;
    const result = await conveneExceptionHuddle(db, { ...input, companyId });
    if (!result.convened) { res.status(200).json(result); return; }
    await logMutation(req, "collab.huddle.convened", "collab_thread", result.threadId, {
      channelId: result.channelId, missionId: input.missionId, sourceStepId: input.sourceStepId,
    });
    res.status(201).json(result);
  });

  router.get("/companies/:companyId/collab-channels/huddles/telemetry", async (req, res) => {
    const { companyId } = req.params as Record<string, string>;
    assertCompanyAccess(req, companyId);
    const rawMissionId = req.query.missionId;
    if (rawMissionId !== undefined && typeof rawMissionId !== "string") { res.status(400).json({ error: "missionId must be a string" }); return; }
    const trimmedMissionId = typeof rawMissionId === "string" ? rawMissionId.trim() : "";
    const missionId = trimmedMissionId.length > 0 ? trimmedMissionId : undefined;
    const summary = await getExceptionHuddleTelemetrySummary(db, { companyId, ...(missionId ? { missionId } : {}) });
    res.json({ companyId, missionId: missionId ?? null, summary });
  });

  router.get("/companies/:companyId/collab-channels/huddles/audit", async (req, res) => {
    const { companyId } = req.params as Record<string, string>;
    assertCompanyAccess(req, companyId);
    const missionId = singleTrimmedQueryParam(req.query.missionId, "missionId");
    const threadId = singleTrimmedQueryParam(req.query.threadId, "threadId");
    const limit = positiveIntegerQueryParam(req.query.limit, "limit");
    const entries = await listExceptionHuddleAuditEntries(db, { companyId, missionId, threadId, limit });
    res.json({ companyId, entries });
  });

  router.get("/companies/:companyId/collab-channels/huddles/:threadId", async (req, res) => {
    const { companyId, threadId } = req.params as Record<string, string>;
    assertCompanyAccess(req, companyId);
    const result = await getExceptionHuddle(db, companyId, threadId);
    if (!result) { res.status(404).json({ error: "Huddle not found" }); return; }
    res.json({ thread: serializeThread(result.thread), huddle: result.huddle, messages: result.messages.map(serializeMessage) });
  });

  router.post("/companies/:companyId/collab-channels/huddles/:threadId/turns", async (req, res) => {
    const { companyId, threadId } = req.params as Record<string, string>;
    await assertCompanyWriteAccess(access, req, companyId);
    const input = parseBody(huddleTurnSchema, req, res); if (!input) return;
    const actorAgentId = resolveHuddleActor(req, input.actorAgentId);
    if (!actorAgentId) { res.status(400).json({ error: "actorAgentId is required" }); return; }
    const result = await postExceptionHuddleTurn(db, { companyId, threadId, actorAgentId, body: input.body });
    await logMutation(req, "collab.huddle.turn_posted", "collab_thread", threadId, { actorAgentId });
    res.status(201).json({ ...result, message: serializeMessage(result.message) });
  });

  router.post("/companies/:companyId/collab-channels/huddles/:threadId/decide", async (req, res) => {
    const { companyId, threadId } = req.params as Record<string, string>;
    if (req.actor.type === "agent") assertCompanyAccess(req, companyId);
    else await assertCompanyAdminAccess(access, req, companyId);
    const input = parseBody(huddleDecisionSchema, req, res); if (!input) return;
    const actorAgentId = resolveHuddleActor(req, input.actorAgentId);
    if (!actorAgentId) { res.status(400).json({ error: "actorAgentId is required" }); return; }
    const result = await decideExceptionHuddle(db, { companyId, threadId, actorAgentId, decision: input.decision });
    const execution = result.executionPlan ? await executePlannedExceptionHuddleDecision(db, { companyId, threadId, plan: result.executionPlan }) : null;
    await logMutation(req, "collab.huddle.decided", "collab_thread", threadId, { actorAgentId, decisionKind: result.nextAction });
    res.json({ ...result, execution });
  });

  return router;
}
