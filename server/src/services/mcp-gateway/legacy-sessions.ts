// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/engine/legacy-sessions.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
/**
 * Legacy MCP session persistence (clients that send `mcp-session-id`).
 *
 * Purpose
 * - Keep the `initialize` handshake (client capabilities + clientInfo) and protocol
 *   version across stateless HTTP requests and process restarts, per company.
 * - Bound storage: at most 256 sessions per company (LRU by last use) and at most
 *   16 KiB of client info per session. Only the SHA-256 of the session id is stored.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, lt, notInArray } from "drizzle-orm";
import { mcpGatewayLegacySessions, type Db } from "@paperwork/db";
import { z } from "zod";

export const LEGACY_SESSION_LIMIT = 256;
export const MAX_INIT_CLIENT_BYTES = 16 * 1024;

const initializeClientSchema = z.object({
  capabilities: z.record(z.string(), z.unknown()),
  clientInfo: z.record(z.string(), z.unknown()),
});
export type LegacyClientInfo = z.infer<typeof initializeClientSchema>;

export interface LegacySessionRecord {
  companyId: string;
  tokenId: string | null;
  /** Aggregate or per-connection view the session was opened on, e.g. `aggregate` or `connection:<slug>`. */
  viewKey: string;
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  clientInfo: Record<string, unknown>;
  /** Epoch milliseconds of last use. */
  lastUsed: number;
}

export interface LegacySessionStore {
  find(sessionId: string): Promise<LegacySessionRecord | null>;
  save(sessionId: string, record: LegacySessionRecord): Promise<void>;
  touch(sessionId: string, at: number): Promise<void>;
  drop(sessionId: string): Promise<void>;
  sweep(before: number): Promise<void>;
}

/** Only the hash of a session id ever touches storage. */
export function sessionHash(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

/** Returns the storable client info, or null when the shape is invalid or exceeds the 16 KiB cap. */
export function initializeClient(params: unknown): LegacyClientInfo | null {
  const parsed = initializeClientSchema.safeParse(params);
  if (!parsed.success) return null;
  const client = { capabilities: parsed.data.capabilities, clientInfo: parsed.data.clientInfo };
  return JSON.stringify(client).length <= MAX_INIT_CLIENT_BYTES ? client : null;
}

type SessionRow = typeof mcpGatewayLegacySessions.$inferSelect;

function toRecord(row: SessionRow): LegacySessionRecord | null {
  const client = initializeClientSchema.safeParse(row.clientJson);
  if (!client.success) return null;
  return {
    companyId: row.companyId,
    tokenId: row.tokenId,
    viewKey: row.viewKey,
    protocolVersion: row.protocolVersion,
    capabilities: client.data.capabilities,
    clientInfo: client.data.clientInfo,
    lastUsed: row.lastUsedAt.getTime(),
  };
}

/** Postgres-backed store with strict per-company LRU eviction. */
export function createLegacySessionStore(db: Db, limit = LEGACY_SESSION_LIMIT): LegacySessionStore {
  const t = mcpGatewayLegacySessions;
  return {
    async find(sessionId) {
      const [row] = await db.select().from(t).where(eq(t.idHash, sessionHash(sessionId))).limit(1);
      return row ? toRecord(row) : null;
    },
    async save(sessionId, record) {
      const values = {
        companyId: record.companyId,
        tokenId: record.tokenId,
        viewKey: record.viewKey,
        protocolVersion: record.protocolVersion,
        clientJson: { capabilities: record.capabilities, clientInfo: record.clientInfo },
        lastUsedAt: new Date(record.lastUsed),
      };
      await db.insert(t).values({ idHash: sessionHash(sessionId), ...values }).onConflictDoUpdate({
        target: t.idHash,
        set: values,
      });
      const keep = db
        .select({ idHash: t.idHash }).from(t)
        .where(eq(t.companyId, record.companyId))
        .orderBy(desc(t.lastUsedAt)).limit(limit);
      await db.delete(t).where(and(eq(t.companyId, record.companyId), notInArray(t.idHash, keep)));
    },
    async touch(sessionId, at) {
      await db.update(t).set({ lastUsedAt: new Date(at) }).where(eq(t.idHash, sessionHash(sessionId)));
    },
    async drop(sessionId) {
      await db.delete(t).where(eq(t.idHash, sessionHash(sessionId)));
    },
    async sweep(before) {
      await db.delete(t).where(lt(t.lastUsedAt, new Date(before)));
    },
  };
}

/** In-memory store (tests / dev). Insertion order is recency order; `find` refreshes it. */
export function createMemoryLegacySessionStore(limit = LEGACY_SESSION_LIMIT): MemoryLegacySessionStore {
  const byCompany = new Map<string, Map<string, LegacySessionRecord>>();
  const bucket = (companyId: string): Map<string, LegacySessionRecord> => {
    let rows = byCompany.get(companyId);
    if (!rows) byCompany.set(companyId, (rows = new Map()));
    return rows;
  };
  const evict = (rows: Map<string, LegacySessionRecord>): void => {
    while (rows.size > limit) {
      const oldest = rows.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      rows.delete(oldest);
    }
  };
  const store: MemoryLegacySessionStore = {
    async find(sessionId) {
      const hash = sessionHash(sessionId);
      for (const rows of byCompany.values()) {
        const found = rows.get(hash);
        if (!found) continue;
        rows.delete(hash);
        rows.set(hash, found);
        return { ...found };
      }
      return null;
    },
    async save(sessionId, record) {
      const rows = bucket(record.companyId);
      const hash = sessionHash(sessionId);
      rows.delete(hash);
      rows.set(hash, { ...record });
      evict(rows);
    },
    async touch(sessionId, at) {
      const hash = sessionHash(sessionId);
      for (const rows of byCompany.values()) {
        const found = rows.get(hash);
        if (found) found.lastUsed = at;
      }
    },
    async drop(sessionId) {
      const hash = sessionHash(sessionId);
      for (const rows of byCompany.values()) rows.delete(hash);
    },
    async sweep(before) {
      for (const rows of byCompany.values()) {
        for (const [hash, row] of rows) if (row.lastUsed < before) rows.delete(hash);
      }
    },
    size(companyId?: string): number {
      if (companyId) return bucket(companyId).size;
      let total = 0;
      for (const rows of byCompany.values()) total += rows.size;
      return total;
    },
  };
  return store;
}

export interface MemoryLegacySessionStore extends LegacySessionStore {
  size(companyId?: string): number;
}
