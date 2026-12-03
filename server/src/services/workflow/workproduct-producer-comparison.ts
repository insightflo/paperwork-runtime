import type { z } from "zod";
import type { workProductProducerSchema } from "@paperclipai/shared/validators/workflow-artifact";
import type { workflowRuns, workflowStepRuns, issueWorkProducts } from "@paperclipai/db";
import { stepCheckpointMismatches } from "./step-checkpoint-identity.js";

type Producer = z.infer<typeof workProductProducerSchema>;

function checkpoint(producer: Producer) {
  return { companyId: producer.companyId, missionId: producer.missionId, workflowRunId: producer.workflowRunId,
    stepRunId: producer.stepRunId, executionGeneration: producer.executionGeneration,
    retryCount: producer.retryCount, iterationIndex: producer.iterationIndex };
}

/** Exact original selector comparisons, reusable for diagnostics. Does not validate heartbeat/bytes. */
export function workProductProducerMismatches(p: Producer, input: {
  companyId: string; workflowRunId: string;
  run: Pick<typeof workflowRuns.$inferSelect, "missionId">;
  step: Pick<typeof workflowStepRuns.$inferSelect, "id" | "stepId" | "executionGeneration" | "retryCount" | "iterationIndex">;
  product: Pick<typeof issueWorkProducts.$inferSelect, "sourceExecutionGeneration" | "createdByRunId">;
}): string[] {
  const s = input.step;
  const canonical = new Set(stepCheckpointMismatches(checkpoint(p), {
    companyId: input.companyId, missionId: input.run.missionId, workflowRunId: input.workflowRunId,
    stepRunId: s.id, executionGeneration: s.executionGeneration, retryCount: s.retryCount, iterationIndex: s.iterationIndex,
  }, "exact_attempt"));
  const extra = new Set<string>();
  if (p.stepId !== s.stepId) extra.add("stepId");
  if (input.product.sourceExecutionGeneration !== s.executionGeneration) extra.add("sourceExecutionGeneration");
  if (input.product.createdByRunId !== p.heartbeatRunId) extra.add("createdByRunId");
  return ["companyId", "missionId", "workflowRunId", "stepRunId", "stepId", "executionGeneration", "retryCount",
    "iterationIndex", "sourceExecutionGeneration", "createdByRunId"].filter(field => canonical.has(field) || extra.has(field));
}
