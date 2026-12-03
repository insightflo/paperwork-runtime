import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, instanceSettings, issues, issueWorkProducts,
  missions, workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { selectCheckpointStepOwnedWorkProduct } from "../services/workflow/checkpoint-artifact-adoption.js";
import { selectSameRunWorkProduct } from "../services/workflow/workproduct-same-run.js";
import { promoteDelegatedProducerProvenance } from "../services/workflow/producer-provenance-rebind.js";
import { workProductService } from "../services/work-products.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;
let root = "";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const selector = { type: "artifact", title: "content.json" } as const;

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p065e-w5a-n7-");
  db = createDb(embedded.connectionString);
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
  root = await mkdtemp(path.join(os.tmpdir(), "p065e-w5a-n7-"));
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await embedded?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
});

async function seedWorkflow(opts: { gen?: number; retry?: number; iter?: number } = {}) {
  const gen = opts.gen ?? 0, retryCount = opts.retry ?? 0, iterationIndex = opts.iter ?? 0;
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID();
  const workflowId = randomUUID(), runId = randomUUID(), issueId = randomUUID(), stepRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P065e W5a Co", issuePrefix: companyId.slice(0, 8), workProductRoot: root });
  await db.insert(agents).values({
    id: agentId, companyId, name: "P065e Producer", status: "active", role: "engineer",
    adapterType: "codex_local", adapterConfig: { cwd: root }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } },
  });
  await db.insert(missions).values({ id: missionId, companyId, title: "P065e Mission", ownerAgentId: agentId, status: "active" });
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, name: "p065e-wf",
    stepsJson: [
      { id: "build", name: "Build", type: "agent", agentId, dependencies: [] },
      { id: "qa", name: "QA", type: "tool", dependencies: ["build"], workProductSelectors: { build: selector } },
    ],
  });
  await db.insert(workflowRuns).values({ id: runId, companyId, missionId, workflowId, status: "running", input: {}, triggeredBy: agentId });
  await db.insert(issues).values({ id: issueId, companyId, missionId, assigneeAgentId: agentId, title: "Build", status: "in_progress" });
  await db.insert(workflowStepRuns).values({
    id: stepRunId, workflowRunId: runId, stepId: "build", issueId,
    status: "completed", executionGeneration: gen, retryCount, iterationIndex,
  });
  const hb0 = randomUUID();
  await admittedProducer(db, { companyId, agentId, issueId, stepRunId, heartbeatId: hb0 });
  const file = path.join(root, `${randomUUID()}-content.json`);
  const bytes0 = Buffer.from(JSON.stringify({ v: 0, pad: "a".repeat(128) }));
  await writeFile(file, bytes0);
  const created = await workProductService(db).createForIssue(issueId, companyId, {
    type: selector.type, provider: "local_file", title: selector.title, status: "active", createdByRunId: hb0, metadata: { path: file },
  });
  const productId = created!.id;
  const productRow = async () => (await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, productId)))[0]!;
  const setAttempt = (next: { gen?: number; retry?: number; iter?: number }) =>
    db.update(workflowStepRuns).set({
      ...(next.gen !== undefined ? { executionGeneration: next.gen } : {}),
      ...(next.retry !== undefined ? { retryCount: next.retry } : {}),
      ...(next.iter !== undefined ? { iterationIndex: next.iter } : {}),
    }).where(eq(workflowStepRuns.id, stepRunId));
  const select = async () => {
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    return selectCheckpointStepOwnedWorkProduct(db, {
      scope: { companyId, workflowRunId: runId, stepId: "build", selector },
      run: run!,
      step: step!,
    });
  };
  return { companyId, agentId, missionId, workflowId, runId, issueId, stepRunId, hb0, file, bytes0, productId, productRow, setAttempt, select };
}

describe("P0-65e Wave 5a N7 same-generation retry/iteration staleness fence", () => {
  it("1. rejects same-generation earlier-retry artifact and writes no checkpointArtifactAdoption", async () => {
    const w = await seedWorkflow({ gen: 0, retry: 0, iter: 0 });
    await w.setAttempt({ retry: 1 });
    await expect(w.select()).rejects.toThrow("workproduct_selector_stale_producer");
    expect((await w.productRow()).metadata?.checkpointArtifactAdoption).toBeUndefined();
  });

  it("2. rejects same-generation earlier-iteration artifact and writes no checkpointArtifactAdoption", async () => {
    const w = await seedWorkflow({ gen: 0, retry: 0, iter: 0 });
    await w.setAttempt({ iter: 1 });
    await expect(w.select()).rejects.toThrow("workproduct_selector_stale_producer");
    expect((await w.productRow()).metadata?.checkpointArtifactAdoption).toBeUndefined();
  });

  it("3. rejects future-generation artifact when step executionGeneration is behind", async () => {
    const w = await seedWorkflow({ gen: 2, retry: 0, iter: 0 });
    await w.setAttempt({ gen: 1 });
    await expect(w.select()).rejects.toThrow("workproduct_selector_stale_producer");
    expect((await w.productRow()).metadata?.checkpointArtifactAdoption).toBeUndefined();
  });

  it("4. accepts same-generation current-attempt artifact after restamp/reseal and persists v2 adoption", async () => {
    const w = await seedWorkflow({ gen: 0, retry: 0, iter: 0 });
    await w.setAttempt({ retry: 1 });
    await expect(w.select()).rejects.toThrow("workproduct_selector_stale_producer");

    const hb1 = randomUUID();
    await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.issueId, stepRunId: w.stepRunId, heartbeatId: hb1, status: "running" });
    const bytes1 = Buffer.from(JSON.stringify({ v: 1, retry: 1, pad: "b".repeat(128) }));
    await writeFile(w.file, bytes1);
    await workProductService(db).restampProducer(w.productId, hb1, { path: w.file });

    const selected = await w.select();
    expect(selected.product.id).toBe(w.productId);
    expect(selected.producer).toMatchObject({
      executionGeneration: 0, retryCount: 1, iterationIndex: 0,
      heartbeatRunId: hb1, sha256: sha(bytes1), byteSize: bytes1.length,
    });
    const stored = await w.productRow();
    expect(stored.metadata?.checkpointArtifactAdoption).toMatchObject({
      schemaVersion: "workflow.checkpoint-artifact-adoption.v2",
      adoptedByCheckpointModel: true,
      companyId: w.companyId, missionId: w.missionId, workflowRunId: w.runId, stepRunId: w.stepRunId,
      executionGeneration: 0, retryCount: 1, iterationIndex: 0, adoptingExecutionGeneration: 0,
      sha256: sha(bytes1), byteSize: bytes1.length,
    });
  });

  it("5. preserves cross-generation adoption of earlier-generation artifact", async () => {
    const w = await seedWorkflow({ gen: 0, retry: 0, iter: 0 });
    await w.setAttempt({ gen: 1 });
    const selected = await w.select();
    expect(selected.product.id).toBe(w.productId);
    expect(selected.producer.executionGeneration).toBe(0);
    const stored = await w.productRow();
    expect(stored.metadata?.checkpointArtifactAdoption).toMatchObject({
      schemaVersion: "workflow.checkpoint-artifact-adoption.v2",
      executionGeneration: 0, retryCount: 0, iterationIndex: 0, adoptingExecutionGeneration: 1,
      sha256: sha(w.bytes0), byteSize: w.bytes0.length,
    });
  });

  it("6. keeps owner-promoted delegated artifact path unaffected under default workproduct-same-run selector", async () => {
    const prevFlag = process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED;
    const prevCanary = process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS;
    delete process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED;
    delete process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS;
    try {
      const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID();
      const sourceIssueId = randomUUID(), unblockIssueId = randomUUID(), workflowId = randomUUID();
      const runId = randomUUID(), stepRunId = randomUUID();
      const delegatedHeartbeatId = randomUUID(), originalHeartbeatId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Promo Co", issuePrefix: companyId.slice(0, 8), workProductRoot: root });
      await db.insert(agents).values({ id: agentId, companyId, name: "Owner", status: "active" });
      await db.insert(missions).values({ id: missionId, companyId, title: "Promo Mission", ownerAgentId: agentId, status: "active" });
      await db.insert(issues).values([
        { id: sourceIssueId, companyId, missionId, title: "Build" },
        { id: unblockIssueId, companyId, missionId, title: "[Unblock] Build" },
      ]);
      await db.insert(workflowDefinitions).values({
        id: workflowId, companyId, name: "promo-wf",
        stepsJson: [{ id: "build", name: "Build", type: "agent", agentId, dependencies: [] }],
      });
      await db.insert(workflowRuns).values({ id: runId, companyId, missionId, workflowId, status: "running", triggeredBy: "board" });
      await db.insert(workflowStepRuns).values({
        id: stepRunId, workflowRunId: runId, stepId: "build", issueId: sourceIssueId,
        status: "completed", executionGeneration: 3, startedAt: new Date("2026-01-01"),
      });
      await db.insert(heartbeatRuns).values([
        { id: delegatedHeartbeatId, companyId, agentId, issueId: unblockIssueId, status: "succeeded", startedAt: new Date("2026-01-01T02:00:00Z") },
        { id: originalHeartbeatId, companyId, agentId, issueId: sourceIssueId, workflowStepRunId: stepRunId,
          workflowExecutionGeneration: 0, status: "failed", startedAt: new Date("2026-01-01T01:00:00Z") },
      ]);
      const file = path.join(root, `${randomUUID()}-promo.json`);
      await writeFile(file, '{"promoted":true}');
      const product = await workProductService(db).createForIssue(sourceIssueId, companyId, {
        provider: "local_file", type: selector.type, title: selector.title, status: "active", metadata: { path: file },
      });
      const [row] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, product!.id));
      await db.update(issueWorkProducts).set({
        createdByRunId: delegatedHeartbeatId,
        metadata: {
          ...row!.metadata,
          workflowProducer: {
            schemaVersion: "workflow.delegated-work-product-producer.v1",
            kind: "mission_owner_unblock_source",
            companyId, missionId, sourceIssueId, delegatedFromIssueId: unblockIssueId,
            heartbeatRunId: delegatedHeartbeatId, executionGeneration: null,
          },
        },
      }).where(eq(issueWorkProducts.id, product!.id));
      await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, runId));

      const promoted = await promoteDelegatedProducerProvenance(db, {
        companyId, workflowRunId: runId, producerStepId: "build", productId: product!.id,
        actor: { actorType: "board", actorId: "local-board" },
      });
      expect(promoted).toMatchObject({ status: "promoted", fromGeneration: 3 });

      const selected = await selectSameRunWorkProduct(db, {
        companyId, workflowRunId: runId, stepId: "build", selector,
      });
      expect(selected.product.id).toBe(product!.id);
      expect(selected.producer.executionGeneration).toBe(3);
      expect(selected.product.metadata?.workflowProducerPromotion).toMatchObject({
        fromGeneration: 3, delegatedHeartbeatRunId: delegatedHeartbeatId,
      });
    } finally {
      if (prevFlag !== undefined) process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED = prevFlag;
      else delete process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED;
      if (prevCanary !== undefined) process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS = prevCanary;
      else delete process.env.PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS;
    }
  });
});
