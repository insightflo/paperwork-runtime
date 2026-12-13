import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, issueWorkProducts, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { selectCheckpointStepOwnedWorkProduct } from "../services/workflow/checkpoint-artifact-adoption.js";
import { supersedeStaleQaArtifactInputsAfterRegistration } from "../services/workflow/qa-artifact-input-freshness.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let root = "";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const selector = { type: "document", title: "content.json" };

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("step-checkpoint-artifacts-");
  db = createDb(embedded.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "p044-step6b-"));
});
afterAll(async () => {
  await db?.$client.end();
  await embedded?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
});

async function seed() {
  const ids = { companyId: randomUUID(), agentId: randomUUID(), missionId: randomUUID(), workflowId: randomUUID(),
    runId: randomUUID(), issueId: randomUUID(), qaIssueId: randomUUID(), produceId: randomUUID(), qaId: randomUUID() };
  await db.insert(companies).values({ id: ids.companyId, name: "Artifact Co", issuePrefix: ids.companyId.replace(/-/g, "").slice(0, 10) });
  await db.insert(agents).values({ id: ids.agentId, companyId: ids.companyId, name: "artifact-agent" });
  await db.insert(missions).values({ id: ids.missionId, companyId: ids.companyId, title: "Artifacts", ownerAgentId: ids.agentId });
  const definition = [
    { id: "produce", name: "Produce", type: "agent", agentId: ids.agentId, dependencies: [] },
    { id: "qa", name: "QA", type: "tool", dependencies: ["produce"], toolNames: ["paperclip-local-qa"],
      workProductSelectors: { produce: selector }, toolArtifactContract: { schemaVersion: "test.qa.v1", role: "qa", inputStepId: "produce" } },
  ];
  await db.insert(workflowDefinitions).values({ id: ids.workflowId, companyId: ids.companyId, name: "artifact-flow", stepsJson: definition });
  await db.insert(workflowRuns).values({ id: ids.runId, companyId: ids.companyId, missionId: ids.missionId,
    workflowId: ids.workflowId, status: "running", input: {}, triggeredBy: ids.agentId });
  for (const [id, title] of [[ids.issueId, "Produce issue"], [ids.qaIssueId, "QA issue"]] as const) {
    await db.insert(issues).values({ id, companyId: ids.companyId, missionId: ids.missionId,
      assigneeAgentId: ids.agentId, title, status: "in_progress" });
  }
  await db.insert(workflowStepRuns).values([
    { id: ids.produceId, workflowRunId: ids.runId, stepId: "produce", issueId: ids.issueId, status: "completed",
      executionGeneration: 1, retryCount: 0, iterationIndex: 0 },
    { id: ids.qaId, workflowRunId: ids.runId, stepId: "qa", issueId: ids.qaIssueId, status: "pending",
      executionGeneration: 1, retryCount: 0, iterationIndex: 0, metadata: {} },
  ]);
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, ids.runId));
  return { ...ids, run };
}

async function sealedAdoptionWorld(driftGeneration = true) {
  const w = await seed();
  const heartbeatId = randomUUID();
  await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.issueId,
    stepRunId: w.produceId, heartbeatId });
  if (driftGeneration) await db.update(workflowStepRuns).set({ executionGeneration: 2 }).where(eq(workflowStepRuns.id, w.produceId));
  const file = path.join(root, `${randomUUID()}.json`);
  await writeFile(file, '{"ok":true}\n');
  const bytes = await readFile(file);
  const producer = { schemaVersion: "workflow.work-product-producer.v1", companyId: w.companyId, missionId: w.missionId,
    workflowRunId: w.runId, stepRunId: w.produceId, stepId: "produce", executionGeneration: 1, retryCount: 0,
    iterationIndex: 0, heartbeatRunId: heartbeatId, sha256: sha(bytes), byteSize: bytes.length };
  const productId = randomUUID();
  await db.insert(issueWorkProducts).values({ id: productId, companyId: w.companyId, issueId: w.issueId,
    type: "document", provider: "local_file", title: selector.title, status: "active", createdByRunId: heartbeatId,
    sourceExecutionGeneration: 1, metadata: { path: file, workflowProducer: producer } });
  const select = async () => {
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.produceId));
    return selectCheckpointStepOwnedWorkProduct(db, { scope: { companyId: w.companyId, workflowRunId: w.runId,
      stepId: "produce", selector }, run: { ...w.run, missionId: w.missionId }, step });
  };
  return { ...w, heartbeatId, producer, productId, bytes, select };
}

function provenance(w: Awaited<ReturnType<typeof seed>>, input: { generation: number; bytes: Buffer;
  runId?: string; stepRunId?: string; companyId?: string; heartbeatRunId?: string }) {
  return { schemaVersion: "workflow.work-product-producer.v1", companyId: input.companyId ?? w.companyId,
    missionId: w.missionId, workflowRunId: input.runId ?? w.runId, stepRunId: input.stepRunId ?? w.produceId,
    stepId: "produce", executionGeneration: input.generation, retryCount: 0, iterationIndex: 0,
    heartbeatRunId: input.heartbeatRunId ?? randomUUID(), sha256: sha(input.bytes), byteSize: input.bytes.length };
}

async function insertQaProduct(w: Awaited<ReturnType<typeof seed>>, producer: ReturnType<typeof provenance>) {
  const id = randomUUID();
  const [row] = await db.insert(issueWorkProducts).values({ id, companyId: w.companyId, issueId: w.issueId, type: "document",
    provider: "local_file", title: selector.title, status: "active", metadata: { path: "/unused", workflowProducer: producer } }).returning();
  return { ...row, producer };
}

async function foreignProduceStep(w: Awaited<ReturnType<typeof seed>>, issueId: string) {
  const runId = randomUUID(), stepRunId = randomUUID();
  await db.insert(workflowRuns).values({ id: runId, companyId: w.companyId, missionId: w.missionId,
    workflowId: w.workflowId, status: "running", input: {}, triggeredBy: w.agentId });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: runId, stepId: "produce", issueId,
    status: "completed", executionGeneration: 1, retryCount: 0, iterationIndex: 0 });
  return { runId, stepRunId };
}

async function qaPair(crossRun = false, freshBytes = true) {
  const w = await seed();
  const oldBytes = Buffer.from("old"), newBytes = freshBytes ? Buffer.from("new") : oldBytes;
  const inputProducer = provenance(w, { generation: 1, bytes: oldBytes });
  let newRunId = w.runId, newStepRunId = w.produceId, crossQaId: string | null = null;
  if (crossRun) {
    newRunId = randomUUID(); newStepRunId = randomUUID(); crossQaId = randomUUID();
    await db.insert(workflowRuns).values({ id: newRunId, companyId: w.companyId, missionId: w.missionId,
      workflowId: w.workflowId, status: "running", input: {}, triggeredBy: w.agentId });
    await db.insert(workflowStepRuns).values([
      { id: newStepRunId, workflowRunId: newRunId, stepId: "produce", issueId: w.issueId, status: "completed",
        executionGeneration: 2, retryCount: 0, iterationIndex: 0 },
      { id: crossQaId, workflowRunId: newRunId, stepId: "qa", issueId: w.qaIssueId, status: "pending",
        executionGeneration: 1, retryCount: 0, iterationIndex: 0, metadata: {} },
    ]);
  }
  const newProducer = provenance(w, { generation: 2, bytes: newBytes, runId: newRunId, stepRunId: newStepRunId });
  const oldProduct = await insertQaProduct(w, inputProducer);
  const newProduct = await insertQaProduct(w, newProducer);
  const requestId = randomUUID();
  const metadata = { toolArtifactRequest: { requestId, input: { workProductId: oldProduct.id,
    producer: inputProducer, sha256: inputProducer.sha256, byteSize: inputProducer.byteSize } } };
  await db.update(workflowStepRuns).set({ metadata }).where(eq(workflowStepRuns.id, w.qaId));
  if (crossQaId) await db.update(workflowStepRuns).set({ metadata }).where(eq(workflowStepRuns.id, crossQaId));
  return { ...w, crossQaId, requestId, inputProducer, newProduct, oldProduct, metadata };
}

describe("checkpoint artifact adoption identity", () => {
  it("adopts a proven sealed generation-N artifact in generation N+1 and reuses exactly one v2 adoption", async () => {
    const w = await sealedAdoptionWorld(true);
    const selected = await w.select();
    expect(selected.product.id).toBe(w.productId);
    expect(selected.producer.executionGeneration).toBe(1);
    const first = (await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, w.productId)))[0];
    expect(first.metadata?.checkpointArtifactAdoption).toMatchObject({
      schemaVersion: "workflow.checkpoint-artifact-adoption.v2", companyId: w.companyId, missionId: w.missionId,
      workflowRunId: w.runId, stepRunId: w.produceId, executionGeneration: 1, retryCount: 0, iterationIndex: 0,
      adoptingExecutionGeneration: 2, sha256: sha(w.bytes), byteSize: w.bytes.length });
    await expect(w.select()).resolves.toMatchObject({ product: { id: w.productId } });
    const second = (await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, w.productId)))[0];
    expect(second.metadata?.checkpointArtifactAdoption).toEqual(first.metadata?.checkpointArtifactAdoption);
  });

  it("rejects cross-run same-step provenance before cardinality and wrong adoption identity despite equal bytes", async () => {
    const w = await seed();
    const otherIssueId = randomUUID();
    await db.insert(issues).values({ id: otherIssueId, companyId: w.companyId, missionId: w.missionId,
      assigneeAgentId: w.agentId, title: "Other", status: "in_progress" });
    const { runId: crossRunId, stepRunId: crossStepId } = await foreignProduceStep(w, otherIssueId);
    const bytes = Buffer.from("cross");
    const producer = provenance(w, { generation: 1, bytes, runId: crossRunId, stepRunId: crossStepId });
    await insertQaProduct({ ...w, issueId: otherIssueId }, producer);
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.produceId));
    await expect(selectCheckpointStepOwnedWorkProduct(db, { scope: { companyId: w.companyId, workflowRunId: w.runId,
      stepId: "produce", selector }, run: { ...w.run, missionId: w.missionId }, step })).rejects.toThrow("workproduct_selector_not_exactly_one");

    const good = await sealedAdoptionWorld(true);
    await good.select();
    const row = (await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, good.productId)))[0];
    const metadata = { ...row.metadata, checkpointArtifactAdoption: { ...(row.metadata?.checkpointArtifactAdoption as object),
      workflowRunId: randomUUID() } };
    await db.update(issueWorkProducts).set({ metadata }).where(eq(issueWorkProducts.id, good.productId));
    await expect(good.select()).rejects.toThrow("workproduct_selector_checkpoint_adoption_identity_mismatch");
  });

  it("excludes foreign-run shared-issue artifacts before cardinality selection", async () => {
    const mixed = await sealedAdoptionWorld(true);
    const foreign = await foreignProduceStep(mixed, mixed.issueId);
    await insertQaProduct(mixed, provenance(mixed, { generation: 1, bytes: Buffer.from("foreign"),
      runId: foreign.runId, stepRunId: foreign.stepRunId }));
    await expect(mixed.select()).resolves.toMatchObject({ product: { id: mixed.productId } });

    const lonely = await seed();
    const foreignOnly = await foreignProduceStep(lonely, lonely.issueId);
    await insertQaProduct(lonely, provenance(lonely, { generation: 1, bytes: Buffer.from("foreign-only"),
      runId: foreignOnly.runId, stepRunId: foreignOnly.stepRunId }));
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, lonely.produceId));
    await expect(selectCheckpointStepOwnedWorkProduct(db, { scope: { companyId: lonely.companyId, workflowRunId: lonely.runId,
      stepId: "produce", selector }, run: { ...lonely.run, missionId: lonely.missionId }, step })).rejects.toMatchObject({
      workProductSelectorDiagnostic: expect.objectContaining({ reason: "zero_active", candidateCount: 0 }) });
  });

  it("rejects unsealed drifted heartbeat provenance without fabricating counters", async () => {
    const w = await seed();
    const heartbeatId = randomUUID();
    await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.issueId,
      stepRunId: w.produceId, heartbeatId });
    await db.update(workflowStepRuns).set({ executionGeneration: 2 }).where(eq(workflowStepRuns.id, w.produceId));
    const file = path.join(root, `${randomUUID()}.json`);
    await writeFile(file, "unsealed");
    const productId = randomUUID();
    await db.insert(issueWorkProducts).values({ id: productId, companyId: w.companyId, issueId: w.issueId,
      type: "document", provider: "local_file", title: selector.title, status: "active", createdByRunId: heartbeatId,
      metadata: { path: file } });
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.produceId));
    await expect(selectCheckpointStepOwnedWorkProduct(db, { scope: { companyId: w.companyId, workflowRunId: w.runId,
      stepId: "produce", selector }, run: { ...w.run, missionId: w.missionId }, step }))
      .rejects.toThrow("workproduct_selector_provenance_missing");
  });

  it.each([
    ["stale retry proof", { producer: { retryCount: 1 } }],
    ["stale iteration proof", { producer: { iterationIndex: 1 } }],
    ["wrong product generation", { sourceExecutionGeneration: 2 }],
    ["wrong heartbeat", { createdByRunId: randomUUID() }],
    ["cross-company identity", { producer: { companyId: randomUUID() } }],
  ] as const)("rejects %s", async (_name, patch) => {
    const w = await sealedAdoptionWorld(true);
    if ("producer" in patch) {
      const producer = { ...w.producer, ...patch.producer };
      await db.update(issueWorkProducts).set({ metadata: { path: (await db.select().from(issueWorkProducts)
        .where(eq(issueWorkProducts.id, w.productId)))[0].metadata?.path, workflowProducer: producer } })
        .where(eq(issueWorkProducts.id, w.productId));
    }
    const columns: Record<string, unknown> = {};
    if ("sourceExecutionGeneration" in patch) columns.sourceExecutionGeneration = patch.sourceExecutionGeneration;
    if ("createdByRunId" in patch) {
      await db.insert(heartbeatRuns).values({ id: patch.createdByRunId, companyId: w.companyId, agentId: w.agentId,
        issueId: w.issueId, status: "succeeded" });
      columns.createdByRunId = patch.createdByRunId;
    }
    if (Object.keys(columns).length) await db.update(issueWorkProducts).set(columns).where(eq(issueWorkProducts.id, w.productId));
    await expect(w.select()).rejects.toThrow(/workproduct_selector/);
  });
});

describe("QA artifact input freshness identity", () => {
  it("supersedes a pending unstarted input when a newer same-owned step generation registers fresh bytes", async () => {
    const q = await qaPair(false);
    const result = await supersedeStaleQaArtifactInputsAfterRegistration(db, q.newProduct);
    expect(result).toEqual({ supersededCount: 1 });
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, q.qaId));
    expect(step.metadata?.toolArtifactRequest).toBeUndefined();
    expect(step.metadata?.qaArtifactInputSuperseded).toMatchObject({ priorRequestId: q.requestId,
      newWorkProductId: q.newProduct.id });
    const events = await db.select().from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.workflowStepRunId, q.qaId),
      eq(workflowTransitionEvents.eventType, "qa_artifact_input_superseded")));
    expect(events).toHaveLength(1);
  });

  // Selector type is retyped on the seeded definition only; products stay "document". "branch" is a valid non-pair type.
  it.each([["artifact", 1], ["branch", 0]] as const)("retyped QA selector %s -> supersededCount %i", async (type, supersededCount) => {
    const q = await qaPair(false);
    const [def] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, q.workflowId));
    await db.update(workflowDefinitions).set({ stepsJson: (def.stepsJson as Array<Record<string, unknown>>).map(step =>
      step.id === "qa" ? { ...step, workProductSelectors: { produce: { ...selector, type } } } : step) })
      .where(eq(workflowDefinitions.id, q.workflowId));
    expect(await supersedeStaleQaArtifactInputsAfterRegistration(db, q.newProduct)).toEqual({ supersededCount });
  });

  it("does not supersede for a cross-run producer, even with identical bytes", async () => {
    for (const freshBytes of [true, false]) {
      const q = await qaPair(true, freshBytes);
      expect(await supersedeStaleQaArtifactInputsAfterRegistration(db, q.newProduct)).toEqual({ supersededCount: 0 });
      const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, q.qaId));
      expect(step.metadata).toEqual(q.metadata);
    }
  });

  it.each(["accepted", "consumed", "proof", "receipt"] as const)("does not reset %s correction inputs", async (kind) => {
    const q = await qaPair(false);
    let metadata = q.metadata as Record<string, unknown>;
    if (kind === "proof") metadata = { toolArtifactRequest: { ...(q.metadata.toolArtifactRequest as object),
      qaCorrectionFollowup: { companyId: q.companyId, workflowRunId: q.runId, appliedEventId: randomUUID(), requestId: q.requestId } } };
    if (kind === "consumed") metadata = { ...metadata, toolResult: { status: "success" } };
    if (kind === "receipt") metadata = { ...metadata, toolArtifactReceipt: { requestId: q.requestId } };
    const patch: Record<string, unknown> = { metadata };
    if (kind === "accepted") Object.assign(patch, { status: "running", lastDispatchRequestId: q.requestId, lastDispatchAcceptedAt: new Date() });
    await db.update(workflowStepRuns).set(patch).where(eq(workflowStepRuns.id, q.qaId));
    if (kind === "proof") await db.insert(workflowTransitionEvents).values({ companyId: q.companyId, missionId: q.missionId,
      workflowRunId: q.runId, workflowStepRunId: q.qaId, issueId: q.qaIssueId, eventType: "qa_correction_tool_consumption_proof",
      layer: "workflow_validation", payload: { ref: { requestId: q.requestId }, request: { requestId: q.requestId } } });
    expect(await supersedeStaleQaArtifactInputsAfterRegistration(db, q.newProduct)).toEqual({ supersededCount: 0 });
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, q.qaId));
    expect(step.metadata).toEqual(metadata);
  });
});
