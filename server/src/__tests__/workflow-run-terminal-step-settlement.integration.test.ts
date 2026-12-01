// [purpose] P0-25 — terminal(failed/skipped) step 의 열린 이슈가 run 수렴을 영구 차단하지 않는지,
//   zero-pending deadlock 수렴, 그리고 회복 채널 유예 계약을 검증한다.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  createDb,
  heartbeatRuns,
  instanceSettings,
  workflowRuns,
  workflowStepRuns,
  workflowTerminalDecisions,
  workflowTransitionEvents,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { cleanupTerminalBoundaryTables } from "./helpers/run-terminal-boundary-fixture.js";
import {
  seedBoundaryIntegrationRun,
  setRunTerminalBoundaryFlag,
} from "./helpers/run-terminal-boundary-integration-fixtures.js";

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

import { reconcileDeadlockedWorkflowRuns, reconcileStuckWorkflowRuns } from "../services/workflow/reconciler.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip terminal step settlement: ${support.reason ?? "unsupported"}`);

describeEP("workflow run terminal step settlement", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("terminal-step-settlement-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    heartbeatWakeup.mockReset();
    await db.delete(workflowTransitionEvents);
    await db.delete(activityLog);
    await db.delete(instanceSettings);
    await cleanupTerminalBoundaryTables(db);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const runOf = async (runId: string) =>
    await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).then((rows) => rows[0]);
  const decisionsOf = async (runId: string) =>
    await db.select().from(workflowTerminalDecisions).where(eq(workflowTerminalDecisions.workflowRunId, runId));
  const stepsOf = async (runId: string) =>
    await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, runId));

  it("settles a run whose remaining steps are failed/skipped with open linked issues and no heartbeat", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedBoundaryIntegrationRun(db, {
      startedAt: new Date(Date.now() - 2 * 3_600_000),
      steps: [
        { stepId: "collect", status: "failed", issueStatus: "in_progress" },
        { stepId: "post", status: "skipped", dependencies: ["collect"] },
      ],
    });

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([expect.objectContaining({ runId: world.runId, action: "recovered" })]);
    expect((await runOf(world.runId))?.status).toBe("failed");
    expect(await decisionsOf(world.runId)).toEqual([
      expect.objectContaining({
        policyCause: "recovery_deadline_hard",
        discoveryPath: "stuck_diagnostic",
        origin: "reconciler",
      }),
    ]);
    // idempotent — 이미 종결된 run 은 다시 처리하지 않는다.
    const second = await reconcileStuckWorkflowRuns(db, 60);
    expect(second.filter((row) => row.runId === world.runId)).toHaveLength(0);
    expect(await decisionsOf(world.runId)).toHaveLength(1);
  });

  it("does not let a terminal rework iteration's open issue hold the run alive", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedBoundaryIntegrationRun(db, {
      startedAt: new Date(Date.now() - 2 * 3_600_000),
      steps: [
        { stepId: "collect", status: "failed", issueStatus: "in_progress" },
        { stepId: "post", status: "skipped", dependencies: ["collect"] },
      ],
    });
    await db.update(workflowStepRuns).set({ iterationIndex: 1 })
      .where(eq(workflowStepRuns.workflowRunId, world.runId));

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([expect.objectContaining({ runId: world.runId, action: "recovered" })]);
    expect((await runOf(world.runId))?.status).toBe("failed");
    expect(await decisionsOf(world.runId)).toEqual([
      expect.objectContaining({ policyCause: "recovery_deadline_hard", discoveryPath: "stuck_diagnostic", origin: "reconciler" }),
    ]);
  });

  it("still skips a failed step's run when a lifecycle-active heartbeat is bound to it", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedBoundaryIntegrationRun(db, {
      startedAt: new Date(Date.now() - 2 * 3_600_000),
      steps: [
        { stepId: "collect", status: "failed", issueStatus: "in_progress" },
        { stepId: "post", status: "skipped", dependencies: ["collect"] },
      ],
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(), companyId: world.companyId, agentId: world.agentId,
      issueId: world.issueIdsByStep["collect"]!, status: "running", invocationSource: "assignment",
    });

    const results = await reconcileStuckWorkflowRuns(db, 60);

    expect(results).toEqual([
      expect.objectContaining({ runId: world.runId, action: "skipped", reason: "Active workflow step execution is still running" }),
    ]);
    expect((await runOf(world.runId))?.status).toBe("running");
    expect(await decisionsOf(world.runId)).toHaveLength(0);
  });

  it("converges a zero-pending run with a failed predecessor without waiting for the 60-minute stuck pass", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedBoundaryIntegrationRun(db, {
      startedAt: new Date(Date.now() - 6 * 60_000),
      steps: [
        { stepId: "collect", status: "failed" },
        { stepId: "post", status: "skipped", dependencies: ["collect"] },
      ],
    });

    const results = await reconcileDeadlockedWorkflowRuns(db, 5);

    expect(results).toEqual([expect.objectContaining({ runId: world.runId, action: "recovered" })]);
    expect((await runOf(world.runId))?.status).toBe("failed");
    expect(await decisionsOf(world.runId)).toEqual([
      expect.objectContaining({
        policyCause: "recovery_deadline_hard",
        discoveryPath: "deadlock_detection",
        origin: "deadlock_reconciler",
      }),
    ]);
    const second = await reconcileDeadlockedWorkflowRuns(db, 5);
    expect(second.filter((row) => row.runId === world.runId)).toHaveLength(0);
    expect(await decisionsOf(world.runId)).toHaveLength(1);
  });

  it("leaves a zero-pending run with a running step untouched", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedBoundaryIntegrationRun(db, {
      startedAt: new Date(Date.now() - 6 * 60_000),
      steps: [
        { stepId: "collect", status: "failed" },
        { stepId: "post", status: "running", dependencies: ["collect"] },
      ],
    });

    const results = await reconcileDeadlockedWorkflowRuns(db, 5);

    expect(results).toEqual([]);
    expect((await runOf(world.runId))?.status).toBe("running");
    expect((await stepsOf(world.runId)).find((step) => step.stepId === "post")?.status).toBe("running");
    expect(await decisionsOf(world.runId)).toHaveLength(0);
  });

  it.each([true, false])("leaves a zero-pending run with an in_review failed-step issue untouched (boundary flag %s)", async (boundaryEnabled) => {
    await setRunTerminalBoundaryFlag(db, boundaryEnabled);
    const world = await seedBoundaryIntegrationRun(db, {
      startedAt: new Date(Date.now() - 6 * 60_000),
      steps: [
        { stepId: "collect", status: "failed", issueStatus: "in_review" },
        { stepId: "post", status: "skipped", dependencies: ["collect"] },
      ],
    });

    const results = await reconcileDeadlockedWorkflowRuns(db, 5);

    expect(results).toEqual([]);
    expect((await runOf(world.runId))?.status).toBe("running");
    expect(await decisionsOf(world.runId)).toHaveLength(0);
  });

  it("defers zero-pending convergence while an unblock recovery channel is open (boundary flag ON)", async () => {
    await setRunTerminalBoundaryFlag(db, true);
    const world = await seedBoundaryIntegrationRun(db, {
      startedAt: new Date(Date.now() - 6 * 60_000),
      steps: [
        { stepId: "collect", status: "failed", issueStatus: "blocked", unblock: true },
        { stepId: "post", status: "skipped", dependencies: ["collect"] },
      ],
    });

    const results = await reconcileDeadlockedWorkflowRuns(db, 5);

    expect(results).toEqual([expect.objectContaining({
      runId: world.runId, action: "skipped", reason: expect.stringContaining("deferred"),
    })]);
    expect((await runOf(world.runId))?.status).toBe("running");
    expect(await decisionsOf(world.runId)).toHaveLength(0);
    expect(await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.workflowRunId, world.runId))).toHaveLength(0);
  });
});
