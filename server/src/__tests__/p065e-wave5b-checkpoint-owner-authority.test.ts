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
import { promoteDelegatedProducerProvenance } from "../services/workflow/producer-provenance-rebind.js";
import { issueProducerRebind } from "../services/workflow/producer-rebind-issuance.js";
import { readWorkProductSelectorDiagnostic } from "../services/workflow/workproduct-same-run.js";
import { isAdoptProducerEditsEligible } from "../services/missions/owner-action-class-cap.js";
import { workProductService } from "../services/work-products.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;
let root = "";
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const selector = { type: "document", title: "report.json" } as const;

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p065e-w5b-auth-");
  db = createDb(embedded.connectionString);
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
  root = await mkdtemp(path.join(os.tmpdir(), "p065e-w5b-auth-"));
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await embedded?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
});

async function seedRun(opts: { gen?: number; retry?: number; iter?: number; unblock?: boolean } = {}) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID();
  const runId = randomUUID(), stepRunId = randomUUID(), sourceIssueId = randomUUID();
  const unblockIssueId = opts.unblock ? randomUUID() : null;
  await db.insert(companies).values({ id: companyId, name: "W5b Co", issuePrefix: companyId.slice(0, 8), workProductRoot: root });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Owner", status: "active", role: "engineer",
    adapterType: "codex_local", adapterConfig: { cwd: root }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } },
  });
  await db.insert(missions).values({ id: missionId, companyId, title: "W5b Mission", ownerAgentId: agentId, status: "active" });
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId, name: "w5b-wf",
    stepsJson: [{ id: "report", name: "Report", type: "agent", agentId, dependencies: [] }],
  });
  await db.insert(workflowRuns).values({ id: runId, companyId, missionId, workflowId, status: "running", input: {}, triggeredBy: agentId });
  await db.insert(issues).values({
    id: sourceIssueId, companyId, missionId, assigneeAgentId: agentId, title: "Report", originKind: "workflow_execution", status: "done",
  });
  if (unblockIssueId) {
    await db.insert(issues).values({
      id: unblockIssueId, companyId, missionId, assigneeAgentId: agentId, title: "[Unblock] Report",
      originKind: "mission_main_executor_unblock", originId: sourceIssueId, status: "in_progress",
    });
  }
  await db.insert(workflowStepRuns).values({
    id: stepRunId, workflowRunId: runId, stepId: "report", issueId: sourceIssueId, status: "completed",
    executionGeneration: opts.gen ?? 0, retryCount: opts.retry ?? 0, iterationIndex: opts.iter ?? 0,
  });
  const select = async (selectOpts?: { pinnedId?: string }) => {
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    return selectCheckpointStepOwnedWorkProduct(db, {
      scope: { companyId, workflowRunId: runId, stepId: "report", selector, ...(selectOpts?.pinnedId ? { pinnedId: selectOpts.pinnedId } : {}) },
      run: run!,
      step: step!,
    });
  };
  return { companyId, agentId, missionId, workflowId, runId, stepRunId, sourceIssueId, unblockIssueId, select };
}

describe("P0-65e Wave 5b-1 checkpoint adoption owner authority parity", () => {
  it("1. workflowProducerPromotion: adopts valid promoted product, rejects tamper with diagnostic, rejects wrong delegatedFromIssueId", async () => {
    const w = await seedRun({ gen: 3, unblock: true });
    const delegatedHb = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: delegatedHb, companyId: w.companyId, agentId: w.agentId, issueId: w.unblockIssueId, status: "succeeded",
    });
    const file = path.join(root, `${randomUUID()}-promo.json`);
    const bytes = '{"promoted":true}';
    await writeFile(file, bytes);
    const created = await workProductService(db).createForIssue(w.sourceIssueId, w.companyId, {
      provider: "local_file", type: selector.type, title: selector.title, status: "active", metadata: { path: file },
    });
    const [row] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, created!.id));
    await db.update(issueWorkProducts).set({
      createdByRunId: delegatedHb,
      metadata: {
        ...row!.metadata,
        workflowProducer: {
          schemaVersion: "workflow.delegated-work-product-producer.v1",
          kind: "mission_owner_unblock_source",
          companyId: w.companyId, missionId: w.missionId,
          sourceIssueId: w.sourceIssueId, delegatedFromIssueId: w.unblockIssueId,
          heartbeatRunId: delegatedHb, executionGeneration: null,
        },
      },
    }).where(eq(issueWorkProducts.id, created!.id));
    await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, w.runId));
    await promoteDelegatedProducerProvenance(db, {
      companyId: w.companyId, workflowRunId: w.runId, producerStepId: "report", productId: created!.id,
      actor: { actorType: "mission_owner", actorId: w.agentId },
    });
    await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, w.runId));
    await db.update(workflowStepRuns).set({ executionGeneration: 5 }).where(eq(workflowStepRuns.id, w.stepRunId));

    const selected = await w.select();
    expect(selected.product.id).toBe(created!.id);
    expect(selected.producer.executionGeneration).toBe(3);

    await writeFile(file, '{"tampered":true}');
    let tamperErr: unknown;
    try { await w.select(); } catch (err) { tamperErr = err; }
    expect(tamperErr).toBeInstanceOf(Error);
    expect((tamperErr as Error).message).toBe("workproduct_selector_promotion_bytes_mismatch");
    expect(readWorkProductSelectorDiagnostic(tamperErr)).toMatchObject({
      kind: "bytes_mismatch", sha256Mismatch: true, sealedSha256: sha(bytes),
    });

    await writeFile(file, bytes);
    const [afterTamper] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, created!.id));
    await db.update(issueWorkProducts).set({
      metadata: {
        ...afterTamper!.metadata,
        workflowProducerPromotion: {
          ...(afterTamper!.metadata!.workflowProducerPromotion as Record<string, unknown>),
          delegatedFromIssueId: w.sourceIssueId,
        },
      },
    }).where(eq(issueWorkProducts.id, created!.id));
    await expect(w.select()).rejects.toThrow("workproduct_selector_heartbeat_mismatch");
  });

  it("2. direct mission_main_executor_unblock delegation: adopts valid product and rejects disk tamper", async () => {
    const w = await seedRun({ gen: 1, unblock: true });
    const delegatedHb = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: delegatedHb, companyId: w.companyId, agentId: w.agentId, issueId: w.unblockIssueId, status: "succeeded",
    });
    await db.update(issues).set({ checkoutRunId: delegatedHb }).where(eq(issues.id, w.unblockIssueId!));
    const file = path.join(root, `${randomUUID()}-delegated.json`);
    await writeFile(file, '{"delegated":true}');
    const created = await workProductService(db).createForIssue(
      w.sourceIssueId,
      w.companyId,
      { provider: "local_file", type: selector.type, title: selector.title, status: "active", createdByRunId: delegatedHb, metadata: { path: file } },
      { kind: "mission_owner_unblock_source", issueId: w.unblockIssueId! },
    );

    const selected = await w.select();
    expect(selected.product.id).toBe(created!.id);
    expect(selected.producer.heartbeatRunId).toBe(delegatedHb);

    await writeFile(file, '{"delegated":"tampered"}');
    await expect(w.select()).rejects.toThrow("workproduct_selector_delegated_bytes_mismatch");
  });

  it("3. workflowProducerRebind (adopt_producer_edits): adopts across forward generation bump and rejects tamper with diagnostic", async () => {
    const w = await seedRun({ gen: 0 });
    const hb0 = randomUUID();
    await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.sourceIssueId, stepRunId: w.stepRunId, heartbeatId: hb0 });
    const file = path.join(root, `${randomUUID()}-rebind.json`);
    const original = '{"v":"original"}';
    const fixed = '{"v":"fixed"   }';
    await writeFile(file, original);
    const created = await workProductService(db).createForIssue(w.sourceIssueId, w.companyId, {
      provider: "local_file", type: selector.type, title: selector.title, status: "active", createdByRunId: hb0, metadata: { path: file },
    });
    await db.update(workflowStepRuns).set({ executionGeneration: 3 }).where(eq(workflowStepRuns.id, w.stepRunId));
    await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, w.runId));
    await writeFile(file, fixed);
    await issueProducerRebind(db, {
      companyId: w.companyId, workflowRunId: w.runId, producerStepId: "report", productId: created!.id,
      actor: { actorType: "mission_owner", actorId: w.agentId }, reason: "owner_attested_producer_rework",
      expected: { sha256: sha(fixed), byteSize: Buffer.byteLength(fixed) },
    });
    await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, w.runId));

    const selected = await w.select();
    expect(selected.product.id).toBe(created!.id);
    expect(selected.producer.executionGeneration).toBe(0);

    await writeFile(file, '{"v":"tampered"}');
    let tamperErr: unknown;
    try { await w.select(); } catch (err) { tamperErr = err; }
    expect(tamperErr).toBeInstanceOf(Error);
    expect((tamperErr as Error).message).toBe("workproduct_selector_rebind_bytes_mismatch");
    expect(readWorkProductSelectorDiagnostic(tamperErr)).toMatchObject({
      kind: "bytes_mismatch", sha256Mismatch: true, sealedSha256: sha(fixed),
    });
  });

  it("4. N7 regression guard: same-generation retryCount/iterationIndex drift without marker still throws stale_producer", async () => {
    const w = await seedRun({ gen: 0, retry: 0, iter: 0 });
    const hb0 = randomUUID();
    await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.sourceIssueId, stepRunId: w.stepRunId, heartbeatId: hb0 });
    const file = path.join(root, `${randomUUID()}-n7.json`);
    await writeFile(file, '{"v":0}');
    await workProductService(db).createForIssue(w.sourceIssueId, w.companyId, {
      provider: "local_file", type: selector.type, title: selector.title, status: "active", createdByRunId: hb0, metadata: { path: file },
    });
    await db.update(workflowStepRuns).set({ retryCount: 1 }).where(eq(workflowStepRuns.id, w.stepRunId));
    await expect(w.select()).rejects.toThrow("workproduct_selector_stale_producer");

    await db.update(workflowStepRuns).set({ retryCount: 0, iterationIndex: 1 }).where(eq(workflowStepRuns.id, w.stepRunId));
    await expect(w.select()).rejects.toThrow("workproduct_selector_stale_producer");
  });

  it("5. R1: cross-generation retryCount advance rejects stale prior retry artifact", async () => {
    const w = await seedRun({ gen: 0, retry: 0, iter: 0 });
    const hb0 = randomUUID();
    await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.sourceIssueId, stepRunId: w.stepRunId, heartbeatId: hb0 });
    const file = path.join(root, `${randomUUID()}-r1.json`);
    await writeFile(file, '{"v":"retry0"}');
    await workProductService(db).createForIssue(w.sourceIssueId, w.companyId, {
      provider: "local_file", type: selector.type, title: selector.title, status: "active", createdByRunId: hb0, metadata: { path: file },
    });
    await db.update(workflowStepRuns).set({ executionGeneration: 1, retryCount: 1 }).where(eq(workflowStepRuns.id, w.stepRunId));
    await expect(w.select()).rejects.toThrow("workproduct_selector_stale_producer");
  });

  it("6. R3: archived pinned product rejects across generation advance", async () => {
    const w = await seedRun({ gen: 0 });
    const hb0 = randomUUID();
    await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.sourceIssueId, stepRunId: w.stepRunId, heartbeatId: hb0 });
    const file = path.join(root, `${randomUUID()}-r3.json`);
    await writeFile(file, '{"v":0}');
    const created = await workProductService(db).createForIssue(w.sourceIssueId, w.companyId, {
      provider: "local_file", type: selector.type, title: selector.title, status: "active", createdByRunId: hb0, metadata: { path: file },
    });
    await db.update(issueWorkProducts).set({ status: "archived" }).where(eq(issueWorkProducts.id, created!.id));
    await db.update(workflowStepRuns).set({ executionGeneration: 2 }).where(eq(workflowStepRuns.id, w.stepRunId));
    await expect(w.select({ pinnedId: created!.id })).rejects.toThrow("workproduct_selector_stale_producer");
  });

  it("7. R2: ordinary sealed disk tamper attaches diagnostic and is eligible for adopt_producer_edits", async () => {
    const w = await seedRun({ gen: 0 });
    const hb0 = randomUUID();
    await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.sourceIssueId, stepRunId: w.stepRunId, heartbeatId: hb0 });
    const file = path.join(root, `${randomUUID()}-r2.json`);
    const original = '{"v":"sealed"}';
    await writeFile(file, original);
    await workProductService(db).createForIssue(w.sourceIssueId, w.companyId, {
      provider: "local_file", type: selector.type, title: selector.title, status: "active", createdByRunId: hb0, metadata: { path: file },
    });
    await writeFile(file, '{"v":"edited"}');
    let err: unknown;
    try { await w.select(); } catch (caught) { err = caught; }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("workproduct_selector_checkpoint_adoption_bytes_mismatch");
    expect(readWorkProductSelectorDiagnostic(err)).toMatchObject({
      kind: "bytes_mismatch", sha256Mismatch: true, sealedSha256: sha(original),
    });
    expect(isAdoptProducerEditsEligible({ dispatchError: "workproduct_selector_checkpoint_adoption_bytes_mismatch" })).toBe(true);
  });
});
