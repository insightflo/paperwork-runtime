import type { ChildProcess } from "node:child_process";

const escalationTimers = new WeakMap<ChildProcess, NodeJS.Timeout>();

export interface TerminateChildProcessOptions {
  signal?: AbortSignal;
  useProcessGroup?: boolean;
  killProcessGroup?: (pgid: number, sig: NodeJS.Signals) => void;
}

function childProcessAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function sendSignalWithProcessGroupFallback(
  child: ChildProcess,
  sig: NodeJS.Signals,
  options: TerminateChildProcessOptions,
): void {
  if (
    options.useProcessGroup !== false &&
    process.platform !== "win32" &&
    typeof child.pid === "number" &&
    Number.isInteger(child.pid) &&
    child.pid > 0
  ) {
    const killGroup = options.killProcessGroup ?? ((pgid, signal) => process.kill(pgid, signal));
    try {
      killGroup(-child.pid, sig);
    } catch {
      // Child may not be a PGID leader (or may already have exited).
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Child already exited or handle closed.
  }
}

function startEscalation(
  child: ChildProcess,
  graceSec: number,
  options: TerminateChildProcessOptions,
): NodeJS.Timeout | null {
  if (!childProcessAlive(child)) return null;
  const existing = escalationTimers.get(child);
  if (existing) return existing;
  sendSignalWithProcessGroupFallback(child, "SIGTERM", options);
  const delayMs = graceSec > 0 ? Math.floor(graceSec * 1000) : 1000;
  const timer = setTimeout(() => {
    if (childProcessAlive(child)) {
      sendSignalWithProcessGroupFallback(child, "SIGKILL", options);
    }
  }, delayMs);
  timer.unref();
  escalationTimers.set(child, timer);
  child.once("close", () => {
    clearTimeout(timer);
    escalationTimers.delete(child);
  });
  return timer;
}

/**
 * Terminate a child process (and its POSIX process group when detached) with
 * SIGTERM -> SIGKILL escalation. When `options.signal` is provided and not yet
 * aborted, arms an abort listener that triggers escalation on abort.
 */
export function terminateChildProcessWithEscalation(
  child: ChildProcess,
  graceSec: number,
  options: TerminateChildProcessOptions = {},
): NodeJS.Timeout | null {
  if (!childProcessAlive(child)) return null;
  const { signal } = options;
  if (!signal || signal.aborted) {
    return startEscalation(child, graceSec, options);
  }
  const onAbort = () => {
    startEscalation(child, graceSec, options);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  child.once("close", () => {
    signal.removeEventListener("abort", onAbort);
  });
  return null;
}
