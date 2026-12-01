import { terminatePiProcessTree } from "./per-call-time-fuse.js";
import type { ProcessTreeShutdownResult } from "./process-tree-shutdown.js";
import type { PiProcessOwnershipSnapshot } from "./process-tree-tracker.js";

type OnLog = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;

export type PiProcessTreeShutdown = ProcessTreeShutdownResult;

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

export function createPiProcessTreeTerminator(input: {
  pid: () => number | null;
  graceSec: number;
  shutdownHardBoundMs: number;
  onLog: OnLog;
  rootStartedAtMs: () => number | null;
  ownership?: () => PiProcessOwnershipSnapshot | null;
}): { start: () => void; settle: () => Promise<PiProcessTreeShutdown | null> } {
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
      promise = terminatePiProcessTree({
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
