import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listUnixProcesses, type ProcessTableEntry } from "./process-tree-table.js";
import {
  proveProcessGroupContinuity,
  resolveVerifiedProcesses,
  type OwnedProcessIdentity,
  type OwnedProcessState,
  type ProcessIdentity,
} from "./process-tree-ownership.js";

export type { ProcessTableEntry } from "./process-tree-table.js";

export interface ProcessTreeShutdownInput {
  pid: number;
  graceMs: number;
  hardBoundMs?: number;
  rootStartedAtMs?: number | null;
  rootPgid?: number | null;
  ownedProcesses?: OwnedProcessIdentity[];
  ownershipErrors?: string[];
}

export interface ProcessTreeShutdownResult {
  errors: string[];
  terminatedPids: number[];
  elapsedMs: number;
  complete: boolean;
  bounded: boolean;
  survivors: number;
}

export interface ProcessTreeShutdownDeps {
  platform?: NodeJS.Platform;
  listProcesses?: () => Promise<ProcessTableEntry[]>;
  signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  taskkill?: (pid: number) => Promise<Error | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const execFileAsync = promisify(execFile);
const DEFAULT_HARD_BOUND_MS = 5_000;
const POLL_MS = 50;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function defaultTaskkill(pid: number): Promise<Error | null> {
  try {
    await execFileAsync("taskkill", ["/pid", String(pid), "/T", "/F"], { timeout: 1_000 });
    return null;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

function hardBoundTimeout(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("process table lookup exceeded the hard bound")), Math.max(1, ms));
    timer.unref?.();
  });
}

function reportingSlackMs(hardBoundMs: number): number {
  return Math.min(250, Math.max(25, Math.ceil(hardBoundMs * 0.1)));
}

function outcome(
  errors: string[],
  terminatedPids: number[],
  elapsedMs: number,
  hardBoundMs: number,
  complete: boolean,
  survivors: number,
): ProcessTreeShutdownResult {
  return {
    errors,
    terminatedPids,
    elapsedMs,
    complete,
    bounded: elapsedMs <= hardBoundMs + reportingSlackMs(hardBoundMs),
    survivors: complete ? 0 : survivors,
  };
}

export async function shutdownProcessTree(
  input: ProcessTreeShutdownInput,
  deps: ProcessTreeShutdownDeps = {},
): Promise<ProcessTreeShutdownResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? wait;
  const signal = deps.signal ?? ((pid: number, sig: "SIGTERM" | "SIGKILL") => process.kill(pid, sig));
  const startedAt = now();
  const hardBoundMs = Math.max(1, input.hardBoundMs ?? DEFAULT_HARD_BOUND_MS);
  const deadline = startedAt + hardBoundMs;
  const errors: string[] = [];
  const terminatedPids: number[] = [];
  const elapsed = () => Math.max(0, now() - startedAt);

  if (!Number.isInteger(input.pid) || input.pid <= 0) {
    return outcome(errors, terminatedPids, 0, hardBoundMs, false, 0);
  }

  if ((deps.platform ?? process.platform) === "win32") {
    const err = await (deps.taskkill ?? defaultTaskkill)(input.pid);
    if (err) errors.push(`taskkill pid ${input.pid} failed: ${errorMessage(err)}`);
    const complete = err === null;
    return outcome(errors, terminatedPids, elapsed(), hardBoundMs, complete, complete ? 0 : 1);
  }

  const rootIdentity: ProcessIdentity = {
    startTimeMs: input.rootStartedAtMs ?? null,
    pgid: input.rootPgid ?? null,
  };
  if (rootIdentity.startTimeMs === null && rootIdentity.pgid === null) {
    errors.push(`ownership metadata unavailable for pid ${input.pid}; refusing process-tree signals`);
    return outcome(errors, terminatedPids, elapsed(), hardBoundMs, false, 1);
  }

  const rawListProcesses = deps.listProcesses ?? (() => listUnixProcesses(deadline - now()));
  const listProcesses = async () => {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) throw new Error("process table lookup exceeded the hard bound");
    return Promise.race([rawListProcesses(), hardBoundTimeout(remainingMs)]);
  };

  let rows: ProcessTableEntry[];
  try {
    rows = await listProcesses();
  } catch (err) {
    errors.push(`process table lookup failed: ${errorMessage(err)}`);
    return outcome(errors, terminatedPids, elapsed(), hardBoundMs, false, 1);
  }

  const owned = new Map<number, OwnedProcessState>();
  const burned = new Set<number>();
  const ownershipDegraded = (input.ownershipErrors?.length ?? 0) > 0;
  if (ownershipDegraded) {
    for (const error of input.ownershipErrors ?? []) errors.push(error);
    errors.push("process ownership tracking was degraded; refusing verified completion");
  }
  for (const member of input.ownedProcesses ?? []) {
    if (!Number.isInteger(member.pid) || member.pid <= 0) continue;
    owned.set(member.pid, {
      startTimeMs: member.startTimeMs,
      pgid: member.pgid,
      sessionId: member.sessionId,
      termSignaled: false,
      killSignaled: false,
      depth: 0,
    });
  }
  const killReserveMs = Math.min(1_000, Math.max(1, Math.floor(hardBoundMs * 0.2)));
  const termDeadline = startedAt + Math.min(Math.max(0, input.graceMs), Math.max(0, hardBoundMs - killReserveMs));
  let complete = false;
  let scanFailed = false;
  let survivors = 1;
  let deadlineReported = false;
  const reportDeadline = () => {
    if (deadlineReported) return;
    deadlineReported = true;
    errors.push("hard bound exhausted before shutdown completion; refusing further process-tree signals");
  };
  const rootPgid = rootIdentity.pgid;
  let groupTermAttempted = false;
  let groupKillAttempted = false;
  const signalOwnedGroup = (
    signalName: "SIGTERM" | "SIGKILL",
    targets: ProcessTableEntry[],
    continuous: boolean,
  ): void => {
    if (!continuous || rootPgid === null || rootPgid <= 0) return;
    const groupTargets = targets.filter((target) => target.pgid === rootPgid);
    if (groupTargets.length === 0) return;
    try {
      signal(-rootPgid, signalName);
      for (const target of groupTargets) {
        const state = owned.get(target.pid);
        if (!state) continue;
        if (signalName === "SIGTERM") {
          state.termSignaled = true;
          terminatedPids.push(target.pid);
        } else {
          state.killSignaled = true;
        }
      }
    } catch (err) {
      errors.push(`${signalName} process group ${rootPgid} failed: ${errorMessage(err)}`);
    }
  };

  for (;;) {
    const groupContinuity = proveProcessGroupContinuity(rows, input.pid, rootIdentity, owned);
    const targets = resolveVerifiedProcesses(rows, input.pid, rootIdentity, owned, burned);
    survivors = targets.length;
    if (targets.length === 0) {
      complete = !ownershipDegraded;
      break;
    }
    if (now() >= deadline) {
      reportDeadline();
      break;
    }

    const killAllowed = now() >= termDeadline;
    if (!groupTermAttempted) {
      groupTermAttempted = true;
      signalOwnedGroup("SIGTERM", targets, groupContinuity.continuous);
    }
    if (killAllowed && !groupKillAttempted) {
      groupKillAttempted = true;
      signalOwnedGroup("SIGKILL", targets, groupContinuity.continuous);
    }
    for (const target of targets) {
      if (now() >= deadline) {
        reportDeadline();
        break;
      }
      const state = owned.get(target.pid);
      if (!state) continue;
      if (!state.termSignaled) {
        state.termSignaled = true;
        try {
          signal(target.pid, "SIGTERM");
          terminatedPids.push(target.pid);
        } catch (err) {
          errors.push(`SIGTERM pid ${target.pid} failed: ${errorMessage(err)}`);
        }
        continue;
      }
      if (killAllowed && !state.killSignaled) {
        state.killSignaled = true;
        try {
          signal(target.pid, "SIGKILL");
        } catch (err) {
          errors.push(`SIGKILL pid ${target.pid} failed: ${errorMessage(err)}`);
        }
      }
    }

    const beforeSleep = now();
    if (beforeSleep >= deadline) {
      reportDeadline();
      break;
    }
    await sleep(Math.max(1, Math.min(POLL_MS, deadline - beforeSleep)));
    if (now() >= deadline) {
      reportDeadline();
      break;
    }
    try {
      rows = await listProcesses();
    } catch (err) {
      scanFailed = true;
      errors.push(`process table lookup failed during shutdown: ${errorMessage(err)}`);
      break;
    }
  }

  if (!complete && !scanFailed && now() < deadline) {
    try {
      rows = await listProcesses();
      const targets = resolveVerifiedProcesses(rows, input.pid, rootIdentity, owned, burned);
      survivors = targets.length;
      complete = targets.length === 0 && !ownershipDegraded;
    } catch (err) {
      errors.push(`process table lookup failed during final verification: ${errorMessage(err)}`);
    }
  }

  return outcome(errors, terminatedPids, elapsed(), hardBoundMs, complete, survivors);
}
