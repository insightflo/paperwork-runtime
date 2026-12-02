import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  heartbeatRuns,
  issues,
  issueWorkProducts,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperclipai/db";
import { workProductProducerSchema, type WorkProductSelectors } from "@paperclipai/shared/validators/workflow-artifact";
import { resolveWorkProductLocalFilePath } from "../work-products.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { readQaCorrectionSelectedProduct, type CorrectionSelectedProduct } from "./control-flow/qa-correction-selection.js";

type Product = typeof issueWorkProducts.$inferSelect;
type Run = typeof workflowRuns.$inferSelect;
type MissionRun = Run & { missionId: string };
type Step = typeof workflowStepRuns.$inferSelect;
type Producer = z.infer<typeof workProductProducerSchema>;
type Scope = { companyId: string; workflowRunId: string; stepId: string;
  selector: WorkProductSelectors[string]; pinnedId?: string };

const LOCAL_FILE_TYPE_FALLBACK: Readonly<Record<string, string>> = { document: "artifact", artifact: "document" };
const ADOPTION_KEY = "checkpointArtifactAdoption";
const ADOPTION_SCHEMA_VERSION = "workflow.checkpoint-artifact-adoption.v1";
const SELECTOR_DIAGNOSTIC_SCHEMA_VERSION = "workflow.workproduct-selector-diagnostic.v1";
const SELECTOR_DIAGNOSTIC_KEY = "workProductSelectorDiagnostic";

const adoptionSchema = z.object({
  schemaVersion: z.literal(ADOPTION_SCHEMA_VERSION),
  adoptedByCheckpointModel: z.literal(true),
  artifactUpdatedAt: z.string().datetime(),
  producerStepId: z.string().min(1),
  adoptedAt: z.string().datetime(),
  workflowRunId: z.string().uuid(),
  stepRunId: z.string().uuid(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteSize: z.number().int().nonnegative(),
}).strict();

function selectorCardinalityError(products: ReadonlyArray<Pick<Product, "title">>, typesProbed: readonly string[]): Error {
  return Object.assign(new Error("workproduct_selector_not_exactly_one"), {
    [SELECTOR_DIAGNOSTIC_KEY]: {
      schemaVersion: SELECTOR_DIAGNOSTIC_SCHEMA_VERSION,
      kind: "cardinality",
      reason: products.length === 0 ? "zero_active" : "multiple_active",
      candidateCount: products.length,
      candidateTitles: products.slice(0, 8).map((product) => product.title.slice(0, 160)),
      typesProbed: [...typesProbed],
    },
  });
}

function provenanceMatchesStep(product: Product, input: { run: MissionRun; scope: Scope }): boolean {
  const parsed = workProductProducerSchema.safeParse(product.metadata?.workflowProducer);
  return parsed.success
    && parsed.data.companyId === input.scope.companyId
    && parsed.data.missionId === input.run.missionId
    && parsed.data.stepId === input.scope.stepId;
}

async function selectTypeCandidates(db: Db, input: { scope: Scope; run: MissionRun; step: Step }, type: string): Promise<Product[]> {
  const conditions = [
    eq(issueWorkProducts.companyId, input.scope.companyId),
    eq(issues.companyId, input.scope.companyId),
    eq(issues.missionId, input.run.missionId),
    input.scope.pinnedId ? eq(issueWorkProducts.id, input.scope.pinnedId) : ne(issueWorkProducts.status, "archived"),
    eq(issueWorkProducts.title, input.scope.selector.title),
    eq(issueWorkProducts.type, type),
  ];
  const rows = await db.select({ product: issueWorkProducts }).from(issueWorkProducts)
    .innerJoin(issues, eq(issues.id, issueWorkProducts.issueId))
    .where(and(...conditions));
  return rows.map((row) => row.product).filter((product) => product.issueId === input.step.issueId
    || provenanceMatchesStep(product, input));
}

async function validateProducerStep(db: Db, producer: Producer, scope: Scope): Promise<void> {
  const [row] = await db.select({ step: workflowStepRuns, run: workflowRuns }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
    .where(eq(workflowStepRuns.id, producer.stepRunId))
    .limit(1);
  if (!row || row.run.companyId !== scope.companyId || row.run.id !== producer.workflowRunId
    || row.run.missionId !== producer.missionId || row.step.stepId !== producer.stepId) {
    throw new Error("workproduct_selector_stale_producer");
  }
  const [heartbeat] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, producer.heartbeatRunId)).limit(1);
  if (!heartbeat || heartbeat.companyId !== scope.companyId) throw new Error("workproduct_selector_heartbeat_mismatch");
}

async function heartbeatForAdoption(db: Db, product: Product, step: Step, companyId: string) {
  const candidateIds = [product.createdByRunId, step.dispatchOwnerHeartbeatRunId].filter((id): id is string => typeof id === "string");
  for (const id of candidateIds) {
    const [heartbeat] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)).limit(1);
    if (heartbeat?.companyId === companyId) return heartbeat;
  }
  const [latest] = await db.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.workflowStepRunId, step.id)))
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(1);
  if (!latest) throw new Error("workproduct_selector_provenance_missing");
  return latest;
}

async function assertUpstreamFreshness(db: Db, input: { run: MissionRun; step: Step; artifactUpdatedAt: Date }): Promise<void> {
  const definition = await loadExecutionDefinition(db, input.run.id, { requireHistorical: false });
  const producerDefinition = definition.steps.find((step) => step.id === input.step.stepId);
  if (!producerDefinition) throw new Error("workproduct_selector_stale_producer");
  const upstreamIds = [...new Set([
    ...(producerDefinition.dependencies ?? []),
    ...(producerDefinition.conditionalDependencies ?? []).map((edge) => edge.stepId),
  ])];
  if (upstreamIds.length === 0) return;
  const upstreamRows = await db.select().from(workflowStepRuns)
    .where(and(eq(workflowStepRuns.workflowRunId, input.run.id), inArray(workflowStepRuns.stepId, upstreamIds)));
  const stale = upstreamRows.some((row) => row.status === "completed" && row.completedAt !== null
    && row.completedAt.getTime() > input.artifactUpdatedAt.getTime());
  if (stale) throw new Error("upstream_predecessor_newer_than_artifact");
}

async function recordAdoption(db: Db, input: {
  product: Product; scope: Scope; step: Step; sha256: string; byteSize: number;
}): Promise<Product> {
  const existingRaw = input.product.metadata?.[ADOPTION_KEY];
  if (existingRaw !== undefined) {
    const existing = adoptionSchema.safeParse(existingRaw);
    if (!existing.success) throw new Error("workproduct_selector_provenance_missing");
    if (existing.data.sha256 !== input.sha256 || existing.data.byteSize !== input.byteSize) {
      throw new Error("workproduct_selector_checkpoint_adoption_bytes_mismatch");
    }
    return input.product;
  }
  const adoption = {
    schemaVersion: ADOPTION_SCHEMA_VERSION,
    adoptedByCheckpointModel: true,
    artifactUpdatedAt: input.product.updatedAt.toISOString(),
    producerStepId: input.scope.stepId,
    adoptedAt: new Date().toISOString(),
    workflowRunId: input.scope.workflowRunId,
    stepRunId: input.step.id,
    sha256: input.sha256,
    byteSize: input.byteSize,
  } satisfies z.infer<typeof adoptionSchema>;
  const inserted = await db.update(issueWorkProducts)
    .set({
      metadata: sql<Record<string, unknown>>`jsonb_set(coalesce(${issueWorkProducts.metadata}, '{}'::jsonb), '{checkpointArtifactAdoption}', ${JSON.stringify(adoption)}::jsonb, true)`,
    })
    .where(and(
      eq(issueWorkProducts.id, input.product.id),
      sql`not (coalesce(${issueWorkProducts.metadata}, '{}'::jsonb) ? 'checkpointArtifactAdoption')`,
    ))
    .returning({ id: issueWorkProducts.id });
  const [stored] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, input.product.id)).limit(1);
  if (!stored) throw new Error("workproduct_selector_provenance_missing");
  if (inserted.length === 0) {
    const contested = adoptionSchema.safeParse(stored.metadata?.[ADOPTION_KEY]);
    if (!contested.success) throw new Error("workproduct_selector_provenance_missing");
    if (contested.data.sha256 !== input.sha256 || contested.data.byteSize !== input.byteSize) {
      throw new Error("workproduct_selector_checkpoint_adoption_bytes_mismatch");
    }
  }
  return stored;
}

/** Canary-only step-owned selector. Legacy default-OFF selection remains in workproduct-same-run.ts. */
export async function selectCheckpointStepOwnedWorkProduct(db: Db, input: {
  scope: Scope; run: MissionRun; step: Step;
}): Promise<CorrectionSelectedProduct> {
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
    if (parsed.data.companyId !== input.scope.companyId || parsed.data.missionId !== input.run.missionId
      || parsed.data.stepId !== input.scope.stepId) throw new Error("workproduct_selector_stale_producer");
    await validateProducerStep(db, parsed.data, input.scope);
    if (parsed.data.sha256 !== undefined
      && (parsed.data.sha256 !== sha256 || parsed.data.byteSize !== bytes.byteLength)) {
      throw new Error("workproduct_selector_checkpoint_adoption_bytes_mismatch");
    }
    producer = parsed.data;
  } else {
    const heartbeat = await heartbeatForAdoption(db, product, input.step, input.scope.companyId);
    producer = {
      schemaVersion: "workflow.work-product-producer.v1",
      companyId: input.scope.companyId,
      missionId: input.run.missionId,
      workflowRunId: input.run.id,
      stepRunId: input.step.id,
      stepId: input.step.stepId,
      executionGeneration: heartbeat.workflowExecutionGeneration ?? input.step.executionGeneration,
      retryCount: input.step.retryCount,
      iterationIndex: input.step.iterationIndex,
      heartbeatRunId: heartbeat.id,
      sha256,
      byteSize: bytes.byteLength,
    };
  }
  product = await recordAdoption(db, { product, scope: input.scope, step: input.step, sha256, byteSize: bytes.byteLength });
  return { product, producer, file };
}
