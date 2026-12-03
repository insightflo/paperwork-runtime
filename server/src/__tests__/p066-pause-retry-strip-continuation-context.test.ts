import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY } from "@paperclipai/adapter-utils";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, missions, type Db } from "@paperclipai/db";
import { parseObject } from "../adapters/utils.js";
import { commitAgentResume } from "../services/heartbeat-agent-resume.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "../services/heartbeat.js";
import {
  PROVIDER_403_LADDER_WAKEUP_REASON,
  reconcileProvider403LadderWakeups,
} from "../services/heartbeat-provider403-ladder.js";
import { pauseControlSchema, readPauseControl, type PauseReceipt } from "../services/heartbeat-pause-contract.js";
import { deliverPauseResume } from "../services/heartbeat-pause-delivery.js";
import { lockPauseFacts, recordPauseScope } from "../services/heartbeat-pause-intents.js";
import {
  evaluateHeartbeatFailureAutoRetryPolicy,
  isTurnBudgetContinuationContext,
  stripTurnBudgetContinuationContext,
  TURN_BUDGET_CONTINUATION_ADMISSION_KEY,
  TURN_BUDGET_CONTINUATION_COUNT_KEY,
  TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY,
} from "../services/heartbeat-retry-context.js";
import { enqueueAdapterFallbackRun, enqueueProcessLossRetry, type HeartbeatRetryEnqueueDeps } from "../services/heartbeat-retry-enqueue.js";
import { enforceTurnBudgetContinuationAdmissionAtDispatch, turnBudgetContinuationRuntimeViolation } from "../services/heartbeat-turn-budget-dispatch.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

function makeCheckpoint(sessionId: string) {
  return { version: 1 as const, adapterType: "pi_local", sessionId, sessionParams: { sessionId, cwd: "/tmp" }, displayId: sessionId, cwd: "/tmp" };
}

function makeDeps(db: Db, sessionBefore: string | null = null): HeartbeatRetryEnqueueDeps {
  return { db, resolveSessionBeforeForWakeup: async () => sessionBefore, appendRunEvent: async () => undefined };
}

describe("stripTurnBudgetContinuationContext", () => {
  it("strips OfRunId, Checkpoint, Admission, and Count by default while preserving unrelated keys", () => {
    const original = {
      issueId: "iss-1",
      missionId: "mis-1",
      workflowRunId: "wf-1",
      taskKey: "mission:mis-1",
      [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: "parent-run-1",
      [TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]: makeCheckpoint("sess-1"),
      [TURN_BUDGET_CONTINUATION_ADMISSION_KEY]: { version: 1, outcome: "admitted" },
      [TURN_BUDGET_CONTINUATION_COUNT_KEY]: 1,
    };
    const stripped = stripTurnBudgetContinuationContext(original);
    expect(stripped).toEqual({ issueId: "iss-1", missionId: "mis-1", workflowRunId: "wf-1", taskKey: "mission:mis-1" });
    expect(original[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]).toBe("parent-run-1");
    expect(original[TURN_BUDGET_CONTINUATION_COUNT_KEY]).toBe(1);
  });

  it("preserves turnBudgetContinuationCount when preserveCount is true", () => {
    const stripped = stripTurnBudgetContinuationContext({
      issueId: "iss-1",
      missionId: "mis-1",
      [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: "parent-run-1",
      [TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]: makeCheckpoint("sess-1"),
      [TURN_BUDGET_CONTINUATION_ADMISSION_KEY]: { version: 1, outcome: "admitted" },
      [TURN_BUDGET_CONTINUATION_COUNT_KEY]: 1,
    }, { preserveCount: true });
    expect(stripped).toEqual({ issueId: "iss-1", missionId: "mis-1", [TURN_BUDGET_CONTINUATION_COUNT_KEY]: 1 });
    expect(isTurnBudgetContinuationContext(stripped)).toBe(false);
  });
});

describeEmbeddedPostgres("P0-66 strip leaked turnBudgetContinuation* context on pause-resume & retries", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p066-strip-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  }, 60_000);

  async function seedContinuationParent(sessionBefore = "sess-before", sessionAfter = "11-15-58") {
    const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), issueId = randomUUID(), rootRunId = randomUUID();
    const prefix = `P66${companyId.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "P066 Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "P066 Agent", role: "engineer", status: "active", adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "P066 mission", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, missionId, title: "P066 issue", status: "todo", assigneeAgentId: agentId, identifier: `${prefix}-1` });
    const [rootWake] = await db.insert(agentWakeupRequests).values({
      companyId, agentId, issueId, missionId, source: "on_demand", triggerDetail: "manual",
      requestKind: "on_demand", reason: "initial", status: "completed",
    }).returning();
    const [rootRun] = await db.insert(heartbeatRuns).values({
      id: rootRunId, companyId, agentId, issueId, invocationSource: "on_demand", triggerDetail: "manual",
      status: "failed", errorCode: "turn_budget_exceeded", wakeupRequestId: rootWake!.id,
      startedAt: new Date(Date.now() - 10_000), finishedAt: new Date(Date.now() - 5_000),
      sessionIdAfter: sessionBefore, contextSnapshot: { issueId, missionId, taskKey: `mission:${missionId}` },
    }).returning();
    await db.update(agentWakeupRequests).set({ runId: rootRun!.id }).where(eq(agentWakeupRequests.id, rootWake!.id));
    await db.update(issues).set({ executionRunId: rootRun!.id }).where(eq(issues.id, issueId));
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const contRun = await enqueueProcessLossRetry(makeDeps(db, sessionBefore), rootRun!, agent!, new Date(), {
      kind: "turn_budget_continuation",
      checkpoint: makeCheckpoint(sessionBefore),
    });
    if (!contRun) throw new Error("expected continuation child run");
    // Simulate continuation child advancing session and carrying admission metadata before failing/pausing.
    const leakedCtx = {
      ...parseObject(contRun.contextSnapshot),
      [TURN_BUDGET_CONTINUATION_ADMISSION_KEY]: { version: 1, outcome: "admitted", childRunId: contRun.id },
    };
    await db.update(heartbeatRuns).set({
      status: "running",
      startedAt: new Date(),
      sessionIdAfter: sessionAfter,
      contextSnapshot: leakedCtx,
    }).where(eq(heartbeatRuns.id, contRun.id));
    const [updatedCont] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, contRun.id));
    return { companyId, agentId, missionId, issueId, rootRun: rootRun!, contRun: updatedCont!, agent: agent! };
  }

  it.each(["process_lost", "adapter_failed_transient"] as const)(
    "enqueueProcessLossRetry(%s) strips OfRunId/Checkpoint/Admission, preserves Count=1, and clears continuation flag",
    async (kind) => {
      const { contRun, agent } = await seedContinuationParent("sess-11-10", "sess-11-15");
      expect(isTurnBudgetContinuationContext(parseObject(contRun.contextSnapshot))).toBe(true);
      await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, contRun.id));
      const child = await enqueueProcessLossRetry(makeDeps(db, "sess-11-15"), contRun, agent, new Date(), { kind });
      expect(child).not.toBeNull();
      const ctx = parseObject(child!.contextSnapshot);
      expect(ctx[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]).toBeUndefined();
      expect(ctx[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]).toBeUndefined();
      expect(ctx[TURN_BUDGET_CONTINUATION_ADMISSION_KEY]).toBeUndefined();
      expect(ctx[TURN_BUDGET_CONTINUATION_COUNT_KEY]).toBe(1);
      expect(ctx.issueId).toBe(contRun.issueId);
      expect(isTurnBudgetContinuationContext(ctx)).toBe(false);
    },
  );

  it("deliverPauseResume from drain-cancelled turn_budget_continuation parent strips OfRunId/Checkpoint/Admission, preserves Count=1, advances sessionIdBefore, and passes pre-exec dispatch gates", async () => {
    const { contRun, agentId } = await seedContinuationParent("11-10-00", "11-15-58");
    const scope = await db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      const saved = await recordPauseScope(t, await lockPauseFacts(t, {
        companyId: contRun.companyId, agentId, heartbeatRunIds: [contRun.id], cause: "manual_pause",
      }));
      await tx.update(agents).set({ status: "paused", pausedAt: new Date() }).where(eq(agents.id, agentId));
      await tx.update(heartbeatRuns).set({ status: "cancelled", errorCode: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, contRun.id));
      await tx.update(agentWakeupRequests).set({ status: "cancelled", finishedAt: new Date() }).where(eq(agentWakeupRequests.id, contRun.wakeupRequestId!));
      return saved;
    });
    await commitAgentResume(db, agentId);
    const originalReceipt = scope.receipts.find((r) => r.identity.heartbeatRunId === contRun.id)!;
    const [wakeRow] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, originalReceipt.id));
    const currentReceipt = readPauseControl(wakeRow!) as PauseReceipt;
    await db.update(agentWakeupRequests).set({
      payload: pauseControlSchema.parse({
        ...currentReceipt,
        stopped: {
          method: "legacy_execution_cleanup", observedAt: new Date().toISOString(),
          heartbeatRunId: contRun.id, executionEpoch: contRun.executionEpoch, executionToken: contRun.executionToken,
        },
      }),
    }).where(eq(agentWakeupRequests.id, currentReceipt.id));

    const resumedChild = await deliverPauseResume(db, currentReceipt.id);
    expect(resumedChild).not.toBeNull();
    expect(resumedChild!.sessionIdBefore).toBe("11-15-58");
    const childCtx = parseObject(resumedChild!.contextSnapshot);
    expect(childCtx.wakeReason).toBe("agent_pause_resume");
    expect(childCtx[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]).toBeUndefined();
    expect(childCtx[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]).toBeUndefined();
    expect(childCtx[TURN_BUDGET_CONTINUATION_ADMISSION_KEY]).toBeUndefined();
    expect(childCtx[TURN_BUDGET_CONTINUATION_COUNT_KEY]).toBe(1);
    expect(isTurnBudgetContinuationContext(childCtx)).toBe(false);

    // Must NOT fail with turn_budget_continuation_checkpoint_invalid even though session moved 11-10-00 -> 11-15-58.
    await expect(enforceTurnBudgetContinuationAdmissionAtDispatch({
      db, run: resumedChild!, context: childCtx, admittedCheckpointSessionId: "11-10-00",
      actualCheckpointBeforeRotation: "11-15-58", issueScopedRotation: { rotate: false },
      sessionCompaction: { rotate: false }, effectiveExecutionAdapterType: "pi_local",
    })).resolves.toBeUndefined();
    expect(turnBudgetContinuationRuntimeViolation({
      context: childCtx, runtime: { sessionId: "11-15-58", sessionParams: { sessionId: "11-15-58", cwd: "/tmp" } },
      cwd: "/tmp", effectiveExecutionAdapterType: "pi_local",
    })).toBeNull();
    // Preserved Count=1 still prevents an infinite turn-budget continuation loop on the same model.
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "turn_budget_exceeded", sessionIdAfter: "11-15-58", contextSnapshot: childCtx,
    })).toEqual({ action: "block", reason: "turn_budget_retry_exhausted" });
  });

  it("enqueueAdapterFallbackRun strips ALL 4 turnBudgetContinuation* keys including Count", async () => {
    const { contRun, agent } = await seedContinuationParent("sess-fb-1", "sess-fb-2");
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, contRun.id));
    const fallbackChild = await enqueueAdapterFallbackRun(makeDeps(db, "sess-fb-2"), contRun, agent, new Date(), {
      fallbackReason: "consecutive_non_executable_failure",
      fallbackProvider: "anthropic",
      fallbackModel: "model-fallback-1",
    });
    const ctx = parseObject(fallbackChild.contextSnapshot);
    expect(ctx[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]).toBeUndefined();
    expect(ctx[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]).toBeUndefined();
    expect(ctx[TURN_BUDGET_CONTINUATION_ADMISSION_KEY]).toBeUndefined();
    expect(ctx[TURN_BUDGET_CONTINUATION_COUNT_KEY]).toBeUndefined();
    expect(isTurnBudgetContinuationContext(ctx)).toBe(false);
    expect(ctx.fallbackOfRunId).toBe(contRun.id);
  });

  it("reconcileProvider403LadderWakeups strips OfRunId/Checkpoint/Admission, preserves Count=1, and clears continuation flag", async () => {
    const { companyId, contRun } = await seedContinuationParent("sess-403-1", "sess-403-2");
    expect(isTurnBudgetContinuationContext(parseObject(contRun.contextSnapshot))).toBe(true);
    const baseAt = new Date();
    await db.update(heartbeatRuns).set({
      status: "failed",
      errorCode: "adapter_failed",
      error: "HTTP 403 Forbidden",
      stderrExcerpt: "HTTP 403 Forbidden",
      finishedAt: baseAt,
    }).where(eq(heartbeatRuns.id, contRun.id));

    const result = await reconcileProvider403LadderWakeups(db, {
      now: new Date(baseAt.getTime() + 6 * 60_000),
    });
    expect(result.scheduled).toBe(1);

    const [wake] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.reason, PROVIDER_403_LADDER_WAKEUP_REASON),
    ));
    expect(wake).toBeDefined();
    const deferredCtx = parseObject(parseObject(wake!.payload)[DEFERRED_WAKE_CONTEXT_KEY]);
    expect(deferredCtx[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]).toBeUndefined();
    expect(deferredCtx[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]).toBeUndefined();
    expect(deferredCtx[TURN_BUDGET_CONTINUATION_ADMISSION_KEY]).toBeUndefined();
    expect(deferredCtx[TURN_BUDGET_CONTINUATION_COUNT_KEY]).toBe(1);
    expect(isTurnBudgetContinuationContext(deferredCtx)).toBe(false);
    expect(deferredCtx.retryOfRunId).toBe(contRun.id);
    expect(deferredCtx.wakeReason).toBe(PROVIDER_403_LADDER_WAKEUP_REASON);
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "turn_budget_exceeded",
      sessionIdAfter: "sess-403-2",
      contextSnapshot: deferredCtx,
    })).toEqual({ action: "block", reason: "turn_budget_retry_exhausted" });
  });
});
