import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog, heartbeatRuns, issueWorkProducts, issues, workflowDefinitions,
  workflowRunDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperclipai/db";
import { database } from "./helpers/qa-receipt-fixture.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { workProductService } from "../services/work-products.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { buildMissionSupervisionContext } from "../services/missions/mission-supervision-context.js";
import { applyOwnerToolRecovery } from "../services/missions/owner-tool-recovery.js";
import { captureExecutionDefinition } from "../services/workflow/execution-definition.js";
import { selectSameRunWorkProduct } from "../services/workflow/workproduct-same-run.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function seedStaleProducerRecovery() {
  const db = database();
  const s = await seedToolRecoveryScenario({ db, artifactExists: true, captureExecutionDefinitionSnapshot: true });
  roots.push(s.tempRoot);
  await db.transaction(async (tx) => {
    const [runRow] = await tx.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId));
    const [def] = await tx.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, runRow!.workflowId));
    const prevSteps = Array.isArray(def!.stepsJson) ? def!.stepsJson : [];
    await tx.update(workflowDefinitions).set({
      stepsJson: [{ id: "produce-stockflow", name: "Produce stockflow", type: "agent", agentId: s.ownerAgentId, dependencies: [] }, ...prevSteps],
    }).where(eq(workflowDefinitions.id, def!.id));
    await tx.delete(workflowRunDefinitions).where(eq(workflowRunDefinitions.workflowRunId, s.workflowRunId));
    await tx.update(workflowRuns).set({ status: "pending", startedAt: null, completedAt: null }).where(eq(workflowRuns.id, s.workflowRunId));
    await captureExecutionDefinition(tx, s.workflowRunId);
    await tx.update(workflowRuns).set({ status: runRow!.status, startedAt: runRow!.startedAt, completedAt: runRow!.completedAt })
      .where(eq(workflowRuns.id, s.workflowRunId));
  });
  const producerIssueId = randomUUID();
  const producerStepRunId = randomUUID();
  const oldHeartbeatId = randomUUID();
  const currentHeartbeatId = randomUUID();
  await db.insert(issues).values({
    id: producerIssueId,
    companyId: s.companyId,
    missionId: s.missionId,
    assigneeAgentId: s.ownerAgentId,
    originKind: "workflow_step",
    status: "done",
    title: "Produce stockflow",
  });
  await db.insert(workflowStepRuns).values({
    id: producerStepRunId,
    workflowRunId: s.workflowRunId,
    stepId: "produce-stockflow",
    issueId: producerIssueId,
    status: "completed",
    executionGeneration: 0,
    retryCount: 0,
    iterationIndex: 0,
    startedAt: new Date("2026-07-06T04:40:00.000Z"),
    completedAt: new Date("2026-07-06T04:45:00.000Z"),
  });
  await admittedProducer(db, {
    companyId: s.companyId,
    agentId: s.ownerAgentId,
    issueId: producerIssueId,
    stepRunId: producerStepRunId,
    heartbeatId: oldHeartbeatId,
  });
  const product = await workProductService(db).createForIssue(producerIssueId, s.companyId, {
    provider: "local_file",
    type: "document",
    title: "data.json",
    status: "active",
    createdByRunId: oldHeartbeatId,
    metadata: { path: s.artifactPath, recoveryNote: "preserve-me" },
  });
  if (!product) throw new Error("producer fixture did not register");
  await db.insert(activityLog).values({
    companyId: s.companyId,
    actorType: "agent",
    actorId: "workflow-agent-api",
    action: "issue.workflow_artifact_registered",
    entityType: "issue",
    entityId: producerIssueId,
    details: { workProductId: product.id },
  });

  // Same generation, later admitted attempt: this is the N7 retry/iteration stale-producer shape.
  await db.update(workflowStepRuns).set({ retryCount: 1, iterationIndex: 1 })
    .where(eq(workflowStepRuns.id, producerStepRunId));
  await admittedProducer(db, {
    companyId: s.companyId,
    agentId: s.ownerAgentId,
    issueId: producerIssueId,
    stepRunId: producerStepRunId,
    heartbeatId: currentHeartbeatId,
  });

  const [card] = await db.select().from(issues).where(eq(issues.id, s.recoveryIssueId));
  const ownerHeartbeatId = randomUUID();
  await db.insert(heartbeatRuns).values({
    id: ownerHeartbeatId,
    companyId: s.companyId,
    agentId: s.ownerAgentId,
    issueId: card.id,
    status: "succeeded",
  });
  const requestId = randomUUID();
  await db.update(workflowStepRuns).set({ lastDispatchRequestId: requestId })
    .where(eq(workflowStepRuns.id, s.stepRunId));
  const recoveryTarget = {
    kind: "tool_step" as const,
    workflowRunId: s.workflowRunId,
    stepRunId: s.stepRunId,
    expectedAuthorityVersion: 0,
    expectedExecutionGeneration: 0,
    failedDispatchRequestId: requestId,
  };
  await db.insert(workflowTransitionEvents).values({
    companyId: s.companyId,
    missionId: s.missionId,
    issueId: card.id,
    workflowRunId: s.workflowRunId,
    workflowStepRunId: s.stepRunId,
    eventType: "owner_tool_recovery_target_v1",
    layer: "mission_owner_recovery",
    idempotencyKey: `owner-tool-card:${s.stepRunId}`,
    payload: { schemaVersion: 1, kind: "tool_step", workflowRunId: s.workflowRunId, stepRunId: s.stepRunId },
  });
  await recordMissionOwnerDecision({
    db,
    issue: { id: card.id, companyId: s.companyId, missionId: s.missionId },
    heartbeatRunId: ownerHeartbeatId,
    sourceIssueId: card.originId,
    submission: {
      decision: "recover_artifact",
      recoveryTarget,
      sourceIssueRef: card.id,
      reworkTargetRef: producerIssueId,
    },
  });

  const scope = {
    companyId: s.companyId,
    workflowRunId: s.workflowRunId,
    stepId: "produce-stockflow",
    selector: { type: "document" as const, title: "data.json" },
  };
  const readProduct = async () => (await db.select().from(issueWorkProducts)
    .where(eq(issueWorkProducts.id, product.id)))[0];
  const select = () => selectSameRunWorkProduct(db, scope);
  const applyRecovery = async () => {
    const c = await buildMissionSupervisionContext(db, { missionId: s.missionId });
    const issue = c.missionIssueById.get(s.recoveryIssueId)!;
    const sourceIssue = c.missionIssueById.get(issue.originId!)!;
    return applyOwnerToolRecovery({ db, mission: c.mission, issue, sourceIssue, stepRows: c.stepRows, apply: true });
  };
  return { s, product, producerIssueId, producerStepRunId, oldHeartbeatId, currentHeartbeatId, readProduct, select, applyRecovery };
}

describe("recover_artifact producer re-seal (real DB)", () => {
  it("re-seals a verified earlier-attempt product so the downstream same-run selector passes", async () => {
    const seeded = await seedStaleProducerRecovery();
    await expect(seeded.select()).rejects.toThrow("workproduct_selector_stale_producer");

    const applied = await seeded.applyRecovery();

    expect(applied?.outcome).toMatchObject({ kind: "artifact_recovered" });
    const row = await seeded.readProduct();
    expect(row.createdByRunId).toBe(seeded.currentHeartbeatId);
    expect(row.sourceExecutionGeneration).toBe(0);
    expect(row.metadata?.workflowProducer).toMatchObject({
      workflowRunId: seeded.s.workflowRunId,
      stepRunId: seeded.producerStepRunId,
      stepId: "produce-stockflow",
      executionGeneration: 0,
      retryCount: 1,
      iterationIndex: 1,
      heartbeatRunId: seeded.currentHeartbeatId,
      sha256: expect.any(String),
      byteSize: expect.any(Number),
    });
    expect(row.metadata?.recoveryNote).toBe("preserve-me");
    expect(row.metadata?.workflowProducerResealAudit).toEqual([
      expect.objectContaining({
        schemaVersion: "workflow.work-product-producer-reseal-audit.v1",
        reason: "recover_artifact",
        previousCreatedByRunId: seeded.oldHeartbeatId,
        previousProducer: expect.objectContaining({
          retryCount: 0,
          iterationIndex: 0,
          heartbeatRunId: seeded.oldHeartbeatId,
        }),
      }),
    ]);
    await expect(seeded.select()).resolves.toMatchObject({
      product: { id: seeded.product.id },
      producer: { heartbeatRunId: seeded.currentHeartbeatId, retryCount: 1, iterationIndex: 1 },
    });
    const auditRows = await database().select().from(activityLog)
      .where(eq(activityLog.entityId, seeded.product.id));
    expect(auditRows.some((row) => row.action === "work_product.producer_resealed")).toBe(true);
  });

  it("does not reseal or admit an unrecovered stale producer artifact", async () => {
    const seeded = await seedStaleProducerRecovery();

    await expect(seeded.select()).rejects.toThrow("workproduct_selector_stale_producer");

    const row = await seeded.readProduct();
    expect(row.createdByRunId).toBe(seeded.oldHeartbeatId);
    expect(row.metadata?.workflowProducer).toMatchObject({
      retryCount: 0,
      iterationIndex: 0,
      heartbeatRunId: seeded.oldHeartbeatId,
    });
    expect(row.metadata).not.toHaveProperty("workflowProducerResealAudit");
  });

  it("keeps a cross-run sealed product fail-closed even through recover_artifact", async () => {
    const seeded = await seedStaleProducerRecovery();
    const before = await seeded.readProduct();
    const foreignRunId = randomUUID();
    await database().update(issueWorkProducts).set({
      metadata: {
        ...before.metadata,
        workflowProducer: {
          ...(before.metadata?.workflowProducer as Record<string, unknown>),
          workflowRunId: foreignRunId,
        },
      },
    }).where(eq(issueWorkProducts.id, seeded.product.id));

    const applied = await seeded.applyRecovery();

    expect(applied?.outcome).toMatchObject({
      kind: "no_op",
      reason: "workproduct_recovery_reseal_out_of_scope",
    });
    const row = await seeded.readProduct();
    expect(row.createdByRunId).toBe(seeded.oldHeartbeatId);
    expect(row.metadata?.workflowProducer).toMatchObject({ workflowRunId: foreignRunId });
    expect(row.metadata).not.toHaveProperty("workflowProducerResealAudit");
    expect(row.metadata).not.toHaveProperty("checkpointArtifactAdoption");
    await expect(seeded.select()).rejects.toThrow("workproduct_selector_not_exactly_one");
  });

  it("fails closed instead of laundering delegated producer provenance", async () => {
    const seeded = await seedStaleProducerRecovery();
    const before = await seeded.readProduct();
    await database().update(issueWorkProducts).set({
      metadata: { ...before.metadata, delegatedWorkflowApi: "mission_owner_unblock_source" },
    }).where(eq(issueWorkProducts.id, seeded.product.id));

    const applied = await seeded.applyRecovery();

    expect(applied?.outcome).toMatchObject({
      kind: "no_op",
      reason: "workproduct_recovery_producer_authority_conflict",
    });
    const row = await seeded.readProduct();
    expect(row.createdByRunId).toBe(seeded.oldHeartbeatId);
    expect(row.metadata).not.toHaveProperty("workflowProducerResealAudit");
    await expect(seeded.select()).rejects.toThrow("workproduct_selector_stale_producer");
  });

  it("fails closed instead of resealing bytes changed after registration", async () => {
    const seeded = await seedStaleProducerRecovery();
    writeFileSync(seeded.s.artifactPath, JSON.stringify({ status: "success", data: { changed: true } }));

    const applied = await seeded.applyRecovery();

    expect(applied?.outcome).toMatchObject({
      kind: "no_op",
      reason: "workproduct_recovery_producer_bytes_changed",
    });
    const row = await seeded.readProduct();
    expect(row.createdByRunId).toBe(seeded.oldHeartbeatId);
    expect(row.metadata?.workflowProducer).toMatchObject({
      retryCount: 0,
      iterationIndex: 0,
      heartbeatRunId: seeded.oldHeartbeatId,
    });
    expect(row.metadata).not.toHaveProperty("workflowProducerResealAudit");
    await expect(seeded.select()).rejects.toThrow("workproduct_selector_stale_producer");
  });
});
