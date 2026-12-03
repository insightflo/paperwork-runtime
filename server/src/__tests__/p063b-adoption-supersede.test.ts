import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, instanceSettings, issues, issueWorkProducts,
  missions, workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { selectCheckpointStepOwnedWorkProduct } from "../services/workflow/checkpoint-artifact-adoption.js";
import { selectSameRunWorkProduct } from "../services/workflow/workproduct-same-run.js";
import { workProductService } from "../services/work-products.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;
let root = "";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const selector = { type: "artifact", title: "content.json" } as const;

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p063b-supersede-");
  db = createDb(embedded.connectionString);
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
  root = await mkdtemp(path.join(os.tmpdir(), "p063b-supersede-"));
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await embedded?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
});

async function seedWorkflow(opts: { gen?: number; retry?: number; iter?: number; withMission?: boolean } = {}) {
  const gen = opts.gen ?? 0, retryCount = opts.retry ?? 0, iterationIndex = opts.iter ?? 0;
  const companyId = randomUUID(), agentId = randomUUID(), workflowId = randomUUID();
  const missionId = opts.withMission === false ? null : randomUUID();
  const runId = randomUUID(), issueId = randomUUID(), stepRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P063b Co", issuePrefix: companyId.slice(0, 8), workProductRoot: root });
  await db.insert(agents).values({
    id: agentId, companyId, name: "P063b Agent", status: "active", role: "engineer",
    adapterType: "codex_local", adapterConfig: { cwd: root }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } },
  });
  if (missionId) {
    await db.insert(missions).values({ id: missionId, companyId, title: "P063b Mission", ownerAgentId: agentId, status: "active" });
  }
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, name: "p063b-wf",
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
    type: "artifact", provider: "local_file", title: "content.json", status: "active", createdByRunId: hb0, metadata: { path: file },
  });
  const productRow = async () => (await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, created!.id)))[0]!;
  const select = async () => {
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    return selectCheckpointStepOwnedWorkProduct(db, { scope: { companyId, workflowRunId: runId, stepId: "build", selector }, run: run!, step: step! });
  };
  const promoteAndReseal = async (next: { gen: number; retry?: number; iter?: number; bytes: Buffer }) => {
    await db.update(workflowStepRuns).set({
      executionGeneration: next.gen, retryCount: next.retry ?? 0, iterationIndex: next.iter ?? 0,
    }).where(eq(workflowStepRuns.id, stepRunId));
    const hb1 = randomUUID();
    await admittedProducer(db, { companyId, agentId, issueId, stepRunId, heartbeatId: hb1 });
    await writeFile(file, next.bytes);
    await workProductService(db).restampProducer(created!.id, hb1, { path: file });
    return hb1;
  };
  return { companyId, agentId, missionId, runId, issueId, stepRunId, hb0, file, bytes0, productId: created!.id, productRow, select, promoteAndReseal };
}

describe("P0-63b stale-gen adoption supersede CAS & missionId:null support", () => {
  it("supersedes stale gen-0 v2 adoption (rustyfiles 90cea030) to sealed gen-1 and reuses thereafter", async () => {
    const w = await seedWorkflow({ gen: 0 });
    await w.select();
    const staleGen0 = (await w.productRow()).metadata?.checkpointArtifactAdoption as Record<string, unknown>;
    expect(staleGen0).toMatchObject({ executionGeneration: 0, adoptingExecutionGeneration: 0, sha256: sha(w.bytes0) });

    const bytes1 = Buffer.from(JSON.stringify({ v: 1, pad: "b".repeat(256) }));
    await w.promoteAndReseal({ gen: 1, iter: 1, bytes: bytes1 });
    const sealedMeta = (await w.productRow()).metadata!;
    await db.update(issueWorkProducts).set({
      metadata: { ...sealedMeta, checkpointArtifactAdoption: staleGen0 },
    }).where(eq(issueWorkProducts.id, w.productId));

    const first = await w.select();
    expect(first.producer).toMatchObject({ executionGeneration: 1, iterationIndex: 1, sha256: sha(bytes1), byteSize: bytes1.length });
    const afterSupersede = await w.productRow();
    const adopted1 = afterSupersede.metadata?.checkpointArtifactAdoption as Record<string, unknown>;
    expect(adopted1).toMatchObject({
      schemaVersion: "workflow.checkpoint-artifact-adoption.v2",
      executionGeneration: 1, iterationIndex: 1, adoptingExecutionGeneration: 1,
      sha256: sha(bytes1), byteSize: bytes1.length, artifactUpdatedAt: afterSupersede.updatedAt.toISOString(),
    });

    const second = await w.select();
    expect(second.product.id).toBe(w.productId);
    expect((await w.productRow()).metadata?.checkpointArtifactAdoption).toEqual(adopted1);
  });

  it("supersedes stale v1 adoption (artifactUpdatedAt 5s older) to gen-1 v2 adoption", async () => {
    const w = await seedWorkflow({ gen: 0 });
    const bytes1 = Buffer.from(JSON.stringify({ v: 1, v1Supersede: true }));
    await w.promoteAndReseal({ gen: 1, iter: 1, bytes: bytes1 });
    const row = await w.productRow();
    const staleV1 = {
      schemaVersion: "workflow.checkpoint-artifact-adoption.v1",
      adoptedByCheckpointModel: true,
      artifactUpdatedAt: new Date(row.updatedAt.getTime() - 5_000).toISOString(),
      producerStepId: "build",
      adoptedAt: new Date(row.updatedAt.getTime() - 4_000).toISOString(),
      workflowRunId: w.runId,
      stepRunId: w.stepRunId,
      sha256: sha(w.bytes0),
      byteSize: w.bytes0.length,
    };
    await db.update(issueWorkProducts).set({
      metadata: { ...row.metadata, checkpointArtifactAdoption: staleV1 },
    }).where(eq(issueWorkProducts.id, w.productId));

    await w.select();
    const after = await w.productRow();
    expect(after.metadata?.checkpointArtifactAdoption).toMatchObject({
      schemaVersion: "workflow.checkpoint-artifact-adoption.v2",
      executionGeneration: 1, iterationIndex: 1, adoptingExecutionGeneration: 1,
      sha256: sha(bytes1), byteSize: bytes1.length,
    });
  });

  it("fails closed on disk tamper, non-monotonic regression, cross-run adoption, and unsealed producer", async () => {
    // 1. Same-gen disk tamper -> bytes_mismatch before supersede
    const tampered = await seedWorkflow({ gen: 0 });
    await tampered.select();
    const stale0 = (await tampered.productRow()).metadata?.checkpointArtifactAdoption;
    const bytes1 = Buffer.from(JSON.stringify({ v: 1, valid: true }));
    await tampered.promoteAndReseal({ gen: 1, iter: 1, bytes: bytes1 });
    await db.update(issueWorkProducts).set({
      metadata: { ...(await tampered.productRow()).metadata, checkpointArtifactAdoption: stale0 },
    }).where(eq(issueWorkProducts.id, tampered.productId));
    await writeFile(tampered.file, Buffer.from("tampered-after-seal"));
    await expect(tampered.select()).rejects.toThrow("workproduct_selector_checkpoint_adoption_bytes_mismatch");

    // 2. Non-monotonic same-gen regression: stored (iter=2, retry=0) vs incoming (iter=1, retry=1)
    const regress = await seedWorkflow({ gen: 1, iter: 1, retry: 1 });
    await regress.select();
    const regRow = await regress.productRow();
    const regAdoption = regRow.metadata?.checkpointArtifactAdoption as Record<string, unknown>;
    await db.update(issueWorkProducts).set({
      metadata: { ...regRow.metadata, checkpointArtifactAdoption: { ...regAdoption, iterationIndex: 2, retryCount: 0 } },
    }).where(eq(issueWorkProducts.id, regress.productId));
    await expect(regress.select()).rejects.toThrow("workproduct_selector_checkpoint_adoption_identity_mismatch");

    // 3. Cross-run / cross-mission stored adoption -> identity_mismatch
    const crossRun = await seedWorkflow({ gen: 1, iter: 1 });
    await crossRun.select();
    const crossRow = await crossRun.productRow();
    const crossAdoption = crossRow.metadata?.checkpointArtifactAdoption as Record<string, unknown>;
    await db.update(issueWorkProducts).set({
      metadata: { ...crossRow.metadata, checkpointArtifactAdoption: { ...crossAdoption, workflowRunId: randomUUID(), missionId: randomUUID() } },
    }).where(eq(issueWorkProducts.id, crossRun.productId));
    await expect(crossRun.select()).rejects.toThrow("workproduct_selector_checkpoint_adoption_identity_mismatch");

    // 4. Unsealed producer (no workflowProducer.sha256) NEVER supersedes stale adoption
    const unsealed = await seedWorkflow({ gen: 0 });
    await unsealed.select();
    const staleUnsealed = (await unsealed.productRow()).metadata?.checkpointArtifactAdoption;
    const unsealedBytes1 = Buffer.from(JSON.stringify({ v: 1, unsealed: true }));
    const hb1 = await unsealed.promoteAndReseal({ gen: 1, iter: 1, bytes: unsealedBytes1 });
    const unsealedMeta = (await unsealed.productRow()).metadata!;
    const producerNoHash = { ...(unsealedMeta.workflowProducer as Record<string, unknown>) };
    delete producerNoHash.sha256;
    delete producerNoHash.byteSize;
    await db.update(issueWorkProducts).set({
      createdByRunId: hb1,
      metadata: { ...unsealedMeta, workflowProducer: producerNoHash, checkpointArtifactAdoption: staleUnsealed },
    }).where(eq(issueWorkProducts.id, unsealed.productId));
    await expect(unsealed.select()).rejects.toThrow("workproduct_selector_checkpoint_adoption_bytes_mismatch");
    expect((await unsealed.productRow()).metadata?.checkpointArtifactAdoption).toEqual(staleUnsealed);
  });

  it("adopts mission-less (missionId: null) runs when PAPERCLIP_CHECKPOINT_MODEL_ENABLED=1 and stays off when unset", async () => {
    const prevFlag = process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED;
    try {
      delete process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED;
      const off = await seedWorkflow({ gen: 0, withMission: false });
      const offRes = await selectSameRunWorkProduct(db, { companyId: off.companyId, workflowRunId: off.runId, stepId: "build", selector });
      expect(offRes.product.id).toBe(off.productId);
      expect((await off.productRow()).metadata?.checkpointArtifactAdoption).toBeUndefined();

      process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED = "1";
      const on = await seedWorkflow({ gen: 0, withMission: false });
      const onRes = await selectSameRunWorkProduct(db, { companyId: on.companyId, workflowRunId: on.runId, stepId: "build", selector });
      expect(onRes.product.id).toBe(on.productId);
      const adopted = (await on.productRow()).metadata?.checkpointArtifactAdoption as Record<string, unknown>;
      expect(adopted).toMatchObject({
        schemaVersion: "workflow.checkpoint-artifact-adoption.v2",
        missionId: null, workflowRunId: on.runId, stepRunId: on.stepRunId,
        sha256: sha(on.bytes0), byteSize: on.bytes0.length,
      });

      const onReuse = await selectSameRunWorkProduct(db, { companyId: on.companyId, workflowRunId: on.runId, stepId: "build", selector });
      expect(onReuse.product.id).toBe(on.productId);
      expect((await on.productRow()).metadata?.checkpointArtifactAdoption).toEqual(adopted);
    } finally {
      if (prevFlag === undefined) delete process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED;
      else process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED = prevFlag;
    }
  });
});
