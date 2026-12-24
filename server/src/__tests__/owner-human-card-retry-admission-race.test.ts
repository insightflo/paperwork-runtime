import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { missions, workflowRuns, workflowStepRuns } from "@paperwork/db";
import {
  seedCompanyWithMission,
  seedWorkflowDefinition,
  startExecutionDefinitionFixture,
  type ExecutionDefinitionFixtureDb,
} from "./helpers/workflow-execution-definition-fixture.js";
import { createWorkflowRunWithDefinition } from "../services/workflow/workflow-run-create.js";
import { evaluateOwnerHumanCardAdmission } from "../services/missions/owner-human-card-admission-guards.js";
import { scheduleWorkflowStepRetry } from "../services/workflow/step-retry-scheduler.js";

const typedFailure = { schemaVersion: 1, code: "timeout", retryability: "transient" } as const;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function missingGrantEvidence(input: { workflowRunId: string; stepRunId: string; agentName: string }) {
  return JSON.stringify({
    schemaVersion: 1, exhausted: true, cause: "missing_tool_grant", attemptCount: 0,
    lastFailureCause: "the typed tool grant is absent",
    humanRequiredCause: { kind: "missing_tool_grant", toolName: "fetch", agentName: input.agentName },
    target: { workflowRunId: input.workflowRunId, stepRunId: input.stepRunId, executionGeneration: 0 },
  });
}

describe("owner human admission versus scheduled workflow retry", () => {
  let fixture: ExecutionDefinitionFixtureDb;
  beforeAll(async () => {
    const started = await startExecutionDefinitionFixture("admission-retry-race-");
    if (!started.supported) throw new Error(started.reason);
    fixture = started;
  }, 60_000);
  afterAll(async () => { await fixture.cleanup(); });

  async function lockWaiterCount(): Promise<number> {
    const rows = await fixture.sql<{ count: number }[]>`
      select count(*)::int as count from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `;
    return rows[0]?.count ?? 0;
  }
  async function waitForLockWaiters(count: number) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (await lockWaiterCount() >= count) return;
      await wait(25);
    }
    throw new Error(`timed out waiting for ${count} PostgreSQL lock waiters`);
  }

  it("serializes behind the retry scheduler and then vetoes admission for the pending retry", async () => {
    const prefix = `AR${randomUUID().slice(0, 6)}`;
    const scope = await seedCompanyWithMission(fixture.sql, prefix);
    const agentName = `ExecDef Owner ${prefix}`;
    const workflowId = await seedWorkflowDefinition(fixture.sql, {
      companyId: scope.companyId,
      stepsJson: [{ id: "collect", type: "tool", toolNames: ["fetch"], agentName, onFailure: "retry", maxRetries: 2 }],
    });
    const run = await createWorkflowRunWithDefinition(fixture.db, {
      workflowId, companyId: scope.companyId, missionId: scope.missionId, triggeredBy: "race-test", metadata: {},
    });
    await fixture.sql`update workflow_runs set status = 'failed', completed_at = now() where id = ${run.id}`;
    const metadata = { toolResult: { success: false, failure: typedFailure } };
    const [stepRun] = await fixture.db.insert(workflowStepRuns).values({
      workflowRunId: run.id, stepId: "collect", status: "failed", retryCount: 0, executionGeneration: 0,
      completedAt: new Date(), metadata,
    }).returning();

    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((resolve) => { releaseBlocker = resolve; });
    let signalBlockerHolds!: () => void;
    const blockerHolds = new Promise<void>((resolve) => { signalBlockerHolds = resolve; });
    const blockerDb = fixture.openConnection();
    const blocker = blockerDb.transaction(async (tx) => {
      await tx.select().from(missions).where(and(eq(missions.id, scope.missionId), eq(missions.companyId, scope.companyId))).for("update");
      signalBlockerHolds();
      await blockerGate;
    });
    // The scheduler connection must open only after the blocker owns the mission
    // row: without this barrier the scheduler can win the row and finish before
    // the admission starts, so only one waiter ever appears (CI shard 6, PR 1683).
    // If the blocker transaction fails before holding the lock, fail with that
    // error instead of hanging on the barrier.
    await Promise.race([blockerHolds, blocker]);

    // A wait timeout must not leave the blocker transaction open for cleanup to
    // force-close (that produced the CI's two CONNECTION_CLOSED rejections that
    // buried the real timeout error). Release the blocker, let the started
    // transactions drain, then rethrow the original timeout.
    const waitForLockWaitersOrRelease = async (count: number, pending: Array<Promise<unknown>>) => {
      try {
        await waitForLockWaiters(count);
      } catch (error) {
        releaseBlocker();
        await Promise.allSettled(pending);
        throw error;
      }
    };

    const schedulerDb = fixture.openConnection();
    const scheduled = scheduleWorkflowStepRetry(schedulerDb, {
      companyId: scope.companyId, workflowRunId: run.id, stepRunId: stepRun!.id,
      retryNumber: 1, maxRetries: 2, delaySeconds: 60,
      observedStatus: "failed", observedRetryCount: 0,
      observedCompletedAt: stepRun!.completedAt, observedLastDispatchRequestId: null,
      observedMetadataSnapshot: metadata, errorSummary: "typed timeout", observedExecutionGeneration: 0,
    });
    await waitForLockWaitersOrRelease(1, [blocker, scheduled]);

    const admissionDb = fixture.openConnection();
    const admission = admissionDb.transaction(async (tx) => {
      // Same mission -> run fence prefix as submitMissionOwnerDecision's owner-human authority lock.
      await tx.select().from(missions).where(and(eq(missions.id, scope.missionId), eq(missions.companyId, scope.companyId))).for("update");
      await tx.select().from(workflowRuns).where(and(eq(workflowRuns.id, run.id), eq(workflowRuns.companyId, scope.companyId))).for("update");
      return evaluateOwnerHumanCardAdmission(tx, {
        companyId: scope.companyId, missionId: scope.missionId, decision: "request_input",
        evidence: missingGrantEvidence({ workflowRunId: run.id, stepRunId: stepRun!.id, agentName }),
        authority: { targetKind: "oversight", agentId: scope.agentId },
      });
    });
    await waitForLockWaitersOrRelease(2, [blocker, scheduled, admission]);
    releaseBlocker();

    await expect(scheduled).resolves.toMatchObject({ result: "scheduled", retryNumber: 1 });
    const result = await admission;
    expect(result.accepted).toBe(false);
    if (!result.accepted) expect(result.causeCode).toBe("IN_FLIGHT_RECOVERY");
    await blocker;
  }, 20_000);
});
