export const DEFAULT_IDLE_SESSION_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_REAP_PER_SWEEP = 20;

export interface AgentSessionRecord {
  sessionId: string;
  lastActivityAtMs: number;
  hasRunningHeartbeat: boolean;
  pinned?: boolean;
  tokenFootprint?: number;
}

export interface IdleSessionReapPlan {
  reapIds: string[];
  keptCount: number;
  estimatedFreedTokens: number;
}

function sanitizeTokenFootprint(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function normalizeIdleTtlMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_IDLE_SESSION_TTL_MS;
  if (!Number.isFinite(value) || value < 0) return DEFAULT_IDLE_SESSION_TTL_MS;
  return value;
}

function normalizeMaxReap(value: number | undefined): number {
  const rawValue = value ?? DEFAULT_MAX_REAP_PER_SWEEP;
  if (Number.isNaN(rawValue) || rawValue <= 0) return 0;
  return Math.floor(rawValue);
}

function compareOldestFirst(a: AgentSessionRecord, b: AgentSessionRecord): number {
  if (a.lastActivityAtMs !== b.lastActivityAtMs) return a.lastActivityAtMs - b.lastActivityAtMs;
  if (a.sessionId < b.sessionId) return -1;
  if (a.sessionId > b.sessionId) return 1;
  return 0;
}

export function planIdleSessionReap(
  sessions: AgentSessionRecord[],
  nowMs: number,
  opts: { idleTtlMs?: number; maxReap?: number } = {},
): IdleSessionReapPlan {
  const idleTtlMs = normalizeIdleTtlMs(opts.idleTtlMs);
  const maxReap = normalizeMaxReap(opts.maxReap);
  const selected = sessions
    .filter((session) => {
      if (session.hasRunningHeartbeat || session.pinned === true) return false;
      return nowMs - session.lastActivityAtMs >= idleTtlMs;
    })
    .sort(compareOldestFirst)
    .slice(0, maxReap);

  return {
    reapIds: selected.map((session) => session.sessionId),
    keptCount: sessions.length - selected.length,
    estimatedFreedTokens: selected.reduce(
      (total, session) => total + sanitizeTokenFootprint(session.tokenFootprint),
      0,
    ),
  };
}
