import type { AdapterExecutionContext } from "./types.js";

/**
 * Resolved per-call time fuse budgets computed by the runtime control plane
 * and consumed as pure numbers by thin adapters (e.g. `pi_local` RPC observer).
 */
export interface PreparedAdapterPerCallTimeFusePolicy {
  defaultBudgetMs: number;
  profileBudgetMs: number | null;
  toolBudgetsMs: Record<string, number>;
  shutdownHardBoundMs: number;
  ownershipPollMs: number;
}

/**
 * Runtime-resolved turn, loop, and fuse guard policy passed into thin adapters.
 */
export interface PreparedAdapterGuardPolicy {
  maxTurns?: number;
  wrapUpTurn?: number;
  repeatLimit?: number;
  perCallTimeFuse?: PreparedAdapterPerCallTimeFusePolicy;
}

/**
 * Runtime-prepared execution payload passed via `AdapterExecutionContext`.
 * All policy, prompt assembly, cwd/env sanitization, and session validation
 * happen in the runtime control plane before invoking `adapter.execute()`.
 */
export interface PreparedAdapterExecution {
  cwd: string;
  env: Record<string, string>;
  redactedEnv: Record<string, string>;
  prompt: string;
  systemPrompt?: string;
  instructionsFilePath?: string | null;
  disallowedTools?: string[];
  skillsDir?: string | null;
  desiredSkills?: string[];
  promptMetrics?: Record<string, number>;
  commandNotes?: string[];
  resumeSessionId: string | null;
  guardPolicy?: PreparedAdapterGuardPolicy;
}

/**
 * Additive context fields for thin adapters while keeping `AdapterExecutionContext`
 * backward compatible for legacy/external adapters.
 */
export interface ThinAdapterExecutionContextExtension {
  preparedExecution?: PreparedAdapterExecution;
  signal?: AbortSignal;
  onStdinReady?: (write: (chunk: string) => boolean) => void;
}

export type ThinAdapterExecutionContext = AdapterExecutionContext &
  ThinAdapterExecutionContextExtension;
