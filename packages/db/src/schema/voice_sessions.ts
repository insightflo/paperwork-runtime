import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { collabMessages, collabThreads } from "./collab_channels.js";
import { companies } from "./companies.js";
import { costEvents } from "./cost_events.js";

export const VOICE_SESSION_STATUSES = [
  "active",
  "completed",
  "failed",
  "cancelled",
] as const;

export type VoiceSessionStatus = (typeof VOICE_SESSION_STATUSES)[number];

export const voiceSessions = pgTable(
  "voice_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id"),
    threadId: uuid("thread_id"),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    initiatedByUserId: text("initiated_by_user_id").notNull(),
    roomName: text("room_name").notNull(),
    model: text("model").notNull().default("gpt-realtime"),
    status: text("status").$type<VoiceSessionStatus>().notNull().default("active"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    durationSec: integer("duration_sec").notNull().default(0),
    inputAudioTokens: integer("input_audio_tokens").notNull().default(0),
    outputAudioTokens: integer("output_audio_tokens").notNull().default(0),
    inputTextTokens: integer("input_text_tokens").notNull().default(0),
    outputTextTokens: integer("output_text_tokens").notNull().default(0),
    costCents: integer("cost_cents").notNull().default(0),
    summaryMessageId: uuid("summary_message_id").references(() => collabMessages.id, {
      onDelete: "set null",
    }),
    costEventId: uuid("cost_event_id").references(() => costEvents.id, {
      onDelete: "set null",
    }),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    statusCheck: check(
      "voice_sessions_status_chk",
      sql`${t.status} IN ('active', 'completed', 'failed', 'cancelled')`,
    ),
    channelThreadPairCheck: check(
      "voice_sessions_channel_thread_pair_chk",
      sql`(${t.channelId} IS NULL) = (${t.threadId} IS NULL)`,
    ),
    // Drizzle 0.38.4 omits partial-column ON DELETE SET NULL ("channel_id", "thread_id"); enforced by 0156 DDL (PG15+).
    threadFk: foreignKey({
      name: "voice_sessions_thread_fk",
      columns: [t.companyId, t.channelId, t.threadId],
      foreignColumns: [collabThreads.companyId, collabThreads.channelId, collabThreads.id],
    }),
    companyRoomUq: uniqueIndex("voice_sessions_company_room_uq").on(t.companyId, t.roomName),
    companyStatusIdx: index("voice_sessions_company_status_idx").on(
      t.companyId,
      t.status,
      t.startedAt,
    ),
  }),
);
