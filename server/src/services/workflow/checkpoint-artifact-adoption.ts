import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { heartbeatRuns, issues, issueWorkProducts, workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { workProductProducerSchema, type WorkProductSelectors } from "@paperclipai/shared/validators/workflow-artifact";
import { resolveWorkProductLocalFilePath } from "../work-products.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { readQaCorrectionSelectedProduct, type CorrectionSelectedProduct } from "./control-flow/qa-correction-selection.js";
import { producerAttempt, producerAttemptDetail } from "../work-products/producer-attempt.js";
import { stepCheckpointAttemptSchema, stepCheckpointIdentityFromRunStep, stepCheckpointMismatches } from "./step-checkpoint-identity.js";

type Product = typeof issueWorkProducts.$inferSelect;
type Run = typeof workflowRuns.$inferSelect;
type Step = typeof workflowStepRuns.$inferSelect;
type Producer = z.infer<typeof workProductProducerSchema>;
type Scope = { companyId: string; workflowRunId: string; stepId: string; selector: WorkProductSelectors[string]; pinnedId?: string };

const LOCAL_FILE_TYPE_FALLBACK: Readonly<Record<string, string>> = { document: "artifact", artifact: "document" };
const ADOPTION_KEY = "checkpointArtifactAdoption";
const ADOPTION_SCHEMA_VERSION_V1 = "workflow.checkpoint-artifact-adoption.v1";
const ADOPTION_SCHEMA_VERSION = "workflow.checkpoint-artifact-adoption.v2";
const SELECTOR_DIAGNOSTIC_SCHEMA_VERSION = "workflow.workproduct-selector-diagnostic.v1";
const SELECTOR_DIAGNOSTIC_KEY = "workProductSelectorDiagnostic";

const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const adoptionV1Schema = z.object({
  schemaVersion: z.literal(ADOPTION_SCHEMA_VERSION_V1),
  adoptedByCheckpointModel: z.literal(true),
  artifactUpdatedAt: z.string().datetime(), producerStepId: z.string().min(1), adoptedAt: z.string().datetime(),
  workflowRunId: z.string().uuid(), stepRunId: z.string().uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), byteSize: z.number().int().nonnegative(),
}).strict();

const adoptionSchema = z.object({
  schemaVersion: z.literal(ADOPTION_SCHEMA_VERSION),
  adoptedByCheckpointModel: z.literal(true),
  artifactUpdatedAt: z.string().datetime(), producerStepId: z.string().min(1), adoptedAt: z.string().datetime(),
  ...stepCheckpointAttemptSchema.shape,
  adoptingExecutionGeneration: counter,
  sha256: z.string().regex(/^[a-f0-9]{64}$/), byteSize: z.number().int().nonnegative(),
}).strict();

type AdoptionInput = { product: Product; scope: Scope; step: Step; producer: Producer; sha256: string; byteSize: number; producerSealed: boolean };
type SelectorInput = { run: Run; scope: Scope; step: Step };

function producerCheckpoint(producer: Producer) {
  return { companyId: producer.companyId, missionId: producer.missionId, workflowRunId: producer.workflowRunId,
    stepRunId: producer.stepRunId, executionGeneration: producer.executionGeneration };
}

function selectorCheckpoint(input: SelectorInput) {
  return stepCheckpointIdentityFromRunStep(input.run, input.step);
}

function sameOwnedStep(producer: Producer, input: SelectorInput): boolean {
  return stepCheckpointMismatches(producerCheckpoint(producer), selectorCheckpoint(input), "step_owned").length === 0
    && producer.stepId === input.scope.stepId;
}

function selectorCardinalityError(products: ReadonlyArray<Pick<Product, "title">>, typesProbed: readonly string[]): Error {
  return Object.assign(new Error("workproduct_selector_not_exactly_one"), {
    [SELECTOR_DIAGNOSTIC_KEY]: {
      schemaVersion: SELECTOR_DIAGNOSTIC_SCHEMA_VERSION, kind: "cardinality",
      reason: products.length === 0 ? "zero_active" : "multiple_active",
      candidateCount: products.length,
      candidateTitles: products.slice(0, 8).map((product) => product.title.slice(0, 160)),
      typesProbed: [...typesProbed],
    },
  });
}

function candidateInStepScope(product: Product, input: SelectorInput): boolean {
  const parsed = workProductProducerSchema.safeParse(product.metadata?.workflowProducer);
  return parsed.success ? sameOwnedStep(parsed.data, input) : product.issueId === input.step.issueId;
}

async function selectTypeCandidates(db: Db, input: { scope: Scope; run: Run; step: Step }, type: string): Promise<Product[]> {
  const conditions = [
    eq(issueWorkProducts.companyId, input.scope.companyId),
    eq(issues.companyId, input.scope.companyId),
    input.run.missionId !== null ? eq(issues.missionId, input.run.missionId) : isNull(issues.missionId),
    input.scope.pinnedId ? eq(issueWorkProducts.id, input.scope.pinnedId) : ne(issueWorkProducts.status, "archived"),
    eq(issueWorkProducts.title, input.scope.selector.title),
    eq(issueWorkProducts.type, type),
  ];
  const rows = await db.select({ product: issueWorkProducts }).from(issueWorkProducts)
    .innerJoin(issues, eq(issues.id, issueWorkProducts.issueId))
    .where(and(...conditions));
  return rows.map((row) => row.product).filter((product) => candidateInStepScope(product, input));
}

async function validateProducerStep(db: Db, producer: Producer, input: SelectorInput) {
  const [row] = await db.select({ step: workflowStepRuns, run: workflowRuns }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
    .where(eq(workflowStepRuns.id, producer.stepRunId))
    .limit(1);
  const rowCheckpoint = row && stepCheckpointIdentityFromRunStep(row.run, row.step);
  if (!row || !rowCheckpoint || row.step.stepId !== producer.stepId
    || stepCheckpointMismatches(producerCheckpoint(producer), rowCheckpoint, "step_owned").length > 0
    || !sameOwnedStep(producer, input)) {
    throw new Error("workproduct_selector_stale_producer");
  }
  const [heartbeat] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, producer.heartbeatRunId)).limit(1);
  if (!heartbeat || heartbeat.companyId !== input.scope.companyId) throw new Error("workproduct_selector_heartbeat_mismatch");
  return { heartbeat, step: row.step };
}

async function heartbeatForAdoption(db: Db, product: Product, step: Step, companyId: string) {
  if (!step.issueId) throw new Error("workproduct_selector_provenance_missing");
  const linked = (heartbeat: typeof heartbeatRuns.$inferSelect | undefined) => heartbeat
    && heartbeat.companyId === companyId && heartbeat.issueId === step.issueId
    && heartbeat.workflowStepRunId === step.id && heartbeat.workflowExecutionGeneration === step.executionGeneration;
  if (product.createdByRunId) {
    const [created] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, product.createdByRunId)).limit(1);
    if (!linked(created)) throw new Error("workproduct_selector_provenance_missing");
    return created;
  }
  if (step.dispatchOwnerHeartbeatRunId) {
    const [owner] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, step.dispatchOwnerHeartbeatRunId)).limit(1);
    if (linked(owner)) return owner;
  }
  const [latest] = await db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, step.issueId),
      eq(heartbeatRuns.workflowStepRunId, step.id), eq(heartbeatRuns.workflowExecutionGeneration, step.executionGeneration)))
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(1);
  if (!latest) throw new Error("workproduct_selector_provenance_missing");
  return latest;
}

async function assertUpstreamFreshness(db: Db, input: { run: Run; step: Step; artifactUpdatedAt: Date }): Promise<void> {
  const definition = await loadExecutionDefinition(db, input.run.id, { requireHistorical: false });
  const producerDefinition = definition.steps.find((step) => step.id === input.step.stepId);
  if (!producerDefinition) throw new Error("workproduct_selector_stale_producer");
  const upstreamIds = [...new Set([
    ...(producerDefinition.dependencies ?? []),
    ...(producerDefinition.dependsOn ?? []),
    ...(producerDefinition.conditionalDependencies ?? [])
      .filter((edge) => edge.isBackEdge !== true)
      .map((edge) => edge.stepId),
  ].filter((id): id is string => typeof id === "string"))];
  if (upstreamIds.length === 0) return;
  const upstreamRows = await db.select().from(workflowStepRuns)
    .where(and(eq(workflowStepRuns.workflowRunId, input.run.id), inArray(workflowStepRuns.stepId, upstreamIds)));
  const stale = upstreamRows.some((row) => row.status === "completed" && row.completedAt !== null
    && row.completedAt.getTime() > input.artifactUpdatedAt.getTime());
  if (stale) throw new Error("upstream_predecessor_newer_than_artifact");
}

function parseStoredAdoption(value: unknown) {
  const v2 = adoptionSchema.safeParse(value);
  if (v2.success) return { kind: "v2" as const, value: v2.data };
  const v1 = adoptionV1Schema.safeParse(value);
  return v1.success ? { kind: "v1" as const, value: v1.data } : null;
}

function adoptionDigestMatches(value: { sha256: string; byteSize: number }, input: AdoptionInput) {
  return value.sha256 === input.sha256 && value.byteSize === input.byteSize;
}

function adoptionIdentityMatches(stored: NonNullable<ReturnType<typeof parseStoredAdoption>>, input: AdoptionInput) {
  if (stored.kind === "v1") {
    return stored.value.workflowRunId === input.scope.workflowRunId && stored.value.stepRunId === input.step.id
      && stored.value.producerStepId === input.scope.stepId;
  }
  const value = stored.value, producer = input.producer;
  return value.producerStepId === input.scope.stepId
    && value.artifactUpdatedAt === input.product.updatedAt.toISOString()
    && value.companyId === producer.companyId && value.missionId === producer.missionId
    && value.workflowRunId === producer.workflowRunId && value.stepRunId === producer.stepRunId
    && value.executionGeneration === producer.executionGeneration && value.retryCount === producer.retryCount
    && value.iterationIndex === producer.iterationIndex
    && value.adoptingExecutionGeneration >= producer.executionGeneration
    && value.adoptingExecutionGeneration <= input.step.executionGeneration;
}

function canSupersedeStaleAdoption(stored: NonNullable<ReturnType<typeof parseStoredAdoption>>, input: AdoptionInput): boolean {
  if (!input.producerSealed) return false;
  if (stored.kind === "v1") {
    return stored.value.workflowRunId === input.scope.workflowRunId && stored.value.stepRunId === input.step.id
      && stored.value.producerStepId === input.scope.stepId
      && Date.parse(stored.value.artifactUpdatedAt) < input.product.updatedAt.getTime();
  }
  const v = stored.value, p = input.producer;
  if (v.companyId !== p.companyId || v.missionId !== p.missionId
    || v.workflowRunId !== p.workflowRunId || v.stepRunId !== p.stepRunId
    || v.producerStepId !== input.scope.stepId || v.adoptingExecutionGeneration > input.step.executionGeneration) return false;
  if (v.executionGeneration < p.executionGeneration) return true;
  return v.executionGeneration === p.executionGeneration
    && v.iterationIndex <= p.iterationIndex && v.retryCount <= p.retryCount
    && (v.iterationIndex < p.iterationIndex || v.retryCount < p.retryCount
      || Date.parse(v.artifactUpdatedAt) < input.product.updatedAt.getTime());
}

function assertReusableAdoption(raw: unknown, input: AdoptionInput) {
  const stored = parseStoredAdoption(raw);
  if (!stored) throw new Error("workproduct_selector_provenance_missing");
  if (!adoptionDigestMatches(stored.value, input)) throw new Error("workproduct_selector_checkpoint_adoption_bytes_mismatch");
  if (!adoptionIdentityMatches(stored, input)) throw new Error("workproduct_selector_checkpoint_adoption_identity_mismatch");
}

async function recordAdoption(db: Db, input: AdoptionInput): Promise<Product> {
  const existingRaw = input.product.metadata?.[ADOPTION_KEY];
  if (existingRaw !== undefined) {
    const stored = parseStoredAdoption(existingRaw);
    if (!stored) throw new Error("workproduct_selector_provenance_missing");
    if (!canSupersedeStaleAdoption(stored, input)) {
      assertReusableAdoption(existingRaw, input);
      return input.product;
    }
  }
  const adoption = {
    schemaVersion: ADOPTION_SCHEMA_VERSION,
    adoptedByCheckpointModel: true,
    artifactUpdatedAt: input.product.updatedAt.toISOString(), producerStepId: input.scope.stepId,
    adoptedAt: new Date().toISOString(), companyId: input.producer.companyId, missionId: input.producer.missionId,
    workflowRunId: input.producer.workflowRunId, stepRunId: input.producer.stepRunId,
    executionGeneration: input.producer.executionGeneration, retryCount: input.producer.retryCount,
    iterationIndex: input.producer.iterationIndex, adoptingExecutionGeneration: input.step.executionGeneration,
    sha256: input.sha256, byteSize: input.byteSize,
  } satisfies z.infer<typeof adoptionSchema>;
  const casCondition = existingRaw !== undefined
    ? sql`coalesce(${issueWorkProducts.metadata}, '{}'::jsonb) -> 'checkpointArtifactAdoption' = ${JSON.stringify(existingRaw)}::jsonb`
    : sql`not (coalesce(${issueWorkProducts.metadata}, '{}'::jsonb) ? 'checkpointArtifactAdoption')`;
  const inserted = await db.update(issueWorkProducts).set({
    metadata: sql<Record<string, unknown>>`jsonb_set(coalesce(${issueWorkProducts.metadata}, '{}'::jsonb), '{checkpointArtifactAdoption}', ${JSON.stringify(adoption)}::jsonb, true)`,
  }).where(and(eq(issueWorkProducts.id, input.product.id), casCondition)).returning({ id: issueWorkProducts.id });
  const [stored] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, input.product.id)).limit(1);
  if (!stored) throw new Error("workproduct_selector_provenance_missing");
  if (inserted.length === 0) assertReusableAdoption(stored.metadata?.[ADOPTION_KEY], input);
  return stored;
}

/** Canary-only step-owned selector. Legacy default-OFF selection remains in workproduct-same-run.ts. */
export async function selectCheckpointStepOwnedWorkProduct(db: Db, input: { scope: Scope; run: Run; step: Step }): Promise<CorrectionSelectedProduct> {
  const typesProbed: string[] = [input.scope.selector.type];
  let products = await selectTypeCandidates(db, input, input.scope.selector.type);
  const fallbackType = products.length === 0 ? LOCAL_FILE_TYPE_FALLBACK[input.scope.selector.type] : undefined;
  if (fallbackType) {
    typesProbed.push(fallbackType);
    products = await selectTypeCandidates(db, input, fallbackType);
  }
  if (products.length !== 1) throw selectorCardinalityError(products, typesProbed);
  let product = products[0];
  if (Object.hasOwn(product.metadata ?? {}, "qaCorrection")) {
    return readQaCorrectionSelectedProduct(db, input.scope, product);
  }

  await assertUpstreamFreshness(db, { run: input.run, step: input.step, artifactUpdatedAt: product.updatedAt });
  const file = resolveWorkProductLocalFilePath(product);
  if (!file || !["local", "local_file"].includes(product.provider)) throw new Error("workproduct_selector_not_local");
  const bytes = await readFile(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  const parsed = workProductProducerSchema.safeParse(product.metadata?.workflowProducer);
  let producer: Producer;
  if (parsed.success) {
    if (!sameOwnedStep(parsed.data, input)) throw new Error("workproduct_selector_stale_producer");
    const proof = await validateProducerStep(db, parsed.data, input);
    if (product.createdByRunId !== parsed.data.heartbeatRunId || proof.heartbeat.workflowStepRunId !== parsed.data.stepRunId
      || proof.heartbeat.workflowExecutionGeneration !== parsed.data.executionGeneration) throw new Error("workproduct_selector_heartbeat_mismatch");
    if (product.sourceExecutionGeneration !== parsed.data.executionGeneration) throw new Error("workproduct_selector_stale_producer");
    if (parsed.data.executionGeneration > input.step.executionGeneration) throw new Error("workproduct_selector_stale_producer");
    if (parsed.data.executionGeneration === input.step.executionGeneration
      && (parsed.data.retryCount !== input.step.retryCount || parsed.data.iterationIndex !== input.step.iterationIndex)) {
      throw new Error("workproduct_selector_stale_producer");
    }
    if (parsed.data.sha256 !== undefined && (parsed.data.sha256 !== sha256 || parsed.data.byteSize !== bytes.byteLength)) {
      throw new Error("workproduct_selector_checkpoint_adoption_bytes_mismatch");
    }
    try {
      const attempt = await producerAttemptDetail(db, proof.heartbeat, {
        id: parsed.data.stepRunId, workflowRunId: parsed.data.workflowRunId, stepId: parsed.data.stepId,
        issueId: proof.heartbeat.issueId, executionGeneration: parsed.data.executionGeneration,
        retryCount: parsed.data.retryCount, iterationIndex: parsed.data.iterationIndex,
      });
      if (attempt.retryCount !== parsed.data.retryCount || attempt.iterationIndex !== parsed.data.iterationIndex) throw new Error("attempt mismatch");
    } catch { throw new Error("workproduct_selector_stale_producer"); }
    producer = parsed.data;
  } else {
    const heartbeat = await heartbeatForAdoption(db, product, input.step, input.scope.companyId);
    let attempt: { retryCount: number; iterationIndex: number };
    try { attempt = await producerAttempt(db, heartbeat, input.step); }
    catch { throw new Error("workproduct_selector_stale_producer"); }
    producer = {
      schemaVersion: "workflow.work-product-producer.v1", companyId: input.scope.companyId,
      missionId: input.run.missionId, workflowRunId: input.run.id, stepRunId: input.step.id,
      stepId: input.step.stepId, executionGeneration: input.step.executionGeneration,
      retryCount: attempt.retryCount, iterationIndex: attempt.iterationIndex,
      heartbeatRunId: heartbeat.id, sha256, byteSize: bytes.byteLength,
    };
  }
  const producerSealed = parsed.success && parsed.data.sha256 !== undefined;
  product = await recordAdoption(db, { product, scope: input.scope, step: input.step, producer, sha256, byteSize: bytes.byteLength, producerSealed });
  return { product, producer, file };
}
