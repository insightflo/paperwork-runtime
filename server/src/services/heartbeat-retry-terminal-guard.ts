import { and, eq } from "drizzle-orm";
import { issues, type Db } from "@paperwork/db";
import { lockExecutableWakeMission } from "./missions/wake-mission-scope.js";

export type RetryEnqueueKind =
  | "process_lost"
  | "adapter_failed_transient"
  | "turn_budget_continuation";

const TERMINAL_RETRY_SKIP_ISSUE_STATUSES = new Set(["done", "cancelled"]);

export function shouldSkipTerminalIssueRetryKind(kind: RetryEnqueueKind): boolean {
  return kind === "adapter_failed_transient" || kind === "turn_budget_continuation";
}

/**
 * Lock and inspect the linked issue inside the retry transaction (zero TOCTOU).
 * Preserves global wake-admission lock order: mission fence first, issue row FOR UPDATE second.
 */
export async function shouldSkipRetryForTerminalIssueInTx(
  tx: Db,
  input: {
    kind: RetryEnqueueKind;
    companyId: string;
    issueId: string | null;
    missionId: string | null;
    workflowRunId: string | null;
    workflowStepRunId?: string | null;
    retryOfRunId: string;
    missionAlreadyFenced?: boolean;
  },
): Promise<boolean> {
  if (!input.issueId || !shouldSkipTerminalIssueRetryKind(input.kind)) return false;
  if (!input.missionAlreadyFenced) {
    await lockExecutableWakeMission(tx, {
      companyId: input.companyId,
      missionId: input.missionId,
      issueId: input.issueId,
      workflowRunId: input.workflowRunId,
      workflowStepRunId: input.workflowStepRunId ?? null,
      payload: { issueId: input.issueId, retryOfRunId: input.retryOfRunId },
    });
  }
  const [lockedIssue] = await tx
    .select({ status: issues.status })
    .from(issues)
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
    .for("update");
  return Boolean(lockedIssue && TERMINAL_RETRY_SKIP_ISSUE_STATUSES.has(lockedIssue.status));
}
