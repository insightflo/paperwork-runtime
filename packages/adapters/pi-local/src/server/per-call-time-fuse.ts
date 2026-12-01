import { shutdownProcessTree, type ProcessTreeShutdownInput, type ProcessTreeShutdownResult } from "./process-tree-shutdown.js";

export const PI_PER_CALL_TIME_FUSE_ERROR_CODE = "per_call_time_fuse_exceeded" as const;
export const DEFAULT_PI_PER_CALL_TIME_FUSE_BUDGET_MS = 300_000;
export const DEFAULT_PI_PROCESS_TREE_SHUTDOWN_HARD_BOUND_MS = 5_000;

export interface PiPerCallClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PiPerCallTimeFuseConfig {
  defaultBudgetMs: number;
  profileBudgetMs: number | null;
  toolBudgetsMs: Record<string, number>;
  shutdownHardBoundMs: number;
  ownershipPollMs: number;
}

export type PiPerCallTimeFuseOptions = PiPerCallTimeFuseConfig & {
  clock?: PiPerCallClock;
};

export interface PiPerCallTimeFuseAbort {
  errorCode: typeof PI_PER_CALL_TIME_FUSE_ERROR_CODE;
  message: string;
  toolName: string;
}

type JsonObject = Record<string, unknown>;

function asRecord(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function readString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function positiveMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(2_147_483_647, Math.max(1, Math.floor(value)));
}

export function resolvePiPerCallTimeFuseConfig(config: Record<string, unknown>): PiPerCallTimeFuseConfig {
  const fuse = asRecord(config.perCallTimeFuse) ?? {};
  const defaultBudgetMs = positiveMs(fuse.defaultBudgetMs) ?? DEFAULT_PI_PER_CALL_TIME_FUSE_BUDGET_MS;
  const profiles: Record<string, number> = {};
  for (const [rawName, rawBudget] of Object.entries(asRecord(fuse.profiles) ?? {})) {
    const name = rawName.trim();
    const budgetMs = positiveMs(rawBudget);
    if (name && budgetMs !== null) profiles[name] = budgetMs;
  }
  const profileName = readString(fuse.profile).trim();
  const profileBudgetMs = profileName ? profiles[profileName] ?? null : null;
  const toolBudgetsMs: Record<string, number> = {};
  for (const [rawToolName, rawProfile] of Object.entries(asRecord(fuse.toolProfiles) ?? {})) {
    const toolName = rawToolName.trim().toLowerCase();
    const budgetMs = profiles[readString(rawProfile).trim()];
    if (toolName && budgetMs !== undefined) toolBudgetsMs[toolName] = budgetMs;
  }
  const shutdownHardBoundMs = positiveMs(fuse.shutdownHardBoundMs) ?? DEFAULT_PI_PROCESS_TREE_SHUTDOWN_HARD_BOUND_MS;
  const ownershipPollMs = positiveMs(fuse.ownershipPollMs) ?? 1_000;
  return { defaultBudgetMs, profileBudgetMs, toolBudgetsMs, shutdownHardBoundMs, ownershipPollMs };
}

export function buildPiPerCallTimeFuseMessage(toolName: string, budgetMs: number): string {
  return `Pi aborted because tool "${toolName}" exceeded the per-call time fuse of ${budgetMs}ms`;
}

export function terminatePiProcessTree(input: {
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
    hardBoundMs: input.hardBoundMs ?? DEFAULT_PI_PROCESS_TREE_SHUTDOWN_HARD_BOUND_MS,
    rootStartedAtMs: input.rootStartedAtMs ?? null,
    rootPgid: input.rootPgid ?? null,
    ownedProcesses: input.ownedProcesses,
    ownershipErrors: input.ownershipErrors,
  });
}

export function buildPiPerCallTimeFuseErrorMeta(result: ProcessTreeShutdownResult): Record<string, unknown> {
  return {
    shutdown: {
      complete: result.complete,
      bounded: result.bounded,
      survivors: result.survivors,
    },
  };
}

const systemPiPerCallClock: PiPerCallClock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

type CallTimer = { toolName: string; budgetMs: number; expiresAt: number; timer: unknown };

export class PiPerCallTimeFuse {
  private readonly config: PiPerCallTimeFuseConfig;
  private readonly clock: PiPerCallClock;
  private attemptId = "attempt-0";
  private onAbort: ((abort: PiPerCallTimeFuseAbort) => void) | null = null;
  private readonly timers = new Map<string, CallTimer>();
  private aborted = false;

  constructor(options: PiPerCallTimeFuseOptions) {
    const { clock, ...config } = options;
    this.config = config;
    this.clock = clock ?? systemPiPerCallClock;
  }

  beginAttempt(attemptId: string, onAbort: ((abort: PiPerCallTimeFuseAbort) => void) | null = null): void {
    this.endAttempt();
    this.attemptId = attemptId.trim() || "attempt-unknown";
    this.onAbort = onAbort;
    this.aborted = false;
  }

  endAttempt(): void {
    this.cancelAll();
    this.onAbort = null;
  }

  start(callKey: string, toolName: string): void {
    if (this.aborted) return;
    const normalizedTool = toolName.trim().toLowerCase();
    const budgetMs = this.config.toolBudgetsMs[normalizedTool]
      ?? this.config.profileBudgetMs
      ?? this.config.defaultBudgetMs;
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return;
    const scopedKey = this.scopedKey(callKey);
    if (this.timers.has(scopedKey)) return;
    const expiresAt = this.clock.now() + budgetMs;
    const timer = this.clock.setTimeout(() => this.expire(scopedKey), budgetMs);
    this.timers.set(scopedKey, { toolName, budgetMs, expiresAt, timer });
  }

  end(callKey: string): void {
    this.clear(this.scopedKey(callKey));
  }

  cancelAll(): void {
    for (const pending of this.timers.values()) this.clock.clearTimeout(pending.timer);
    this.timers.clear();
  }

  private scopedKey(callKey: string): string {
    return `${this.attemptId}\n${callKey}`;
  }

  private clear(scopedKey: string): void {
    const pending = this.timers.get(scopedKey);
    if (!pending) return;
    this.clock.clearTimeout(pending.timer);
    this.timers.delete(scopedKey);
  }

  private expire(scopedKey: string): void {
    const pending = this.timers.get(scopedKey);
    if (!pending || this.aborted) return;
    const remainingMs = pending.expiresAt - this.clock.now();
    if (remainingMs > 0) {
      pending.timer = this.clock.setTimeout(() => this.expire(scopedKey), remainingMs);
      return;
    }
    this.timers.delete(scopedKey);
    this.aborted = true;
    this.cancelAll();
    this.onAbort?.({
      errorCode: PI_PER_CALL_TIME_FUSE_ERROR_CODE,
      message: buildPiPerCallTimeFuseMessage(pending.toolName, pending.budgetMs),
      toolName: pending.toolName,
    });
  }
}
