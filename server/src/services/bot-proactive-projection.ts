import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  bots,
  collabChannels,
  companyKnowledgePatterns,
  goals,
  issues,
  type Db,
} from "@paperwork/db";
import { conflict, notFound } from "../errors.js";
import { issueService, logActivity } from "./index.js";
import { collabChannelsService } from "./collab-channels.js";
import { sanitizeAuditDetails } from "./bot-audit-sanitize.js";

export interface ProactiveActor {
  actorType: "user" | "agent";
  actorId: string;
  agentId?: string | null;
  runId?: string | null;
}

export interface ExecuteProactiveIdeaOptions {
  channelId?: string;
  targetAgentId?: string;
  priority?: "low" | "medium" | "high" | "critical";
}

const publicBotColumns = {
  id: bots.id,
  companyId: bots.companyId,
  kind: bots.kind,
  name: bots.name,
  ownerUserId: bots.ownerUserId,
  teamId: bots.teamId,
  agentId: bots.agentId,
  callableBy: bots.callableBy,
  status: bots.status,
  webhookUrl: bots.webhookUrl,
  lastPingAt: bots.lastPingAt,
  lastPingStatus: bots.lastPingStatus,
  createdAt: bots.createdAt,
  updatedAt: bots.updatedAt,
} as const;

function clampLimit(limit: number) {
  const integer = Number.isFinite(limit) ? Math.floor(limit) : 1;
  return Math.max(1, Math.min(100, integer));
}

function ideaBody(idea: typeof companyKnowledgePatterns.$inferSelect) {
  return [idea.summary, idea.whatWorked].filter(Boolean).join("\n\n");
}

function serializeChannel(row: typeof collabChannels.$inferSelect) {
  return {
    ...row,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function setChannelArchiveState(
  db: Db,
  companyId: string,
  channelId: string,
  archived: boolean,
) {
  const now = new Date();
  const predicate = archived ? isNull(collabChannels.archivedAt) : isNotNull(collabChannels.archivedAt);
  const [updated] = await db
    .update(collabChannels)
    .set({ archivedAt: archived ? now : null, updatedAt: now })
    .where(and(
      eq(collabChannels.id, channelId),
      eq(collabChannels.companyId, companyId),
      predicate,
    ))
    .returning();
  if (updated) return serializeChannel(updated);

  const [existing] = await db
    .select({ id: collabChannels.id })
    .from(collabChannels)
    .where(and(eq(collabChannels.id, channelId), eq(collabChannels.companyId, companyId)))
    .limit(1);
  if (!existing) throw notFound("Channel not found");
  throw conflict(archived ? "channel_already_archived" : "channel_not_archived");
}

const issueIdAsUuid = sql`CASE
  WHEN ${activityLog.entityType} = 'issue'
    AND ${activityLog.entityId} ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  THEN ${activityLog.entityId}::uuid
END`;

export async function listProactiveFeed(db: Db, companyId: string, limit = 30) {
  const rows = await db
    .select({ activityLog })
    .from(activityLog)
    .leftJoin(issues, sql`${issues.id} = ${issueIdAsUuid}`)
    .where(and(
      eq(activityLog.companyId, companyId),
      or(sql`${activityLog.entityType} != 'issue'`, isNull(issues.hiddenAt)),
    ))
    .orderBy(desc(activityLog.createdAt))
    .limit(clampLimit(limit));
  return rows.map(({ activityLog: row }) => ({ ...row, details: sanitizeAuditDetails(row.details ?? null) }));
}

export async function listProactiveGoals(db: Db, companyId: string, limit = 50) {
  return db
    .select()
    .from(goals)
    .where(eq(goals.companyId, companyId))
    .orderBy(desc(goals.updatedAt))
    .limit(clampLimit(limit));
}

export async function listProactiveIdeas(db: Db, companyId: string, limit = 30) {
  return db
    .select()
    .from(companyKnowledgePatterns)
    .where(and(
      eq(companyKnowledgePatterns.companyId, companyId),
      inArray(companyKnowledgePatterns.status, ["draft", "active"]),
      isNull(companyKnowledgePatterns.supersededById),
    ))
    .orderBy(desc(companyKnowledgePatterns.createdAt))
    .limit(clampLimit(limit));
}

export async function executeProactiveIdea(
  db: Db,
  companyId: string,
  ideaId: string,
  actor: ProactiveActor,
  opts: ExecuteProactiveIdeaOptions,
) {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const [idea] = await tx
      .select()
      .from(companyKnowledgePatterns)
      .where(and(
        eq(companyKnowledgePatterns.id, ideaId),
        eq(companyKnowledgePatterns.companyId, companyId),
      ))
      .limit(1)
      .for("update");
    if (!idea) throw notFound("Idea not found");
    if (idea.status === "retired" || idea.supersededById !== null) {
      throw conflict("Idea is retired or superseded");
    }

    if (opts.targetAgentId) {
      const [agent] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, opts.targetAgentId), eq(agents.companyId, companyId)))
        .limit(1);
      if (!agent) throw notFound("Target agent not found");
    }

    const body = ideaBody(idea);
    let targetType: "collab_thread" | "issue";
    let targetId: string;
    let thread: Awaited<ReturnType<ReturnType<typeof collabChannelsService>["createThread"]>> | null = null;
    let issue: Awaited<ReturnType<ReturnType<typeof issueService>["create"]>> | null = null;

    if (opts.channelId) {
      targetType = "collab_thread";
      thread = await collabChannelsService(tx).createThread(companyId, opts.channelId, {
        title: idea.title,
        body,
        targetAgentId: opts.targetAgentId ?? null,
        authorType: actor.actorType,
        authorId: actor.actorId,
      });
      targetId = thread.id;
    } else {
      targetType = "issue";
      issue = await issueService(tx).create(companyId, {
        title: idea.title,
        description: body,
        status: "todo",
        priority: opts.priority ?? "medium",
        assigneeAgentId: opts.targetAgentId ?? null,
      });
      targetId = issue.id;
    }

    await logActivity(tx, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId ?? null,
      runId: actor.runId ?? null,
      action: "bot_workspace.idea_executed",
      entityType: targetType,
      entityId: targetId,
      details: {
        sourceIdeaId: idea.id,
        targetType,
        targetId,
        channelId: opts.channelId ?? null,
      },
    });

    return targetType === "collab_thread"
      ? { targetType, sourceIdeaId: idea.id, thread }
      : { targetType, sourceIdeaId: idea.id, issue };
  });
}

export async function archiveCollabChannel(db: Db, companyId: string, channelId: string) {
  return setChannelArchiveState(db, companyId, channelId, true);
}

export async function restoreCollabChannel(db: Db, companyId: string, channelId: string) {
  return setChannelArchiveState(db, companyId, channelId, false);
}

export async function restorePausedEnterpriseBot(db: Db, companyId: string, botId: string) {
  const [updated] = await db
    .update(bots)
    .set({ status: "active", updatedAt: new Date() })
    .where(and(
      eq(bots.id, botId),
      eq(bots.companyId, companyId),
      eq(bots.status, "paused"),
    ))
    .returning(publicBotColumns);
  if (updated) return updated;

  const [existing] = await db
    .select({ status: bots.status })
    .from(bots)
    .where(and(eq(bots.id, botId), eq(bots.companyId, companyId)))
    .limit(1);
  if (!existing) throw notFound("Bot not found");
  if (existing.status === "revoked") throw conflict("revoked_bot_cannot_be_restored");
  throw conflict("bot_not_paused");
}
