import { logger } from "../../middleware/logger.js";

type CompletionFinalizationSyncInput = {
  readonly issueId: string;
  readonly finalizeLinkedRuns: () => Promise<unknown>;
  readonly syncWorkflowRun: () => Promise<unknown>;
};

/**
 * Runs the authoritative completion sync even when linked-run finalization fails.
 * The finalization failure remains the response error; a sync failure in that
 * recovery path is logged so it cannot mask the original finalization failure.
 */
export async function syncWorkflowCompletionAfterFinalization({
  issueId,
  finalizeLinkedRuns,
  syncWorkflowRun,
}: CompletionFinalizationSyncInput): Promise<void> {
  let finalizationFailed = false;
  let finalizationError: unknown;
  try {
    await finalizeLinkedRuns();
  } catch (err) {
    finalizationFailed = true;
    finalizationError = err;
  }

  try {
    await syncWorkflowRun();
  } catch (err) {
    if (!finalizationFailed) throw err;
    logger.warn(
      { err, issueId },
      "failed to sync workflow state after completion finalization failure",
    );
  }

  if (finalizationFailed) throw finalizationError;
}
