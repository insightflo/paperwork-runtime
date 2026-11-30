import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface ProcessTableEntry {
  pid: number;
  ppid: number;
  pgid: number | null;
  startTimeMs: number | null;
}

export interface ProcessTreeShutdownInput {
  pid: number;
  graceMs: number;
  hardBoundMs?: number;
  rootStartedAtMs?: number | null;
  rootPgid?: number | null;
}

export interface ProcessTreeShutdownResult {
  errors: string[];
  terminatedPids: number[];
  elapsedMs: number;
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
const START_TIME_TOLERANCE_MS = 2_000;

type ProcessIdentity = { startTimeMs: number | null; pgid: number | null };

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sameStart(observed: number | null, expected: number | null): boolean {
  if (expected === null) return false;
  return observed !== null && Math.abs(observed - expected) <= START_TIME_TOLERANCE_MS;
}

function sameIdentity(entry: ProcessTableEntry, identity: ProcessIdentity): boolean {
  let hasProof = false;
  if (identity.startTimeMs !== null) {
    if (!sameStart(entry.startTimeMs, identity.startTimeMs)) return false;
    hasProof = true;
  }
  if (identity.pgid !== null) {
    if (entry.pgid !== identity.pgid) return false;
    hasProof = true;
  }
  return hasProof;
}

async function listUnixProcesses(timeoutMs: number): Promise<ProcessTableEntry[]> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,pgid=,lstart="], {
    encoding: "utf8",
    timeout: Math.max(1, Math.min(250, timeoutMs)),
    env: { ...process.env, LC_ALL: "C" },
  });
  const entries: ProcessTableEntry[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const startTimeMs = Date.parse(match[4]);
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      startTimeMs: Number.isFinite(startTimeMs) ? startTimeMs : null,
    });
  }
  return entries;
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

function resolveVerifiedProcesses(
  rows: ProcessTableEntry[],
  rootPid: number,
  rootIdentity: ProcessIdentity,
  verified: Map<number, ProcessIdentity>,
): ProcessTableEntry[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));

  for (const [pid, identity] of [...verified.entries()]) {
    const row = byPid.get(pid);
    if (row && !sameIdentity(row, identity)) verified.delete(pid);
  }

  const root = byPid.get(rootPid);
  if (root && sameIdentity(root, rootIdentity)) {
    verified.set(rootPid, { startTimeMs: root.startTimeMs, pgid: root.pgid });
  }

  const rootRow = byPid.get(rootPid);
  const ownedPgid = rootIdentity.pgid ?? (rootRow && sameIdentity(rootRow, rootIdentity) ? rootRow.pgid : null);
  if (ownedPgid !== null) {
    for (const row of rows) {
      if (!verified.has(row.pid) && row.pgid === ownedPgid) {
        verified.set(row.pid, { startTimeMs: row.startTimeMs, pgid: row.pgid });
      }
    }
  }

  for (let pass = 0; pass < rows.length; pass += 1) {
    let changed = false;
    for (const row of rows) {
      if (verified.has(row.pid) || !verified.has(row.ppid)) continue;
      verified.set(row.pid, { startTimeMs: row.startTimeMs, pgid: row.pgid });
      changed = true;
    }
    if (!changed) break;
  }

  const selected = new Map<number, ProcessTableEntry>();
  for (const [pid, identity] of verified.entries()) {
    const row = byPid.get(pid);
    if (row && sameIdentity(row, identity)) selected.set(pid, row);
  }

  return [...selected.values()].sort((left, right) => {
    const depth = depthOf(right, byPid) - depthOf(left, byPid);
    return depth !== 0 ? depth : right.pid - left.pid;
  });
}

export async function shutdownProcessTree(
  input: ProcessTreeShutdownInput,
  deps: ProcessTreeShutdownDeps = {},
): Promise<ProcessTreeShutdownResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? wait;
  const signal = deps.signal ?? ((pid: number, sig: "SIGTERM" | "SIGKILL") => process.kill(pid, sig));
  const startedAt = now();
  const hardBoundMs = Math.max(1, input.hardBoundMs ?? Math.max(750, input.graceMs + 750));
  const deadline = startedAt + hardBoundMs;
  const errors: string[] = [];
  const terminatedPids: number[] = [];

  if (!Number.isInteger(input.pid) || input.pid <= 0) return { errors, terminatedPids, elapsedMs: 0 };

  if ((deps.platform ?? process.platform) === "win32") {
    const err = await (deps.taskkill ?? defaultTaskkill)(input.pid);
    if (err) errors.push(`taskkill pid ${input.pid} failed: ${errorMessage(err)}`);
    return { errors, terminatedPids, elapsedMs: Math.max(0, now() - startedAt) };
  }

  const rawListProcesses = deps.listProcesses ?? (() => listUnixProcesses(deadline - now()));
  const listProcesses = async () => {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) throw new Error("process table lookup exceeded the hard bound");
    return Promise.race([rawListProcesses(), hardBoundTimeout(remainingMs)]);
  };
  const rootIdentity: ProcessIdentity = {
    startTimeMs: input.rootStartedAtMs ?? null,
    pgid: input.rootPgid ?? null,
  };
  if (rootIdentity.startTimeMs === null && rootIdentity.pgid === null) {
    errors.push(`ownership metadata unavailable for pid ${input.pid}; refusing process-tree signals`);
    return { errors, terminatedPids, elapsedMs: Math.max(0, now() - startedAt) };
  }
  const verified = new Map<number, ProcessIdentity>();
  let rows: ProcessTableEntry[];
  try {
    rows = await listProcesses();
  } catch (err) {
    errors.push(`process table lookup failed: ${errorMessage(err)}`);
    return { errors, terminatedPids, elapsedMs: Math.max(0, now() - startedAt) };
  }

  const initialTargets = resolveVerifiedProcesses(rows, input.pid, rootIdentity, verified);
  for (const target of initialTargets) {
    if (now() >= deadline) {
      errors.push("hard bound exhausted before SIGTERM; refusing further process-tree signals");
      break;
    }
    try {
      signal(target.pid, "SIGTERM");
      terminatedPids.push(target.pid);
    } catch (err) {
      errors.push(`SIGTERM pid ${target.pid} failed: ${errorMessage(err)}`);
    }
  }

  const waitMs = Math.min(Math.max(0, input.graceMs), Math.max(0, deadline - now()));
  if (waitMs > 0) await sleep(waitMs);

  if (now() < deadline) {
    try {
      rows = await listProcesses();
      if (now() >= deadline) {
        errors.push("hard bound exhausted before SIGKILL; refusing further process-tree signals");
      } else {
        const killTargets = resolveVerifiedProcesses(rows, input.pid, rootIdentity, verified);
        for (const target of killTargets) {
          if (now() >= deadline) {
            errors.push("hard bound exhausted during SIGKILL; refusing further process-tree signals");
            break;
          }
          try {
            signal(target.pid, "SIGKILL");
          } catch (err) {
            errors.push(`SIGKILL pid ${target.pid} failed: ${errorMessage(err)}`);
          }
        }
      }
    } catch (err) {
      errors.push(`process table lookup failed before SIGKILL: ${errorMessage(err)}`);
    }
  }

  return { errors, terminatedPids, elapsedMs: Math.max(0, now() - startedAt) };
}
