import { and, desc, eq, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import { collabMessages, type Db } from "@paperwork/db";
import { badRequest } from "../errors.js";
import { escapeLikePattern } from "./knowledge/kb-node-search.js";

export const DEFAULT_COLLAB_SEARCH_LIMIT = 20;
export const MAX_COLLAB_SEARCH_LIMIT = 100;
export const MAX_COLLAB_SEARCH_QUERY_CHARS = 500;
export const MIN_COLLAB_SEARCH_QUERY_CHARS = 2;
export const MAX_COLLAB_SEARCH_SINCE_HOURS = 8760;
export const MAX_COLLAB_SEARCH_TOKENS = 8;
export const MAX_SNIPPET_CHARS = 240;

export interface RawCollabSearchQuery {
  q?: unknown; limit?: unknown; sinceHours?: unknown; channelId?: unknown; threadId?: unknown;
}
export interface ParsedCollabSearchQuery {
  q: string; limit: number; sinceHours?: number; channelId?: string; threadId?: string;
}
export interface CollabMessageSearchInput {
  q: string; limit?: number; sinceHours?: number; channelId?: string; threadId?: string; allowedChannelIds?: string[];
}
export interface CollabMessageSearchHit {
  id: string; channelId: string; threadId: string; authorType: string;
  authorId: string | null; actionKind: string; snippet: string;
  createdAt: Date; matchSource: "fts" | "ilike";
}

// Preserves %, _, \ inside tokens (identifiers/literals); dedupes case-insensitively, capped at 8.
export function tokenizeCollabSearchQuery(q: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of q.trim().split(/\s+/)) {
    if (!part) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
    if (out.length >= MAX_COLLAB_SEARCH_TOKENS) break;
  }
  return out;
}

function parseStrictInt(raw: unknown, field: string, min: number, max: number): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw)
        ? Number.parseInt(raw, 10)
        : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw badRequest(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseOptionalString(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string") throw badRequest(`${field} must be a string`);
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseCollabSearchQuery(raw: RawCollabSearchQuery): ParsedCollabSearchQuery {
  if (typeof raw.q !== "string") {
    throw badRequest(`q must be a string (${MIN_COLLAB_SEARCH_QUERY_CHARS}..${MAX_COLLAB_SEARCH_QUERY_CHARS} chars)`);
  }
  const q = raw.q.trim();
  if (q.length < MIN_COLLAB_SEARCH_QUERY_CHARS || q.length > MAX_COLLAB_SEARCH_QUERY_CHARS) {
    throw badRequest(`q must be between ${MIN_COLLAB_SEARCH_QUERY_CHARS} and ${MAX_COLLAB_SEARCH_QUERY_CHARS} chars`);
  }
  if (tokenizeCollabSearchQuery(q).length === 0) {
    throw badRequest("q must contain at least one non-empty search token");
  }
  return {
    q,
    limit: parseStrictInt(raw.limit, "limit", 1, MAX_COLLAB_SEARCH_LIMIT) ?? DEFAULT_COLLAB_SEARCH_LIMIT,
    sinceHours: parseStrictInt(raw.sinceHours, "sinceHours", 1, MAX_COLLAB_SEARCH_SINCE_HOURS),
    channelId: parseOptionalString(raw.channelId, "channelId"),
    threadId: parseOptionalString(raw.threadId, "threadId"),
  };
}

export function buildSnippet(body: string, queryTerms: string[]): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const lower = normalized.toLowerCase();
  let firstHitIdx = -1;
  for (const term of queryTerms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (firstHitIdx === -1 || idx < firstHitIdx)) firstHitIdx = idx;
  }
  const start = firstHitIdx > 30 ? firstHitIdx - 30 : 0;
  return normalized.slice(start, start + MAX_SNIPPET_CHARS).trim();
}

export async function searchCollabMessages(
  db: Db,
  companyId: string,
  input: CollabMessageSearchInput,
): Promise<CollabMessageSearchHit[]> {
  const parsed = parseCollabSearchQuery(input);
  if (input.allowedChannelIds !== undefined && input.allowedChannelIds.length === 0) return [];

  const queryTerms = tokenizeCollabSearchQuery(parsed.q);
  const conditions: SQL[] = [eq(collabMessages.companyId, companyId)];
  if (parsed.channelId) conditions.push(eq(collabMessages.channelId, parsed.channelId));
  if (parsed.threadId) conditions.push(eq(collabMessages.threadId, parsed.threadId));
  if (input.allowedChannelIds !== undefined) {
    conditions.push(inArray(collabMessages.channelId, input.allowedChannelIds));
  }
  if (parsed.sinceHours !== undefined) {
    conditions.push(sql`${collabMessages.createdAt} >= now() - make_interval(hours => ${parsed.sinceHours})`);
  }
  const scope = and(...conditions);
  const selectCols = {
    id: collabMessages.id, channelId: collabMessages.channelId, threadId: collabMessages.threadId,
    authorType: collabMessages.authorType, authorId: collabMessages.authorId,
    actionKind: collabMessages.actionKind, body: collabMessages.body, createdAt: collabMessages.createdAt,
  };

  // Must match 0161_collab_messages_fts_idx.sql & collab_channels.ts byte-for-byte.
  const ftsVector = sql`to_tsvector('simple', coalesce(${collabMessages.body}, ''))`;
  const phase1Rows = await db
    .select(selectCols)
    .from(collabMessages)
    .where(and(scope, sql`${ftsVector} @@ plainto_tsquery('simple', ${parsed.q})`))
    .orderBy(
      sql`ts_rank(${ftsVector}, plainto_tsquery('simple', ${parsed.q})) DESC`,
      desc(collabMessages.createdAt),
      desc(collabMessages.id),
    )
    .limit(parsed.limit);

  let phase2Rows: typeof phase1Rows = [];
  if (phase1Rows.length < parsed.limit) {
    const likeClauses: SQL[] = queryTerms.map((term) => {
      const pat = `%${escapeLikePattern(term)}%`;
      return sql`${collabMessages.body} ILIKE ${pat} ESCAPE '\\'`;
    });
    const phase1Ids = phase1Rows.map((row) => row.id);
    phase2Rows = await db
      .select(selectCols)
      .from(collabMessages)
      .where(and(scope, ...likeClauses, phase1Ids.length > 0 ? notInArray(collabMessages.id, phase1Ids) : undefined))
      .orderBy(desc(collabMessages.createdAt), desc(collabMessages.id))
      .limit(parsed.limit - phase1Rows.length);
  }

  const mapHit = (row: (typeof phase1Rows)[number], matchSource: "fts" | "ilike"): CollabMessageSearchHit => ({
    id: row.id, channelId: row.channelId, threadId: row.threadId, authorType: row.authorType,
    authorId: row.authorId, actionKind: row.actionKind, snippet: buildSnippet(row.body, queryTerms),
    createdAt: row.createdAt, matchSource,
  });
  return [...phase1Rows.map((r) => mapHit(r, "fts")), ...phase2Rows.map((r) => mapHit(r, "ilike"))];
}
