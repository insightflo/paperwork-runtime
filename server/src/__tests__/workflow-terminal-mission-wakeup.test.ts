import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  createDb,
  issues,
  missions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";

const { heartbeatWakeup } = vi.hoisted(() => ({ heartbeatWakeup: vi.fn() }));

vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return { ...actual, heartbeatService: () => ({ wakeup: heartbeatWakeup }) };
});
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>();
  return {
    ...actual,
    queueIssueAssignmentWakeup: (input: Parameters<typeof actual.queueIssueAssignmentWakeup>[0]) =>
      actual.queueIssueAssignmentWakeup({ ...input, heartbeat: { wakeup: heartbeatWakeup } }),
  };
});

import {
  cleanupFrozenTables,
  createFrozenRun,
  markRunStatus,
  seedCompanyWithMission,
  seedWorkflowDefinition,
  startExecutionDefinitionFixture,
  type ExecutionDefinitionFixture,
} from "./helpers/workflow-frozen-execution-fixture.js";
import { reconcileRunnableWorkflowStepWakeups } from "../services/workflow/reconciler.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEP = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEP("runnable workflow wakeups for terminal missions", () => {
  let fixture: Extract<ExecutionDefinitionFixture, { supported: true }>;
  let db: Db;

  beforeAll(async () => {
    const started = await startExecutionDefinitionFixture("terminal-mission-wakeups-");
    if (!started.supported) throw new Error(started.reason);
    fixture = started;
    db = createDb(fixture.connectionString);
  }, 60_000);

  afterEach(async () => {
    heartbeatWakeup.mockReset();
    await cleanupFrozenTables(db);
  });

  afterAll(async () => {
    if (fixture?.supported) await fixture.cleanup();
  });

  async function seedRunnableRun(issuePrefix: string, missionStatus: "active" | "completed" | "paused") {
    const seeded = await seedCompanyWithMission(fixture.sql, issuePrefix);
    const workflowId = await seedWorkflowDefinition(fixture.sql, {
      companyId: seeded.companyId,
      name: "terminal-mission-wakeup",
      stepsJson: [{ id: "execute", name: "Execute", agentId: seeded.agentId, dependencies: [] }],
    });
    const run = await createFrozenRun(db, { workflowId, companyId: seeded.companyId, missionId: seeded.missionId });
    await markRunStatus(db, run.id, "running");
    await db.update(workflowRuns)
      .set({ startedAt: new Date(Date.now() - 6 * 60_000) })
      .where(eq(workflowRuns.id, run.id));
    const [issue] = await db.insert(issues).values({
      companyId: seeded.companyId,
      missionId: seeded.missionId,
      identifier: `${issuePrefix}-${randomUUID().slice(0, 8)}`,
      title: "Runnable step",
      status: "todo",
      originKind: "workflow_execution",
      originRunId: run.id,
    }).returning();
    await db.insert(workflowStepRuns).values({
      workflowRunId: run.id,
      stepId: "execute",
      status: "pending",
      issueId: issue!.id,
      iterationIndex: 0,
    });
    if (missionStatus === "active") {
      await db.update(missions)
        .set({ status: "active", startedAt: new Date(), updatedAt: new Date() })
        .where(eq(missions.id, seeded.missionId));
    } else {
      await db.update(missions)
        .set({
          status: missionStatus,
          ...(missionStatus === "completed" ? { completedAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(eq(missions.id, seeded.missionId));
    }
    return { seeded, runId: run.id, issueId: issue!.id };
  }

  it("skips work-blocking mission runs without skipped wake rows while preserving active-mission recovery", async () => {
    heartbeatWakeup.mockResolvedValue({ id: "active-wake" });
    const completed = await seedRunnableRun("CM", "completed");
    const paused = await seedRunnableRun("PM", "paused");
    const active = await seedRunnableRun("AM", "active");
    const blockedRuns = [completed, paused];
    const beforeRows = new Map<string, unknown[]>();
    for (const blocked of blockedRuns) {
      beforeRows.set(blocked.runId, await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.workflowRunId, blocked.runId)));
    }

    const result = await reconcileRunnableWorkflowStepWakeups(db, 0);

    expect(result).toEqual([expect.objectContaining({ runId: active.runId, action: "recovered" })]);
    for (const blocked of blockedRuns) {
      expect(result.some((row) => row.runId === blocked.runId)).toBe(false);
      const afterRows = await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.workflowRunId, blocked.runId));
      expect(afterRows).toEqual(beforeRows.get(blocked.runId));
      expect(heartbeatWakeup.mock.calls.some((call) =>
        (call[1] as { payload?: Record<string, unknown> })?.payload?.workflowRunId === blocked.runId)).toBe(false);
    }
    const wakes = heartbeatWakeup.mock.calls.filter((call) =>
      (call[1] as { payload?: Record<string, unknown> })?.payload?.workflowRunId === active.runId);
    expect(wakes).toHaveLength(1);
  });
});
