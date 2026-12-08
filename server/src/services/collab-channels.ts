// Threaded collaboration channel service: durable channel/thread/message writes plus the on-demand wakeup bridge.
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, collabChannels, collabMessages, collabThreads, type Db } from "@paperwork/db";
import { HttpError, notFound } from "../errors.js";
import {
  evaluateChannelAction,
  evaluateThreadInterrupt,
  resolveDeterministicTargets,
  sanitizeCollabChoices,
  type ChannelActionKind,
  type ChannelAuthorType,
  type ChannelRoutingMember,
  type ChannelThreadStatus,
  type CollabChoiceOption,
} from "./collab-channel-state.js";
import { dispatchChannelMessageToEndpoint, dispatchChannelMessageToEndpointDb } from "./endpoint-channel-dispatch.js";
import { globalEndpointBotPairingStore, type EndpointBotPairingService } from "./endpoint-bot-pairing.js";
import { publishLiveEvent } from "./live-events.js";

export type CollabThreadAuthorType = Exclude<ChannelAuthorType, "system">;

export interface CollabCreateChannelInput {
  name: string; description?: string; memberAgentIds: string[]; leadAgentId?: string | null; createdByUserId?: string | null;
}

export interface CollabCreateThreadInput {
  title: string; body: string; authorType: CollabThreadAuthorType; authorId?: string | null; targetAgentId?: string | null;
}

export interface CollabPostMessageInput {
  body: string; authorType: ChannelAuthorType; authorId?: string | null; actionKind?: ChannelActionKind;
  targetAgentId?: string | null; hasOpenSubtasks?: boolean; triggeredByChannelReply?: boolean;
  choices?: CollabChoiceOption[] | null;
}

/** 상태머신 거부를 타입화된 409/422 로 변환한다. code 로 UI·에이전트가 원인을 구분한다. */
export class ChannelActionError extends HttpError {
  readonly code: string;
  constructor(status: 409 | 422, code: string, message: string) {
    super(status, message, { code });
    this.code = code;
  }
}

const WAKEUP_SOURCE = "on_demand";
const WAKEUP_TRIGGER = "collab_channel";
const WAKEUP_REASON = "collab_thread_message";
const RESUME_SYSTEM_NOTE = "Human operator approved resuming this thread.";
const emit = (companyId: string, type: "collab.message.created" | "collab.thread.updated", payload: Record<string, unknown>) =>
  publishLiveEvent({ companyId, type, payload });

function rejectionToError(code: string, message: string): ChannelActionError {
  return new ChannelActionError(code === "target_agent_required" ? 422 : 409, code, message);
}

function slugify(name: string): string {
  const slug = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug === "" ? "channel" : slug;
}

function requestedByActorType(authorType: ChannelAuthorType): "user" | "agent" {
  return authorType === "user" ? "user" : "agent";
}

/** 명시적 endpointStore는 테스트 격리용이며, 운영 기본 경로는 DB의 페어링·작업 상태를 사용한다. */
export function collabChannelsService(
  db: Db,
  endpointStore?: Pick<EndpointBotPairingService, "listEndpoints" | "enqueueLocalTask">,
) {
  async function loadChannel(companyId: string, channelId: string, database: Pick<Db, "select"> = db) {
    const [channel] = await database.select().from(collabChannels).where(and(
      eq(collabChannels.id, channelId), eq(collabChannels.companyId, companyId), isNull(collabChannels.archivedAt),
    )).limit(1);
    return channel ?? null;
  }

  async function loadThread(companyId: string, channelId: string, threadId: string, database: Pick<Db, "select"> = db) {
    const [thread] = await database.select().from(collabThreads).where(and(
      eq(collabThreads.id, threadId), eq(collabThreads.companyId, companyId), eq(collabThreads.channelId, channelId),
    )).limit(1);
    return thread ?? null;
  }

  async function loadMembers(companyId: string, memberAgentIds: string[]): Promise<ChannelRoutingMember[]> {
    if (memberAgentIds.length === 0) return [];
    return db.select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, memberAgentIds)));
  }

  async function enqueueChannelWakeup(input: {
    companyId: string; agentId: string; requestedByActorType: "user" | "agent"; requestedByActorId: string | null;
    channelId: string; threadId: string; messageId: string; actionKind: ChannelActionKind;
  }) {
    await db.insert(agentWakeupRequests).values({
      companyId: input.companyId, agentId: input.agentId,
      source: WAKEUP_SOURCE, triggerDetail: WAKEUP_TRIGGER, reason: WAKEUP_REASON,
      requestedByActorType: input.requestedByActorType, requestedByActorId: input.requestedByActorId,
      payload: { channelId: input.channelId, threadId: input.threadId, messageId: input.messageId, actionKind: input.actionKind },
    });
  }

  async function listChannels(companyId: string) {
    return db.select().from(collabChannels)
      .where(and(eq(collabChannels.companyId, companyId), isNull(collabChannels.archivedAt)))
      .orderBy(desc(collabChannels.updatedAt));
  }

  async function createChannel(companyId: string, input: CollabCreateChannelInput) {
    const base = slugify(input.name);
    const existing = await db.select({ slug: collabChannels.slug }).from(collabChannels)
      .where(eq(collabChannels.companyId, companyId));
    const taken = new Set(existing.map((row) => row.slug));
    let slug = base;
    for (let suffix = 2; taken.has(slug); suffix += 1) slug = `${base}-${suffix}`;
    const [channel] = await db.insert(collabChannels).values({
      companyId, slug, name: input.name, description: input.description ?? null,
      memberAgentIds: input.memberAgentIds, leadAgentId: input.leadAgentId ?? null,
      createdByUserId: input.createdByUserId ?? null,
    }).returning();
    return channel;
  }

  async function listThreads(companyId: string, channelId: string) {
    return db.select().from(collabThreads)
      .where(and(eq(collabThreads.companyId, companyId), eq(collabThreads.channelId, channelId)))
      .orderBy(desc(collabThreads.updatedAt));
  }

  async function createThread(companyId: string, channelId: string, input: CollabCreateThreadInput) {
    const channel = await loadChannel(companyId, channelId);
    if (!channel) throw notFound("Channel not found");
    const [thread] = await db.insert(collabThreads).values({
      companyId, channelId, title: input.title, status: "open",
      createdByActorType: input.authorType, createdByActorId: input.authorId ?? null,
    }).returning();
    const [message] = await db.insert(collabMessages).values({
      companyId, channelId, threadId: thread.id, authorType: input.authorType,
      authorId: input.authorId ?? null, actionKind: "message", body: input.body, expectsReply: true,
    }).returning();
    const members = await loadMembers(companyId, channel.memberAgentIds);
    const targets = resolveDeterministicTargets({
      body: input.body, members, leadAgentId: channel.leadAgentId, explicitTargetAgentId: input.targetAgentId ?? null,
    });
    for (const agentId of targets.targetAgentIds) {
      await enqueueChannelWakeup({
        companyId, agentId, requestedByActorType: requestedByActorType(input.authorType),
        requestedByActorId: input.authorId ?? null, channelId, threadId: thread.id,
        messageId: message.id, actionKind: "message",
      });
    }
    emit(companyId, "collab.thread.updated", { channelId, threadId: thread.id, status: thread.status });
    emit(companyId, "collab.message.created", { channelId, threadId: thread.id, messageId: message.id, actionKind: message.actionKind });
    return thread;
  }

  async function listMessages(companyId: string, channelId: string, threadId: string) {
    return db.select().from(collabMessages).where(and(
      eq(collabMessages.companyId, companyId), eq(collabMessages.channelId, channelId), eq(collabMessages.threadId, threadId),
    )).orderBy(asc(collabMessages.createdAt));
  }

  async function postMessage(companyId: string, channelId: string, threadId: string, input: CollabPostMessageInput) {
    let choices: CollabChoiceOption[] | null;
    try {
      choices = sanitizeCollabChoices(input.choices);
    } catch (error) {
      throw new ChannelActionError(422, "invalid_choices", error instanceof Error ? error.message : String(error));
    }
    const [thread, channel] = await Promise.all([loadThread(companyId, channelId, threadId), loadChannel(companyId, channelId)]);
    if (!thread) throw notFound("Thread not found");
    if (!channel) throw notFound("Channel not found");
    const actionKind = input.actionKind ?? "message";
    const evaluation = evaluateChannelAction({
      threadStatus: thread.status as ChannelThreadStatus,
      assignmentCount: thread.assignmentCount,
      replyCount: thread.replyCount,
      actionKind,
      authorType: input.authorType,
      targetAgentId: input.targetAgentId ?? null,
      hasOpenSubtasks: input.hasOpenSubtasks,
      triggeredByChannelReply: input.triggeredByChannelReply,
    });
    if (!evaluation.ok) throw rejectionToError(evaluation.code, evaluation.message);

    const [message] = await db.insert(collabMessages).values({
      companyId, channelId, threadId: thread.id, authorType: input.authorType, authorId: input.authorId ?? null,
      actionKind, targetAgentId: input.targetAgentId ?? null, body: input.body, expectsReply: evaluation.expectsReply,
      ...(choices ? { metadata: { choices } } : {}),
    }).returning();
    await db.update(collabThreads).set({
      status: evaluation.nextStatus,
      assignmentCount: evaluation.nextAssignmentCount,
      replyCount: evaluation.nextReplyCount,
      ownerAgentId: evaluation.nextOwnerAgentId ?? thread.ownerAgentId,
      updatedAt: new Date(),
    }).where(eq(collabThreads.id, thread.id));

    if (!evaluation.pausedForApproval) {
      const wakeable = actionKind === "channel_assign" || actionKind === "channel_transfer"
        || (input.authorType === "user" && (actionKind === "message" || actionKind === "user_steer"));
      if (wakeable) {
        const members = await loadMembers(companyId, channel.memberAgentIds);
        const targets = resolveDeterministicTargets({
          body: input.body, members, leadAgentId: channel.leadAgentId, explicitTargetAgentId: input.targetAgentId ?? null,
        });
        for (const agentId of targets.targetAgentIds) {
          await enqueueChannelWakeup({
            companyId, agentId, requestedByActorType: requestedByActorType(input.authorType),
            requestedByActorId: input.authorId ?? null, channelId, threadId: thread.id,
            messageId: message.id, actionKind,
          });
        }
      }
    }

    // Endpoint commands are direct structured inserts; their system replies bypass counters and recursive dispatch.
    const endpointDispatch = endpointStore !== undefined || !db
      ? dispatchChannelMessageToEndpoint({
        companyId, messageText: input.body, store: endpointStore ?? globalEndpointBotPairingStore,
      })
      : await dispatchChannelMessageToEndpointDb(db, { companyId, messageText: input.body, collabChannelId: channelId, collabThreadId: thread.id });
    if (endpointDispatch.matched) {
      const [sysReply] = await db.insert(collabMessages).values({
        companyId, channelId, threadId: thread.id, authorType: "system",
        actionKind: "message", body: endpointDispatch.replyText, expectsReply: false,
      }).returning();
      emit(companyId, "collab.message.created", { channelId, threadId: thread.id, messageId: sysReply?.id, actionKind: "message" });
    }
    emit(companyId, "collab.message.created", { channelId, threadId: thread.id, messageId: message.id, actionKind: message.actionKind });
    emit(companyId, "collab.thread.updated", { channelId, threadId: thread.id, status: evaluation.nextStatus });
    return message;
  }

  async function resumeThread(companyId: string, channelId: string, threadId: string, actorUserId: string | null) {
    const thread = await loadThread(companyId, channelId, threadId);
    if (!thread) throw notFound("Thread not found");
    if (thread.status !== "paused") {
      throw new ChannelActionError(409, "thread_not_paused", "Thread is not paused; nothing to resume.");
    }
    const channel = await loadChannel(companyId, channelId);
    if (!channel) throw notFound("Channel not found");
    const [updated] = await db.update(collabThreads).set({
      status: "open", assignmentCount: 0, updatedAt: new Date(),
    }).where(eq(collabThreads.id, thread.id)).returning();
    const [note] = await db.insert(collabMessages).values({
      companyId, channelId, threadId: thread.id, authorType: "system",
      actionKind: "message", body: RESUME_SYSTEM_NOTE, expectsReply: true,
    }).returning();
    const wakeAgentId = thread.ownerAgentId ?? channel.leadAgentId;
    if (wakeAgentId) {
      await enqueueChannelWakeup({
        companyId, agentId: wakeAgentId, requestedByActorType: "user", requestedByActorId: actorUserId,
        channelId, threadId: thread.id, messageId: note.id, actionKind: "message",
      });
    }
    emit(companyId, "collab.thread.updated", { channelId, threadId: thread.id, status: updated.status });
    emit(companyId, "collab.message.created", { channelId, threadId: thread.id, messageId: note.id, actionKind: "message" });
    return updated;
  }

  async function interruptThread(companyId: string, channelId: string, threadId: string, actorType: CollabThreadAuthorType = "user") {
    const result = await db.transaction(async (tx) => {
      const [thread, channel] = await Promise.all([
        loadThread(companyId, channelId, threadId, tx), loadChannel(companyId, channelId, tx),
      ]);
      if (!thread) throw notFound("Thread not found");
      if (!channel) throw notFound("Channel not found");
      const now = new Date();
      const cancelled = await tx.update(agentWakeupRequests).set({
        status: "cancelled", finishedAt: now, updatedAt: now, error: actorType === "agent" ? "thread_interrupted_by_agent" : "thread_interrupted_by_operator",
      }).where(and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.triggerDetail, WAKEUP_TRIGGER),
        eq(agentWakeupRequests.status, "queued"),
        sql`${agentWakeupRequests.payload}->>'threadId' = ${threadId}`,
      )).returning({ id: agentWakeupRequests.id });
      const transition = evaluateThreadInterrupt(thread.status as ChannelThreadStatus);
      const updated = transition.changed
        ? (await tx.update(collabThreads).set({ status: transition.nextStatus, updatedAt: now })
          .where(eq(collabThreads.id, thread.id)).returning())[0] ?? thread
        : thread;
      if (!transition.changed && cancelled.length === 0) return { thread: updated, cancelledWakeups: cancelled.length, note: null };
      const [note] = await tx.insert(collabMessages).values({
        companyId, channelId, threadId: thread.id, authorType: "system",
        actionKind: "message", body: actorType === "agent" ? "Agent interrupted this thread (queued wakeups cancelled; in-flight runs unaffected)." : "Operator interrupted this thread (queued wakeups cancelled; in-flight runs unaffected).", expectsReply: false,
      }).returning();
      return { thread: updated, cancelledWakeups: cancelled.length, note };
    });
    if (result.note) {
      emit(companyId, "collab.thread.updated", { channelId, threadId, status: result.thread.status });
      emit(companyId, "collab.message.created", { channelId, threadId, messageId: result.note.id, actionKind: "message" });
    }
    return { thread: result.thread, cancelledWakeups: result.cancelledWakeups, scope: "queued_wakeups_only" as const };
  }

  return { listChannels, createChannel, listThreads, createThread, listMessages, postMessage, resumeThread, interruptThread };
}
