// Bounded fixed-window burst coalescing for collab channel agent wakeup requests.
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { agentWakeupRequests, type Db } from "@paperwork/db";
import type { ChannelActionKind } from "./collab-channel-state.js";
import { coalesceWakeupBurst } from "./heartbeat-wakeup-coalescer.js";

const WAKEUP_SOURCE = "on_demand";
const WAKEUP_TRIGGER = "collab_channel";
const WAKEUP_REASON = "collab_thread_message";

export const DEFAULT_CHANNEL_WAKEUP_COALESCE_WINDOW_MS = 4_000;
export const MAX_COALESCED_MESSAGE_IDS = 20;

export interface ChannelWakeupEnqueueInput {
  companyId: string; agentId: string;
  requestedByActorType: "user" | "agent"; requestedByActorId: string | null;
  channelId: string; threadId: string; messageId: string; actionKind: ChannelActionKind;
}

export interface ChannelWakeupCoalesceOptions {
  windowMs?: number;
  coalesceUserMessages?: boolean;
}

export type ChannelWakeupEnqueueResult =
  | { status: "coalesced"; wakeupId: string; coalescedCount: number }
  | { status: "inserted"; wakeupId: string };

function toEpochMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function buildCoalescedPayloadSql(input: ChannelWakeupEnqueueInput) {
  const existing = sql`coalesce(${agentWakeupRequests.payload}, '{}'::jsonb)`;
  const appended = sql`CASE
    WHEN jsonb_typeof(${existing}->'coalescedMessageIds') = 'array'
      THEN (${existing}->'coalescedMessageIds') || jsonb_build_array(cast(${input.messageId} as text))
    WHEN (${existing} ? 'messageId') AND ${existing}->>'messageId' IS NOT NULL
      THEN jsonb_build_array(${existing}->>'messageId', cast(${input.messageId} as text))
    ELSE jsonb_build_array(cast(${input.messageId} as text))
  END`;
  const capped = sql`(SELECT coalesce(jsonb_agg(tail.elem ORDER BY tail.ord), '[]'::jsonb) FROM (
    SELECT elem, ord FROM jsonb_array_elements(${appended}) WITH ORDINALITY AS t(elem, ord)
    ORDER BY ord DESC LIMIT ${sql.raw(String(MAX_COALESCED_MESSAGE_IDS))}
  ) AS tail)`;
  return sql<Record<string, unknown>>`${existing} || jsonb_build_object(
    'channelId', cast(${input.channelId} as text),
    'threadId', cast(${input.threadId} as text),
    'messageId', cast(${input.messageId} as text),
    'actionKind', cast(${input.actionKind} as text),
    'coalescedMessageIds', ${capped}
  )`;
}

function scopePredicates(input: ChannelWakeupEnqueueInput) {
  return [
    eq(agentWakeupRequests.companyId, input.companyId),
    eq(agentWakeupRequests.agentId, input.agentId),
    eq(agentWakeupRequests.source, WAKEUP_SOURCE),
    eq(agentWakeupRequests.triggerDetail, WAKEUP_TRIGGER),
    eq(agentWakeupRequests.status, "queued"),
    isNull(agentWakeupRequests.runId),
    eq(agentWakeupRequests.requestedByActorType, input.requestedByActorType),
    sql`${agentWakeupRequests.payload}->>'channelId' = ${input.channelId}`,
    sql`${agentWakeupRequests.payload}->>'threadId' = ${input.threadId}`,
  ];
}

export async function enqueueCoalescedChannelWakeup(
  db: Db,
  input: ChannelWakeupEnqueueInput,
  opts?: ChannelWakeupCoalesceOptions,
): Promise<ChannelWakeupEnqueueResult> {
  const windowMs = opts?.windowMs ?? DEFAULT_CHANNEL_WAKEUP_COALESCE_WINDOW_MS;
  const actorEligible = input.requestedByActorType === "agent" || opts?.coalesceUserMessages === true;
  const eligible = Number.isFinite(windowMs) && windowMs > 0 && input.actionKind !== "user_steer" && actorEligible;

  if (eligible) {
    const [candidate] = await db
      .select({ id: agentWakeupRequests.id, requestedAt: agentWakeupRequests.requestedAt, dbNow: sql<Date>`now()` })
      .from(agentWakeupRequests)
      .where(and(...scopePredicates(input)))
      .orderBy(desc(agentWakeupRequests.requestedAt), desc(agentWakeupRequests.id))
      .limit(1);

    if (candidate) {
      const anchorMs = toEpochMs(candidate.requestedAt);
      const incomingMs = Math.max(toEpochMs(candidate.dbNow), anchorMs);
      const groups = coalesceWakeupBurst([
        { id: candidate.id, agentId: input.agentId, issueId: input.threadId, lane: "interactive", requestedAtMs: anchorMs, triggerDetail: WAKEUP_TRIGGER },
        { id: input.messageId, agentId: input.agentId, issueId: input.threadId, lane: "interactive", requestedAtMs: incomingMs, triggerDetail: WAKEUP_TRIGGER },
      ], { windowMs });

      if (groups.length === 1 && groups[0].mergedIds.length === 2) {
        const updated = await db.update(agentWakeupRequests).set({
          payload: buildCoalescedPayloadSql(input),
          coalescedCount: sql`${agentWakeupRequests.coalescedCount} + 1`,
          updatedAt: sql`now()`,
        }).where(and(
          eq(agentWakeupRequests.id, candidate.id),
          ...scopePredicates(input),
          sql`${agentWakeupRequests.requestedAt} >= now() - make_interval(secs => cast(${windowMs / 1000} as double precision))`,
        )).returning({ id: agentWakeupRequests.id, coalescedCount: agentWakeupRequests.coalescedCount });
        if (updated[0]) {
          return { status: "coalesced", wakeupId: updated[0].id, coalescedCount: updated[0].coalescedCount };
        }
      }
    }
  }

  const [inserted] = await db.insert(agentWakeupRequests).values({
    companyId: input.companyId, agentId: input.agentId,
    source: WAKEUP_SOURCE, triggerDetail: WAKEUP_TRIGGER, reason: WAKEUP_REASON,
    requestedByActorType: input.requestedByActorType, requestedByActorId: input.requestedByActorId,
    payload: { channelId: input.channelId, threadId: input.threadId, messageId: input.messageId, actionKind: input.actionKind },
  }).returning({ id: agentWakeupRequests.id });
  if (!inserted) throw new Error("Failed to insert channel wakeup request");
  return { status: "inserted", wakeupId: inserted.id };
}
