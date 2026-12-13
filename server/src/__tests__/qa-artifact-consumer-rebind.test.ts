import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { issueWorkProducts, missions, workflowRuns, workflowStepRuns } from "@paperwork/db";
import { digest } from "../services/workflow/artifact-files.js";
import { freezeArtifactAttempt } from "../services/workflow/artifact-contract-runtime.js";
import { completeWorkflowToolStepFromResult } from "../services/workflow/dag-engine.js";
import { issueProducerRebind } from "../services/workflow/producer-rebind-issuance.js";
import { prepareQaConsumer } from "../services/workflow/qa-artifact-consumer.js";
import { selectOfficialWorkProduct } from "../services/workflow/workproduct-selector.js";
import { fixture, database } from "./helpers/qa-receipt-fixture.js";
import { legacyHtmlManualPublicationContract } from "./helpers/legacy-html-manual.js";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const selector = { type: "document", title: "content.json" } as const;
const validContent = (title: string) => Buffer.from(JSON.stringify({ title, summary: `${title} summary`,
  tags: ["tag1", "tag2", "tag3"], blocks: [{ type: "image", assetFile: "hero.png", alt: "Hero" }] }));

/** Owner rebinds are only legal on a failed run; the run is resumed before QA/publish, as in the live flow. */
const setRunStatus = (f: Fixture, status: string) =>
  database().update(workflowRuns).set({ status }).where(eq(workflowRuns.id, f.runId));

/** Starts a publish consumer step bound to the completed QA receipt of this fixture's run. */
async function publishConsumer(f: Fixture, receipt: { outputRoot: string; relativePath: string }) {
  const db = database(), publishId = randomUUID();
  const contract = { ...legacyHtmlManualPublicationContract("publish.mjs"),
    consumerParams: { receipt: "evidence", content: "source" }, inputEnvelopeVersion: "example.publish-input.v2" };
  await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, f.runId));
  await db.insert(workflowStepRuns).values({ id: publishId, workflowRunId: f.runId, stepId: "publish",
    status: "running", lastDispatchRequestId: "publish-1", metadata: { artifactExecution: freezeArtifactAttempt({
      adapterConfig: { artifactContract: contract }, step: {}, executionGeneration: 0, requestId: "publish-1" }) } });
  return { db, companyId: f.companyId, workflowRunId: f.runId, stepRunId: publishId, stepId: "publish",
    requestId: "publish-1", parameters: { source: f.content, evidence: path.join(receipt.outputRoot, receipt.relativePath) } };
}

async function completeQa(f: Fixture) {
  const db = database(), result = await f.invoke();
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const receipt = result.toolArtifactReceipt!;
  await completeWorkflowToolStepFromResult(db, { companyId: f.companyId, stepRunId: f.qaId, requestId: f.requestId,
    workflowRunId: f.runId, stepId: "qa", toolName: "local-qa", success: true, toolArtifactReceipt: receipt, data: result.body.data });
  return receipt;
}

/** Fresh live-A1 repro per call: owner-attested rebind H1 -> H2 on an `artifact` row, then QA, then a publish consumer. */
async function reachReboundQaCompleted() {
  const db = database(), f = await fixture();
  const [writeStep] = await db.select().from(workflowStepRuns).where(and(
    eq(workflowStepRuns.workflowRunId, f.runId), eq(workflowStepRuns.stepId, "write")));
  const [mission] = await db.select().from(missions).where(eq(missions.id, f.missionId));
  const ownerAgentId = mission.ownerAgentId!;
  await db.update(missions).set({ status: "active" }).where(eq(missions.id, mission.id));
  const [product] = await db.select().from(issueWorkProducts).where(and(
    eq(issueWorkProducts.issueId, writeStep.issueId!), eq(issueWorkProducts.title, "content.json")));
  const origSha = digest(await readFile(f.content));
  // Mirror live rows 0667d2bf/d4e8a482: artifact-typed product, stale producer generation.
  await db.update(issueWorkProducts).set({ type: "artifact" }).where(eq(issueWorkProducts.id, product.id));
  await db.update(workflowStepRuns).set({ executionGeneration: 2 }).where(eq(workflowStepRuns.id, writeStep.id));
  const editedBytes = validContent("Edited by owner with a noticeably longer title");
  await writeFile(f.content, editedBytes);
  const editedSha = digest(editedBytes);
  await setRunStatus(f, "failed");
  await issueProducerRebind(db, { companyId: f.companyId, workflowRunId: f.runId, producerStepId: "write",
    productId: product.id, actor: { actorType: "agent", actorId: ownerAgentId },
    expected: { sha256: editedSha, byteSize: editedBytes.length }, reason: "owner_attested_producer_rework" });
  await setRunStatus(f, "running");
  const receipt = await completeQa(f);
  const consumer = await publishConsumer(f, receipt);
  const readProduct = async () => (await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, product.id)))[0];
  const select = () => selectOfficialWorkProduct(db, { companyId: f.companyId, workflowRunId: f.runId, stepId: "write",
    selector, pinnedId: product.id });
  return { db, f, writeStep, product, receipt, consumer, origSha, editedSha, editedBytes, ownerAgentId, readProduct, select };
}

it("accepts a rebound producer whose QA receipt carries the checkpoint-verified digest (live A1 repro)", async () => {
  const w = await reachReboundQaCompleted();
  const meta = (await w.readProduct()).metadata as Record<string, any>;
  expect(meta.workflowProducer.sha256).toBe(w.origSha);
  expect(meta.workflowProducerRebind.sha256).toBe(w.editedSha);
  expect(meta.sha256).toBe(w.origSha);
  expect(w.receipt.input.producer.sha256).toBe(w.origSha);
  expect(w.receipt.input.sha256).toBe(w.editedSha);
  expect(w.editedSha).not.toBe(w.origSha);
  const delivered = await prepareQaConsumer(w.consumer);
  const body = JSON.parse(delivered.inputBytes!.toString());
  expect(body.content.sha256).toBe(w.editedSha);
  expect(Buffer.from(body.content.base64, "base64").equals(w.editedBytes)).toBe(true);
});

it("rejects after a second post-QA rebind changes the verified bytes while the original producer stays equal", async () => {
  const w = await reachReboundQaCompleted();
  await expect(prepareQaConsumer(w.consumer)).resolves.toBeDefined();
  await w.db.update(workflowStepRuns).set({ executionGeneration: 3 }).where(eq(workflowStepRuns.id, w.writeStep.id));
  const v3Bytes = validContent("Third revision after QA with an even longer title than before");
  await writeFile(w.f.content, v3Bytes);
  const v3Sha = digest(v3Bytes);
  expect(v3Sha).not.toBe(w.editedSha);
  await setRunStatus(w.f, "failed");
  await issueProducerRebind(w.db, { companyId: w.f.companyId, workflowRunId: w.f.runId, producerStepId: "write",
    productId: w.product.id, actor: { actorType: "mission_owner", actorId: w.ownerAgentId },
    expected: { sha256: v3Sha, byteSize: v3Bytes.length }, reason: "owner_attested_producer_rework" });
  await setRunStatus(w.f, "running");
  const selected = await w.select();
  expect(selected.producer).toEqual(w.receipt.input.producer);
  expect((selected as { verifiedDigest?: unknown }).verifiedDigest).toEqual({ sha256: v3Sha, byteSize: v3Bytes.length });
  await expect(prepareQaConsumer(w.consumer)).rejects.toThrow("qa_artifact_consumer_producer_changed");
});

it("stays fail-closed when disk bytes are tampered after QA without a rebind", async () => {
  const w = await reachReboundQaCompleted();
  await expect(prepareQaConsumer(w.consumer)).resolves.toBeDefined();
  await writeFile(w.f.content, validContent("Tampered on disk without any rebind"));
  await expect(prepareQaConsumer(w.consumer)).rejects.toThrow("workproduct_selector_rebind_bytes_mismatch");
});

it("stays fail-closed when an ordinary producer is restamped after QA", async () => {
  const db = database(), f = await fixture();
  const receipt = await completeQa(f);
  const consumer = await publishConsumer(f, receipt);
  const selected = await selectOfficialWorkProduct(db, { companyId: f.companyId, workflowRunId: f.runId,
    stepId: "write", selector });
  await expect(prepareQaConsumer(consumer)).resolves.toBeDefined();
  await f.rewriteContent(validContent("Restamped after QA, ordinary producer"));
  await expect(prepareQaConsumer(consumer)).rejects.toThrow("qa_artifact_consumer_producer_changed");
  // Ordinary seals must also expose the verified digest equal to the receipt input (no delta vs. producer seal).
  expect((selected as { verifiedDigest?: unknown }).verifiedDigest)
    .toEqual({ sha256: receipt.input.sha256, byteSize: receipt.input.byteSize });
});
