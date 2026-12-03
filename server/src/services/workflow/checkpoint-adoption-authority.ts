import { eq } from "drizzle-orm";
import type { z } from "zod";
import { heartbeatRuns, issues, issueWorkProducts, workflowStepRuns, type Db } from "@paperclipai/db";
import {
  workProductProducerPromotionMarkerSchema,
  workProductProducerRebindMarkerSchema,
  workProductProducerSchema,
} from "@paperclipai/shared/validators/workflow-artifact";
import { producerAttempt } from "../work-products/producer-attempt.js";

type Product = typeof issueWorkProducts.$inferSelect;
type Step = typeof workflowStepRuns.$inferSelect;
type Heartbeat = typeof heartbeatRuns.$inferSelect;
type Producer = z.infer<typeof workProductProducerSchema>;
type AuthorityInput = { product: Product; producer: Producer; heartbeat: Heartbeat; step: Step; sha256: string; byteSize: number };

const SELECTOR_DIAGNOSTIC_SCHEMA_VERSION = "workflow.workproduct-selector-diagnostic.v1" as const;
const SELECTOR_DIAGNOSTIC_KEY = "workProductSelectorDiagnostic";

function bytesMismatchError(message: string, observedSha256: string, observedByteSize: number, sealedSha256: string, sealedByteSize: number): Error {
  return Object.assign(new Error(message), {
    [SELECTOR_DIAGNOSTIC_KEY]: {
      schemaVersion: SELECTOR_DIAGNOSTIC_SCHEMA_VERSION,
      kind: "bytes_mismatch" as const,
      sha256Mismatch: observedSha256 !== sealedSha256,
      byteSizeMismatch: observedByteSize !== sealedByteSize,
      observedSha256,
      sealedSha256,
      observedByteSize,
      sealedByteSize,
    },
  });
}

export function validCheckpointRebindMarker(
  product: Product,
  producer: Pick<Producer, "executionGeneration" | "heartbeatRunId">,
  step: Pick<Step, "executionGeneration">,
) {
  const parsed = workProductProducerRebindMarkerSchema.safeParse(product.metadata?.workflowProducerRebind);
  if (!parsed.success) return null;
  const marker = parsed.data;
  if (marker.fromGeneration !== producer.executionGeneration
    || marker.fromHeartbeatRunId !== producer.heartbeatRunId
    || step.executionGeneration < marker.fromGeneration) return null;
  return marker;
}

export function validCheckpointPromotionMarker(
  product: Product,
  producer: Pick<Producer, "executionGeneration" | "heartbeatRunId">,
  step: Pick<Step, "executionGeneration">,
) {
  const parsed = workProductProducerPromotionMarkerSchema.safeParse(product.metadata?.workflowProducerPromotion);
  if (!parsed.success) return null;
  const marker = parsed.data;
  if (marker.fromGeneration !== producer.executionGeneration
    || marker.delegatedHeartbeatRunId !== producer.heartbeatRunId
    || step.executionGeneration < marker.fromGeneration) return null;
  return marker;
}

async function assertProducerAttempt(
  db: Db,
  heartbeat: Heartbeat,
  producer: Producer,
  step: Step,
  executionGeneration: number,
): Promise<void> {
  try {
    const attempt = await producerAttempt(db, heartbeat, {
      ...step,
      id: producer.stepRunId, workflowRunId: producer.workflowRunId, stepId: producer.stepId,
      issueId: heartbeat.issueId, executionGeneration,
      retryCount: producer.retryCount, iterationIndex: producer.iterationIndex,
    });
    if (attempt.retryCount !== producer.retryCount || attempt.iterationIndex !== producer.iterationIndex) throw new Error("attempt mismatch");
  } catch {
    throw new Error("workproduct_selector_stale_producer");
  }
}

async function assertOrdinaryStepAuthority(db: Db, { product, producer, heartbeat, step, sha256, byteSize }: AuthorityInput): Promise<void> {
  if (product.createdByRunId !== producer.heartbeatRunId || heartbeat.workflowStepRunId !== producer.stepRunId
    || heartbeat.workflowExecutionGeneration !== producer.executionGeneration) {
    throw new Error("workproduct_selector_heartbeat_mismatch");
  }
  if (product.status === "archived" && producer.executionGeneration < step.executionGeneration) {
    throw new Error("workproduct_selector_stale_producer");
  }
  if (product.sourceExecutionGeneration !== producer.executionGeneration || producer.executionGeneration > step.executionGeneration) {
    throw new Error("workproduct_selector_stale_producer");
  }
  if (producer.retryCount !== step.retryCount
    || (producer.executionGeneration === step.executionGeneration && producer.iterationIndex !== step.iterationIndex)) {
    throw new Error("workproduct_selector_stale_producer");
  }
  if (producer.sha256 !== undefined && (producer.sha256 !== sha256 || producer.byteSize !== byteSize)) {
    throw bytesMismatchError(
      "workproduct_selector_checkpoint_adoption_bytes_mismatch",
      sha256,
      byteSize,
      producer.sha256,
      producer.byteSize ?? -1,
    );
  }
  await assertProducerAttempt(db, heartbeat, producer, step, producer.executionGeneration);
}

export async function validateCheckpointProducerAuthority(db: Db, input: AuthorityInput): Promise<void> {
  const { product, producer, heartbeat, step, sha256, byteSize } = input;
  const promotion = validCheckpointPromotionMarker(product, producer, step);
  const rebind = promotion ? null : validCheckpointRebindMarker(product, producer, step);

  if (!promotion && !rebind && heartbeat.issueId && heartbeat.issueId !== step.issueId) {
    const [ownerIssue] = await db.select().from(issues).where(eq(issues.id, heartbeat.issueId)).limit(1);
    if (ownerIssue?.originKind === "mission_main_executor_unblock" && ownerIssue.originId === product.issueId) {
      if (product.createdByRunId !== producer.heartbeatRunId || heartbeat.companyId !== producer.companyId) {
        throw new Error("workproduct_selector_heartbeat_mismatch");
      }
      if (ownerIssue.companyId !== producer.companyId || ownerIssue.missionId !== producer.missionId
        || ownerIssue.assigneeAgentId !== heartbeat.agentId) {
        throw new Error("workproduct_selector_provenance_missing");
      }
      if (product.sourceExecutionGeneration !== producer.executionGeneration || producer.executionGeneration > step.executionGeneration
        || producer.retryCount !== step.retryCount
        || (producer.executionGeneration === step.executionGeneration && producer.iterationIndex !== step.iterationIndex)) {
        throw new Error("workproduct_selector_stale_producer");
      }
      if (producer.sha256 === undefined || producer.byteSize === undefined) throw new Error("workproduct_selector_provenance_missing");
      if (producer.sha256 !== sha256 || producer.byteSize !== byteSize) throw new Error("workproduct_selector_delegated_bytes_mismatch");
      return;
    }
  }

  if (promotion) {
    if (heartbeat.companyId !== producer.companyId || heartbeat.issueId !== promotion.delegatedFromIssueId) {
      throw new Error("workproduct_selector_heartbeat_mismatch");
    }
    if (sha256 !== promotion.sha256 || byteSize !== promotion.byteSize) {
      throw bytesMismatchError("workproduct_selector_promotion_bytes_mismatch", sha256, byteSize, promotion.sha256, promotion.byteSize);
    }
    return;
  }

  if (rebind) {
    if (heartbeat.companyId !== producer.companyId || heartbeat.issueId !== step.issueId
      || heartbeat.workflowStepRunId !== producer.stepRunId || heartbeat.workflowExecutionGeneration !== rebind.fromGeneration) {
      throw new Error("workproduct_selector_heartbeat_mismatch");
    }
    await assertProducerAttempt(db, heartbeat, producer, step, rebind.fromGeneration);
    if (sha256 !== rebind.sha256 || byteSize !== rebind.byteSize) {
      throw bytesMismatchError("workproduct_selector_rebind_bytes_mismatch", sha256, byteSize, rebind.sha256, rebind.byteSize);
    }
    return;
  }

  await assertOrdinaryStepAuthority(db, input);
}
