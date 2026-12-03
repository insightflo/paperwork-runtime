import { randomUUID } from "node:crypto";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { sessionTurnLeases, type Db } from "@paperclipai/db";
import { publishLiveEvent } from "./live-events.js";
import {
  DEFAULT_SESSION_TURN_TTL_MS,
  MAX_SESSION_TURN_TTL_MS,
  MIN_SESSION_TURN_TTL_MS,
  type AcquireSessionTurnInput,
  type AcquireSessionTurnResult,
  type SessionTurnFinishReason,
  type SessionTurnKind,
  type SessionTurnLease,
} from "./session-turn-registry.js";

function clampTtl(ttlMs: number | undefined, fallbackMs = DEFAULT_SESSION_TURN_TTL_MS): number {
  const raw = typeof ttlMs === "number" && Number.isFinite(ttlMs) ? ttlMs : fallbackMs;
  return Math.max(MIN_SESSION_TURN_TTL_MS, Math.min(MAX_SESSION_TURN_TTL_MS, Math.floor(raw)));
}

function normalizeCompanyId(companyId: string): string {
  const trimmed = companyId.trim();
  if (!trimmed) throw new Error("companyId must be a non-empty string");
  return trimmed;
}

function normalizeLeaseKey(companyId: string, sessionKey: string) {
  const cId = normalizeCompanyId(companyId);
  const sKey = sessionKey.trim();
  if (!sKey) throw new Error("sessionKey must be a non-empty string");
  return { companyId: cId, sessionKey: sKey };
}

function rowToLease(row: typeof sessionTurnLeases.$inferSelect): SessionTurnLease {
  return {
    turnId: row.turnId,
    companyId: row.companyId,
    sessionKey: row.sessionKey,
    kind: row.kind as SessionTurnKind,
    actorType: row.actorType as "user" | "agent" | "system",
    actorId: row.actorId,
    acquiredAtMs: row.acquiredAt.getTime(),
    leaseExpiresAtMs: row.leaseExpiresAt.getTime(),
    preemptedByTurnId: row.preemptedByTurnId,
  };
}

/** Durable PostgreSQL-backed per-(companyId, sessionKey) turn lease registry. */
export function createDbSessionTurnRegistry(
  db: Db,
  opts?: {
    now?: () => number;
    publishEvent?: typeof publishLiveEvent;
    defaultTtlMs?: number;
  },
) {
  const now = opts?.now ?? Date.now;
  const publishEvent = opts?.publishEvent ?? publishLiveEvent;
  const defaultTtlMs = clampTtl(opts?.defaultTtlMs, DEFAULT_SESSION_TURN_TTL_MS);

  function emitFinished(
    lease: SessionTurnLease,
    reason: SessionTurnFinishReason,
    preemptedByTurnId: string | null,
  ) {
    publishEvent({
      companyId: lease.companyId,
      type: "session.turn_finished",
      payload: {
        turnId: lease.turnId,
        sessionKey: lease.sessionKey,
        kind: lease.kind,
        actorType: lease.actorType,
        actorId: lease.actorId,
        reason,
        preemptedByTurnId,
      },
    });
  }

  function emitStarted(lease: SessionTurnLease, preemptedTurnId: string | null) {
    publishEvent({
      companyId: lease.companyId,
      type: "session.turn_started",
      payload: {
        turnId: lease.turnId,
        sessionKey: lease.sessionKey,
        kind: lease.kind,
        actorType: lease.actorType,
        actorId: lease.actorId,
        leaseExpiresAt: new Date(lease.leaseExpiresAtMs).toISOString(),
        preemptedTurnId,
      },
    });
  }

  async function tryAcquire(input: AcquireSessionTurnInput): Promise<AcquireSessionTurnResult> {
    const { companyId, sessionKey } = normalizeLeaseKey(input.companyId, input.sessionKey);
    const nextTurnId = input.turnId?.trim() || randomUUID();
    const ttlMs = clampTtl(input.ttlMs, defaultTtlMs);
    const bufferedFinished: Array<{
      lease: SessionTurnLease;
      reason: SessionTurnFinishReason;
      preemptedByTurnId: string | null;
    }> = [];

    const txResult = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`session_turn:${companyId}:${sessionKey}`}, 0))`,
      );

      const [existingRow] = await tx
        .select()
        .from(sessionTurnLeases)
        .where(and(eq(sessionTurnLeases.companyId, companyId), eq(sessionTurnLeases.sessionKey, sessionKey)))
        .for("update");

      const nowMs = now();
      const nowDate = new Date(nowMs);
      const expiresAt = new Date(nowMs + ttlMs);

      if (existingRow && existingRow.leaseExpiresAt.getTime() <= nowMs) {
        await tx.delete(sessionTurnLeases).where(eq(sessionTurnLeases.id, existingRow.id));
        bufferedFinished.push({ lease: rowToLease(existingRow), reason: "expired", preemptedByTurnId: null });
      } else if (existingRow) {
        const activeTurn = rowToLease(existingRow);
        if (existingRow.kind === "user_directed") {
          return { acquired: false as const, reason: "active_user_turn_conflict" as const, activeTurn };
        }
        if (input.kind !== "user_directed") {
          return { acquired: false as const, reason: "active_turn_conflict" as const, activeTurn };
        }
        const [updated] = await tx
          .update(sessionTurnLeases)
          .set({
            turnId: nextTurnId,
            kind: input.kind,
            actorType: input.actorType,
            actorId: input.actorId,
            acquiredAt: nowDate,
            leaseExpiresAt: expiresAt,
            preemptedByTurnId: null,
            updatedAt: nowDate,
          })
          .where(eq(sessionTurnLeases.id, existingRow.id))
          .returning();
        const preempted: SessionTurnLease = { ...activeTurn, preemptedByTurnId: nextTurnId };
        bufferedFinished.push({ lease: preempted, reason: "preempted", preemptedByTurnId: nextTurnId });
        return { acquired: true as const, lease: rowToLease(updated!), preempted };
      }

      const [inserted] = await tx
        .insert(sessionTurnLeases)
        .values({
          companyId,
          sessionKey,
          turnId: nextTurnId,
          kind: input.kind,
          actorType: input.actorType,
          actorId: input.actorId,
          acquiredAt: nowDate,
          leaseExpiresAt: expiresAt,
          preemptedByTurnId: null,
          updatedAt: nowDate,
        })
        .returning();
      return { acquired: true as const, lease: rowToLease(inserted!), preempted: null };
    });

    // Emit live events strictly after transaction commit.
    for (const item of bufferedFinished) {
      emitFinished(item.lease, item.reason, item.preemptedByTurnId);
    }
    if (txResult.acquired) {
      emitStarted(txResult.lease, txResult.preempted?.turnId ?? null);
    }
    return txResult;
  }

  async function renew(
    companyId: string,
    sessionKey: string,
    turnId: string,
    ttlMs?: number,
  ): Promise<SessionTurnLease | null> {
    const { companyId: cId, sessionKey: sKey } = normalizeLeaseKey(companyId, sessionKey);
    const nowMs = now();
    const nowDate = new Date(nowMs);
    const expiresAt = new Date(nowMs + clampTtl(ttlMs, defaultTtlMs));
    const [updated] = await db
      .update(sessionTurnLeases)
      .set({ leaseExpiresAt: expiresAt, updatedAt: nowDate })
      .where(
        and(
          eq(sessionTurnLeases.companyId, cId),
          eq(sessionTurnLeases.sessionKey, sKey),
          eq(sessionTurnLeases.turnId, turnId),
          gt(sessionTurnLeases.leaseExpiresAt, nowDate),
        ),
      )
      .returning();
    return updated ? rowToLease(updated) : null;
  }

  async function release(
    companyId: string,
    sessionKey: string,
    turnId: string,
    reason: Exclude<SessionTurnFinishReason, "preempted"> = "completed",
  ): Promise<SessionTurnLease | null> {
    const { companyId: cId, sessionKey: sKey } = normalizeLeaseKey(companyId, sessionKey);
    const nowDate = new Date(now());
    const [deleted] = await db
      .delete(sessionTurnLeases)
      .where(
        and(
          eq(sessionTurnLeases.companyId, cId),
          eq(sessionTurnLeases.sessionKey, sKey),
          eq(sessionTurnLeases.turnId, turnId),
          gt(sessionTurnLeases.leaseExpiresAt, nowDate),
        ),
      )
      .returning();
    if (!deleted) return null;
    const lease = rowToLease(deleted);
    emitFinished(lease, reason, null);
    return lease;
  }

  async function getActive(companyId: string, sessionKey: string): Promise<SessionTurnLease | null> {
    const { companyId: cId, sessionKey: sKey } = normalizeLeaseKey(companyId, sessionKey);
    const nowDate = new Date(now());
    const [row] = await db
      .select()
      .from(sessionTurnLeases)
      .where(
        and(
          eq(sessionTurnLeases.companyId, cId),
          eq(sessionTurnLeases.sessionKey, sKey),
          gt(sessionTurnLeases.leaseExpiresAt, nowDate),
        ),
      );
    return row ? rowToLease(row) : null;
  }

  async function listActiveForCompany(companyId: string): Promise<SessionTurnLease[]> {
    const cId = normalizeCompanyId(companyId);
    const nowDate = new Date(now());
    const rows = await db
      .select()
      .from(sessionTurnLeases)
      .where(and(eq(sessionTurnLeases.companyId, cId), gt(sessionTurnLeases.leaseExpiresAt, nowDate)));
    return rows.map(rowToLease);
  }

  async function sweepExpired(companyId?: string): Promise<SessionTurnLease[]> {
    const nowDate = new Date(now());
    const predicate =
      companyId !== undefined
        ? and(eq(sessionTurnLeases.companyId, normalizeCompanyId(companyId)), lte(sessionTurnLeases.leaseExpiresAt, nowDate))
        : lte(sessionTurnLeases.leaseExpiresAt, nowDate);
    const deleted = await db.delete(sessionTurnLeases).where(predicate).returning();
    const leases = deleted.map(rowToLease);
    for (const lease of leases) {
      emitFinished(lease, "expired", null);
    }
    return leases;
  }

  return { tryAcquire, renew, release, getActive, listActiveForCompany, sweepExpired };
}
