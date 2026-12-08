import type {
  PreparedAdapterGuardPolicy,
  PreparedAdapterPerCallTimeFusePolicy,
} from "@paperwork/adapter-utils";
import { asNumber, parseObject } from "@paperwork/adapter-utils/server-utils";

export const DEFAULT_ADAPTER_MAX_TURNS = 60;
export const DEFAULT_ADAPTER_NO_PROGRESS_REPEAT_LIMIT = 4;
export const ADAPTER_TURN_BUDGET_WRAP_UP_FRACTION = 0.8;
export const DEFAULT_PER_CALL_TIME_FUSE_BUDGET_MS = 300_000;
export const DEFAULT_HARNESS_FANOUT_PER_CALL_TIME_FUSE_BUDGET_MS = 540_000;
export const DEFAULT_PROCESS_TREE_SHUTDOWN_HARD_BOUND_MS = 5_000;
export const DEFAULT_OWNERSHIP_POLL_MS = 1_000;

function positiveMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(2_147_483_647, Math.max(1, Math.floor(value)));
}

function readString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * Resolve the per-run turn budget from adapter config.
 * `pi_local` defaults to 60 turns; other adapters default to 0 (CLI default)
 * unless `maxTurns` / `maxTurnsPerRun` is explicitly configured.
 */
export function resolveAdapterMaxTurns(
  config: Record<string, unknown>,
  defaultMaxTurns = DEFAULT_ADAPTER_MAX_TURNS,
): number {
  const raw = config.maxTurns ?? config.maxTurnsPerRun;
  if (raw === undefined || raw === null) return defaultMaxTurns;
  const parsed = asNumber(raw, Number.NaN);
  if (!Number.isFinite(parsed)) return defaultMaxTurns;
  return Math.max(0, Math.floor(parsed));
}

/** Compute the turn number at which a non-fatal wrap-up steer should be sent. */
export function resolveAdapterWrapUpTurn(
  maxTurns: number,
  fraction = ADAPTER_TURN_BUDGET_WRAP_UP_FRACTION,
): number {
  if (!Number.isFinite(maxTurns) || maxTurns <= 0) return 0;
  return Math.ceil(maxTurns * fraction);
}

/** Resolve the consecutive identical failure/observation repeat limit before loop abort. */
export function resolveAdapterRepeatLimit(
  config: Record<string, unknown>,
  defaultLimit = DEFAULT_ADAPTER_NO_PROGRESS_REPEAT_LIMIT,
): number {
  const raw = config.repeatLimit ?? config.noProgressRepeatLimit;
  if (raw === undefined || raw === null) return defaultLimit;
  const parsed = asNumber(raw, Number.NaN);
  if (!Number.isFinite(parsed) || parsed < 1) return defaultLimit;
  return Math.floor(parsed);
}

/**
 * Resolve per-call tool timeout fuse budgets and process-tree shutdown bounds
 * from `config.perCallTimeFuse`.
 */
export function resolveAdapterPerCallTimeFusePolicy(
  config: Record<string, unknown>,
): PreparedAdapterPerCallTimeFusePolicy {
  const fuse = parseObject(config.perCallTimeFuse);
  const defaultBudgetMs = positiveMs(fuse.defaultBudgetMs) ?? DEFAULT_PER_CALL_TIME_FUSE_BUDGET_MS;

  const profiles: Record<string, number> = {};
  for (const [rawName, rawBudget] of Object.entries(parseObject(fuse.profiles))) {
    const name = rawName.trim();
    const budgetMs = positiveMs(rawBudget);
    if (name && budgetMs !== null) profiles[name] = budgetMs;
  }

  const profileName = readString(fuse.profile).trim();
  const profileBudgetMs = profileName ? profiles[profileName] ?? null : null;

  const toolBudgetsMs: Record<string, number> = {
    harness_fanout: DEFAULT_HARNESS_FANOUT_PER_CALL_TIME_FUSE_BUDGET_MS,
  };
  for (const [rawToolName, rawProfile] of Object.entries(parseObject(fuse.toolProfiles))) {
    const toolName = rawToolName.trim().toLowerCase();
    const budgetMs = profiles[readString(rawProfile).trim()];
    if (toolName && budgetMs !== undefined) toolBudgetsMs[toolName] = budgetMs;
  }

  const shutdownHardBoundMs =
    positiveMs(fuse.shutdownHardBoundMs) ?? DEFAULT_PROCESS_TREE_SHUTDOWN_HARD_BOUND_MS;
  const ownershipPollMs = positiveMs(fuse.ownershipPollMs) ?? DEFAULT_OWNERSHIP_POLL_MS;

  return {
    defaultBudgetMs,
    profileBudgetMs,
    toolBudgetsMs,
    shutdownHardBoundMs,
    ownershipPollMs,
  };
}

/**
 * Resolve the full guard policy passed into `PreparedAdapterExecution.guardPolicy`
 * so thin adapters consume pre-resolved numeric limits rather than owning policy rules.
 */
export function resolvePreparedAdapterGuardPolicy(input: {
  adapterType: string;
  config: Record<string, unknown>;
}): PreparedAdapterGuardPolicy {
  const defaultMaxTurns = input.adapterType === "pi_local" ? DEFAULT_ADAPTER_MAX_TURNS : 0;
  const maxTurns = resolveAdapterMaxTurns(input.config, defaultMaxTurns);
  const wrapUpTurn = resolveAdapterWrapUpTurn(maxTurns);
  const repeatLimit = resolveAdapterRepeatLimit(input.config);
  const perCallTimeFuse = resolveAdapterPerCallTimeFusePolicy(input.config);

  return {
    maxTurns,
    wrapUpTurn,
    repeatLimit,
    perCallTimeFuse,
  };
}
