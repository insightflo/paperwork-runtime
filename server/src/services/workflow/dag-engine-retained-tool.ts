/**
 * Retained workflow-tool orchestration extracted from dag-engine.ts.
 * Owns retained-tool bind/finalize/release wrappers and issue-less tool retry.
 */

import type { Db } from "@paperclipai/db";
import type { WorkflowExecutionResult } from "./types.js";
import { normalizeRecord, getMetadataRecord, readMetadataString } from "./dag-metadata-helpers.js";
import { isWorkflowChildStep } from "./workflow-child-execution.js";
import { isIssueLessToolStep } from "./issue-less-tool-shape.js";
import {
  bindRetainedWorkflowTool as bindRetainedWorkflowToolPrimitive,
  finalizeRetainedWorkflowTool as finalizeRetainedWorkflowToolPrimitive,
} from "./retained-tool-completion.js";
import { releaseRetainedWorkflowToolUnsent as releaseRetainedWorkflowToolUnsentPrimitive } from "./retained-tool-unsent-release.js";
import { retryIssueLessToolWorkflowStepInternal, type ExpectedToolFailure } from "./retry-issue-less-manual.js";
import type { QaRebindRecoveryIntent } from "./qa-rebind-recovery-intent.js";
import { loadWorkflowExecutionContext } from "./workflow-execution-context.js";
import {
  workflowChildStepIds,
  buildWorkflowStepRunMetadata,
  resetUnlaunchedTerminalStepRuns,
} from "./workflow-step-run-maintenance.js";
import { syncWorkflowRunState, syncWorkflowRunStateWithOutcome } from "./workflow-run-sync-core.js";

export function bindRetainedWorkflowTool(
  db: Db,
  scope: Parameters<typeof bindRetainedWorkflowToolPrimitive>[1],
): ReturnType<typeof bindRetainedWorkflowToolPrimitive> {
  return bindRetainedWorkflowToolPrimitive(db, scope);
}

export function finalizeRetainedWorkflowTool(
  db: Db,
  owner: Parameters<typeof finalizeRetainedWorkflowToolPrimitive>[1],
  actual: Parameters<typeof finalizeRetainedWorkflowToolPrimitive>[2],
): ReturnType<typeof finalizeRetainedWorkflowToolPrimitive> {
  return finalizeRetainedWorkflowToolPrimitive(db, owner, actual, {
    normalizeRecord,
    getMetadataRecord,
    readMetadataString,
    buildWorkflowStepRunMetadata,
    syncWorkflowRunStateWithOutcome,
  });
}

export function releaseRetainedWorkflowToolUnsent(db: Db, owner: Parameters<typeof releaseRetainedWorkflowToolUnsentPrimitive>[1],
  proof: Parameters<typeof releaseRetainedWorkflowToolUnsentPrimitive>[2]): ReturnType<typeof releaseRetainedWorkflowToolUnsentPrimitive> {
  return releaseRetainedWorkflowToolUnsentPrimitive(db, owner, proof);
}

export async function retryIssueLessToolWorkflowStep(
  db: Db,
  input: { companyId: string; runId: string; stepId: string; recoveryRequestReference?: string | null; expectedFailure?: ExpectedToolFailure; validateIntent?: (tx: Db) => Promise<boolean>; qaRebind?: QaRebindRecoveryIntent },
): Promise<{ stepRunId: string; result: WorkflowExecutionResult } | null> {
  // [descope D2] workflow-type S 는 수동 issue-less retry 를 명시적으로 거부한다 — schedule/
  //   reset/retry-count 증가 같은 어떤 변이도 일어나기 "전"이다(스케줄러 리셋 제외 포함).
  const preflight = await loadWorkflowExecutionContext(db, input.runId);
  if (preflight.run.companyId === input.companyId) {
    const targetStep = preflight.steps.find((candidate) => candidate.id === input.stepId);
    if (targetStep && isWorkflowChildStep(targetStep)) return null;
  }
  return retryIssueLessToolWorkflowStepInternal({
    db,
    ...input,
    loadWorkflowExecutionContext,
    isIssueLessToolStep,
    // [descope D2] 리셋 경로에서도 정산된 workflow S 는 재오픈되지 않는다.
    resetUnlaunchedTerminalStepRuns: (resetDb, rows) =>
      resetUnlaunchedTerminalStepRuns(resetDb, rows, workflowChildStepIds(preflight.steps)),
    syncWorkflowRunState: (syncDb, runId) => syncWorkflowRunState(syncDb, runId, "workflow_retry"),
  });
}
