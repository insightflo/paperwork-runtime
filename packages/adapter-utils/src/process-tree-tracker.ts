import { listUnixProcesses, type ProcessTableEntry } from "./process-tree-table.js";
import {
  resolveVerifiedProcesses,
  type OwnedProcessIdentity,
  type OwnedProcessState,
  type ProcessIdentity,
} from "./process-tree-ownership.js";

export interface ProcessOwnershipSnapshotEntry extends OwnedProcessIdentity {
  firstSeenAtMs: number;
  lastSeenAtMs: number;
}

export interface ProcessOwnershipSnapshot {
  members: ProcessOwnershipSnapshotEntry[];
  scanCount: number;
  lastScanAtMs: number | null;
  errors: string[];
}

export interface ProcessOwnershipTracker {
  start(): void;
  scanNow(): Promise<void>;
  stop(): void;
  snapshot(): ProcessOwnershipSnapshot;
}

export interface ProcessOwnershipTrackerInput {
  pid: number;
  rootStartedAtMs: number | null;
  rootPgid: number | null;
  pollIntervalMs?: number;
}

export interface ProcessOwnershipTrackerDeps {
  listProcesses?: () => Promise<ProcessTableEntry[]>;
  now?: () => number;
  setInterval?: typeof globalThis.setInterval;
  clearInterval?: typeof globalThis.clearInterval;
}

export type PiProcessOwnershipSnapshotEntry = ProcessOwnershipSnapshotEntry;
export type PiProcessOwnershipSnapshot = ProcessOwnershipSnapshot;
export type PiProcessOwnershipTracker = ProcessOwnershipTracker;
export type PiProcessOwnershipTrackerInput = ProcessOwnershipTrackerInput;
export type PiProcessOwnershipTrackerDeps = ProcessOwnershipTrackerDeps;

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const MAX_RETAINED_ERRORS = 20;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createProcessOwnershipTracker(
  input: ProcessOwnershipTrackerInput,
  deps: ProcessOwnershipTrackerDeps = {},
): ProcessOwnershipTracker {
  const now = deps.now ?? Date.now;
  const listProcesses = deps.listProcesses ?? (() => listUnixProcesses(250));
  const rootIdentity: ProcessIdentity = {
    startTimeMs: input.rootStartedAtMs,
    pgid: input.rootPgid,
  };
  const owned = new Map<number, OwnedProcessState>();
  const burned = new Set<number>();
  const members = new Map<number, ProcessOwnershipSnapshotEntry>();
  const errors: string[] = [];
  let scanCount = 0;
  let lastScanAtMs: number | null = null;
  let inflight: Promise<void> | null = null;
  let timer: ReturnType<typeof globalThis.setInterval> | null = null;
  let started = false;

  const rememberVerifiedRows = (rows: ProcessTableEntry[]): void => {
    const verified = resolveVerifiedProcesses(rows, input.pid, rootIdentity, owned, burned);
    const seenAt = now();
    for (const row of verified) {
      const prior = members.get(row.pid);
      members.set(row.pid, {
        pid: row.pid,
        startTimeMs: row.startTimeMs,
        pgid: row.pgid,
        sessionId: row.sessionId ?? null,
        firstSeenAtMs: prior?.firstSeenAtMs ?? seenAt,
        lastSeenAtMs: seenAt,
      });
    }
  };

  const scanNow = async (): Promise<void> => {
    if (inflight) return inflight;
    const scan = (async () => {
      try {
        const rows = await listProcesses();
        scanCount += 1;
        lastScanAtMs = now();
        rememberVerifiedRows(rows);
      } catch (err) {
        if (errors.length < MAX_RETAINED_ERRORS) {
          errors.push(`process ownership poll failed: ${errorMessage(err)}`);
        }
      }
    })();
    inflight = scan;
    try {
      await scan;
    } finally {
      if (inflight === scan) inflight = null;
    }
  };

  return {
    start: () => {
      if (started) return;
      started = true;
      void scanNow();
      const intervalMs = Math.max(20, Math.floor(input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS));
      const setIntervalFn = deps.setInterval ?? globalThis.setInterval;
      timer = setIntervalFn(() => {
        void scanNow();
      }, intervalMs);
      (timer as NodeJS.Timeout).unref?.();
    },
    scanNow,
    stop: () => {
      if (!timer) return;
      (deps.clearInterval ?? globalThis.clearInterval)(timer);
      timer = null;
    },
    snapshot: () => ({
      members: [...members.values()].map((member) => ({ ...member })),
      scanCount,
      lastScanAtMs,
      errors: [...errors],
    }),
  };
}

export const createPiProcessOwnershipTracker = createProcessOwnershipTracker;
