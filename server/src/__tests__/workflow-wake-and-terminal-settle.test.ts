import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agentWakeupRequests,
  createDb,
  heartbeatRuns,
  workflowStepRuns,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  cleanupTerminalBoundaryTables,
  seedBoundaryWorld,
  type BoundaryWorld,
} from "./helpers/run-terminal-boundary-fixture.js";
import { findExistingWorkflowResumeWake } from "../services/workflow-resume-wake.js";
import { COALESCED_NULL_RUN_MAX_AGE_MS } from "../services/workflow/retry-metadata.js";
import { settleRunningStepRunsForTerminalRun } from "../services/workflow/workflow-sync-source.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping workflow wake/settlement tests: ${support.reason ?? "unsupported host"}`);
}

function metadataRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

describeEP("workflow resume wake age bounds and terminal settlement metadata", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("wake-terminal-settle-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await cleanupTerminalBoundaryTables(db);
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  });

  async function seedWake(world: BoundaryWorld, input: {
    status: string;
    runId?: string | null;
    createdAt?: Date;
  }) {
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: world.companyId,
      agentId: world.agentId,
      issueId: world.stepIssueId,
      source: "automation",
      reason: "workflow_step_runnable",
      requestKind: "workflow_resume",
      status: input.status,
      runId: input.runId ?? null,
      createdAt: input.createdAt ?? new Date(),
      payload: { issueId: world.stepIssueId, mutation: "workflow_resume" },
    }).returning();
    return wake!;
  }

  async function findWake(world: BoundaryWorld) {
    return findExistingWorkflowResumeWake(db, {
      companyId: world.companyId,
      agentId: world.agentId,
      issueId: world.stepIssueId,
    });
  }

  it("treats a recent null-run coalesced workflow resume wake as live", async () => {
    const world = await seedBoundaryWorld(db);
    const recent = new Date(Date.now() - COALESCED_NULL_RUN_MAX_AGE_MS + 60_000);
    const wake = await seedWake(world, { status: "coalesced", createdAt: recent });

    expect((await findWake(world))?.id).toBe(wake.id);
  });

  it("does not treat an old null-run coalesced workflow resume wake as live", async () => {
    const world = await seedBoundaryWorld(db);
    const stale = new Date(Date.now() - COALESCED_NULL_RUN_MAX_AGE_MS - 60_000);
    await seedWake(world, { status: "coalesced", createdAt: stale });

    expect(await findWake(world)).toBeNull();
  });

  it("still treats an old null-run queued workflow resume wake as live", async () => {
    const world = await seedBoundaryWorld(db);
    const stale = new Date(Date.now() - COALESCED_NULL_RUN_MAX_AGE_MS - 60_000);
    const wake = await seedWake(world, { status: "queued", createdAt: stale });

    expect((await findWake(world))?.id).toBe(wake.id);
  });

  it("treats a coalesced wake linked to a running heartbeat as live", async () => {
    const world = await seedBoundaryWorld(db);
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: world.companyId,
      agentId: world.agentId,
      issueId: world.stepIssueId,
      status: "running",
      invocationSource: "automation",
    }).returning();
    const wake = await seedWake(world, { status: "coalesced", runId: run!.id });

    expect((await findWake(world))?.id).toBe(wake.id);
  });

  it.each(["succeeded", "failed"] as const)(
    "does not treat a coalesced wake linked to a %s heartbeat as live",
    async (status) => {
      const world = await seedBoundaryWorld(db);
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: world.companyId,
        agentId: world.agentId,
        issueId: world.stepIssueId,
        status,
        invocationSource: "automation",
      }).returning();
      await seedWake(world, { status: "coalesced", runId: run!.id });

      expect(await findWake(world)).toBeNull();
    },
  );

  it("strips stale workflowRetry while preserving settlement metadata and dispatch diagnostics", async () => {
    const retry = {
      state: "dispatching",
      retryNumber: 1,
      maxRetries: 2,
      nextEligibleAt: "2026-12-09T00:00:00.000Z",
      sourceRequestId: "retry-request",
      sourceCompletedAt: "2026-12-09T00:00:00.000Z",
      lastErrorSummary: "temporary failure",
    };
    const world = await seedBoundaryWorld(db, {
      stepRunMetadata: {
        workflowRetry: retry,
        workflowRetryAttempts: [{ retryNumber: 1, errorSummary: "temporary failure" }],
        preservedKey: { nested: true },
      },
    });
    const existingSummary = "dispatch failed before terminal settlement";
    await db.update(workflowStepRuns)
      .set({ lastDispatchErrorSummary: existingSummary })
      .where(eq(workflowStepRuns.id, world.stepRunId));
    const now = new Date("2026-12-09T12:00:00.000Z");

    const settled = await settleRunningStepRunsForTerminalRun(db, {
      companyId: world.companyId,
      runId: world.runId,
      missionId: world.missionId,
      decision: "failed",
      now,
      discovery: "stuck_diagnostic",
    });

    expect(settled).toBe(1);
    const [step] = await db.select().from(workflowStepRuns)
      .where(eq(workflowStepRuns.id, world.stepRunId));
    const metadata = metadataRecord(step?.metadata);
    expect(step?.status).toBe("failed");
    expect(step?.lastDispatchErrorSummary).toBe(existingSummary);
    expect(metadata.workflowRetry).toBeUndefined();
    expect(metadata.workflowRetryAttempts).toEqual([{ retryNumber: 1, errorSummary: "temporary failure" }]);
    expect(metadata.preservedKey).toEqual({ nested: true });
    expect(metadata.terminalRunSettlement).toEqual({
      decision: "failed",
      source: "workflow_reconciler",
      settledAt: now.toISOString(),
    });
  });
});
