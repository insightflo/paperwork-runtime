import type { PreparedAdapterPerCallTimeFusePolicy } from "@paperwork/adapter-utils";
import type { ProcessTreeShutdownResult } from "@paperwork/adapter-utils/process-tree-shutdown";
import { parseObject } from "@paperwork/adapter-utils/server-utils";

export const PI_PER_CALL_TIME_FUSE_ERROR_CODE = "per_call_time_fuse_exceeded" as const;
export const DEFAULT_PI_PER_CALL_TIME_FUSE_BUDGET_MS = 300_000;
export const DEFAULT_PI_HARNESS_FANOUT_PER_CALL_TIME_FUSE_BUDGET_MS = 540_000;
export const DEFAULT_PI_PROCESS_TREE_SHUTDOWN_HARD_BOUND_MS = 5_000;

export interface PiPerCallClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type PiPerCallTimeFuseConfig = PreparedAdapterPerCallTimeFusePolicy;
export type PiPerCallTimeFuseOptions = PiPerCallTimeFuseConfig & { clock?: PiPerCallClock };
export interface PiPerCallTimeFuseAbort { errorCode: typeof PI_PER_CALL_TIME_FUSE_ERROR_CODE; message: string; toolName: string }

function positiveMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(2_147_483_647, Math.max(1, Math.floor(value)))
    : null;
}

/** Consume runtime-resolved fuse policy or fall back to `config.perCallTimeFuse` in standalone tests. */
export function resolvePiPerCallTimeFuseConfig(
  config: Record<string, unknown>,
  prepared?: PreparedAdapterPerCallTimeFusePolicy | null,
): PiPerCallTimeFuseConfig {
  if (prepared) return { ...prepared, toolBudgetsMs: { ...prepared.toolBudgetsMs } };
  const fuse = parseObject(config.perCallTimeFuse);
  const profiles: Record<string, number> = {};
  for (const [rawName, rawBudget] of Object.entries(parseObject(fuse.profiles))) {
    const budgetMs = positiveMs(rawBudget);
    if (rawName.trim() && budgetMs !== null) profiles[rawName.trim()] = budgetMs;
  }
  const profileName = typeof fuse.profile === "string" ? fuse.profile.trim() : "";
  const toolBudgetsMs: Record<string, number> = {
    harness_fanout: DEFAULT_PI_HARNESS_FANOUT_PER_CALL_TIME_FUSE_BUDGET_MS,
  };
  for (const [rawTool, rawProfile] of Object.entries(parseObject(fuse.toolProfiles))) {
    const budgetMs = profiles[typeof rawProfile === "string" ? rawProfile.trim() : ""];
    if (rawTool.trim() && budgetMs !== undefined) toolBudgetsMs[rawTool.trim().toLowerCase()] = budgetMs;
  }
  return {
    defaultBudgetMs: positiveMs(fuse.defaultBudgetMs) ?? DEFAULT_PI_PER_CALL_TIME_FUSE_BUDGET_MS,
    profileBudgetMs: profileName ? profiles[profileName] ?? null : null,
    toolBudgetsMs,
    shutdownHardBoundMs: positiveMs(fuse.shutdownHardBoundMs) ?? DEFAULT_PI_PROCESS_TREE_SHUTDOWN_HARD_BOUND_MS,
    ownershipPollMs: positiveMs(fuse.ownershipPollMs) ?? 1_000,
  };
}

export function buildPiPerCallTimeFuseMessage(toolName: string, budgetMs: number): string {
  return `Pi aborted because tool "${toolName}" exceeded the per-call time fuse of ${budgetMs}ms`;
}

/** Effective per-call budget for a tool: tool budget, then profile budget, then default. */
export function resolvePiPerCallTimeFuseBudgetMs(config: PiPerCallTimeFuseConfig, toolName: string): number {
  return config.toolBudgetsMs[toolName.trim().toLowerCase()] ?? config.profileBudgetMs ?? config.defaultBudgetMs;
}

export function buildPiPerCallTimeFuseErrorMeta(result: ProcessTreeShutdownResult): Record<string, unknown> {
  return { shutdown: { complete: result.complete, bounded: result.bounded, survivors: result.survivors } };
}

const systemClock: PiPerCallClock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => { const t = setTimeout(callback, ms); t.unref?.(); return t; },
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

export class PiPerCallTimeFuse {
  private readonly config: PiPerCallTimeFuseConfig;
  private readonly clock: PiPerCallClock;
  private attemptId = "attempt-0";
  private onAbort: ((abort: PiPerCallTimeFuseAbort) => void) | null = null;
  private readonly timers = new Map<string, { toolName: string; budgetMs: number; expiresAt: number; timer: unknown }>();
  private aborted = false;

  constructor(options: PiPerCallTimeFuseOptions) {
    const { clock, ...config } = options;
    this.config = config;
    this.clock = clock ?? systemClock;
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
    const budgetMs = resolvePiPerCallTimeFuseBudgetMs(this.config, toolName);
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return;
    const scopedKey = `${this.attemptId}\n${callKey}`;
    if (this.timers.has(scopedKey)) return;
    this.timers.set(scopedKey, {
      toolName,
      budgetMs,
      expiresAt: this.clock.now() + budgetMs,
      timer: this.clock.setTimeout(() => this.expire(scopedKey), budgetMs),
    });
  }

  end(callKey: string): void {
    const scopedKey = `${this.attemptId}\n${callKey}`;
    const pending = this.timers.get(scopedKey);
    if (!pending) return;
    this.clock.clearTimeout(pending.timer);
    this.timers.delete(scopedKey);
  }

  cancelAll(): void {
    for (const pending of this.timers.values()) this.clock.clearTimeout(pending.timer);
    this.timers.clear();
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
