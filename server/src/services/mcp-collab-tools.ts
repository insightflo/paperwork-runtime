import { and, eq, isNull } from "drizzle-orm";
import { agents, collabChannels, type Db } from "@paperwork/db";
import { HttpError } from "../errors.js";
import { issueService, logActivity } from "./index.js";
import { evaluateAgentMcpAccess, type AgentMcpAccessPolicy } from "./agent-mcp-access-policy.js";
import { ChannelActionError, collabChannelsService } from "./collab-channels.js";
import { searchCollabMessages } from "./collab-message-search.js";
import { ensurePersonalEndpointTables, listEndpointsDb } from "./endpoint-bot-db-store.js";
import {
  MCP_COLLAB_SERVER_NAME, mcpCollabToolInputSchemas,
  type checkInboxInputSchema, type createTaskInputSchema, type notifyHumanInputSchema,
  type replyMessageInputSchema, type searchChannelMessagesInputSchema, type sendMessageInputSchema, type updateTaskInputSchema,
} from "./mcp-collab-schemas.js";
import type { z } from "zod";

export interface McpCollabActorContext {
  companyId: string;
  actorType: "user" | "agent";
  actorId: string;
  agentId: string | null;
}

export class McpToolError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.rpcCode = rpcCode;
  }
}

type CollabService = ReturnType<typeof collabChannelsService>;
type IssuesService = ReturnType<typeof issueService>;
export interface McpCollabToolDeps {
  collabService?: typeof collabChannelsService;
  issueService?: typeof issueService;
  listEndpointsDb?: typeof listEndpointsDb;
  ensurePersonalEndpointTables?: typeof ensurePersonalEndpointTables;
  logActivity?: typeof logActivity;
  evaluateAgentMcpAccess?: typeof evaluateAgentMcpAccess;
}

const invalidParams = (message: string) => new McpToolError(-32602, message);
const iso = (value: Date) => value.toISOString();
const serializeThread = (row: typeof import("@paperwork/db").collabThreads.$inferSelect) => ({
  id: row.id, channelId: row.channelId, title: row.title, status: row.status,
  ownerAgentId: row.ownerAgentId, assignmentCount: row.assignmentCount, replyCount: row.replyCount,
  createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
});
const serializeMessage = (row: typeof import("@paperwork/db").collabMessages.$inferSelect) => ({
  id: row.id, channelId: row.channelId, threadId: row.threadId, authorType: row.authorType,
  authorId: row.authorId, actionKind: row.actionKind, targetAgentId: row.targetAgentId,
  body: row.body, expectsReply: row.expectsReply, createdAt: iso(row.createdAt),
});
const serializeTask = (row: {
  id: string; identifier: string | null; title: string; status: string; priority: string; assigneeAgentId: string | null;
}) => ({
  id: row.id, identifier: row.identifier, title: row.title,
  status: row.status, priority: row.priority, assigneeAgentId: row.assigneeAgentId,
});

function parsePolicy(value: unknown): AgentMcpAccessPolicy | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") throw new McpToolError(-32003, "MCP access denied: invalid_policy");
  const candidate = value as { mode?: unknown; servers?: unknown };
  const validMode = candidate.mode === "allow_all" || candidate.mode === "allowlist" || candidate.mode === "denylist";
  if (!validMode || !Array.isArray(candidate.servers) || candidate.servers.some((server) => typeof server !== "string")) {
    throw new McpToolError(-32003, "MCP access denied: invalid_policy");
  }
  return { mode: candidate.mode as AgentMcpAccessPolicy["mode"], servers: candidate.servers };
}

async function assertAgentMcpAccess(db: Db, actor: McpCollabActorContext, deps: McpCollabToolDeps) {
  if (actor.actorType !== "agent") return;
  if (!actor.agentId) throw new McpToolError(-32003, "Agent not found in company");
  const [agent] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents)
    .where(and(eq(agents.id, actor.agentId), eq(agents.companyId, actor.companyId))).limit(1);
  if (!agent) throw new McpToolError(-32003, "Agent not found in company");
  const policy = parsePolicy(agent.adapterConfig?.mcpAccessPolicy);
  const evaluate = deps.evaluateAgentMcpAccess ?? evaluateAgentMcpAccess;
  const decision = evaluate(policy, MCP_COLLAB_SERVER_NAME);
  if (!decision.allowed) throw new McpToolError(-32003, `MCP access denied: ${decision.reason}`);
}

function isMissingEndpointTable(err: unknown) {
  const code = (err as { code?: unknown })?.code;
  const message = err instanceof Error ? err.message : String(err);
  return code === "42P01" || (message.includes("personal_endpoint_bots") && message.includes("does not exist"));
}

async function safeEndpoints(db: Db, companyId: string, deps: McpCollabToolDeps) {
  const list = deps.listEndpointsDb ?? listEndpointsDb;
  const ensure = deps.ensurePersonalEndpointTables ?? ensurePersonalEndpointTables;
  let rows: Awaited<ReturnType<typeof listEndpointsDb>>;
  try {
    rows = await list(db, companyId);
  } catch (err) {
    if (!isMissingEndpointTable(err)) throw err;
    try {
      await ensure(db);
      rows = await list(db, companyId);
    } catch (retryErr) {
      if (isMissingEndpointTable(retryErr)) return [];
      throw retryErr;
    }
  }
  return rows.map((row) => ({
    deviceId: row.deviceId, botName: row.botName, online: row.online,
    os: row.os, arch: row.arch, detectedClis: row.detectedClis,
  }));
}

async function mapCollabError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    if (err instanceof ChannelActionError) throw new McpToolError(-32003, err.message);
    if (err instanceof HttpError && err.status === 404) throw new McpToolError(-32004, err.message);
    throw err;
  }
}

async function writeActivity(db: Db, actor: McpCollabActorContext, input: {
  action: string; entityType: string; entityId: string; details?: Record<string, unknown>;
}, deps: McpCollabToolDeps) {
  await (deps.logActivity ?? logActivity)(db, {
    companyId: actor.companyId, actorType: actor.actorType, actorId: actor.actorId,
    agentId: actor.agentId, action: input.action, entityType: input.entityType,
    entityId: input.entityId, details: input.details ?? null,
  });
}

function normalizeNotifyHumanChoices(rawArgs: unknown) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return rawArgs;
  const input = rawArgs as Record<string, unknown>;
  if (!Array.isArray(input.choices)) return rawArgs;
  type ChoiceEntry = { raw: true; value: unknown } | { raw: false; explicitId: string | null; rest: Record<string, unknown>; label: string; value: string };
  const items = input.choices.slice(0, 8).flatMap<ChoiceEntry>((choice) => {
    if (typeof choice === "string") {
      const t = choice.trim();
      return t ? [{ raw: false, explicitId: null, rest: {}, label: t.slice(0, 120), value: t.slice(0, 200) }] : [];
    }
    if (!choice || typeof choice !== "object" || Array.isArray(choice)) return [{ raw: true, value: choice }];
    const obj = choice as Record<string, unknown>;
    if (typeof obj.label !== "string" || typeof obj.value !== "string" || (obj.id !== undefined && typeof obj.id !== "string")) return [{ raw: true, value: choice }];
    const label = obj.label.trim().slice(0, 120), value = obj.value.trim().slice(0, 200);
    if (!label || !value) return [];
    const explicitId = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 64) : null;
    return [{ raw: false, explicitId, rest: obj, label, value }];
  });
  const usedIds = new Set(items.flatMap((it) => (!it.raw && it.explicitId ? [it.explicitId] : [])));
  let seq = 1;
  const nextId = () => { while (usedIds.has(`choice-${seq}`)) seq += 1; const id = `choice-${seq++}`; usedIds.add(id); return id; };
  return { ...input, choices: items.map((it) => (it.raw ? it.value : { ...it.rest, id: it.explicitId ?? nextId(), label: it.label, value: it.value })) };
}

export async function executeMcpCollabTool(
  db: Db,
  actor: McpCollabActorContext,
  toolName: string,
  rawArgs: unknown,
  deps: McpCollabToolDeps = {},
): Promise<unknown> {
  const schema = mcpCollabToolInputSchemas[toolName as keyof typeof mcpCollabToolInputSchemas] as z.ZodTypeAny | undefined;
  if (!schema) throw invalidParams(`Unknown tool: ${toolName}`);
  const normalizedArgs = toolName === "notify_human" ? normalizeNotifyHumanChoices(rawArgs) : rawArgs;
  const parsed = schema.safeParse(normalizedArgs ?? {});
  if (!parsed.success) {
    throw invalidParams(`Invalid params: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  }
  await assertAgentMcpAccess(db, actor, deps);
  const args = parsed.data as Record<string, unknown>;
  const collabSvc = (deps.collabService ?? collabChannelsService)(db);
  const issuesSvc = (deps.issueService ?? issueService)(db);

  if (toolName === "list_peers") {
    const agentRows = await db.select({
      id: agents.id, name: agents.name, role: agents.role, status: agents.status,
    }).from(agents).where(eq(agents.companyId, actor.companyId));
    return { agents: agentRows, endpoints: await safeEndpoints(db, actor.companyId, deps) };
  }

  if (toolName === "send_message") {
    const input = args as z.infer<typeof sendMessageInputSchema>;
    return mapCollabError(async () => {
      if (input.threadId) {
        const message = await collabSvc.postMessage(actor.companyId, input.channelId, input.threadId, {
          body: input.body, authorType: actor.actorType, authorId: actor.actorId,
          actionKind: input.actionKind, targetAgentId: input.targetAgentId,
        });
        await writeActivity(db, actor, { action: "mcp_collab.send_message", entityType: "collab_message", entityId: message.id, details: { channelId: input.channelId, threadId: input.threadId } }, deps);
        return { message: serializeMessage(message) };
      }
      const thread = await collabSvc.createThread(actor.companyId, input.channelId, {
        title: input.title!, body: input.body, authorType: actor.actorType,
        authorId: actor.actorId, targetAgentId: input.targetAgentId,
      });
      await writeActivity(db, actor, { action: "mcp_collab.send_message", entityType: "collab_thread", entityId: thread.id, details: { channelId: input.channelId } }, deps);
      return { thread: serializeThread(thread) };
    });
  }

  if (toolName === "notify_human") {
    const input = args as z.infer<typeof notifyHumanInputSchema>;
    const choices = input.choices ?? [];
    const message = await mapCollabError(() => collabSvc.postMessage(actor.companyId, input.channelId, input.threadId, {
      body: input.body, authorType: actor.actorType, authorId: actor.actorId, actionKind: "message", choices,
    }));
    await writeActivity(db, actor, { action: "mcp_collab.notify_human", entityType: "collab_thread", entityId: input.threadId, details: { channelId: input.channelId, choicesCount: choices.length, choices } }, deps);
    return { message: serializeMessage(message), choices };
  }

  if (toolName === "check_inbox") {
    const input = args as z.infer<typeof checkInboxInputSchema>;
    const [channel] = await db.select({ id: collabChannels.id }).from(collabChannels)
      .where(and(eq(collabChannels.id, input.channelId), eq(collabChannels.companyId, actor.companyId))).limit(1);
    if (!channel) throw new McpToolError(-32004, "Channel not found");
    const count = input.limit ?? 20;
    if (input.threadId) {
      const messages = await collabSvc.listMessages(actor.companyId, input.channelId, input.threadId, { limit: count });
      return { messages: messages.map(serializeMessage) };
    }
    const threads = await collabSvc.listThreads(actor.companyId, input.channelId, { limit: count });
    return { threads: threads.map(serializeThread) };
  }

  if (toolName === "reply_message") {
    const input = args as z.infer<typeof replyMessageInputSchema>;
    const message = await mapCollabError(() => collabSvc.postMessage(actor.companyId, input.channelId, input.threadId, {
      body: input.body, authorType: actor.actorType, authorId: actor.actorId,
      actionKind: input.actionKind ?? "channel_reply", triggeredByChannelReply: input.triggeredByChannelReply,
    }));
    await writeActivity(db, actor, { action: "mcp_collab.reply_message", entityType: "collab_message", entityId: message.id, details: { channelId: input.channelId, threadId: input.threadId } }, deps);
    return { message: serializeMessage(message) };
  }

  if (toolName === "list_tasks") {
    const input = args as { status?: string; limit?: number };
    const rows = await issuesSvc.list(actor.companyId, { status: input.status, limit: input.limit ?? 20 });
    return { tasks: rows.map(serializeTask) };
  }

  if (toolName === "create_task") {
    const input = args as z.infer<typeof createTaskInputSchema>;
    const created = await issuesSvc.create(actor.companyId, {
      title: input.title, description: input.description, priority: input.priority,
      assigneeAgentId: input.assigneeAgentId,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
      createdByAgentId: actor.agentId,
    });
    await writeActivity(db, actor, { action: "mcp_collab.create_task", entityType: "issue", entityId: created.id, details: { title: created.title, priority: created.priority } }, deps);
    return serializeTask(created);
  }

  if (toolName === "update_task") {
    const input = args as z.infer<typeof updateTaskInputSchema>;
    const existing = await issuesSvc.getById(input.taskId);
    if (!existing || existing.companyId !== actor.companyId) throw new McpToolError(-32004, "Task not found");
    const patch: Parameters<IssuesService["update"]>[1] = {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.assigneeAgentId !== undefined ? { assigneeAgentId: input.assigneeAgentId } : {}),
    };
    const updated = await issuesSvc.update(input.taskId, patch);
    if (!updated) throw new McpToolError(-32004, "Task not found");
    await writeActivity(db, actor, { action: "mcp_collab.update_task", entityType: "issue", entityId: input.taskId, details: { fields: Object.keys(patch) } }, deps);
    return { task: serializeTask(updated) };
  }

  if (toolName === "search_channel_messages") {
    const input = args as z.infer<typeof searchChannelMessagesInputSchema>;
    const activeChannels = await db.select({ id: collabChannels.id }).from(collabChannels)
      .where(and(eq(collabChannels.companyId, actor.companyId), isNull(collabChannels.archivedAt)));
    const allowedChannelIds = activeChannels.map((row) => row.id);
    if (input.channelId && !allowedChannelIds.includes(input.channelId)) {
      throw new McpToolError(-32004, "Channel not found");
    }
    const hits = await searchCollabMessages(db, actor.companyId, {
      q: input.q, channelId: input.channelId, threadId: input.threadId,
      sinceHours: input.sinceHours, limit: input.limit ?? 20, allowedChannelIds,
    });
    return { messages: hits.map((hit) => ({ ...hit, createdAt: iso(hit.createdAt) })) };
  }

  throw invalidParams(`Unknown tool: ${toolName}`);
}
