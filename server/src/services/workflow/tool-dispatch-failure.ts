import type { Db } from "@paperwork/db";
import { workflowRuns, workflowStepRuns } from "@paperwork/db";
import type { WorkflowStep } from "./dag-engine.js";
import { setWorkflowStepRunStatus } from "./step-status-fencing.js";
import { recordWorkflowStepStatusTransition, type WorkflowSyncSource } from "./workflow-sync-source.js";
import { settleToolQueueMetadata } from "./tool-queue-settle.js";
import { readToolStepProducerFailureFromError } from "../missions/tool-step-producer-failure.js";
import { readWorkProductSelectorDiagnostic } from "./workproduct-same-run.js";

type FailedToolDispatch = {
  db: Db; step: WorkflowStep; stepRun: typeof workflowStepRuns.$inferSelect; now: Date;
  requestId: string; toolName: string; args: unknown; error: unknown;
  provenance?: { run: Pick<typeof workflowRuns.$inferSelect, "id" | "companyId" | "missionId">; source: WorkflowSyncSource };
};

/** Preserve the existing failure CAS and provenance transition semantics. */
export async function persistFailedToolDispatch(input: FailedToolDispatch, baseMetadata: Record<string, unknown>): Promise<void> {
  const errorSummary = input.error instanceof Error ? input.error.message : String(input.error);
  const dispatchFailure = readToolStepProducerFailureFromError(input.error);
  const selectorDiagnostic = readWorkProductSelectorDiagnostic(input.error);
  const metadata: Record<string, unknown> = { ...baseMetadata, toolInvocation: {
    requestId: input.requestId, toolName: input.toolName, args: input.args,
    dispatchedAt: input.now.toISOString(), dispatchError: errorSummary,
    ...(dispatchFailure ? { dispatchFailure } : {}),
    ...(selectorDiagnostic ? { workProductSelectorDiagnostic: selectorDiagnostic } : {}),
  } };
  delete metadata.concurrencyBlocked;
  // [종료 시 toolQueue 정리 — 2026-10-22] 실패로 종료할 때도 큐 기록을 settled 로 남긴다.
  //   종료 행에 claimed 가 남으면 복구 뷰·resume 검사기가 잔여를 계속 읽는다.
  const settledMetadata = settleToolQueueMetadata(metadata, input.now.toISOString());
  if (input.stepRun.lastDispatchRequestId !== input.requestId) delete settledMetadata.artifactExecution;
  const updated = await setWorkflowStepRunStatus(input.db, {
    stepRunId: input.stepRun.id, status: "failed", patch: {
      startedAt: input.stepRun.startedAt ?? input.now, completedAt: input.now,
      lastDispatchAttemptAt: input.now, lastDispatchErrorAt: input.now,
      lastDispatchErrorSummary: errorSummary, lastDispatchRequestId: input.requestId, metadata: settledMetadata,
    }, expectedStatuses: [input.stepRun.status],
  });
  if (!updated || !input.provenance) return;
  await recordWorkflowStepStatusTransition(input.db, {
    companyId: input.provenance.run.companyId, missionId: input.provenance.run.missionId,
    workflowRunId: input.provenance.run.id, workflowStepRunId: input.stepRun.id, issueId: input.stepRun.issueId,
    fromStatus: input.stepRun.status, toStatus: "failed", source: input.provenance.source,
    transitionVersion: updated.statusTransitionVersion > input.stepRun.statusTransitionVersion ? updated.statusTransitionVersion : null,
  });
}
