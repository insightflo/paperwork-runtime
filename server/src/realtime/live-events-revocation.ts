import type { LiveEvent } from "@paperclipai/shared";

export const WS_CLOSE_MEMBERSHIP_REVOKED = 4003;
const LOCAL_IMPLICIT_ACTOR_IDS = new Set(["board", "local-board"]);

export interface RevocableLiveSocket {
  readyState: number;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

function readNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function truncateCloseReason(reason: string, maxBytes = 120): string {
  const normalized = reason.trim() || "membership_revoked";
  if (Buffer.byteLength(normalized, "utf8") <= maxBytes) return normalized;
  let end = normalized.length;
  while (end > 0 && Buffer.byteLength(normalized.slice(0, end), "utf8") > maxBytes) end -= 1;
  return normalized.slice(0, end);
}

/** Tracks active user WebSocket connections per (companyId, userId) for immediate 4003 revocation. */
export function createLiveSocketRevocationRegistry(openReadyStates: readonly number[] = [0, 1]) {
  const openStates = new Set(openReadyStates);
  const socketsByKey = new Map<string, Set<RevocableLiveSocket>>();

  function register(
    companyId: string, actorType: "board" | "agent", actorId: string, socket: RevocableLiveSocket,
  ): () => void {
    if (actorType !== "board" || !companyId || !actorId || LOCAL_IMPLICIT_ACTOR_IDS.has(actorId)) return () => {};
    const key = `${companyId}\0${actorId}`;
    let group = socketsByKey.get(key);
    if (!group) socketsByKey.set(key, (group = new Set()));
    group.add(socket);

    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      const current = socketsByKey.get(key);
      if (!current) return;
      current.delete(socket);
      if (current.size === 0) socketsByKey.delete(key);
    };
  }

  function revokeCompanyUserSockets(companyId: string, userId: string, reason = "membership_revoked"): number {
    if (!companyId || !userId || LOCAL_IMPLICIT_ACTOR_IDS.has(userId)) return 0;
    const key = `${companyId}\0${userId}`;
    const group = socketsByKey.get(key);
    if (!group || group.size === 0) return 0;
    socketsByKey.delete(key);

    const safeReason = truncateCloseReason(reason);
    let closed = 0;
    for (const socket of Array.from(group)) {
      if (!openStates.has(socket.readyState)) continue;
      closed += 1;
      try { socket.close(WS_CLOSE_MEMBERSHIP_REVOKED, safeReason); }
      catch { try { socket.terminate(); } catch { /* Best-effort terminate on broken socket. */ } }
    }
    return closed;
  }

  function activeSocketCount(companyId?: string, userId?: string): number {
    if (companyId && userId) return socketsByKey.get(`${companyId}\0${userId}`)?.size ?? 0;
    let total = 0;
    const prefix = companyId ? `${companyId}\0` : null;
    for (const [key, group] of socketsByKey.entries()) {
      if (!prefix || key.startsWith(prefix)) total += group.size;
    }
    return total;
  }

  function clear() { socketsByKey.clear(); }
  return { register, revokeCompanyUserSockets, activeSocketCount, clear };
}

export const globalLiveSocketRevocationRegistry = createLiveSocketRevocationRegistry();
export function revokeCompanyUserSockets(companyId: string, userId: string, reason = "membership_revoked"): number {
  return globalLiveSocketRevocationRegistry.revokeCompanyUserSockets(companyId, userId, reason);
}

export function extractRevocationTargetFromLiveEvent(
  event: LiveEvent,
): { companyId: string; userId: string; reason: string } | null {
  if (!event.companyId || event.companyId === "*") return null;
  const payload = (event.payload ?? {}) as Record<string, unknown>;

  if (event.type === "member.revoked") {
    const userId = readNonEmpty(payload.userId) ?? readNonEmpty(payload.principalId);
    return userId ? { companyId: event.companyId, userId, reason: readNonEmpty(payload.reason) ?? "membership_revoked" } : null;
  }
  if (event.type === "member.role_updated") {
    if (payload.status !== "suspended" && payload.revoked !== true && payload.revokeSockets !== true) return null;
    const userId = readNonEmpty(payload.userId) ?? readNonEmpty(payload.principalId);
    const reason = readNonEmpty(payload.reason) ?? (payload.status === "suspended" ? "membership_suspended" : "membership_role_revoked");
    return userId ? { companyId: event.companyId, userId, reason } : null;
  }
  if (event.type === "activity.logged") {
    const action = readNonEmpty(payload.action);
    const details = payload.details && typeof payload.details === "object" && !Array.isArray(payload.details)
      ? (payload.details as Record<string, unknown>) : null;
    const userId = details?.principalType === "user" ? readNonEmpty(details.principalId) : null;
    if (!action || !userId) return null;
    if (action === "company_member.removed") return { companyId: event.companyId, userId, reason: "membership_revoked" };
    if (action === "company_member.updated" && details?.status === "suspended") {
      return { companyId: event.companyId, userId, reason: "membership_suspended" };
    }
  }
  return null;
}
