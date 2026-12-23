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

/** Whole seconds rounded down so the notice never promises more time than the fuse allows. */
function wholeSeconds(budgetMs: number): number {
  return Math.floor(budgetMs / 1000);
}

/**
 * Short English notice about the per-call time fuse, appended once to the prompt
 * actually sent to Pi. Effective limits follow the precedence
 * `resolvePiPerCallTimeFuseBudgetMs` enforces (tool budget, profile budget, default).
 */
export function buildPiPerCallTimeFuseNotice(config: PiPerCallTimeFuseConfig): string {
  const ordinarySec = wholeSeconds(config.profileBudgetMs ?? config.defaultBudgetMs);
  const overrides: string[] = [];
  for (const toolName of Object.keys(config.toolBudgetsMs)) {
    const toolSec = wholeSeconds(resolvePiPerCallTimeFuseBudgetMs(config, toolName));
    if (toolSec !== ordinarySec) overrides.push(`${toolName}: ${toolSec} s`);
  }
  const scoped = overrides.length > 0 ? ` (${overrides.join(", ")})` : "";
  return [`Tool time limit: an ordinary tool call may run at most ${ordinarySec} s${scoped}.`, ...NOTICE_TAIL].join("\n");
}
