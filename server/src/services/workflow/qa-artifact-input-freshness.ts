import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  issueWorkProducts, missions, workflowRuns, workflowStepRuns, workflowStepOutputBindings,
  workflowTransitionEvents, type Db,
} from "@paperclipai/db";
import {
  toolArtifactContractSchema, workProductProducerSchema, workProductSelectorsSchema,
} from "@paperclipai/shared/validators/workflow-artifact";
import { lockMissionTerminalFence } from "../missions/terminal-cleanup-fence.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { parseQaCorrectionEventPayload } from "./control-flow/qa-correction-contract.js";
import { stepCheckpointMismatches } from "./step-checkpoint-identity.js";

type ProductRow = typeof issueWorkProducts.$inferSelect;
type StepRow = typeof workflowStepRuns.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const CLEAR_KEYS = [
  "toolInvocation", "toolResult", "toolQueue", "cacheHit", "concurrencyBlocked",
  "controlFlowSkipped", "artifactExecution", "toolArtifactRequest", "toolArtifactReceipt",
] as const;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readProducer(value: unknown) {
  const parsed = workProductProducerSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
type Producer = NonNullable<ReturnType<typeof readProducer>>;

function producerCheckpoint(producer: Producer) {
  return { companyId: producer.companyId, missionId: producer.missionId, workflowRunId: producer.workflowRunId,
    stepRunId: producer.stepRunId, executionGeneration: producer.executionGeneration };
}
function producerAttemptCheckpoint(producer: Producer) {
  return { ...producerCheckpoint(producer), retryCount: producer.retryCount, iterationIndex: producer.iterationIndex };
}

/** Narrow display/selection fact reader; malformed or absent input never confers authority. */
export function readQaArtifactInputFreshness(metadata: unknown) {
  const input = record(record(record(metadata)?.toolArtifactRequest)?.input);
  const producer = readProducer(input?.producer);
  if (!input || !producer || typeof input.workProductId !== "string" || !UUID_PATTERN.test(input.workProductId)
    || typeof input.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.sha256)
    || typeof input.byteSize !== "number" || !Number.isInteger(input.byteSize) || input.byteSize < 0) return null;
  const mode = input.mode;
  return {
    workProductId: input.workProductId,
    producer,
    sha256: input.sha256,
    byteSize: input.byteSize,
    ...(mode === "content" || mode === "html" ? { mode } : {}),
  };
}

function sealedProducer(product: ProductRow | undefined) {
  const producer = readProducer(product?.metadata?.workflowProducer);
  if (!producer?.sha256 || producer.byteSize === undefined) return null;
  return { ...producer, sha256: producer.sha256, byteSize: producer.byteSize };
}

function digestDiffers(value: { sha256: string; byteSize: number }, producer: { sha256: string; byteSize: number }) {
  return value.sha256 !== producer.sha256 || value.byteSize !== producer.byteSize;
}

function sameProducer(left: Producer, right: Producer) {
  return stepCheckpointMismatches(producerCheckpoint(left), producerCheckpoint(right), "step_owned").length === 0
    && left.stepId === right.stepId;
}

function correctionPointer(product: ProductRow | undefined) {
  const pointer = record(product?.metadata?.qaCorrection);
  return typeof pointer?.appliedEventId === "string" && UUID_PATTERN.test(pointer.appliedEventId)
    && typeof pointer.revisionId === "string" && UUID_PATTERN.test(pointer.revisionId)
    ? { appliedEventId: pointer.appliedEventId, revisionId: pointer.revisionId } : null;
}

function eventMentionsRequest(payload: unknown, requestId: string, depth = 0): boolean {
  if (depth > 8 || payload === null || payload === undefined) return false;
  if (payload === requestId) return true;
  if (Array.isArray(payload)) return payload.some(value => eventMentionsRequest(value, requestId, depth + 1));
  const object = record(payload);
  return !!object && Object.values(object).some(value => eventMentionsRequest(value, requestId, depth + 1));
}

async function readCorrectionLineage(tx: Tx, products: Map<string, ProductRow>) {
  const correctionIds = [...new Set([...products.values()].map(correctionPointer).filter(p => p !== null).map(p => p.appliedEventId))];
  if (!correctionIds.length) return new Map<string, string>();
  const events = await tx.select().from(workflowTransitionEvents)
    .where(inArray(workflowTransitionEvents.id, correctionIds));
  const sourceByCorrectionProduct = new Map<string, string>();
  for (const event of events) {
    if (event.eventType !== "qa_remediation_applied") continue;
    try {
      const applied = parseQaCorrectionEventPayload("qa_remediation_applied", event.payload);
      for (const product of products.values()) {
        const pointer = correctionPointer(product);
        if (pointer?.appliedEventId !== event.id) continue;
        const revision = applied.revisions.find(value => value.workProductId === product.id
          && value.revisionId === pointer.revisionId);
        if (revision) sourceByCorrectionProduct.set(product.id, revision.sourceProductId);
      }
    } catch {
      // Malformed correction history is not lineage authority for supersession.
    }
  }
  const lineage = (productId: string, seen = new Set<string>()): string | null => {
    if (seen.has(productId)) return null;
    seen.add(productId);
    const sourceId = sourceByCorrectionProduct.get(productId);
    if (!sourceId) return null;
    return correctionPointer(products.get(sourceId)) ? lineage(sourceId, seen) ?? sourceId : sourceId;
  };
  return new Map([...sourceByCorrectionProduct.keys()].map(id => [id, lineage(id) ?? ""]));
}

/** Post-commit producer registration hook. Only proven-unstarted/unconsumed QA preparation state is reset. */
export async function supersedeStaleQaArtifactInputsAfterRegistration(db: Db, product: ProductRow) {
  const producer = readProducer(product.metadata?.workflowProducer);
  if (!producer?.sha256 || producer.byteSize === undefined) return { supersededCount: 0 };
  const revisionDigest = { sha256: producer.sha256, byteSize: producer.byteSize };
  const [observedRun] = await db.select().from(workflowRuns).where(and(
    eq(workflowRuns.id, producer.workflowRunId), eq(workflowRuns.companyId, product.companyId)));
  if (!observedRun) return { supersededCount: 0 };
  let execution: Awaited<ReturnType<typeof loadExecutionDefinition>>;
  try { execution = await loadExecutionDefinition(db, producer.workflowRunId, { requireHistorical: false }); }
  catch { return { supersededCount: 0 }; }
  const fallback: Record<string, string> = { document: "artifact", artifact: "document" };
  const qaDefinitions = execution.steps.filter(step => {
    const persisted = step as unknown as Record<string, unknown>;
    const contract = toolArtifactContractSchema.safeParse(persisted.toolArtifactContract);
    const selectors = workProductSelectorsSchema.safeParse(persisted.workProductSelectors ?? {});
    const selector = contract.success && selectors.success ? selectors.data[contract.data.inputStepId] : undefined;
    return contract.success && contract.data.role === "qa" && contract.data.inputStepId === producer.stepId
      && selector?.title === product.title
      && (selector.type === product.type || fallback[selector.type] === product.type);
  });
  if (!qaDefinitions.length) return { supersededCount: 0 };

  return db.transaction(async tx => {
    if (observedRun.missionId) await lockMissionTerminalFence(tx, product.companyId, observedRun.missionId);
    const [mission] = observedRun.missionId ? await tx.select().from(missions).where(and(
      eq(missions.id, observedRun.missionId), eq(missions.companyId, product.companyId))).for("update") : [];
    const [run] = await tx.select().from(workflowRuns).where(and(
      eq(workflowRuns.id, producer.workflowRunId), eq(workflowRuns.companyId, product.companyId))).for("update");
    const steps = await tx.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, producer.workflowRunId))
      .orderBy(asc(workflowStepRuns.id)).for("update");
    if (!run || run.id !== producer.workflowRunId || run.companyId !== product.companyId || run.status !== "running"
      || (observedRun.missionId && (!mission || !["planning", "active"].includes(mission.status)))) return { supersededCount: 0 };
    const producerStep = steps.find(step => step.id === producer.stepRunId && step.stepId === producer.stepId);
    if (!producerStep || producerStep.issueId !== product.issueId) return { supersededCount: 0 };

    const qaStepIds = new Set(qaDefinitions.map(step => step.id));
    const candidates = steps.filter(step => qaStepIds.has(step.stepId));
    const unlockedBindings = candidates.length ? await tx.select().from(workflowStepOutputBindings).where(and(
      eq(workflowStepOutputBindings.companyId, product.companyId),
      eq(workflowStepOutputBindings.workflowRunId, run.id),
      inArray(workflowStepOutputBindings.consumerStepRunId, candidates.map(step => step.id)),
      eq(workflowStepOutputBindings.referencedStepId, producer.stepId),
    )) : [];
    const inputs = new Map(candidates.map(step => [step.id, readQaArtifactInputFreshness(step.metadata)]));
    const initialIds = new Set<string>([product.id, ...unlockedBindings.map(binding => binding.workProductId)]);
    for (const input of inputs.values()) if (input) initialIds.add(input.workProductId);
    const preliminary = initialIds.size ? await tx.select().from(issueWorkProducts).where(and(
      eq(issueWorkProducts.companyId, product.companyId), inArray(issueWorkProducts.id, [...initialIds]))) : [];
    const selectorTypes = [...new Set([product.type, fallback[product.type]].filter((type): type is string => !!type))];
    const relatedProducts = await tx.select({ id: issueWorkProducts.id }).from(issueWorkProducts).where(and(
      eq(issueWorkProducts.companyId, product.companyId), eq(issueWorkProducts.issueId, product.issueId),
      eq(issueWorkProducts.title, product.title), inArray(issueWorkProducts.type, selectorTypes)));
    for (const related of relatedProducts) initialIds.add(related.id);
    const productFacts = new Map(preliminary.map(row => [row.id, row]));
    let correctionEvents = await readCorrectionLineage(tx, productFacts);
    for (let depth = 0; depth < 4; depth += 1) {
      const missing = [...correctionEvents.values()].filter(id => id && !initialIds.has(id));
      if (!missing.length) break;
      for (const id of missing) initialIds.add(id);
      const rows = await tx.select().from(issueWorkProducts).where(and(
        eq(issueWorkProducts.companyId, product.companyId), inArray(issueWorkProducts.id, missing)));
      for (const row of rows) productFacts.set(row.id, row);
      correctionEvents = await readCorrectionLineage(tx, productFacts);
    }
    const sourceIds = [...correctionEvents.values()].filter(Boolean);
    const ids = new Set([...initialIds, ...sourceIds]);
    let productRows: ProductRow[] = [];
    if (ids.size) productRows = await tx.select().from(issueWorkProducts).where(and(
      eq(issueWorkProducts.companyId, product.companyId), inArray(issueWorkProducts.id, [...ids])))
      .orderBy(asc(issueWorkProducts.id)).for("update");
    const products = new Map(productRows.map(row => [row.id, row]));
    let bindings: typeof unlockedBindings = [];
    if (unlockedBindings.length) bindings = await tx.select().from(workflowStepOutputBindings).where(and(
      eq(workflowStepOutputBindings.companyId, product.companyId),
      inArray(workflowStepOutputBindings.id, unlockedBindings.map(binding => binding.id))))
      .orderBy(asc(workflowStepOutputBindings.id)).for("update");
    const sealedNew = products.get(product.id);
    const newProducer = readProducer(sealedNew?.metadata?.workflowProducer);
    const exactNewAttempt = !!newProducer
      && stepCheckpointMismatches(producerAttemptCheckpoint(newProducer), producerAttemptCheckpoint(producer), "exact_attempt").length === 0;
    if (!sealedNew || sealedNew.issueId !== product.issueId || !newProducer?.sha256 || newProducer.byteSize === undefined
      || !exactNewAttempt || newProducer.stepId !== producer.stepId || newProducer.sha256 !== producer.sha256
      || newProducer.byteSize !== producer.byteSize) return { supersededCount: 0 };

    let supersededCount = 0;
    for (const step of candidates) {
      const metadata = record(step.metadata) ?? {};
      const request = record(metadata.toolArtifactRequest);
      const input = inputs.get(step.id);
      const isQueuedRunning = step.status === "running" && step.lastDispatchAcceptedAt === null
        && step.lastDispatchErrorAt === null && !!step.lastDispatchRequestId
        && record(metadata.toolQueue)?.status === "queued";
      if ((step.status !== "pending" && !isQueuedRunning) || metadata.toolResult !== undefined
        || metadata.toolArtifactReceipt !== undefined || !input) continue;
      const correctionRef = request?.qaCorrectionFollowup ?? metadata.qaCorrectionToolFollowup;
      const requestId = typeof request?.requestId === "string" ? request.requestId : step.lastDispatchRequestId;
      if (correctionRef !== undefined && requestId) {
        const proofRows = await tx.select({ payload: workflowTransitionEvents.payload }).from(workflowTransitionEvents)
          .where(and(eq(workflowTransitionEvents.companyId, product.companyId), eq(workflowTransitionEvents.workflowRunId, run.id),
            eq(workflowTransitionEvents.workflowStepRunId, step.id),
            inArray(workflowTransitionEvents.eventType, ["qa_correction_tool_consumption_proof", "qa_correction_followup_consumed"])));
        if (proofRows.some(row => eventMentionsRequest(row.payload, requestId))) continue;
      }

      const pin = bindings.find(binding => binding.consumerStepRunId === step.id && binding.referencedStepId === producer.stepId);
      const pinProduct = pin ? products.get(pin.workProductId) : undefined;
      const pinSeal = sealedProducer(pinProduct);
      const sourceId = pinProduct ? correctionEvents.get(pinProduct.id) : undefined;
      const sourceProducer = sourceId ? readProducer(products.get(sourceId)?.metadata?.workflowProducer) : null;
      const correctionLineageMatches = !!sourceId && (sourceId === product.id
        || (!!sourceProducer && sameProducer(sourceProducer, producer)));
      const staleCorrectionPin = !!(pinProduct && correctionPointer(pinProduct) && correctionLineageMatches
        && digestDiffers(input, revisionDigest));
      const staleOriginalPin = !!(pinProduct && !correctionPointer(pinProduct) && pinProduct.id !== product.id
        && pinSeal && digestDiffers(pinSeal, revisionDigest));
      const stale = (sameProducer(input.producer, producer) && digestDiffers(input, revisionDigest))
        || !!(pinSeal && digestDiffers(pinSeal, revisionDigest)) || staleCorrectionPin;
      if (!stale) continue;

      const priorSha256 = input.sha256, priorByteSize = input.byteSize;
      const priorWorkProductId = pin?.workProductId ?? input.workProductId;
      const nextMetadata = { ...metadata };
      for (const key of CLEAR_KEYS) delete nextMetadata[key];
      nextMetadata.qaArtifactInputSuperseded = {
        schemaVersion: 1, supersededAt: new Date().toISOString(), producerStepId: producer.stepId,
        newWorkProductId: product.id, newSha256: producer.sha256, priorWorkProductId, priorSha256,
        priorRequestId: requestId ?? null,
      };
      const updated = await tx.update(workflowStepRuns).set({
        status: "pending", startedAt: null, completedAt: null, lastDispatchAttemptAt: null,
        lastDispatchAcceptedAt: null, lastDispatchErrorAt: null, lastDispatchErrorSummary: null,
        lastDispatchRequestId: null, metadata: nextMetadata,
      }).where(and(
        eq(workflowStepRuns.id, step.id), eq(workflowStepRuns.status, step.status),
        eq(workflowStepRuns.executionGeneration, step.executionGeneration), eq(workflowStepRuns.retryCount, step.retryCount),
        eq(workflowStepRuns.iterationIndex, step.iterationIndex),
        step.lastDispatchRequestId ? eq(workflowStepRuns.lastDispatchRequestId, step.lastDispatchRequestId)
          : isNull(workflowStepRuns.lastDispatchRequestId),
        sql`${workflowStepRuns.metadata} IS NOT DISTINCT FROM ${JSON.stringify(metadata)}::jsonb`,
      )).returning({ id: workflowStepRuns.id });
      if (updated.length !== 1) throw new Error("qa_artifact_input_supersession_stale");

      let deletedBindingId: string | null = null;
      if (pin && pin.workProductId !== product.id && (staleOriginalPin || staleCorrectionPin)) {
        await tx.delete(workflowStepOutputBindings).where(eq(workflowStepOutputBindings.id, pin.id));
        deletedBindingId = pin.id;
      }
      let archivedCorrectionProductId: string | null = null;
      if (pinProduct && pinProduct.id !== product.id && correctionPointer(pinProduct) && correctionLineageMatches) {
        await tx.update(issueWorkProducts).set({ status: "archived", updatedAt: new Date() })
          .where(eq(issueWorkProducts.id, pinProduct.id));
        archivedCorrectionProductId = pinProduct.id;
      }
      const payload = {
        schemaVersion: 1, producerStepId: producer.stepId, producerStepRunId: producer.stepRunId,
        priorWorkProductId, priorSha256, priorByteSize, priorRequestId: requestId ?? null,
        newWorkProductId: product.id, newSha256: producer.sha256, newByteSize: producer.byteSize,
        priorBindingId: deletedBindingId, archivedCorrectionProductId,
      };
      const key = `qa-artifact-input-superseded:${step.id}:${requestId ?? "none"}:${product.id}:${producer.sha256}`;
      const inserted = await tx.insert(workflowTransitionEvents).values({
        companyId: product.companyId, missionId: run.missionId, workflowRunId: run.id, workflowStepRunId: step.id,
        issueId: step.issueId, eventType: "qa_artifact_input_superseded", layer: "workflow_validation",
        idempotencyKey: key, payload,
      }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });
      if (!inserted.length) {
        const [winner] = await tx.select({ payload: workflowTransitionEvents.payload }).from(workflowTransitionEvents)
          .where(and(eq(workflowTransitionEvents.companyId, product.companyId), eq(workflowTransitionEvents.idempotencyKey, key)));
        if (!winner || !isDeepStrictEqual(winner.payload, payload)) throw new Error("qa_artifact_input_supersession_conflict");
      }
      supersededCount += 1;
    }
    return { supersededCount };
  });
}
