import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, missions, issueWorkProducts,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { workProductService } from "../services/work-products.js";
import { workProductProducerSchema } from "@paperclipai/shared/validators/workflow-artifact";
import { selectOfficialWorkProduct } from "../services/workflow/workproduct-selector.js";
import { saveOwnerExecutionIntent } from "../services/missions/mission-owner-execute-intent.js";

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: ReturnType<typeof createDb>;
beforeAll(async () => { temp = await startEmbeddedPostgresTestDatabase("producer-delegation-"); db = createDb(temp.connectionString); }, 60000);
afterAll(async () => { await temp?.cleanup(); });

async function fixture(options: { bindStep?: boolean } = {}) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), issueId = randomUUID();
  const ownerId = randomUUID(), heartbeatId = randomUUID(), workflowRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Owner", issuePrefix: companyId.slice(0, 8) });
  await db.insert(agents).values({ id: agentId, companyId, name: "Owner" });
  await db.insert(missions).values({ id: missionId, companyId, title: "Mission", ownerAgentId: agentId });
  await db.insert(issues).values([
    { id: issueId, companyId, missionId, title: "Source", originKind: "workflow_execution", status: "blocked" },
    { id: ownerId, companyId, missionId, title: "Recover", originKind: "mission_main_executor_unblock", originId: issueId,
      assigneeAgentId: agentId, status: "in_progress" },
  ]);
  if (options.bindStep !== false) {
    const workflowId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Recovery",
      stepsJson: [{ id: "write", name: "Write", type: "agent", agentId, dependencies: [] }] });
    await db.insert(workflowRuns).values({ id: workflowRunId, companyId, missionId, workflowId, triggeredBy: "board" });
    await db.insert(workflowStepRuns).values({ workflowRunId, stepId: "write", issueId, status: "completed",
      executionGeneration: 2, retryCount: 1, iterationIndex: 0 });
  }
  await db.insert(heartbeatRuns).values({ id: heartbeatId, companyId, agentId, issueId: ownerId, status: "running" });
  await db.update(issues).set({ checkoutRunId: heartbeatId }).where(eq(issues.id, ownerId));
  const dir = await mkdtemp(path.join(os.tmpdir(), "owner-unblock-product-"));
  const file = path.join(dir, "content.json");
  await writeFile(file, '{"ok":true}', "utf8");
  const delegation = { kind: "mission_owner_unblock_source" as const, issueId: ownerId, identifier: null };
  const data = { provider: "local_file", type: "document" as const, title: "content.json", status: "active" as const,
    createdByRunId: heartbeatId, metadata: { path: file } };
  const register = () => workProductService(db).createForIssue(issueId, companyId, data, delegation);
  return { companyId, agentId, missionId, issueId, ownerId, heartbeatId, workflowRunId, data, delegation, register, file };
}

it("registers owner unblock provenance with the current producer generation and selector resolution", async () => {
  const f = await fixture(), p = await f.register();
  expect(p?.createdByRunId).toBe(f.heartbeatId);
  const [stored] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, p!.id));
  expect(stored.sourceExecutionGeneration).toBe(2);
  expect(workProductProducerSchema.safeParse(p?.metadata.workflowProducer).success).toBe(true);
  expect(p?.metadata.workflowProducer).toMatchObject({ schemaVersion: "workflow.work-product-producer.v1",
    companyId: f.companyId, missionId: f.missionId,
    workflowRunId: f.workflowRunId, stepId: "write", executionGeneration: 2, retryCount: 1,
    iterationIndex: 0, heartbeatRunId: f.heartbeatId });
  const selected = await selectOfficialWorkProduct(db, { companyId: f.companyId, workflowRunId: f.workflowRunId,
    stepId: "write", selector: { type: "document", title: "content.json" } });
  expect(selected.product.id).toBe(p!.id);
  const updated = await workProductService(db).update(p!.id, { metadata: { workflowProducer: { schemaVersion: "workflow.work-product-producer.v1" } } });
  expect(updated?.metadata.workflowProducer).toEqual(p?.metadata.workflowProducer);
});

it("rejects owner unblock registration with a typed 422 when the target step cannot be resolved", async () => {
  const f = await fixture({ bindStep: false });
  await expect(f.register()).rejects.toMatchObject({ status: 422,
    message: "workproduct_owner_unblock_target_step_unresolvable" });
  expect(await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, f.issueId))).toEqual([]);
});

it("metadata alone cannot authorize cross-issue registration", async () => {
  const f = await fixture();
  await expect(workProductService(db).createForIssue(f.issueId, f.companyId, f.data)).rejects.toThrow("workproduct_producer_scope_mismatch");
});

it.each(["origin", "mission", "company", "checkout", "agent", "status", "kind", "delegation-issue"])("rejects delegated %s mismatch with zero writes", async reason => {
  const f = await fixture();
  if (reason === "delegation-issue") f.delegation.issueId = randomUUID();
  else {
    const patch: Partial<typeof issues.$inferInsert> = reason === "origin" ? { originId: randomUUID() }
      : reason === "mission" ? { missionId: null }
      : reason === "checkout" ? { checkoutRunId: null }
      : reason === "agent" ? { assigneeAgentId: null }
      : reason === "status" ? { status: "done" }
      : reason === "kind" ? { originKind: "workflow_execution" } : {};
    if (reason === "company") {
      patch.companyId = randomUUID(); await db.insert(companies).values({ id: patch.companyId, name: "Other", issuePrefix: patch.companyId.slice(0, 8) });
    }
    await db.update(issues).set(patch).where(eq(issues.id, f.ownerId));
  }
  await expect(f.register()).rejects.toThrow("workproduct_producer_scope_mismatch");
  expect(await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, f.issueId))).toEqual([]);
});

async function ownerExecutionFixture() {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), issueId = randomUUID(), heartbeatRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Intent", issuePrefix: companyId.slice(0, 8) });
  await db.insert(agents).values({ id: agentId, companyId, name: "Owner" });
  await db.insert(missions).values({ id: missionId, companyId, title: "Mission", ownerAgentId: agentId, status: "active" });
  await db.insert(issues).values({ id: issueId, companyId, missionId, title: "Owner action",
    originKind: "mission_main_executor_unblock", originId: randomUUID(), assigneeAgentId: agentId, status: "in_progress" });
  const workflowId = randomUUID(), workflowRunId = randomUUID(), stepRunId = randomUUID();
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Intent", stepsJson: [] });
  await db.insert(workflowRuns).values({ id: workflowRunId, companyId, missionId, workflowId, triggeredBy: "board" });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: "consume", status: "failed" });
  await db.insert(heartbeatRuns).values({ id: heartbeatRunId, companyId, agentId, issueId, status: "running" });
  const context = { db, companyId, agentId, heartbeatRunId };
  const refusal = (status: 403 | 404 | 409 | 422, reasonCode: string): never => {
    throw Object.assign(new Error(reasonCode), { status });
  };
  const request = (actionRequestId: string, expectedIntentEventId: string | null, productId = randomUUID()) => ({
    schemaVersion: 1 as const, missionId, ownerActionIssueId: issueId, actionRequestId, expectedIntentEventId,
    ownerDecisionEventId: null, action: { operation: "promote_unblock_product" as const, productId, producerStepId: "write",
      target: { kind: "tool_step" as const, workflowRunId, stepRunId,
        expectedAuthorityVersion: 1, expectedExecutionGeneration: 1, failedDispatchRequestId: "request" } },
  });
  return { companyId, issueId, context, refusal, request };
}

it("returns the current intent id on a stale promote request, then accepts the corrected request", async () => {
  const s = await ownerExecutionFixture();
  const first = await saveOwnerExecutionIntent(s.context, s.request(randomUUID(), null), s.refusal);
  const staleRequest = s.request(randomUUID(), randomUUID());
  await expect(saveOwnerExecutionIntent(s.context, staleRequest, s.refusal)).rejects.toMatchObject({
    status: 409, message: "stale_intent", details: { currentIntentEventId: first.actionId } });
  const corrected = await saveOwnerExecutionIntent(s.context,
    { ...staleRequest, expectedIntentEventId: first.actionId }, s.refusal);
  expect(corrected.replay).toBe(false);
  expect(corrected.actionId).not.toBe(first.actionId);
});

it("caps the third identical failed promote submission with a typed conflict", async () => {
  const s = await ownerExecutionFixture();
  const failed = s.request(randomUUID(), randomUUID());
  for (let i = 0; i < 2; i++) {
    await expect(saveOwnerExecutionIntent(s.context, failed, s.refusal)).rejects.toMatchObject({
      status: 409, message: "stale_intent", details: { currentIntentEventId: null } });
  }
  await expect(saveOwnerExecutionIntent(s.context, failed, s.refusal)).rejects.toMatchObject({
    status: 409, message: "repeated_failed_submission" });
  const rejections = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.issueId, s.issueId));
  expect(rejections.filter(row => row.eventType === "owner_execute_rejection_v1")).toHaveLength(2);
  expect(rejections.filter(row => row.eventType === "owner_execute_intent_v1")).toHaveLength(0);
});
