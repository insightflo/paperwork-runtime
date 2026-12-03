import "./helpers/workflow-control-node-boundary.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb, heartbeatRuns, missions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { genericProducerFixture } from "./helpers/generic-producer-rebind-fixture.js";
import { seedWorld } from "./helpers/workflow-seed-world.js";
import { selectSameRunWorkProduct } from "../services/workflow/workproduct-same-run.js";
import { ensureWorkflowStepRunRecords } from "../services/workflow/workflow-step-materialization.js";
import { pinWorkProductForStep } from "../services/workflow/workflow-output-binding.js";

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: ReturnType<typeof createDb>, root: string;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("generic-boundaries-"); db = createDb(temp.connectionString);
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "generic-boundaries-")));
}, 60000);
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); await rm(root, { recursive: true, force: true }); });

it("adopts inside a nested consumer transaction via CAS with zero rebind events", async () => {
  const f = await genericProducerFixture(db, root);
  const selected = await db.transaction(tx => tx.transaction(nested =>
    selectSameRunWorkProduct(nested as unknown as typeof db, f.scope)));
  expect(selected.product.id).toBe(f.product.id);
  expect(await f.events()).toEqual([]);
  const metadata = (await f.read()).metadata!;
  expect(metadata.workflowProducerRebind).toBeUndefined();
  expect(metadata.checkpointArtifactAdoption).toMatchObject({ executionGeneration: 1, adoptingExecutionGeneration: 3 });
});
it("adopts inside a consumer transaction in one attempt with zero rollbacks", async () => {
  const f = await genericProducerFixture(db, root);
  let attempts = 0;
  await db.transaction(async tx => {
    attempts++;
    const [consumer] = await tx.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, f.consumerId));
    expect(consumer.metadata).toEqual({});
    await tx.update(workflowStepRuns).set({ metadata: { committedAttempt: attempts } }).where(eq(workflowStepRuns.id, f.consumerId));
    await selectSameRunWorkProduct(tx as unknown as typeof db, f.scope);
  });
  expect(attempts).toBe(1); expect(await f.events()).toEqual([]);
  expect((await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, f.consumerId)))[0].metadata).toEqual({ committedAttempt: 1 });
});
it("concurrent transaction consumers share one adoption marker and one frozen pin", async () => {
  const f = await genericProducerFixture(db, root);
  expect(await Promise.all([f.resolve(), f.resolve()])).toEqual([{ input: f.file }, { input: f.file }]);
  expect(await f.events()).toEqual([]); expect(await f.pins()).toHaveLength(1);
  expect((await f.read()).metadata!.checkpointArtifactAdoption).toMatchObject({ executionGeneration: 1, adoptingExecutionGeneration: 3 });
});
it("fails closed when heartbeat workflowExecutionGeneration drifts from producer proof", async () => {
  const f = await genericProducerFixture(db, root);
  await db.update(heartbeatRuns).set({ workflowExecutionGeneration: 99 }).where(eq(heartbeatRuns.id, f.heartbeatId));
  await expect(f.select()).rejects.toThrow("workproduct_selector_heartbeat_mismatch");
  expect(await f.events()).toEqual([]);
});
it("allows completed-mission valid gen-0 seed reuse while rejecting retryCount mismatch fail-closed", async () => {
  const f = await seedWorld(db, root);
  await db.update(workflowStepRuns).set({ executionGeneration: 1 }).where(eq(workflowStepRuns.id, f.sourceStep.id));
  const target = await f.admit(); expect(target.missionId).toBe(f.revision.id);
  expect(await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, f.sourceRun.id))).toEqual([]);
  const f2 = await seedWorld(db, root);
  await db.update(workflowStepRuns).set({ executionGeneration: 1, retryCount: 2 }).where(eq(workflowStepRuns.id, f2.sourceStep.id));
  await expect(f2.admit()).rejects.toThrow("workflow_seed_source_provenance_invalid");
});
it("admits a seed via checkpoint adoption with zero rebind events", async () => {
  const f = await seedWorld(db, root);
  await db.update(missions).set({ status: "active" }).where(eq(missions.id, f.sourceMission.id));
  await db.update(workflowStepRuns).set({ executionGeneration: 1 }).where(eq(workflowStepRuns.id, f.sourceStep.id));
  const target = await f.admit(); expect(target.missionId).toBe(f.revision.id);
  const events = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, f.sourceRun.id));
  expect(events.filter(e => e.reason === "automatic_producer_provenance_rebind")).toEqual([]);
});
it("materializes and pins a seed after releasing target run locks before source issuance", async () => {
  const f = await seedWorld(db, root), target = await f.admit();
  await db.update(missions).set({ status: "active" }).where(eq(missions.id, f.sourceMission.id));
  await db.update(workflowStepRuns).set({ executionGeneration: 1 }).where(eq(workflowStepRuns.id, f.sourceStep.id));
  await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, target.id));
  const result = await ensureWorkflowStepRunRecords(db, { runId: target.id, steps: f.steps,
    buildMetadata: () => ({}), syncControls: async (_db, rows) => rows });
  expect(result.kind).toBe("ready");
  const consumer = (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, target.id)))
    .find(s => s.stepId === "use")!;
  await expect(pinWorkProductForStep(db, { companyId: f.companyId, workflowRunId: target.id,
    consumerStepRunId: consumer.id, referencedStepId: "write", workProductId: f.product.id })).resolves.toEqual({ kind: "pinned" });
});
