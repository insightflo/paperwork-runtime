// Pure read-query and pagination helpers for collaboration channels, threads, and messages.
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { collabChannels, collabMessages, collabThreads, type Db } from "@paperwork/db";
import { badRequest } from "../errors.js";

export const MAX_COLLAB_LIST_LIMIT = 200;

export interface CollabListOptions {
  limit?: number;
}

export function parseCollabListLimitQuery(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value >= 1 && value <= MAX_COLLAB_LIST_LIMIT) return value;
  }
  throw badRequest("Invalid limit");
}

export function normalizeServiceLimit(raw?: number): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.min(Math.max(Math.floor(raw), 1), MAX_COLLAB_LIST_LIMIT);
  }
  throw badRequest("Invalid limit");
}

export function listChannelsQuery(db: Db, companyId: string) {
  return db.select().from(collabChannels)
    .where(and(eq(collabChannels.companyId, companyId), isNull(collabChannels.archivedAt)))
    .orderBy(desc(collabChannels.updatedAt));
}

export function buildListThreadsQuery(db: Db, companyId: string, channelId: string, limit?: number) {
  const base = db.select().from(collabThreads)
    .where(and(eq(collabThreads.companyId, companyId), eq(collabThreads.channelId, channelId)))
    .orderBy(desc(collabThreads.updatedAt), desc(collabThreads.id));
  return limit === undefined ? base : base.limit(limit);
}

export async function listThreadsQuery(db: Db, companyId: string, channelId: string, opts?: CollabListOptions) {
  const limit = normalizeServiceLimit(opts?.limit);
  return buildListThreadsQuery(db, companyId, channelId, limit);
}

export function buildListMessagesQuery(
  db: Db, companyId: string, channelId: string, threadId: string, limit?: number,
) {
  const where = and(
    eq(collabMessages.companyId, companyId),
    eq(collabMessages.channelId, channelId),
    eq(collabMessages.threadId, threadId),
  );
  if (limit === undefined) {
    return db.select().from(collabMessages).where(where)
      .orderBy(asc(collabMessages.createdAt), asc(collabMessages.id));
  }
  return db.select().from(collabMessages).where(where)
    .orderBy(desc(collabMessages.createdAt), desc(collabMessages.id))
    .limit(limit);
}

export async function listMessagesQuery(
  db: Db, companyId: string, channelId: string, threadId: string, opts?: CollabListOptions,
) {
  const limit = normalizeServiceLimit(opts?.limit);
  const rows = await buildListMessagesQuery(db, companyId, channelId, threadId, limit);
  return limit === undefined ? rows : rows.reverse();
}
