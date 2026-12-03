import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  issues,
  issueWorkProducts,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { selectCheckpointStepOwnedWorkProduct } from "../services/workflow/checkpoint-artifact-adoption.js";
import { continueCheckpointRun } from "../services/workflow/checkpoint-coarse-recovery.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let root = "";
const selector = { type: "document", title: "content.json" } as const;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const t1 = new Date("2026-12-02T23:56:11.000Z");
const t2 = new Date("2026-12-03T03:02:21.000Z");

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p057-backedge-freshness-");
  db = createDb(embedded.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "p057-freshness-"));
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await embedded?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
});

type DependencyKind = "back" | "conditional" | "dependencies";

function buildStep(agentId: string, kind: DependencyKind) {
  const backEdge = { stepId: "validate", when: "qa_request_changes", isBackEdge: true, maxIterations: 2 };
  const forwardEdge = { stepId: "research", when: "success" };
  return {
    id: "build",
    name: "Build",
    type: "agent",
    agentId,
    dependencies: kind === "dependencies" ? ["research"] : [],
    conditionalDependencies: kind === "back" ? [backEdge] : kind === "conditional" ? [forwardEdge] : [],
  };
}

async function seedAdoptionWorld(kind: DependencyKind) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const workflowId = randomUUID();
  const runId = randomUUID();
  const issueId = randomUUID();
  const buildStepRunId = randomUUID();
  const heartbeatId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P057 adoption", issuePrefix: `P${companyId.slice(0, 7)}` });
  await db.insert(agents).values({ id: agentId, companyId, name: "producer", status: "active" });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "P057", status: "active" });
  const steps = [
    { id: "research", name: "Research", type: "agent", agentId, dependencies: [] },
    buildStep(agentId, kind),
    { id: "validate", name: "Validate", type: "agent", agentId, dependencies: ["build"] },
  ];
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "p057-adoption", stepsJson: steps });
  await db.insert(workflowRuns).values({ id: runId, companyId, workflowId, missionId, status: "running", triggeredBy: "test" });
  await db.insert(issues).values({ id: issueId, companyId, missionId, title: "Build", status: "in_progress", assigneeAgentId: agentId });
  await db.insert(workflowStepRuns).values([
    { id: randomUUID(), workflowRunId: runId, stepId: "research", status: "completed", completedAt: t2,
      executionGeneration: 1, retryCount: 0, iterationIndex: 0 },
    { id: buildStepRunId, workflowRunId: runId, stepId: "build", issueId, status: "completed", completedAt: t1,
      executionGeneration: 1, retryCount: 0, iterationIndex: 0 },
    { id: randomUUID(), workflowRunId: runId, stepId: "validate", status: "completed", completedAt: t2,
      executionGeneration: 1, retryCount: 0, iterationIndex: 0 },
  ]);
  await admittedProducer(db, { companyId, agentId, issueId, stepRunId: buildStepRunId, heartbeatId });
  const bytes = Buffer.from('{"ok":true}\n');
  const file = path.join(root, `${randomUUID()}-content.json`);
  await writeFile(file, bytes);
  const producer = {
    schemaVersion: "workflow.work-product-producer.v1",
    companyId,
    missionId,
    workflowRunId: runId,
    stepRunId: buildStepRunId,
    stepId: "build",
    executionGeneration: 1,
    retryCount: 0,
    iterationIndex: 0,
    heartbeatRunId: heartbeatId,
    sha256: sha(bytes),
    byteSize: bytes.length,
  };
  const [product] = await db.insert(issueWorkProducts).values({
    companyId,
    issueId,
    type: selector.type,
    title: selector.title,
    provider: "local_file",
    status: "active",
    createdByRunId: heartbeatId,
    sourceExecutionGeneration: 1,
    updatedAt: t1,
    metadata: { path: file, workflowProducer: producer },
  }).returning();
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
  const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, buildStepRunId));
  const select = () => selectCheckpointStepOwnedWorkProduct(db, {
    scope: { companyId, workflowRunId: runId, stepId: "build", selector },
    run: { ...run, missionId },
    step,
  });
  return { companyId, missionId, runId, issueId, buildStepRunId, product, bytes, select };
}

async function seedRecoveryWorld() {
  const companyId = randomUUID();
  const workflowId = randomUUID();
  const runId = randomUUID();
  const agentId = randomUUID();
  const steps: WorkflowStep[] = [
    { id: "build", name: "Build", agentId, dependencies: [], conditionalDependencies: [
      { stepId: "qa", when: "qa_request_changes", isBackEdge: true, maxIterations: 2 },
    ] },
    { id: "qa", name: "QA", agentId, dependencies: ["build"] },
    { id: "publish", name: "Publish", agentId, dependencies: ["qa"] },
  ];
  await db.insert(companies).values({ id: companyId, name: "P057 recovery", issuePrefix: `R${companyId.slice(0, 7)}` });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "p057-recovery", stepsJson: steps });
  await db.insert(workflowRuns).values({ id: runId, companyId, workflowId, status: "running", triggeredBy: "test" });
  const ids = { build: randomUUID(), qa: randomUUID(), publish: randomUUID() };
  await db.insert(workflowStepRuns).values([
    { id: ids.build, workflowRunId: runId, stepId: "build", status: "skipped", completedAt: t2,
      executionGeneration: 1, retryCount: 0, iterationIndex: 0, metadata: {} },
    { id: ids.qa, workflowRunId: runId, stepId: "qa", status: "failed", completedAt: t2,
      executionGeneration: 1, retryCount: 0, iterationIndex: 0, metadata: {} },
    { id: ids.publish, workflowRunId: runId, stepId: "publish", status: "skipped", completedAt: t2,
      executionGeneration: 1, retryCount: 0, iterationIndex: 0, metadata: {} },
  ]);
  return { companyId, runId, ids, steps };
}

describe("P0-57 back-edge freshness and recovery graph exclusion", () => {
  it("allows a newer completedAt on an isBackEdge QA conditionalDependency and writes v2 adoption", async () => {
    const world = await seedAdoptionWorld("back");
    const selected = await world.select();
    expect(selected.product.id).toBe(world.product.id);
    const [stored] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, world.product.id));
    expect(stored.metadata?.checkpointArtifactAdoption).toMatchObject({
      schemaVersion: "workflow.checkpoint-artifact-adoption.v2",
      adoptedByCheckpointModel: true,
      artifactUpdatedAt: t1.toISOString(),
      producerStepId: "build",
      companyId: world.companyId,
      missionId: world.missionId,
      workflowRunId: world.runId,
      stepRunId: world.buildStepRunId,
      executionGeneration: 1,
      retryCount: 0,
      iterationIndex: 0,
      adoptingExecutionGeneration: 1,
      sha256: sha(world.bytes),
      byteSize: world.bytes.length,
    });
  });

  it("still rejects a newer completedAt on a forward conditionalDependency", async () => {
    const world = await seedAdoptionWorld("conditional");
    await expect(world.select()).rejects.toThrow("upstream_predecessor_newer_than_artifact");
  });

  it("still rejects a newer completedAt on forward dependencies", async () => {
    const world = await seedAdoptionWorld("dependencies");
    await expect(world.select()).rejects.toThrow("upstream_predecessor_newer_than_artifact");
  });

  it("does not traverse an isBackEdge edge when computing downstream recovery steps", async () => {
    const world = await seedRecoveryWorld();
    const outcome = await continueCheckpointRun(db, {
      runId: world.runId,
      companyId: world.companyId,
      steps: world.steps,
    });
    expect(outcome.reopenedStepRunIds).toHaveLength(2);
    expect(outcome.reopenedStepRunIds).toEqual(expect.arrayContaining([world.ids.qa, world.ids.publish]));
    expect(outcome.reopenedStepRunIds).not.toContain(world.ids.build);
    const rows = await db.select().from(workflowStepRuns)
      .where(inArray(workflowStepRuns.id, [world.ids.build, world.ids.qa, world.ids.publish]));
    const statusByStep = Object.fromEntries(rows.map((row) => [row.stepId, row.status]));
    expect(statusByStep).toMatchObject({ build: "skipped", qa: "pending", publish: "pending" });
  });
});
