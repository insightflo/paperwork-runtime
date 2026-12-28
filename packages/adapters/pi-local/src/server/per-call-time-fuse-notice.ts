import { resolvePiPerCallTimeFuseBudgetMs, type PiPerCallTimeFuseConfig } from "./per-call-time-fuse.js";

/**
 * Fixed tail of the notice. It must never recommend background processes, sleeping,
 * or polling: a finished run does not stop leftover background children, and repeated
 * identical reads trip the no-progress guard.
 */
const NOTICE_TAIL = [
  "A tool call that exceeds its limit aborts the whole run, not just that call.",
  "Split longer work into smaller calls that each finish within the limit.",
  "For a command that may hang, set the bash tool's timeout parameter (seconds) below this limit, so the call fails instead of the run.",
] as const;

/**
 * Budget label rounded down so the notice never promises more time than the fuse allows.
 * Sub-1s budgets render in ms (`500 ms`) instead of a misleading `0 s`. Non-finite or
 * non-positive budgets return null: `PiPerCallTimeFuse.start()` refuses to arm them,
 * so the notice must not state a number for them either.
 */
function formatBudgetForNotice(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1000) return `${Math.max(1, Math.floor(ms))} ms`;
  return `${Math.floor(ms / 1000)} s`;
}

/**
 * Short English notice about the per-call time fuse, appended once to the prompt
 * actually sent to Pi. Effective limits follow the precedence
 * `resolvePiPerCallTimeFuseBudgetMs` enforces (tool budget, profile budget, default).
 */
export function buildPiPerCallTimeFuseNotice(config: PiPerCallTimeFuseConfig): string {
  const ordinaryLabel = formatBudgetForNotice(config.profileBudgetMs ?? config.defaultBudgetMs);
  if (ordinaryLabel === null) {
    // Mirror PiPerCallTimeFuse.start(): an unarmable ordinary budget states no number
    // (never `NaN s` / `0 s`) and only the tail advice remains.
    return NOTICE_TAIL.join("\n");
  }
  const overrides: string[] = [];
  for (const toolName of Object.keys(config.toolBudgetsMs)) {
    const toolLabel = formatBudgetForNotice(resolvePiPerCallTimeFuseBudgetMs(config, toolName));
    // Compare formatted labels, not floored seconds: a sub-1s override (`500 ms`)
    // must never collapse into the default label and disappear.
    if (toolLabel === null || toolLabel === ordinaryLabel) continue;
    overrides.push(`${toolName}: ${toolLabel}`);
  }
  const scoped = overrides.length > 0 ? ` (${overrides.join(", ")})` : "";
  return [`Tool time limit: an ordinary tool call may run at most ${ordinaryLabel}${scoped}.`, ...NOTICE_TAIL].join("\n");
}
