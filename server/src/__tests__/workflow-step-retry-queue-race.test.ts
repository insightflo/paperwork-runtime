import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  failIssueBackedAttempt,
  retryKey,
  seedIssueBackedRetryWorkflow,
  type TestDb,
} from "./helpers/workflow-step-retry-issue-fixture.js";
import { syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { readWorkflowRetryMetadata } from "../services/workflow/retry-policy.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "../services/heartbeat.js";
import { promoteQueuedWakeupRequest as promoteViaQueue } from "../services/heartbeat-followup-queue.js";
import {
  promoteQueuedWakeupRequest as promoteFollowupWake,
  type HeartbeatFollowupPromotionDeps,
} from "../services/heartbeat-followup-promotion.js";
import { enrichWakeContextSnapshot } from "../services/heartbeat-wake-context.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { ISSUE_RUN_START_STATUSES, PROMOTED_REJECT_ISSUE_STATUSES } from "../services/heartbeat-queue-lifecycle.js";
import { budgetService } from "../services/budgets.js";
import type { HeartbeatFollowupQueueDeps } from "../services/heartbeat-followup-queue.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip retry queue race tests: ${support.reason ?? "unsupported"}`);

describeEP("workflow step retry queue race", () => {
  let db!: TestDb;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("retry-queue-race-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "RetryQueueRaceCo", status: "active" });
  }, 60_000);

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function step(stepRunId: string) {
    const [row] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    return row;
  }

  /**
   * [flake 2026-12-24, PR 1684 run 51519074864] The seeded attempt starts a real background
   * execution (claim -> executeRun -> adapter). Its ending chain writes late: the run-start
   * write sets the agent "running" unconditionally, finalizeAgentStatus is a read-then-write,
   * and the terminal-release continuation promotes queued wakes once the agent looks free.
   * If that chain is still in flight when the retry wake exists, it can overwrite the pause
   * and promote the wake — and since #1683 the promotion also moves the step to running.
   * So the first two tests settle that chain before the retry is seeded: bounded wait until
   * the agent has no queued or running run, no queued or deferred wake, and its status is
   * not running; then re-establish the pause and require it to hold (the two unguarded agent
   * status writes can still land right after the conditions pass).
   */
  async function agentHasNoLiveWork(agentId: string) {
    const [agent] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId));
    const runs = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    const wakes = await db.select({ status: agentWakeupRequests.status }).from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    return agent?.status !== "running"
      && !runs.some((row) => row.status === "queued" || row.status === "running")
      && !wakes.some((row) => row.status === "queued" || row.status === "deferred_issue_execution");
  }

  async function settleSeededAttemptAndPauseAgent(agentId: string) {
    await vi.waitFor(async () => {
      if (!(await agentHasNoLiveWork(agentId))) throw new Error("seeded attempt has not settled yet");
    }, { timeout: 45_000, interval: 50 });
    // A terminal run row alone is not enough: the ending chain can still hold a read-then-write
    // on the agent status. Re-establish the pause and require it to hold together with the
    // settled state across a bounded re-check window.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await db.update(agents).set({ status: "paused", updatedAt: new Date() }).where(eq(agents.id, agentId));
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (await agentHasNoLiveWork(agentId)) {
        const [agent] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, agentId));
        if (agent?.status === "paused") return;
      }
    }
    throw new Error(`agent ${agentId} did not stay paused after the seeded attempt settled`);
  }

  /** Real queue-level deps (admission, budget, mission gates) around the shared promotion. */
  function queueDeps(): HeartbeatFollowupQueueDeps {
    const promotionDeps: HeartbeatFollowupPromotionDeps = {
      deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
      issueRunStartStatuses: ISSUE_RUN_START_STATUSES,
      enrichWakeContextSnapshot,
      resolveSessionBeforeForWakeup: async () => null,
    };
    return {
      db,
      deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
      promotedRejectIssueStatuses: PROMOTED_REJECT_ISSUE_STATUSES,
      enrichWakeContextSnapshot,
      isWorkflowStepResumeWake,
      getInvocationBlock: budgetService(db).getInvocationBlock,
      promote: (tx, input) => promoteFollowupWake(promotionDeps, tx, input),
    };
  }

  async function retryEvents(workflowRunId: string) {
    return db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowRunId, workflowRunId),
      eq(workflowTransitionEvents.eventType, "workflow_step_retry_scheduled"),
    ));
  }
  async function waitForWakeRun(wakeupRequestId: string) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, wakeupRequestId));
      if (run) return run;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for heartbeat run for wake ${wakeupRequestId}`);
  }

  it("marks retry dispatching from exact accepted wake evidence and stays stable on repeated sync", async () => {
    const seeded = await seedIssueBackedRetryWorkflow(db, companyId, { maxRetries: 2 });
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, seeded.agentId));
    await settleSeededAttemptAndPauseAgent(seeded.agentId);
    await failIssueBackedAttempt(db, companyId, seeded.stepRunId);

    await syncWorkflowRunState(db, seeded.workflowRunId);

    const [firstWake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, retryKey(seeded.stepRunId, 1)));
    expect(firstWake.workflowRunId).toBe(seeded.workflowRunId);
    expect(firstWake.workflowStepRunId).toBe(seeded.stepRunId);
    expect(firstWake.issueId).toBe(seeded.issueId);

    await syncWorkflowRunState(db, seeded.workflowRunId);

    const after = await step(seeded.stepRunId);
    const retryMeta = readWorkflowRetryMetadata((after.metadata as Record<string, unknown>).workflowRetry);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, retryKey(seeded.stepRunId, 1)));
    const events = await retryEvents(seeded.workflowRunId);
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, seeded.workflowRunId));
    expect(after.status).toBe("pending");
    expect(after.retryCount).toBe(1);
    expect(retryMeta?.state).toBe("dispatching");
    expect(run.status).toBe("running");
    expect(events).toHaveLength(1);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].id).toBe(firstWake.id);
    expect(wakes[0].issueId).toBe(seeded.issueId);
    expect(["queued", "claimed"]).toContain(wakes[0].status);
    // 'claimed' 전환과 heartbeat_runs/runId 바인딩은 별도 쓰기라 원격 러너에서는
    //   (claimed ∧ runId=null) 뿐 아니라 (queued ∧ runId≠null) 과도기 스냅샷도 잡힌다
    //   (run 43240632853 shard3). (queued∧unbound | claimed∧bound) 일관 쌍이 될 때까지
    //   같은 행을 다시 읽는다 — 다른 상태로 넘어가면 폴링을 끝내고 아래 단언이 판정한다.
    await vi.waitFor(async () => {
      const [row] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakes[0].id));
      if (!row) throw new Error(`retry wake ${wakes[0].id} disappeared while settling`);
      if (row.status === "queued" && row.runId !== null)
        throw new Error(`retry wake ${row.id} is queued but already bound to run ${row.runId}`);
      if (row.status === "claimed" && row.runId === null)
        throw new Error(`retry wake ${row.id} is claimed but runId is still unbound`);
      wakes[0] = row;
    }, { timeout: 10_000, interval: 25 });
    expect(["queued", "claimed"]).toContain(wakes[0].status);
    if (wakes[0].status === "queued") expect(wakes[0].runId).toBeNull();
    if (wakes[0].status === "claimed") expect(wakes[0].runId).not.toBeNull();
  }, 60_000);

  it("a promoted retry wake moves its step to running while the retry stays dispatching", async () => {
    // Same retry as the previous test: the agent is paused when the retry wake is queued.
    const seeded = await seedIssueBackedRetryWorkflow(db, companyId, { maxRetries: 2 });
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, seeded.agentId));
    await settleSeededAttemptAndPauseAgent(seeded.agentId);
    await failIssueBackedAttempt(db, companyId, seeded.stepRunId);

    await syncWorkflowRunState(db, seeded.workflowRunId);

    const [firstWake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, retryKey(seeded.stepRunId, 1)));
    expect(firstWake).toMatchObject({ status: "queued", runId: null, workflowStepRunId: seeded.stepRunId });

    // The agent becomes free and the queue promotes the wake. This is the promotion only:
    // the promoted run is created queued and is never claimed, so it cannot reach a real
    // adapter and cannot end before the assertions below.
    await db.update(agents).set({ status: "active", updatedAt: new Date() }).where(eq(agents.id, seeded.agentId));
    const [freeAgent] = await db.select().from(agents).where(eq(agents.id, seeded.agentId));
    const promotedRun = await promoteViaQueue(queueDeps(), freeAgent!, firstWake.id);
    expect(promotedRun).toMatchObject({ status: "queued", issueId: seeded.issueId, agentId: seeded.agentId });

    const [promotedWake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, firstWake.id));
    expect(promotedWake).toMatchObject({ runId: promotedRun!.id });
    expect((await step(seeded.stepRunId)).status).toBe("running");

    await syncWorkflowRunState(db, seeded.workflowRunId);

    const after = await step(seeded.stepRunId);
    const retryMeta = readWorkflowRetryMetadata((after.metadata as Record<string, unknown>).workflowRetry);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, retryKey(seeded.stepRunId, 1)));
    const events = await retryEvents(seeded.workflowRunId);
    expect(after.status).toBe("running");
    expect(after.retryCount).toBe(1);
    expect(retryMeta?.state).toBe("dispatching");
    expect(wakes).toHaveLength(1);
    expect(wakes[0].runId).toBe(promotedRun!.id);
    expect(events).toHaveLength(1);

    // Drain: the promoted run was never started; settle it and its wake so no queued work lingers.
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), error: "retry queue race test drain", updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, promotedRun!.id));
    await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(agentWakeupRequests.id, firstWake.id));
  }, 60_000);

  it("accepts the real deferred_issue_execution retry wake and stays dispatching across repeated syncs", async () => {
    const seeded = await seedIssueBackedRetryWorkflow(db, companyId, { maxRetries: 2, delaySeconds: 1 });
    await failIssueBackedAttempt(db, companyId, seeded.stepRunId);

    await syncWorkflowRunState(db, seeded.workflowRunId);

    const blockerAgentId = randomUUID();
    const blockerRunId = randomUUID();
    await db.insert(agents).values({
      id: blockerAgentId,
      companyId,
      name: "Blocker",
      role: "worker",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: blockerRunId,
      companyId,
      agentId: blockerAgentId,
      issueId: seeded.issueId,
      invocationSource: "test",
      status: "running",
      startedAt: new Date(),
    });
    await db.update(issues).set({
      executionRunId: blockerRunId,
      executionAgentNameKey: "blocker",
      updatedAt: new Date(),
    }).where(eq(issues.id, seeded.issueId));
    await new Promise((resolve) => setTimeout(resolve, 1_100));

    await syncWorkflowRunState(db, seeded.workflowRunId);
    await syncWorkflowRunState(db, seeded.workflowRunId);

    const after = await step(seeded.stepRunId);
    const retryMeta = readWorkflowRetryMetadata((after.metadata as Record<string, unknown>).workflowRetry);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, retryKey(seeded.stepRunId, 1)));
    const events = await retryEvents(seeded.workflowRunId);
    const deferredWakes = wakes.filter((row) => row.status === "deferred_issue_execution");
    expect(after.status).toBe("pending");
    expect(after.retryCount).toBe(1);
    expect(retryMeta?.state).toBe("dispatching");
    expect(events).toHaveLength(1);
    expect(wakes).toHaveLength(1);
    expect(deferredWakes).toHaveLength(1);
    expect(deferredWakes[0].workflowRunId).toBe(seeded.workflowRunId);
    expect(deferredWakes[0].workflowStepRunId).toBe(seeded.stepRunId);
    expect(deferredWakes[0].issueId).toBe(seeded.issueId);
  });

  it("schedules retry 2 only after live retry execution becomes terminal", async () => {
    const seeded = await seedIssueBackedRetryWorkflow(db, companyId, { maxRetries: 2 });
    await failIssueBackedAttempt(db, companyId, seeded.stepRunId);
    await syncWorkflowRunState(db, seeded.workflowRunId);

    const firstKey = retryKey(seeded.stepRunId, 1);
    const [firstWake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, firstKey));
    const firstRun = await waitForWakeRun(firstWake.id);
    await db.update(agentWakeupRequests).set({ status: "completed", finishedAt: new Date(), updatedAt: new Date() }).where(eq(agentWakeupRequests.id, firstWake.id));
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), error: "retry 1 failed" }).where(eq(heartbeatRuns.id, firstRun.id));
    await db.update(issues).set({ status: "blocked", updatedAt: new Date(), executionRunId: null, executionAgentNameKey: null, executionLockedAt: null }).where(eq(issues.id, seeded.issueId));

    await syncWorkflowRunState(db, seeded.workflowRunId);

    const after = await step(seeded.stepRunId);
    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.workflowRunId, seeded.workflowRunId),
      eq(agentWakeupRequests.workflowStepRunId, seeded.stepRunId),
    ));
    const events = await retryEvents(seeded.workflowRunId);
    expect(after.status).toBe("pending");
    expect(after.retryCount).toBe(2);
    expect(events).toHaveLength(2);
    expect(wakes.filter((row) => row.idempotencyKey === firstKey)).toHaveLength(1);
    expect(wakes.filter((row) => row.idempotencyKey === retryKey(seeded.stepRunId, 2))).toHaveLength(1);
  });

  it("keeps rejected retry waiting without consuming retry 2", async () => {
    const seeded = await seedIssueBackedRetryWorkflow(db, companyId, {
      maxRetries: 2,
      agentStatus: "paused",
    });
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, seeded.agentId));
    await failIssueBackedAttempt(db, companyId, seeded.stepRunId);

    await syncWorkflowRunState(db, seeded.workflowRunId);
    const after = await step(seeded.stepRunId);
    const retryMeta = readWorkflowRetryMetadata((after.metadata as Record<string, unknown>).workflowRetry);

    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, retryKey(seeded.stepRunId, 1)));
    const retry2Wakes = await db.select().from(agentWakeupRequests).where(
      eq(agentWakeupRequests.idempotencyKey, retryKey(seeded.stepRunId, 2)),
    );
    const events = await retryEvents(seeded.workflowRunId);
    const liveAccepted = wakes.filter((row) => ["queued", "claimed", "deferred_issue_execution", "coalesced"].includes(row.status));
    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(after.status).toBe("pending");
    expect(after.retryCount).toBe(1);
    expect(retryMeta?.state).toBe("waiting");
    expect(events).toHaveLength(1);
    expect(liveAccepted).toHaveLength(0);
    expect(wakes.every((row) => row.status === "skipped")).toBe(true);
    expect(retry2Wakes).toHaveLength(0);
    expect(issue.status).toBe("blocked");
  });
});
