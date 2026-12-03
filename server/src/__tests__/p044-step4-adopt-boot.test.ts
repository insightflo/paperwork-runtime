import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  heartbeatRuns,
  issues,
  issueWorkProducts,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperclipai/db";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { selectSameRunWorkProduct } from "../services/workflow/workproduct-same-run.js";
import {
  CHECKPOINT_PAUSE_METADATA_KEY,
  CHECKPOINT_PAUSE_SCHEMA_VERSION,
  scheduleStaggeredCheckpointBootResume,
} from "../services/workflow/checkpoint-boot-resume.js";

let db!: Db;
let opened!: Awaited<ReturnType<typeof terminalDatabase>>;
let files!: string;

beforeAll(async () => {
  opened = await terminalDatabase();
  db = opened.db;
  files = await mkdtemp(path.join(tmpdir(), "p044-step4-"));
}, 60_000);

afterAll(async () => {
  await opened?.close();
  await rm(files, { recursive: true, force: true });
});

beforeEach(() => vi.unstubAllEnvs());
afterEach(() => vi.useRealTimers());

const SELECTOR = { type: "document" as const, title: "content.json" };
const CONTENT_SEAL = { sha256: "e5f1eb4d806641698a35efe20e098efd20d7d57a9b90ee69079d5bb650920726", byteSize: 12 } as const;
const hour = 60 * 60 * 1000;

async function seedWorld(options: { upstreamCompletedAt?: Date } = {}) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const workflowId = randomUUID();
  const runId = randomUUID();
  const currentIssueId = randomUUID();
  const oldIssueId = randomUUID();
  const producerStepRunId = randomUUID();
  const upstreamStepRunId = randomUUID();
  const heartbeatId = randomUUID();
  const generationOneHeartbeatId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P044 step4", issuePrefix: `S${companyId.slice(0, 6)}` });
  await db.insert(agents).values({ id: agentId, companyId, name: "producer", status: "active" });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "canary", status: "active" });
  await db.insert(workflowDefinitions).values({
    id: workflowId,
    companyId,
    missionId,
    name: "adoption workflow",
    stepsJson: [
      { id: "upstream", name: "Upstream", agentId },
      { id: "produce", name: "Produce", agentId, dependencies: ["upstream"] },
    ],
  });
  await db.insert(workflowRuns).values({ id: runId, companyId, workflowId, missionId, status: "running", triggeredBy: "board" });
  await db.insert(issues).values([
    { id: currentIssueId, companyId, missionId, title: "current checkout", status: "in_progress", assigneeAgentId: agentId },
    { id: oldIssueId, companyId, missionId, title: "reopened old checkout", status: "done", assigneeAgentId: agentId },
  ]);
  await db.insert(workflowStepRuns).values([
    { id: upstreamStepRunId, workflowRunId: runId, stepId: "upstream", status: "completed",
      completedAt: options.upstreamCompletedAt ?? new Date(Date.now() - 2 * hour) },
    { id: producerStepRunId, workflowRunId: runId, stepId: "produce", issueId: currentIssueId, status: "completed",
      executionGeneration: 1, dispatchOwnerHeartbeatRunId: heartbeatId, completedAt: new Date(Date.now() - hour) },
  ]);
  await admittedProducer(db, { companyId, agentId, issueId: currentIssueId, stepRunId: producerStepRunId, heartbeatId: generationOneHeartbeatId });
  await db.update(workflowStepRuns).set({ executionGeneration: 3 }).where(eq(workflowStepRuns.id, producerStepRunId));
  await admittedProducer(db, { companyId, agentId, issueId: currentIssueId, stepRunId: producerStepRunId, heartbeatId });
  const file = path.join(files, `${randomUUID()}-content.json`);
  await writeFile(file, "{\"ok\":true}\n");
  const select = () => selectSameRunWorkProduct(db, {
    companyId,
    workflowRunId: runId,
    stepId: "produce",
    selector: SELECTOR,
  });
  const addProduct = async (input: {
    issueId?: string;
    companyId?: string;
    provenance?: Record<string, unknown> | null;
    createdByRunId?: string | null;
    sourceExecutionGeneration?: number;
    updatedAt?: Date;
  } = {}) => {
    const metadata: Record<string, unknown> = { path: file };
    if (input.provenance) metadata.workflowProducer = input.provenance;
    const [product] = await db.insert(issueWorkProducts).values({
      companyId: input.companyId ?? companyId,
      issueId: input.issueId ?? currentIssueId,
      type: SELECTOR.type,
      title: SELECTOR.title,
      provider: "local_file",
      status: "active",
      createdByRunId: input.createdByRunId ?? null,
      sourceExecutionGeneration: input.sourceExecutionGeneration ?? null,
      ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
      metadata,
    }).returning();
    return product!;
  };
  const provenance = (generation = 3) => ({
    schemaVersion: "workflow.work-product-producer.v1",
    companyId,
    missionId,
    workflowRunId: runId,
    stepRunId: producerStepRunId,
    stepId: "produce",
    executionGeneration: generation,
    retryCount: 0,
    iterationIndex: 0,
    heartbeatRunId: heartbeatId,
    ...CONTENT_SEAL,
  });
  return { companyId, agentId, missionId, workflowId, runId, currentIssueId, oldIssueId,
    producerStepRunId, heartbeatId, generationOneHeartbeatId, file, select, addProduct, provenance };
}

describe("P0-44 step-owned adopt_artifacts", () => {
  it("default ON adopts a missing-provenance board artifact in the same step without canary env, while still rejecting unlinked createdByRunId", async () => {
    const world = await seedWorld();
    const product = await world.addProduct();
    expect((await world.select()).product.id).toBe(product.id);
    const [stored] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, product.id));
    expect(stored?.metadata?.checkpointArtifactAdoption).toMatchObject({ schemaVersion: "workflow.checkpoint-artifact-adoption.v2", adoptedByCheckpointModel: true });
    const unlinked = await seedWorld();
    await unlinked.addProduct({ createdByRunId: unlinked.generationOneHeartbeatId });
    await expect(unlinked.select()).rejects.toThrow("workproduct_selector_provenance_missing");
  });

  it("canary adopts a board/operator artifact in the same company+mission+step and records audit metadata", async () => {
    const world = await seedWorld();
    const product = await world.addProduct();
    const selected = await world.select();
    expect(selected.product.id).toBe(product.id);
    expect(selected.producer.stepId).toBe("produce");
    const [stored] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, product.id));
    expect(stored?.metadata?.checkpointArtifactAdoption).toMatchObject({
      schemaVersion: "workflow.checkpoint-artifact-adoption.v2", adoptedByCheckpointModel: true,
      artifactUpdatedAt: product.updatedAt.toISOString(), producerStepId: "produce",
      companyId: world.companyId, missionId: world.missionId, workflowRunId: world.runId, stepRunId: world.producerStepRunId,
      executionGeneration: 3, retryCount: 0, iterationIndex: 0, adoptingExecutionGeneration: 3, ...CONTENT_SEAL,
    });
  });

  it("canary tolerates generation drift and a reopened issue checkout inside the same step", async () => {
    const world = await seedWorld();
    const product = await world.addProduct({ issueId: world.oldIssueId, createdByRunId: world.generationOneHeartbeatId, sourceExecutionGeneration: 1,
      provenance: { ...world.provenance(1), heartbeatRunId: world.generationOneHeartbeatId } });
    const selected = await world.select();
    expect(selected.product.id).toBe(product.id);
    expect(selected.producer.executionGeneration).toBe(1);
    const [heartbeat] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, world.generationOneHeartbeatId));
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, world.producerStepRunId));
    expect(heartbeat).toMatchObject({ workflowStepRunId: world.producerStepRunId, workflowExecutionGeneration: 1 });
    expect(step?.executionGeneration).toBe(3);
    const [stored] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, product.id));
    expect(stored?.metadata?.checkpointArtifactAdoption).toMatchObject({ schemaVersion: "workflow.checkpoint-artifact-adoption.v2",
      executionGeneration: 1, adoptingExecutionGeneration: 3 });
  });
  it("canary rejects when an upstream predecessor completed after artifact updatedAt", async () => {
    const artifactTime = new Date(Date.now() - 3 * hour);
    const world = await seedWorld({ upstreamCompletedAt: new Date(Date.now() - hour) });
    await world.addProduct({ provenance: world.provenance(3), updatedAt: artifactTime });
    await expect(world.select()).rejects.toThrow("upstream_predecessor_newer_than_artifact");
  });
  it("canary rejects cross-company and cross-mission provenance instead of adopting it", async () => {
    for (const kind of ["company", "mission"] as const) {
      const world = await seedWorld();
      const alienCompany = randomUUID();
      if (kind === "company") {
        await db.insert(companies).values({ id: alienCompany, name: "alien", issuePrefix: `A${alienCompany.slice(0, 6)}` });
      }
      const provenance = kind === "company"
        ? { ...world.provenance(3), companyId: alienCompany }
        : { ...world.provenance(3), missionId: randomUUID() };
      await world.addProduct({ provenance });
      await expect(world.select()).rejects.toThrow(/workproduct_selector/);
    }
  });
});

describe("P0-44 staggered checkpoint boot resume", () => {
  async function insertPausedRun(world: Awaited<ReturnType<typeof seedWorld>>, input: {
    missionId: string; pausedAt: Date;
  }) {
    const runId = randomUUID();
    await db.insert(workflowRuns).values({
      id: runId,
      companyId: world.companyId,
      workflowId: world.workflowId,
      missionId: input.missionId,
      status: "failed",
      triggeredBy: "board",
      metadata: {
        [CHECKPOINT_PAUSE_METADATA_KEY]: {
          schemaVersion: CHECKPOINT_PAUSE_SCHEMA_VERSION,
          pausedAt: input.pausedAt.toISOString(),
        },
      },
    });
    return runId;
  }

  it("schedules only canary fresh runs, in per-minute order, with boot idempotency keys", async () => {
    const now = new Date("2026-12-02T12:00:00.000Z");
    const world = await seedWorld();
    const nonCanaryMission = randomUUID();
    await db.insert(missions).values({ id: nonCanaryMission, companyId: world.companyId,
      ownerAgentId: world.agentId, title: "non canary", status: "active" });
    const freshA = await insertPausedRun(world, { missionId: world.missionId, pausedAt: new Date(now.getTime() - 1000) });
    const freshB = await insertPausedRun(world, { missionId: world.missionId, pausedAt: new Date(now.getTime() - 2000) });
    await insertPausedRun(world, { missionId: nonCanaryMission, pausedAt: new Date(now.getTime() - 1000) });
    await insertPausedRun(world, { missionId: world.missionId, pausedAt: new Date(now.getTime() - 73 * hour) });
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", world.missionId);
    vi.useFakeTimers();
    const calls: Array<[string, { idempotencyKey: string }]> = [];
    const handle = await scheduleStaggeredCheckpointBootResume({
      db,
      now,
      bootId: "boot-test",
      ratePerMinute: 2,
      ttlHours: 72,
      continueRun: (runId, options) => { calls.push([runId, options]); },
    });
    expect(handle).toMatchObject({ scheduledCount: 2, skippedNonCanaryCount: 1, skippedExpiredCount: 1 });
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.map(([runId]) => runId)).toEqual([freshB]);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.map(([runId]) => runId)).toEqual([freshB, freshA]);
    expect(calls[0]?.[1].idempotencyKey).toBe(`boot-resume:boot-test:${freshB}`);
    handle.stop();
  });

  it("includes shutdown-interrupted workflow runs and isolates continuation errors", async () => {
    const now = new Date();
    const world = await seedWorld();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: world.companyId,
      agentId: world.agentId,
      issueId: world.currentIssueId,
      workflowStepRunId: world.producerStepRunId,
      status: "failed",
      errorCode: "shutdown_interrupted",
      finishedAt: new Date(now.getTime() - 1000),
    });
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", world.missionId);
    vi.useFakeTimers();
    const warnings: unknown[] = [];
    const handle = await scheduleStaggeredCheckpointBootResume({
      db,
      now,
      bootId: "boot-errors",
      continueRun: async () => { throw new Error("resume denied"); },
      logger: { warn: (entry) => { warnings.push(entry); } },
    });
    expect(handle.scheduledCount).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(warnings).toHaveLength(1));
    handle.stop();
  });

  it("default OFF schedules zero runs", async () => {
    const world = await seedWorld();
    await insertPausedRun(world, { missionId: world.missionId, pausedAt: new Date() });
    const continueRun = vi.fn();
    const handle = await scheduleStaggeredCheckpointBootResume({ db, continueRun });
    expect(handle).toMatchObject({ scheduledCount: 0, skippedNonCanaryCount: 0, skippedExpiredCount: 0 });
    expect(continueRun).not.toHaveBeenCalled();
    handle.stop();
  });
});
