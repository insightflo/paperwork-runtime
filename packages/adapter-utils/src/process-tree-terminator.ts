import {
  shutdownProcessTree,
  type ProcessTreeShutdownInput,
  type ProcessTreeShutdownResult,
} from "./process-tree-shutdown.js";
import type { ProcessOwnershipSnapshot } from "./process-tree-tracker.js";

type OnLog = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;

export const DEFAULT_PROCESS_TREE_SHUTDOWN_HARD_BOUND_MS = 5_000;

export type PiProcessTreeShutdown = ProcessTreeShutdownResult;

export function terminateProcessTree(input: {
  pid: number;
  graceSec: number;
  rootStartedAtMs?: number | null;
  rootPgid?: number | null;
  hardBoundMs?: number;
  ownedProcesses?: ProcessTreeShutdownInput["ownedProcesses"];
  ownershipErrors?: string[];
}): Promise<ProcessTreeShutdownResult> {
  const graceMs = Math.max(0, input.graceSec) * 1_000;
  return shutdownProcessTree({
    pid: input.pid,
    graceMs,
    hardBoundMs: input.hardBoundMs ?? DEFAULT_PROCESS_TREE_SHUTDOWN_HARD_BOUND_MS,
    rootStartedAtMs: input.rootStartedAtMs ?? null,
    rootPgid: input.rootPgid ?? null,
    ownedProcesses: input.ownedProcesses,
    ownershipErrors: input.ownershipErrors,
  });
}

function unexpectedFailure(message: string): ProcessTreeShutdownResult {
  return {
    errors: [message],
    terminatedPids: [],
    elapsedMs: 0,
    complete: false,
    bounded: false,
    survivors: 1,
  };
}

export function createProcessTreeTerminator(input: {
  pid: () => number | null;
  graceSec: number;
  shutdownHardBoundMs: number;
  onLog: OnLog;
  rootStartedAtMs: () => number | null;
  ownership?: () => ProcessOwnershipSnapshot | null;
}): { start: () => void; settle: () => Promise<ProcessTreeShutdownResult | null> } {
  let promise: Promise<ProcessTreeShutdownResult> | null = null;
  let logged = false;
  return {
    start: () => {
      if (promise) return;
      const pid = input.pid();
      if (typeof pid !== "number" || pid <= 0) {
        promise = Promise.resolve(unexpectedFailure("owned child pid unavailable; refusing process-tree signals"));
        return;
      }
      const ownership = input.ownership?.() ?? null;
      promise = terminateProcessTree({
        pid,
        graceSec: input.graceSec,
        rootStartedAtMs: input.rootStartedAtMs(),
        rootPgid: process.platform === "win32" ? null : pid,
        hardBoundMs: input.shutdownHardBoundMs,
        ownedProcesses: ownership?.members,
        ownershipErrors: ownership?.errors,
      }).catch((err) => unexpectedFailure(err instanceof Error ? err.message : String(err)));
    },
    settle: async () => {
      if (!promise) return null;
      const result = await promise;
      if (!logged) {
        logged = true;
        for (const error of result.errors) {
          await input.onLog("stderr", `[paperclip] process tree termination: ${error}\n`).catch(() => {});
        }
      }
      return result;
    },
  };
}

export const createPiProcessTreeTerminator = createProcessTreeTerminator;
