import { workflowStepRuns } from "@paperwork/db";
import { hasMalformedWorkflowRetry, readWorkflowRetryMetadata } from "./retry-metadata.js";

type StepRun = typeof workflowStepRuns.$inferSelect;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A scheduled retry remains live recovery authority until its pending/running step
 * reaches a terminal state. Treat malformed retry metadata as live here too: admission
 * must fail closed rather than decide that an unreadable retry is absent.
 */
export function hasPendingWorkflowRetryAuthority(stepRun: StepRun): boolean {
  if (!["pending", "running"].includes(stepRun.status)) return false;
  const metadata = isRecord(stepRun.metadata) ? stepRun.metadata : null;
  if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, "workflowRetry")) return false;
  const retry = metadata.workflowRetry;
  if (retry === null || retry === undefined) return false;
  if (readWorkflowRetryMetadata(retry) !== null) return true;
  return hasMalformedWorkflowRetry(metadata);
}
