import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { agentWakeupRequests, createDb, issueWorkProducts, issues, workflowDefinitions, workflowRunDefinitions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedReplacement } from "./helpers/replacement-scenario.js";
import { admitReplacement } from "../services/workflow/replacement-admission.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { workProductService } from "../services/work-products.js";
import { setWorkflowToolStepExecutor, syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import * as automatic from "../services/workflow/automatic-producer-rebind.js";
import { ProducerRebindRequired } from "../services/workflow/automatic-producer-rebind.js";
import { DeferredProducerRebindDispatch } from "../services/workflow/tool-dispatch-failure.js";
import { buildExecutionDefinitionPayload, hashExecutionDefinitionPayload,
  type ExecutionDefinitionProvenance } from "../services/workflow/execution-definition-codec.js";
import type { Db } from "@paperclipai/db";

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
const roots: string[] = [];
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("nonowner-rebind-deferral-");
  db = createDb(temp.connectionString);
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); setWorkflowToolStepExecutor(null); });
afterAll(async () => {
  setWorkflowToolStepExecutor(null);
  await db?.$client.end();
  await temp?.cleanup();
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const seeded = await seedReplacement(db);
  roots.push(seeded.tempRoot);
  const target = (await admitReplacement(db, seeded.input, seeded.actor)).run;
  const args = { source: "{$steps.write.workProductPath}" };
  const steps = [
    { id: "write", name: "Write", type: "agent", agentId: seeded.ownerAgentId, dependencies: [], graphWorkProductRequired: false },
    { id: "consume", name: "Consume", type: "tool", agentId: "", dependencies: ["write"], graphWorkProductRequired: false,
      toolNames: ["consume-product"], toolArgs: args,
      workProductSelectors: { write: { type: "document", title: "content.json" } } },
  ];
  await db.update(workflowDefinitions).set({ stepsJson: steps }).where(eq(workflowDefinitions.id, seeded.run.workflowId));
  const [snapshot] = await db.select().from(workflowRunDefinitions).where(eq(workflowRunDefinitions.workflowRunId, target.id));
  const payload = buildExecutionDefinitionPayload({ companyId: seeded.companyId, workflowRunId: target.id,
    executionMode: "static_dag", steps, provenance: snapshot.provenance as ExecutionDefinitionProvenance });
  await db.update(workflowRunDefinitions).set({ steps, definitionHash: hashExecutionDefinitionPayload(payload) })
    .where(eq(workflowRunDefinitions.workflowRunId, target.id));
  const [targetBefore] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, target.id));
  await db.update(workflowRuns).set({
    status: "running", startedAt: new Date(), completedAt: null,
    metadata: {
      ...(targetBefore.metadata ?? {}),
      replacementStart: {
        schemaVersion: 1,
        authorityId: targetBefore.metadata?.replacementAuthorityId,
        authorityVersion: 0,
        deliveredAt: new Date().toISOString(),
      },
    },
  }).where(eq(workflowRuns.id, target.id));
  const issueId = randomUUID();
  await db.insert(issues).values({ id: issueId, companyId: seeded.companyId, missionId: seeded.mission.id,
    assigneeAgentId: seeded.ownerAgentId, title: "Replacement producer", status: "done" });
  const [producer] = await db.insert(workflowStepRuns).values({ workflowRunId: target.id, stepId: "write",
    issueId, status: "completed", executionGeneration: 1, startedAt: new Date("2026-01-01"),
    completedAt: new Date("2026-01-01") }).returning();
  const admitted = await admittedProducer(db, { companyId: seeded.companyId, agentId: seeded.ownerAgentId,
    issueId, stepRunId: producer.id, heartbeatId: randomUUID() });
  await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: new Date() })
    .where(eq(agentWakeupRequests.id, admitted.wakeId));
  const dir = await mkdtemp(path.join(os.tmpdir(), "nonowner-rebind-product-"));
  roots.push(dir);
  const file = path.join(dir, "content.json");
  await writeFile(file, "{}");
  const product = await workProductService(db).createForIssue(issueId, seeded.companyId, {
    provider: "local_file", type: "document", title: "content.json", status: "active",
    createdByRunId: admitted.heartbeatId, metadata: { path: file },
  });
  if (!product) throw new Error("fixture product was not created");
  await db.update(workflowStepRuns).set({ executionGeneration: 4 }).where(eq(workflowStepRuns.id, producer.id));
  const [consumer] = await db.insert(workflowStepRuns).values({ workflowRunId: target.id, stepId: "consume",
    issueId: null, status: "pending", executionGeneration: 4, metadata: {} }).returning();
  const executor = vi.fn().mockResolvedValue({ accepted: true });
  setWorkflowToolStepExecutor(executor);
  const read = async () => ({
    consumer: (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, consumer.id)))[0],
    product: (await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, product.id)))[0],
    events: (await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, target.id)))
      .filter(event => event.reason === "automatic_producer_provenance_rebind"),
  });
  return { seeded, target, producer, consumer, product, file, args, executor, read };
}

it("non-owner resumed replacement defers stale producer rebind, issues once outside the transaction, and queues on one retry", async () => {
  const f = await fixture();
  const issuer = vi.spyOn(automatic, "issueAutomaticProducerRebind");
  await syncWorkflowRunState(db, f.target.id);
  const after = await f.read();
  expect(issuer).toHaveBeenCalledTimes(1);
  expect(issuer.mock.calls[0]?.[0]).toBe(db);
  expect(after.consumer.metadata?.ownerToolRetry).toBeUndefined();
  expect(after.consumer.status).toBe("running");
  expect(after.consumer.lastDispatchErrorSummary).toBeNull();
  expect(after.consumer.metadata.toolQueue).toMatchObject({ status: "queued" });
  expect(after.consumer.metadata.toolInvocation).toMatchObject({ args: { source: f.file } });
  expect(after.product.metadata?.workflowProducerRebind).toMatchObject({
    fromGeneration: 1, reboundAtGeneration: 4, reason: "automatic_producer_provenance_rebind",
  });
  expect(after.events).toHaveLength(1);
  expect(f.executor).not.toHaveBeenCalled();
}, 30_000);

it("non-owner deferred issuance conflict fails closed once with truthful issuance-failed diagnostics", async () => {
  const f = await fixture();
  await writeFile(f.file, "changed bytes");
  const issuer = vi.spyOn(automatic, "issueAutomaticProducerRebind");
  await syncWorkflowRunState(db, f.target.id);
  const after = await f.read();
  expect(issuer).toHaveBeenCalledTimes(1);
  expect(after.consumer.status).toBe("failed");
  expect(after.consumer.lastDispatchErrorSummary).toBe("workproduct_selector_stale_producer");
  expect(after.consumer.metadata.toolInvocation).toMatchObject({
    dispatchError: "workproduct_selector_stale_producer",
    producerRebindDiagnostic: {
      schemaVersion: "workflow.producer-rebind-diagnostic.v1",
      outcome: "issuance-failed",
      conflictReason: "producer_rebind_bytes_changed",
      scope: { companyId: f.seeded.companyId, workflowRunId: f.target.id, producerStepId: "write", productId: f.product.id },
    },
  });
  expect(after.product.metadata?.workflowProducerRebind).toBeUndefined();
  expect(after.events).toHaveLength(0);
  expect(f.executor).not.toHaveBeenCalled();
}, 30_000);

it("matchesStep fences stale generation/request drift and issuer remains forbidden inside a transaction", async () => {
  const scope = { companyId: randomUUID(), workflowRunId: randomUUID(), producerStepId: "write", productId: randomUUID(),
    selector: { type: "document" as const, title: "content.json" } };
  const request = new ProducerRebindRequired(scope);
  const stepRun = { id: randomUUID(), executionGeneration: 4, lastDispatchRequestId: null, metadata: {} };
  const deferred = new DeferredProducerRebindDispatch(request, { db: db as Db, step: {} as never,
    stepRun: stepRun as never, now: new Date(), requestId: "request", toolName: "tool", args: {}, error: request }, {});
  expect(deferred.matchesStep(stepRun as never)).toBe(true);
  expect(deferred.matchesStep({ ...stepRun, executionGeneration: 5 } as never)).toBe(false);
  expect(deferred.matchesStep({ ...stepRun, lastDispatchRequestId: "other" } as never)).toBe(false);
  expect(deferred.diagnostic.outcome).toBe("deferred-for-issuance");
  await db.transaction(async tx => {
    await expect(automatic.issueAutomaticProducerRebind(tx as unknown as Db, request)).rejects.toBe(request);
  });
});
