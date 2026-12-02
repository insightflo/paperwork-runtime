import { isDeepStrictEqual } from "node:util";
import { and, desc, eq } from "drizzle-orm";
import { activityLog, heartbeatRuns, issueWorkProducts, workflowStepRuns, type Db } from "@paperclipai/db";
import { workProductProducerSchema } from "@paperclipai/shared/validators/workflow-artifact";
import { conflict, HttpError } from "../../errors.js";
import { registeredProducer } from "./producer-provenance.js";
import { sealProducerWrite } from "./producer-seal.js";

type ProducerIdentity = Extract<
  NonNullable<Awaited<ReturnType<typeof registeredProducer>>>,
  { schemaVersion: "workflow.work-product-producer.v1" }
>;

export type VerifiedWorkProductProducerResealResult =
  | { status: "resealed" | "already_current"; productId: string; producerStepRunId: string; heartbeatRunId: string }
  | { status: "not_applicable" | "out_of_scope"; productId: string };

const CURRENT_ATTEMPT_CANDIDATE_LIMIT = 8;
const PRODUCER_AUTHORITY_KEYS = ["workflowProducerRebind", "workflowProducerPromotion", "workflowProducerDelegatedOrigin"] as const;

function producerAuditKeyList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Owner-verified single-product reseal. Scope fences are rechecked under the product row lock;
 * the actual producer identity and byte seal are never copied by hand — registeredProducer and
 * sealProducerWrite remain the only authority. Audit metadata is display/lineage only.
 */
export async function resealVerifiedWorkProductProducerAttempt(
  db: Db,
  input: {
    companyId: string;
    missionId: string;
    workflowRunId: string;
    issueId: string;
    productId: string;
    actor: { actorType: string; actorId: string };
    reason: string;
    decisionEventId: string;
  },
): Promise<VerifiedWorkProductProducerResealResult> {
  return db.transaction(async (tx) => {
    const tdb = tx as unknown as Db;
    const [product] = await tx.select().from(issueWorkProducts).where(and(
      eq(issueWorkProducts.id, input.productId), eq(issueWorkProducts.companyId, input.companyId),
    )).limit(1);
    if (!product || product.issueId !== input.issueId || product.status !== "active") {
      throw conflict("workproduct_recovery_reseal_scope_mismatch");
    }
    const productMetadata = product.metadata ?? {};
    const parsed = workProductProducerSchema.safeParse(productMetadata.workflowProducer);
    if (!parsed.success) {
      if (Object.hasOwn(productMetadata, "workflowProducer")) {
        throw conflict("workproduct_recovery_producer_provenance_invalid");
      }
      return { status: "not_applicable", productId: product.id };
    }
    if (PRODUCER_AUTHORITY_KEYS.some((key) => Object.hasOwn(productMetadata, key))
      || Object.hasOwn(productMetadata, "delegatedWorkflowApi") || Object.hasOwn(productMetadata, "delegatedFromIssueId")) {
      throw conflict("workproduct_recovery_producer_authority_conflict");
    }
    const previous = parsed.data;
    if (previous.companyId !== input.companyId || previous.missionId !== input.missionId
      || previous.workflowRunId !== input.workflowRunId) {
      return { status: "out_of_scope", productId: product.id };
    }

    const [step] = await tx.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, previous.stepRunId)).limit(1);
    if (!step || step.workflowRunId !== input.workflowRunId || step.issueId !== input.issueId
      || step.stepId !== previous.stepId || step.status !== "completed") {
      throw conflict("workproduct_recovery_producer_step_mismatch");
    }

    const candidates = await tx.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.issueId, input.issueId),
      eq(heartbeatRuns.workflowStepRunId, step.id), eq(heartbeatRuns.workflowExecutionGeneration, step.executionGeneration),
    )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(CURRENT_ATTEMPT_CANDIDATE_LIMIT);
    let producer: ProducerIdentity | null = null;
    for (const candidate of candidates) {
      try {
        const resolved = await registeredProducer(tdb, input.companyId, input.issueId, candidate.id);
        if (resolved?.schemaVersion === "workflow.work-product-producer.v1"
          && resolved.stepRunId === step.id && resolved.executionGeneration === step.executionGeneration
          && resolved.retryCount === step.retryCount && resolved.iterationIndex === step.iterationIndex) {
          producer = resolved;
          break;
        }
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
      }
    }
    if (!producer) throw conflict("workproduct_recovery_producer_attempt_unproven");

    const [locked] = await tx.select().from(issueWorkProducts).where(and(
      eq(issueWorkProducts.id, input.productId), eq(issueWorkProducts.companyId, input.companyId),
    )).for("update").limit(1);
    if (!locked || locked.issueId !== input.issueId || locked.status !== "active"
      || locked.provider !== product.provider || locked.type !== product.type
      || locked.externalId !== product.externalId || locked.url !== product.url
      || locked.createdByRunId !== product.createdByRunId
      || locked.sourceExecutionGeneration !== product.sourceExecutionGeneration
      || !isDeepStrictEqual(locked.metadata ?? null, product.metadata ?? null)) {
      throw conflict("workproduct_recovery_reseal_product_changed");
    }
    if (previous.executionGeneration === producer.executionGeneration && previous.retryCount === producer.retryCount
      && previous.iterationIndex === producer.iterationIndex && previous.heartbeatRunId === producer.heartbeatRunId
      && locked.createdByRunId === producer.heartbeatRunId && locked.sourceExecutionGeneration === producer.executionGeneration) {
      return { status: "already_current", productId: locked.id, producerStepRunId: producer.stepRunId, heartbeatRunId: producer.heartbeatRunId };
    }

    const now = new Date();
    const metadata = { ...(locked.metadata ?? {}) };
    const audit = {
      schemaVersion: "workflow.work-product-producer-reseal-audit.v1",
      resealedAt: now.toISOString(), resealedBy: input.actor, reason: input.reason,
      decisionEventId: input.decisionEventId,
      previousProducer: previous,
      previousCreatedByRunId: locked.createdByRunId,
      previousSourceExecutionGeneration: locked.sourceExecutionGeneration,
    };
    const withAudit = {
      ...metadata,
      workflowProducerResealAudit: [...producerAuditKeyList(metadata.workflowProducerResealAudit), audit],
    };
    const sealed = await sealProducerWrite({ ...locked, metadata: withAudit }, producer);
    const nextParsed = workProductProducerSchema.safeParse(sealed.metadata.workflowProducer);
    const next = nextParsed.success ? nextParsed.data : null;
    if (!previous.sha256 || typeof previous.byteSize !== "number" || !next?.sha256 || typeof next.byteSize !== "number") {
      throw conflict("workproduct_recovery_producer_bytes_unproven");
    }
    if (next.sha256 !== previous.sha256 || next.byteSize !== previous.byteSize) {
      throw conflict("workproduct_recovery_producer_bytes_changed");
    }
    await tx.update(issueWorkProducts).set({
      metadata: sealed.metadata,
      createdByRunId: producer.heartbeatRunId,
      sourceExecutionGeneration: producer.executionGeneration,
      updatedAt: now,
    }).where(and(eq(issueWorkProducts.id, locked.id), eq(issueWorkProducts.companyId, input.companyId)));
    await tx.insert(activityLog).values({
      companyId: input.companyId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      action: "work_product.producer_resealed",
      entityType: "issue_work_product",
      entityId: locked.id,
      runId: producer.heartbeatRunId,
      details: {
        reason: input.reason,
        decisionEventId: input.decisionEventId,
        workflowRunId: producer.workflowRunId,
        producerStepRunId: producer.stepRunId,
        stepId: producer.stepId,
        executionGeneration: producer.executionGeneration,
        retryCount: producer.retryCount,
        iterationIndex: producer.iterationIndex,
        previousProducer: previous,
      },
    });
    return { status: "resealed", productId: locked.id, producerStepRunId: producer.stepRunId, heartbeatRunId: producer.heartbeatRunId };
  });
}
