import { z } from "zod";

export const MCP_COLLAB_PROTOCOL_VERSION = "2025-03-26";
export const MCP_COLLAB_SERVER_NAME = "paperwork-collab";
export const MUTATING_MCP_COLLAB_TOOLS = new Set([
  "send_message", "notify_human", "reply_message", "create_task", "update_task",
]);

export const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

const uuid = z.string().uuid();
const body = z.string().min(1).max(4000);
const limit = z.number().int().min(1).max(50);
const priority = z.enum(["low", "medium", "high", "critical"]);

export const listPeersInputSchema = z.object({}).strict();
export const sendMessageInputSchema = z.object({
  channelId: uuid,
  threadId: uuid.optional(),
  title: z.string().min(1).max(200).optional(),
  body,
  actionKind: z.enum(["message", "channel_assign", "channel_transfer", "user_steer"]).optional(),
  targetAgentId: uuid.optional(),
}).strict().refine((args) => args.threadId !== undefined || args.title !== undefined, {
  message: "threadId or title is required",
});
export const notifyHumanInputSchema = z.object({
  channelId: uuid,
  threadId: uuid,
  body,
  choices: z.array(z.object({
    id: z.string().min(1).max(64),
    label: z.string().min(1).max(120),
    value: z.string().min(1).max(200),
  }).strict()).max(8).optional(),
}).strict();
export const checkInboxInputSchema = z.object({
  channelId: uuid,
  threadId: uuid.optional(),
  limit: limit.optional(),
}).strict();
export const replyMessageInputSchema = z.object({
  channelId: uuid,
  threadId: uuid,
  body,
  actionKind: z.enum(["channel_reply", "channel_result", "message"]).optional(),
  triggeredByChannelReply: z.boolean().optional(),
}).strict();
export const listTasksInputSchema = z.object({
  status: z.string().optional(),
  limit: limit.optional(),
}).strict();
export const createTaskInputSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().min(0).max(8000).optional(),
  priority: priority.optional(),
  assigneeAgentId: uuid.optional(),
}).strict();
export const updateTaskInputSchema = z.object({
  taskId: uuid,
  title: z.string().min(1).max(300).optional(),
  description: z.string().min(0).max(8000).optional(),
  status: z.string().optional(),
  priority: priority.optional(),
  assigneeAgentId: uuid.nullable().optional(),
}).strict();
export const searchChannelMessagesInputSchema = z.object({
  q: z.string().trim().min(2).max(500),
  channelId: uuid.optional(),
  threadId: uuid.optional(),
  sinceHours: z.number().int().min(1).max(8760).optional(),
  limit: limit.optional(),
}).strict();

export const mcpCollabToolInputSchemas = {
  list_peers: listPeersInputSchema,
  send_message: sendMessageInputSchema,
  notify_human: notifyHumanInputSchema,
  check_inbox: checkInboxInputSchema,
  reply_message: replyMessageInputSchema,
  list_tasks: listTasksInputSchema,
  create_task: createTaskInputSchema,
  update_task: updateTaskInputSchema,
  search_channel_messages: searchChannelMessagesInputSchema,
} as const;

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object", properties, required, additionalProperties: false,
});
const str = (extra: Record<string, unknown> = {}) => ({ type: "string", ...extra });
const uuidProp = { type: "string", format: "uuid" };
const bodyProp = { type: "string", minLength: 1, maxLength: 4000 };
const limitProp = { type: "integer", minimum: 1, maximum: 50 };
const priorityProp = { type: "string", enum: ["low", "medium", "high", "critical"] };

export const MCP_COLLAB_TOOL_DEFINITIONS = [
  { name: "list_peers", description: "List company agents and paired endpoint bots without credentials.",
    inputSchema: objectSchema({}) },
  { name: "send_message", description: "Create a collaboration thread or post an actor-attributed message.",
    inputSchema: objectSchema({
      channelId: uuidProp, threadId: uuidProp, title: str({ minLength: 1, maxLength: 200 }), body: bodyProp,
      actionKind: { type: "string", enum: ["message", "channel_assign", "channel_transfer", "user_steer"] },
      targetAgentId: uuidProp,
    }, ["channelId", "body"]) },
  { name: "notify_human", description: "Post a human-attention message with optional structured choices.",
    inputSchema: objectSchema({
      channelId: uuidProp, threadId: uuidProp, body: bodyProp,
      choices: { type: "array", maxItems: 8, items: objectSchema({
        id: str({ minLength: 1, maxLength: 64 }), label: str({ minLength: 1, maxLength: 120 }),
        value: str({ minLength: 1, maxLength: 200 }),
      }, ["id", "label", "value"]) },
    }, ["channelId", "threadId", "body"]) },
  { name: "check_inbox", description: "Read recent collaboration threads or messages in a company channel.",
    inputSchema: objectSchema({ channelId: uuidProp, threadId: uuidProp, limit: limitProp }, ["channelId"]) },
  { name: "reply_message", description: "Reply to a collaboration thread through channel loop-cap enforcement.",
    inputSchema: objectSchema({
      channelId: uuidProp, threadId: uuidProp, body: bodyProp,
      actionKind: { type: "string", enum: ["channel_reply", "channel_result", "message"] },
      triggeredByChannelReply: { type: "boolean" },
    }, ["channelId", "threadId", "body"]) },
  { name: "list_tasks", description: "List sanitized company task summaries.",
    inputSchema: objectSchema({ status: str(), limit: limitProp }) },
  { name: "create_task", description: "Create a company-scoped task as the authenticated actor.",
    inputSchema: objectSchema({
      title: str({ minLength: 1, maxLength: 300 }), description: str({ maxLength: 8000 }),
      priority: priorityProp, assigneeAgentId: uuidProp,
    }, ["title"]) },
  { name: "update_task", description: "Update a same-company task after an explicit ownership check.",
    inputSchema: objectSchema({
      taskId: uuidProp, title: str({ minLength: 1, maxLength: 300 }), description: str({ maxLength: 8000 }),
      status: str(), priority: priorityProp, assigneeAgentId: { ...uuidProp, nullable: true },
    }, ["taskId"]) },
  { name: "search_channel_messages", description: "Search messages across non-archived company collaboration channels.",
    inputSchema: objectSchema({
      q: str({ minLength: 2, maxLength: 500 }), channelId: uuidProp, threadId: uuidProp,
      sinceHours: { type: "integer", minimum: 1, maximum: 8760 }, limit: limitProp,
    }, ["q"]) },
] as const;
