import type { Db } from "@paperclipai/db";
import type { CheckpointTx, StepRun } from "./checkpoint-stale-consumer.js";
import type { WorkflowStep } from "./dag-engine.js";
import { resolveEdges } from "./control-flow/edge-condition.js";
import { loadLatestValidationVerdicts, type WorkflowValidationIssueBinding } from "./dag-validation-verdicts.js";

/**
 * Returns stepRunIds for failed issue-backed QA rows targeted by any step's
 * `{ isBackEdge: true, when: "qa_request_changes" }` edge whose latest authoritative
 * verdict is `request_changes`, so coarse `/resume` preserves C5 remediation and rework.
 */
export async function loadBackEdgeRejectedQaStepRunIds(
  tx: CheckpointTx,
  input: { companyId: string; runId: string; steps: WorkflowStep[]; rows: readonly StepRun[] },
): Promise<Set<string>> {
  const stepById = new Map(input.steps.map((step) => [step.id, step]));
  const backEdgeQaStepIds = new Set<string>();
  for (const step of input.steps) {
    for (const edge of resolveEdges(step)) {
      if (edge.isBackEdge === true && edge.when === "qa_request_changes" && stepById.has(edge.stepId)) {
        backEdgeQaStepIds.add(edge.stepId);
      }
    }
  }
  if (backEdgeQaStepIds.size === 0) return new Set();

  const candidates = input.rows.filter(
    (row) => row.status === "failed" && typeof row.issueId === "string" && row.issueId.length > 0 && backEdgeQaStepIds.has(row.stepId),
  );
  if (candidates.length === 0) return new Set();

  const bindings = new Map<string, WorkflowValidationIssueBinding>();
  for (const row of candidates) {
    bindings.set(row.issueId!, {
      companyId: input.companyId,
      workflowRunId: input.runId,
      workflowStepRunId: row.id,
    });
  }
  const verdicts = await loadLatestValidationVerdicts(tx as unknown as Db, bindings);
  const rejectedIds = new Set<string>();
  for (const row of candidates) {
    if (verdicts.get(row.issueId!)?.verdict === "request_changes") {
      rejectedIds.add(row.id);
    }
  }
  return rejectedIds;
}
