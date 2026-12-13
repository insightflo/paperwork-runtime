import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { issueWorkProducts, issues, workflowDefinitions, workflowRuns, workflowStepRuns } from "@paperwork/db";
import { createQualityTestDb, describeQualityDb } from "./helpers/quality-db.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { rmSync } from "node:fs";
import { ensureToolRecoveryCard } from "../services/missions/tool-recovery-card.js";
import { missions } from "@paperwork/db";
import { workProductProducerMismatches } from "../services/workflow/workproduct-producer-comparison.js";

it("a currently matching producer becomes stale under the prospective all-step generation bump", () => {
  const companyId = randomUUID(), missionId = randomUUID(), workflowRunId = randomUUID(), stepRunId = randomUUID(), heartbeatRunId = randomUUID();
  const p = { schemaVersion: "workflow.work-product-producer.v1" as const, companyId, missionId,
    workflowRunId, stepRunId, stepId: "producer", executionGeneration: 3, retryCount: 2, iterationIndex: 1, heartbeatRunId };
  const scope = { companyId, workflowRunId, run: { missionId },
    step: { id: stepRunId, stepId: "producer", executionGeneration: 3, retryCount: 2, iterationIndex: 1 },
    product: { sourceExecutionGeneration: 3, createdByRunId: heartbeatRunId } };
  expect(workProductProducerMismatches(p, scope)).toEqual([]);
  expect(workProductProducerMismatches(p, { ...scope, step: { ...scope.step, executionGeneration: 4 } }))
    .toEqual(["executionGeneration", "sourceExecutionGeneration"]);
});

// Catches a falsely fresh producer after same-run generation/attempt changes.
describeQualityDb("read-only same-run producer observations", () => {
  let fixture: Awaited<ReturnType<typeof createQualityTestDb>>;
  const roots: string[] = [];
  beforeAll(async () => { fixture = await createQualityTestDb(); }, 60_000);
  afterAll(async () => { await fixture?.close(); roots.forEach(root => rmSync(root, { recursive: true, force: true })); });
  it("reports current and prospective stale fields without modifying producer provenance", async () => {
    const db = fixture.db;
    const s = await seedToolRecoveryScenario({ db, artifactExists: false }); roots.push(s.tempRoot);
    const [card] = await db.select().from(issues).where(eq(issues.id, s.recoveryIssueId));
    const [mission] = await db.select().from(missions).where(eq(missions.id, card.missionId!));
    const [oversightIssue] = await db.select().from(issues).where(eq(issues.id, card.originId!));
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId));
    const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, s.stepRunId));
    // Producer facts are resolved from the CANONICAL execution definition (stepsJson),
    // never from the caller-passed display step. Seed the actual definition with the
    // producer step plus the selector/dependency/toolArgs under test BEFORE the card call.
    await db.update(workflowDefinitions).set({ stepsJson: [
      { id: "producer", name: "Produce input", type: "agent", agentId: mission.ownerAgentId, dependencies: [] },
      { id: "collect-us-stockflow", name: "Collect US stockflow", type: "tool", dependencies: ["producer"],
        toolNames: ["collect-us-stockflow"], toolArgs: { input: "{$steps.producer.workProductPath}" },
        workProductSelectors: { producer: { type: "document", title: "input.json" } } },
      { id: "summarize-stockflow", name: "Summarize stockflow", type: "agent", agentId: mission.ownerAgentId,
        dependencies: ["collect-us-stockflow"] },
    ] }).where(eq(workflowDefinitions.id, run.workflowId));
    const [producer] = await db.insert(workflowStepRuns).values({ workflowRunId: run.id, stepId: "producer", issueId: card.id,
      status: "completed", executionGeneration: 3, retryCount: 2, iterationIndex: 1 }).returning();
    const heartbeatRunId = randomUUID();
    const [product] = await db.insert(issueWorkProducts).values({ companyId: s.companyId, issueId: card.id,
      type: "document", status: "active", title: "input.json", provider: "local", externalId: "/tmp/input.json", sourceExecutionGeneration: 2,
      metadata: { workflowProducer: { schemaVersion: "workflow.work-product-producer.v1", companyId: s.companyId,
        missionId: mission.id, workflowRunId: run.id, stepRunId: producer.id, stepId: "producer",
        executionGeneration: 2, retryCount: 0, iterationIndex: 0, heartbeatRunId } } }).returning();
    const step = { id: stepRun.stepId, name: "tool", type: "tool" as const, agentId: "", dependencies: ["producer"], toolNames: ["collect-us-stockflow"],
      toolArgs: { input: "{$steps.producer.workProductPath}" }, workProductSelectors: { producer: { type: "document", title: "input.json" } } };
    const result = await ensureToolRecoveryCard(db, {}, { mission, oversightIssue, run, stepRun, workflowName: "test", step }, 
    async (tx, companyId, data) => (await tx.insert(issues).values({ ...data, companyId }).returning())[0]);
    expect(result.issue.description).toContain("workproduct_selector_stale_producer");
    expect(result.issue.description).toContain("retryCount");
    expect(result.issue.description).toContain("iterationIndex");
    expect(result.issue.description).toContain("prospective");
    expect(result.issue.description).toContain(product.id);
    expect((await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, product.id)))[0]).toEqual(product);
    expect((await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, producer.id)))[0]).toEqual(producer);
  });

  // Selector/product type pairs resolve via the document<->artifact SSOT; exact type wins when both exist.
  async function recover(selectorType: string, productTypes: string[]) {
    const db = fixture.db;
    const s = await seedToolRecoveryScenario({ db, artifactExists: false }); roots.push(s.tempRoot);
    const [card] = await db.select().from(issues).where(eq(issues.id, s.recoveryIssueId));
    const [mission] = await db.select().from(missions).where(eq(missions.id, card.missionId!));
    const [oversightIssue] = await db.select().from(issues).where(eq(issues.id, card.originId!));
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId));
    const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, s.stepRunId));
    const workProductSelectors = { producer: { type: selectorType, title: "input.json" } };
    await db.update(workflowDefinitions).set({ stepsJson: [
      { id: "producer", name: "Produce input", type: "agent", agentId: mission.ownerAgentId, dependencies: [] },
      { id: "collect-us-stockflow", name: "Collect", type: "tool", dependencies: ["producer"], toolNames: ["collect-us-stockflow"],
        toolArgs: { input: "{$steps.producer.workProductPath}" }, workProductSelectors },
    ] }).where(eq(workflowDefinitions.id, run.workflowId));
    const [producer] = await db.insert(workflowStepRuns).values({ workflowRunId: run.id, stepId: "producer", issueId: card.id,
      status: "completed", executionGeneration: 3, retryCount: 2, iterationIndex: 1 }).returning();
    const products = await db.insert(issueWorkProducts).values(productTypes.map(type => ({ companyId: s.companyId, issueId: card.id,
      type, status: "active", title: "input.json", provider: "local", externalId: "/tmp/input.json", sourceExecutionGeneration: 2,
      metadata: { workflowProducer: { schemaVersion: "workflow.work-product-producer.v1", companyId: s.companyId, missionId: mission.id,
        workflowRunId: run.id, stepRunId: producer.id, stepId: "producer", executionGeneration: 2, retryCount: 0, iterationIndex: 0,
        heartbeatRunId: randomUUID() } } }))).returning();
    const step = { id: stepRun.stepId, name: "tool", type: "tool" as const, agentId: "", dependencies: ["producer"],
      toolNames: ["collect-us-stockflow"], toolArgs: { input: "{$steps.producer.workProductPath}" }, workProductSelectors };
    const { issue } = await ensureToolRecoveryCard(db, {}, { mission, oversightIssue, run, stepRun, workflowName: "test", step },
      async (tx, companyId, data) => (await tx.insert(issues).values({ ...data, companyId }).returning())[0]);
    return { description: issue.description ?? "", products };
  }
  it.each([["document", "artifact"], ["artifact", "document"]])("selector %s resolves a lone %s product via the fallback", async (sel, prod) => {
    const { description, products } = await recover(sel, [prod]);
    expect(description).toContain(products[0].id);
    expect(description).not.toContain("workproduct_selector_not_exactly_one");
  });
  it("prefers the exact-type product over the fallback-type product with the same title", async () => {
    const { description, products: [exact, fallback] } = await recover("document", ["document", "artifact"]);
    expect(description).toContain(exact.id);
    expect(description).not.toContain(fallback.id);
    expect(description).not.toContain("workproduct_selector_not_exactly_one");
  });
});
