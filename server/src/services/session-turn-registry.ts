import { randomUUID } from "node:crypto";
import { publishLiveEvent } from "./live-events.js";

export type SessionTurnKind = "user_directed" | "heartbeat" | "cron" | "wake" | "huddle";
export type SessionTurnFinishReason = "completed" | "cancelled" | "failed" | "expired" | "preempted";

export interface SessionTurnLease {
  turnId: string; companyId: string; sessionKey: string; kind: SessionTurnKind;
  actorType: "user" | "agent" | "system"; actorId: string;
  acquiredAtMs: number; leaseExpiresAtMs: number; preemptedByTurnId: string | null;
}

export interface AcquireSessionTurnInput {
  companyId: string; sessionKey: string; kind: SessionTurnKind;
  actorType: "user" | "agent" | "system"; actorId: string; ttlMs?: number; turnId?: string;
}

export type AcquireSessionTurnResult =
  | { acquired: true; lease: SessionTurnLease; preempted: SessionTurnLease | null }
  | { acquired: false; reason: "active_user_turn_conflict" | "active_turn_conflict"; activeTurn: SessionTurnLease };

export const DEFAULT_SESSION_TURN_TTL_MS = 45_000;
export const MIN_SESSION_TURN_TTL_MS = 1_000;
export const MAX_SESSION_TURN_TTL_MS = 300_000;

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
  return { companyId: cId, sessionKey: sKey, key: `${cId}\0${sKey}` };
}

/** In-memory per-(companyId, sessionKey) turn lease registry with user_directed preemption. */
export function createSessionTurnRegistry(opts?: {
  now?: () => number;
  publishEvent?: typeof publishLiveEvent;
  defaultTtlMs?: number;
}) {
  const now = opts?.now ?? Date.now;
  const publishEvent = opts?.publishEvent ?? publishLiveEvent;
  const defaultTtlMs = clampTtl(opts?.defaultTtlMs, DEFAULT_SESSION_TURN_TTL_MS);
  const leases = new Map<string, SessionTurnLease>();

  function emitFinished(lease: SessionTurnLease, reason: SessionTurnFinishReason, preemptedByTurnId: string | null) {
    publishEvent({
      companyId: lease.companyId,
      type: "session.turn_finished",
      payload: {
        turnId: lease.turnId, sessionKey: lease.sessionKey, kind: lease.kind,
        actorType: lease.actorType, actorId: lease.actorId, reason, preemptedByTurnId,
      },
    });
  }

  function expireIfNeeded(key: string, nowMs: number): SessionTurnLease | null {
    const existing = leases.get(key);
    if (!existing || existing.leaseExpiresAtMs > nowMs) return null;
    leases.delete(key);
    emitFinished(existing, "expired", null);
    return { ...existing };
  }

  function tryAcquire(input: AcquireSessionTurnInput): AcquireSessionTurnResult {
    const { companyId, sessionKey, key } = normalizeLeaseKey(input.companyId, input.sessionKey);
    const nowMs = now();
    expireIfNeeded(key, nowMs);

    const existing = leases.get(key);
    const nextTurnId = input.turnId?.trim() || randomUUID();
    let preempted: SessionTurnLease | null = null;

    if (existing) {
      if (existing.kind === "user_directed") {
        return { acquired: false, reason: "active_user_turn_conflict", activeTurn: { ...existing } };
      }
      if (input.kind !== "user_directed") {
        return { acquired: false, reason: "active_turn_conflict", activeTurn: { ...existing } };
      }
      preempted = { ...existing, preemptedByTurnId: nextTurnId };
      emitFinished(preempted, "preempted", nextTurnId);
    }

    const ttlMs = clampTtl(input.ttlMs, defaultTtlMs);
    const lease: SessionTurnLease = {
      turnId: nextTurnId,
      companyId,
      sessionKey,
      kind: input.kind,
      actorType: input.actorType,
      actorId: input.actorId,
      acquiredAtMs: nowMs,
      leaseExpiresAtMs: nowMs + ttlMs,
      preemptedByTurnId: null,
    };
    leases.set(key, lease);
    publishEvent({
      companyId,
      type: "session.turn_started",
      payload: {
        turnId: lease.turnId,
        sessionKey: lease.sessionKey,
        kind: lease.kind,
        actorType: lease.actorType,
        actorId: lease.actorId,
        leaseExpiresAt: new Date(lease.leaseExpiresAtMs).toISOString(),
        preemptedTurnId: preempted?.turnId ?? null,
      },
    });
    return { acquired: true, lease: { ...lease }, preempted };
  }

  function renew(companyId: string, sessionKey: string, turnId: string, ttlMs?: number): SessionTurnLease | null {
    const { key } = normalizeLeaseKey(companyId, sessionKey);
    const nowMs = now();
    expireIfNeeded(key, nowMs);
    const existing = leases.get(key);
    if (!existing || existing.turnId !== turnId) return null;
    existing.leaseExpiresAtMs = nowMs + clampTtl(ttlMs, defaultTtlMs);
    return { ...existing };
  }

  function release(
    companyId: string,
    sessionKey: string,
    turnId: string,
    reason: Exclude<SessionTurnFinishReason, "preempted"> = "completed",
  ): SessionTurnLease | null {
    const { key } = normalizeLeaseKey(companyId, sessionKey);
    const nowMs = now();
    expireIfNeeded(key, nowMs);
    const existing = leases.get(key);
    if (!existing || existing.turnId !== turnId) return null;
    leases.delete(key);
    emitFinished(existing, reason, null);
    return { ...existing };
  }

  function getActive(companyId: string, sessionKey: string): SessionTurnLease | null {
    const { key } = normalizeLeaseKey(companyId, sessionKey);
    expireIfNeeded(key, now());
    const existing = leases.get(key);
    return existing ? { ...existing } : null;
  }

  function sweepExpired(): SessionTurnLease[] {
    const nowMs = now();
    const expired: SessionTurnLease[] = [];
    for (const key of Array.from(leases.keys())) {
      const removed = expireIfNeeded(key, nowMs);
      if (removed) expired.push(removed);
    }
    return expired;
  }

  function listActiveForCompany(companyId: string): SessionTurnLease[] {
    const cId = normalizeCompanyId(companyId);
    sweepExpired();
    const active: SessionTurnLease[] = [];
    for (const lease of leases.values()) {
      if (lease.companyId === cId) active.push({ ...lease });
    }
    return active;
  }

  function clear() {
    leases.clear();
  }

  return { tryAcquire, renew, release, getActive, listActiveForCompany, sweepExpired, clear };
}

export const globalSessionTurnRegistry = createSessionTurnRegistry();
