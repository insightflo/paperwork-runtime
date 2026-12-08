import { AsyncLocalStorage } from "node:async_hooks";
import { is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "@paperwork/db";
import { logger } from "../../middleware/logger.js";
import type { RecoveryAnalysisTarget } from "./recovery-analyst-collect.js";
import { triggerRecoveryAnalysisLive } from "./recovery-analyst-run.js";

type RecoveryPostCommitStore = {
  targets: Map<string, RecoveryAnalysisTarget>;
};
type RecoveryAnalysisTrigger = (rootDb: Db, target: RecoveryAnalysisTarget) => void;

const recoveryPostCommitStorage = new AsyncLocalStorage<RecoveryPostCommitStore>();

function recoveryTargetKey(target: RecoveryAnalysisTarget): string {
  return `${target.companyId}:${target.missionId}:${target.workflowRunId ?? ""}`;
}

function triggerSafely(db: Db, target: RecoveryAnalysisTarget, onTrigger?: RecoveryAnalysisTrigger): void {
  try {
    (onTrigger ?? triggerRecoveryAnalysisLive)(db, target);
  } catch (error) {
    logger.warn({ err: error, missionId: target.missionId }, "post-commit recovery analysis trigger failed");
  }
}

export async function runWithRecoveryPostCommitScope<T>(
  db: Db,
  fn: () => Promise<T>,
  onTrigger?: RecoveryAnalysisTrigger,
): Promise<T> {
  const outer = recoveryPostCommitStorage.getStore();
  if (outer) return fn();
  const ownsCommit = !is(db, PgTransaction);
  if (!ownsCommit) {
    const localTargets = new Map<string, RecoveryAnalysisTarget>();
    const result = await recoveryPostCommitStorage.run({ targets: localTargets }, fn);
    if (localTargets.size > 0) {
      logger.warn({ droppedCount: localTargets.size }, "recovery post-commit targets dropped in transaction without outer root scope");
    }
    return result;
  }

  const queue = new Map<string, RecoveryAnalysisTarget>();
  const result = await recoveryPostCommitStorage.run({ targets: queue }, fn);
  for (const target of queue.values()) {
    triggerSafely(db, target, onTrigger);
  }
  return result;
}

export function scheduleRecoveryAnalysisPostCommit(
  db: Db,
  target: RecoveryAnalysisTarget,
  onTrigger?: RecoveryAnalysisTrigger,
): void {
  const store = recoveryPostCommitStorage.getStore();
  if (store) {
    store.targets.set(recoveryTargetKey(target), target);
    return;
  }
  if (!is(db, PgTransaction)) {
    triggerSafely(db, target, onTrigger);
    return;
  }
  logger.warn({ missionId: target.missionId, workflowRunId: target.workflowRunId ?? null },
    "recovery analysis skipped inside unwrapped PgTransaction; wrap outer root db in runWithRecoveryPostCommitScope");
}
