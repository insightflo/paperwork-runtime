import type { ProcessTableEntry } from "./process-tree-table.js";

export interface ProcessIdentity {
  startTimeMs: number | null;
  pgid: number | null;
}

export interface OwnedProcessIdentity {
  pid: number;
  startTimeMs: number | null;
  pgid: number | null;
  sessionId: number | null;
}

export interface OwnedProcessState {
  startTimeMs: number | null;
  pgid: number | null;
  sessionId: number | null;
  termSignaled: boolean;
  killSignaled: boolean;
  depth: number;
}

const START_TIME_TOLERANCE_MS = 2_000;

export function sameStart(observed: number | null, expected: number | null): boolean {
  if (expected === null) return false;
  return observed !== null && Math.abs(observed - expected) <= START_TIME_TOLERANCE_MS;
}

export interface ProcessGroupContinuityProof {
  continuous: boolean;
  leaderProven: boolean;
  fullyAttributed: boolean;
}

export function proveProcessGroupContinuity(
  rows: ProcessTableEntry[],
  rootPid: number,
  rootIdentity: ProcessIdentity,
  owned: Map<number, OwnedProcessState>,
): ProcessGroupContinuityProof {
  const pgid = rootIdentity.pgid;
  if (pgid === null || pgid <= 0 || !Number.isInteger(pgid)) {
    return { continuous: false, leaderProven: false, fullyAttributed: false };
  }
  const leader = rows.find((row) => row.pid === rootPid);
  const leaderProven = Boolean(
    leader &&
    leader.pgid === pgid &&
    leader.pid === leader.pgid &&
    rootIdentity.startTimeMs !== null &&
    sameStart(leader.startTimeMs, rootIdentity.startTimeMs),
  );
  if (leaderProven) return { continuous: true, leaderProven: true, fullyAttributed: false };
  const groupRows = rows.filter((row) => row.pgid === pgid);
  const fullyAttributed = groupRows.length > 0 && groupRows.every((row) => {
    const state = owned.get(row.pid);
    return state !== undefined && sameStart(row.startTimeMs, state.startTimeMs);
  });
  return { continuous: fullyAttributed, leaderProven: false, fullyAttributed };
}

function rootMatches(row: ProcessTableEntry, identity: ProcessIdentity): boolean {
  let proven = false;
  if (identity.startTimeMs !== null) {
    if (!sameStart(row.startTimeMs, identity.startTimeMs)) return false;
    proven = true;
  }
  if (identity.pgid !== null && row.pgid === identity.pgid) proven = true;
  return proven;
}

function depthOf(entry: ProcessTableEntry, byPid: Map<number, ProcessTableEntry>): number {
  let depth = 0;
  let current = entry;
  const seen = new Set<number>([current.pid]);
  while (depth < 10_000) {
    const parent = byPid.get(current.ppid);
    if (!parent || seen.has(parent.pid)) return depth;
    seen.add(parent.pid);
    current = parent;
    depth += 1;
  }
  return depth;
}

function remember(
  row: ProcessTableEntry,
  depth: number,
  owned: Map<number, OwnedProcessState>,
): void {
  const prior = owned.get(row.pid);
  owned.set(row.pid, {
    startTimeMs: row.startTimeMs,
    pgid: row.pgid,
    sessionId: row.sessionId ?? null,
    termSignaled: prior?.termSignaled ?? false,
    killSignaled: prior?.killSignaled ?? false,
    depth: Math.max(prior?.depth ?? 0, depth),
  });
}

export function resolveVerifiedProcesses(
  rows: ProcessTableEntry[],
  rootPid: number,
  rootIdentity: ProcessIdentity,
  owned: Map<number, OwnedProcessState>,
  burned: Set<number>,
): ProcessTableEntry[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const verified = new Set<number>();

  for (const [pid, state] of [...owned.entries()]) {
    const row = byPid.get(pid);
    if (!row || burned.has(pid)) {
      owned.delete(pid);
      burned.add(pid);
      continue;
    }
    if (state.startTimeMs !== null) {
      if (!sameStart(row.startTimeMs, state.startTimeMs)) {
        owned.delete(pid);
        burned.add(pid);
        continue;
      }
      verified.add(pid);
    }
  }

  const rootRow = byPid.get(rootPid);
  if (rootRow && rootIdentity.startTimeMs !== null && !sameStart(rootRow.startTimeMs, rootIdentity.startTimeMs)) {
    burned.add(rootPid);
    owned.delete(rootPid);
    verified.delete(rootPid);
  } else if (rootRow && !burned.has(rootPid) && rootMatches(rootRow, rootIdentity)) {
    verified.add(rootPid);
  }

  let ownedPgid = rootIdentity.pgid;
  if (ownedPgid === null && rootRow?.pgid === rootPid && verified.has(rootPid)) ownedPgid = rootPid;
  if (ownedPgid !== null) {
    const continuity = proveProcessGroupContinuity(rows, rootPid, { ...rootIdentity, pgid: ownedPgid }, owned);
    if (continuity.continuous) {
      for (const row of rows) {
        if (!burned.has(row.pid) && row.pgid === ownedPgid) verified.add(row.pid);
      }
    }
  }

  for (let pass = 0; pass < rows.length; pass += 1) {
    let changed = false;
    for (const row of rows) {
      if (verified.has(row.pid) || burned.has(row.pid) || !verified.has(row.ppid)) continue;
      verified.add(row.pid);
      changed = true;
    }
    if (!changed) break;
  }

  for (const pid of verified) {
    const row = byPid.get(pid);
    if (row) remember(row, depthOf(row, byPid), owned);
  }
  for (const [pid, state] of [...owned.entries()]) {
    if (!verified.has(pid) && state.startTimeMs === null) owned.delete(pid);
  }

  return rows
    .filter((row) => verified.has(row.pid) && !burned.has(row.pid))
    .sort((left, right) => {
      const depth = (owned.get(right.pid)?.depth ?? 0) - (owned.get(left.pid)?.depth ?? 0);
      return depth !== 0 ? depth : right.pid - left.pid;
    });
}
