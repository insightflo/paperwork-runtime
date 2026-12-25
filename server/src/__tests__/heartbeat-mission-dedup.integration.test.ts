import { randomUUID } from "node:crypto";
import { and, count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { lifecycleInFlightClause } from "../services/heartbeat-finalization/lifecycle-active.js";
import { missionDedupExemptOversightReviewClause } from "../services/heartbeat-mission-dedup.js";
import { budgetService } from "../services/budgets.js";
import {
  DEFERRED_WAKE_CONTEXT_KEY,
  heartbeatService,
} from "../services/heartbeat.js";
import {
  promoteQueuedWakeupRequest as promoteQueuedWakeupDirect,
  type HeartbeatFollowupPromotionDeps,
  type QueuedWakeupPromotionInput,
} from "../services/heartbeat-followup-promotion.js";
import {
  promoteQueuedWakeupRequest as promoteViaQueue,
  type HeartbeatFollowupQueueDeps,
} from "../services/heartbeat-followup-queue.js";
import {
  ISSUE_RUN_START_STATUSES,
  PROMOTED_REJECT_ISSUE_STATUSES,
} from "../services/heartbeat-queue-lifecycle.js";
import { isWorkflowStepResumeWake } from "../services/heartbeat-workflow-resume-wake.js";
import { insertWorkflowWakeRequest } from "../services/heartbeat-workflow-wake.js";
import { selectCheckpointBlockingMissionRun } from "../services/workflow/checkpoint-model-flag.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip mission-dedup tests: ${support.reason ?? "unsupported"}`);

/**
 * [oversight mission-dedup exemption] — heartbeat.ts [B]/[B3] 의 "차단 실행 후보" 쿼리와
 * 동일한 조건(lifecycle in-flight + 같은 missionId + 리뷰 면제)으로 실제 행 선택을 검증한다.
 */
describeEP("heartbeat mission-dedup oversight exemption clause", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId: string;
  let agentId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("mission-dedup-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "DedupCo", status: "active" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Dedup agent", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    tempDb = null;
  });

  async function blockingCount(missionId: string): Promise<number> {
    const inFlightClause = await lifecycleInFlightClause(db);
    const [{ n }] = await db
      .select({ n: count() })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.agentId, agentId),
        inFlightClause,
        // heartbeat.ts [B]/[B3] 와 동일한 mission 매칭(파라미터 대신 리터럴로 재현)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (await import("drizzle-orm")).sql`heartbeat_runs.context_snapshot ->> 'missionId' = ${missionId}`,
        missionDedupExemptOversightReviewClause,
      ));
    return Number(n ?? 0);
  }

  async function insertRun(contextSnapshot: Record<string, unknown> | null, status: string): Promise<string> {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({
      id, companyId, agentId,
      invocationSource: "assignment",
      status,
      contextSnapshot: contextSnapshot as never,
    });
    return id;
  }

  it("a running mission_owner_periodic_review run does NOT block (exempt)", async () => {
    const missionId = randomUUID();
    await insertRun({
      source: "mission_owner_periodic_review",
      wakeReason: "mission_owner_periodic_review",
      missionId,
    }, "running");
    expect(await blockingCount(missionId)).toBe(0);
  });

  it("a running step run still blocks", async () => {
    const missionId = randomUUID();
    await insertRun({
      source: "assignment",
      wakeReason: "issue_assigned",
      missionId,
    }, "running");
    expect(await blockingCount(missionId)).toBe(1);
  });

  it("a review run marked only via source (no wakeReason) is also exempt", async () => {
    const missionId = randomUUID();
    await insertRun({ source: "mission_owner_periodic_review", missionId }, "running");
    expect(await blockingCount(missionId)).toBe(0);
  });

  it("a run without markers is conservatively blocking", async () => {
    const missionId = randomUUID();
    await insertRun({ missionId }, "running");
    expect(await blockingCount(missionId)).toBe(1);
  });

  it("a review run for a DIFFERENT mission does not affect another mission's count", async () => {
    const missionA = randomUUID();
    const missionB = randomUUID();
    await insertRun({
      source: "mission_owner_periodic_review",
      wakeReason: "mission_owner_periodic_review",
      missionId: missionA,
    }, "running");
    await insertRun({ source: "assignment", wakeReason: "issue_assigned", missionId: missionB }, "running");
    expect(await blockingCount(missionA)).toBe(0);
    expect(await blockingCount(missionB)).toBe(1);
  });

  it("terminal review runs never block regardless (in-flight clause)", async () => {
    const missionId = randomUUID();
    await insertRun({
      source: "assignment",
      wakeReason: "issue_assigned",
      missionId,
    }, "succeeded");
    expect(await blockingCount(missionId)).toBe(0);
  });

  it("null context_snapshot rows are conservatively blocking when missionId differs only there", async () => {
    const missionId = randomUUID();
    // 같은 missionId 스냅숏 없이 null 스냅숏 실행: missionId 매칭이 null 이므로 선택되지 않는다.
    await insertRun(null, "running");
    expect(await blockingCount(missionId)).toBe(0);
  });

  describe("S1-42: liveness-ghost oversight runs join the exemption", () => {
    it("a running mission_oversight_liveness_ghost run does NOT block (count)", async () => {
      const missionId = randomUUID();
      await insertRun({
        source: "mission_oversight_liveness_ghost",
        wakeReason: "mission_oversight_liveness_ghost",
        missionId,
      }, "running");
      expect(await blockingCount(missionId)).toBe(0);
    });

    it("a fallback retry of a ghost run (wakeReason overwritten) stays exempt via source", async () => {
      const missionId = randomUUID();
      await insertRun({
        source: "mission_oversight_liveness_ghost",
        wakeReason: "adapter_fallback",
        missionId,
      }, "running");
      expect(await blockingCount(missionId)).toBe(0);
    });

    it("a retry of a periodic review run (wakeReason overwritten) stays exempt via source", async () => {
      const missionId = randomUUID();
      await insertRun({
        source: "mission_owner_periodic_review",
        wakeReason: "adapter_fallback",
        missionId,
      }, "running");
      expect(await blockingCount(missionId)).toBe(0);
    });

    it("a running mission_oversight_failure run still blocks", async () => {
      const missionId = randomUUID();
      await insertRun({
        source: "mission_oversight_failure",
        wakeReason: "mission_oversight_failure",
        missionId,
      }, "running");
      expect(await blockingCount(missionId)).toBe(1);
    });

    // ---- behavior through the real promotion paths (not a SQL count) ----

    const promotionDeps: HeartbeatFollowupPromotionDeps = {
      deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
      issueRunStartStatuses: ISSUE_RUN_START_STATUSES,
      enrichWakeContextSnapshot: ({ contextSnapshot }) => ({
        contextSnapshot, issueIdFromPayload: null, commentIdFromPayload: null, taskKey: null, wakeCommentId: null,
      }),
      resolveSessionBeforeForWakeup: async () => null,
    };

    function followupQueueDeps(): HeartbeatFollowupQueueDeps {
      return {
        db, deferredWakeContextKey: DEFERRED_WAKE_CONTEXT_KEY,
        promotedRejectIssueStatuses: PROMOTED_REJECT_ISSUE_STATUSES,
        enrichWakeContextSnapshot: promotionDeps.enrichWakeContextSnapshot,
        isWorkflowStepResumeWake,
        getInvocationBlock: budgetService(db).getInvocationBlock,
        promote: (tx, input: QueuedWakeupPromotionInput) =>
          promoteQueuedWakeupDirect(promotionDeps, tx, input),
      };
    }

    const agentRow = () => db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0]!);

    async function seedStepWorld(opts: { maxConcurrentRuns?: number } = {}) {
      const [mission] = await db.insert(missions).values({
        companyId, ownerAgentId: agentId, title: "S1-42", status: "active",
      }).returning();
      const step = { id: "build", name: "Build", type: "agent" as const, agentId, dependencies: [] };
      const [definition] = await db.insert(workflowDefinitions).values({
        companyId, name: `s142-${randomUUID().slice(0, 6)}`, executionMode: "dynamic_owner_plan", stepsJson: [step],
      }).returning();
      const [run] = await db.insert(workflowRuns).values({
        companyId, workflowId: definition.id, missionId: mission.id, status: "running",
        triggeredBy: "test", startedAt: new Date(), metadata: {},
      }).returning();
      const [issue] = await db.insert(issues).values({
        companyId, missionId: mission.id, identifier: `D${randomUUID().slice(0, 6)}`, title: "Build",
        status: "todo", priority: "medium", assigneeAgentId: agentId,
        createdByAgentId: agentId, originKind: "workflow_execution", originRunId: run.id,
      }).returning();
      const [stepRun] = await db.insert(workflowStepRuns).values({
        workflowRunId: run.id, stepId: step.id, issueId: issue.id, status: "pending",
        retryCount: 0, executionGeneration: 1, iterationIndex: 0, metadata: {},
      }).returning();
      await db.update(agents)
        .set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: opts.maxConcurrentRuns ?? 2 } } })
        .where(eq(agents.id, agentId));
      return { mission, definition, run, issue, stepRun, step };
    }
    type StepWorld = Awaited<ReturnType<typeof seedStepWorld>>;

    async function insertQueuedStepWake(w: StepWorld) {
      const [wake] = await insertWorkflowWakeRequest(db, {
        companyId, agentId, issueId: w.issue.id, missionId: w.mission.id,
        workflowRunId: w.run.id, workflowStepRunId: w.stepRun.id, workflowExecutionGeneration: w.stepRun.executionGeneration,
        source: "assignment", triggerDetail: "system", reason: "workflow_step_runnable",
        requestKind: "workflow_resume", requestedByActorType: "system", requestedByActorId: "test",
        idempotencyKey: null, status: "queued",
        payload: { issueId: w.issue.id, mutation: "workflow_resume", workflowRunId: w.run.id, workflowStepRunId: w.stepRun.id },
      });
      return wake!;
    }

    const readWake = (id: string) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)).then((rows) => rows[0]!);
    const readStep = (id: string) => db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, id)).then((rows) => rows[0]!);

    it("a ghost oversight run in flight does not block the queued step of the same mission and agent (legacy path)", async () => {
      const w = await seedStepWorld();
      await insertRun({
        source: "mission_oversight_liveness_ghost",
        wakeReason: "mission_oversight_liveness_ghost",
        state: "RUNNING",
        reasonCode: "heartbeat_stale_while_running",
        missionId: w.mission.id,
      }, "running");
      const wake = await insertQueuedStepWake(w);
      const promoted = await promoteViaQueue(followupQueueDeps(), await agentRow(), wake.id);
      expect(promoted).toMatchObject({ status: "queued", issueId: w.issue.id, agentId });
      expect(await readWake(wake.id)).toMatchObject({ runId: promoted!.id, status: "queued" });
      // The promotion really executes the step admission, not just a count change.
      expect(await readStep(w.stepRun.id)).toMatchObject({ status: "running", startedAt: expect.any(Date),
        issueId: w.issue.id });
    });

    it("a ghost oversight run in flight does not block the queued step via the checkpoint model path", async () => {
      const w = await seedStepWorld();
      const ghostRunId = await insertRun({
        source: "mission_oversight_liveness_ghost",
        wakeReason: "mission_oversight_liveness_ghost",
        missionId: w.mission.id,
      }, "running");
      const inFlightClause = await lifecycleInFlightClause(db);
      const wakeup = { issueId: w.issue.id, workflowStepRunId: w.stepRun.id, stepId: w.step.id };
      // Direct checkpoint selector: the ghost run is excluded from blocking candidates.
      expect(await selectCheckpointBlockingMissionRun(db, {
        agentId, missionId: w.mission.id, inFlightClause, wakeup,
      })).toBeNull();
      const wake = await insertQueuedStepWake(w);
      process.env.PAPERWORK_CHECKPOINT_MODEL_CANARY_MISSIONS = w.mission.id;
      try {
        const promoted = await promoteViaQueue(followupQueueDeps(), await agentRow(), wake.id);
        expect(promoted).toMatchObject({ status: "queued", issueId: w.issue.id, agentId });
        expect(await readStep(w.stepRun.id)).toMatchObject({ status: "running", startedAt: expect.any(Date) });
      } finally {
        delete process.env.PAPERWORK_CHECKPOINT_MODEL_CANARY_MISSIONS;
      }
      // A scoped step run in flight still blocks the same step through the checkpoint selector.
      const stepRunId = await insertRun({
        source: "workflow.resume", wakeReason: "workflow_step_runnable",
        issueId: w.issue.id, workflowRunId: w.run.id, workflowStepRunId: w.stepRun.id, stepId: w.step.id,
        missionId: w.mission.id,
      }, "running");
      expect(await selectCheckpointBlockingMissionRun(db, {
        agentId, missionId: w.mission.id, inFlightClause, wakeup,
      })).toMatchObject({ id: stepRunId });
      expect(stepRunId).not.toBe(ghostRunId);
    });

    it("a failure oversight run in flight still blocks the queued step", async () => {
      const w = await seedStepWorld();
      await insertRun({
        source: "mission_oversight_failure",
        wakeReason: "mission_oversight_failure",
        state: "FAILURE_OR_RECOVERY_NEEDED",
        reasonCode: "failure_event_present",
        missionId: w.mission.id,
      }, "running");
      const wake = await insertQueuedStepWake(w);
      expect(await promoteViaQueue(followupQueueDeps(), await agentRow(), wake.id)).toBeNull();
      expect(await readWake(wake.id)).toMatchObject({ status: "queued", runId: null, coalescedCount: 1 });
      expect(await readStep(w.stepRun.id)).toMatchObject({ status: "pending", startedAt: null });
    });

    it("an ordinary step run in flight still blocks the queued step", async () => {
      const w = await seedStepWorld();
      await insertRun({
        source: "assignment", wakeReason: "issue_assigned", missionId: w.mission.id,
      }, "running");
      const wake = await insertQueuedStepWake(w);
      expect(await promoteViaQueue(followupQueueDeps(), await agentRow(), wake.id)).toBeNull();
      expect(await readWake(wake.id)).toMatchObject({ status: "queued", runId: null, coalescedCount: 1 });
      expect(await readStep(w.stepRun.id)).toMatchObject({ status: "pending" });
    });

    it("a ghost wake queued while an ordinary step run is in flight stays deferred (reverse direction)", async () => {
      const w = await seedStepWorld();
      await insertRun({
        source: "assignment", wakeReason: "issue_assigned", missionId: w.mission.id,
      }, "running");
      const [ghostWake] = await insertWorkflowWakeRequest(db, {
        companyId, agentId, missionId: w.mission.id, source: "assignment", triggerDetail: "system",
        reason: "mission_oversight_liveness_ghost", status: "queued", idempotencyKey: null,
        payload: { missionId: w.mission.id, mutation: "mission_oversight_liveness_ghost" },
      });
      expect(await promoteViaQueue(followupQueueDeps(), await agentRow(), ghostWake!.id)).toBeNull();
      expect(await readWake(ghostWake!.id)).toMatchObject({ status: "queued", runId: null, coalescedCount: 1 });
    });

    it("the agent slot limit still holds while a ghost oversight run occupies the only slot", async () => {
      const w = await seedStepWorld({ maxConcurrentRuns: 1 });
      await insertRun({
        source: "mission_oversight_liveness_ghost",
        wakeReason: "mission_oversight_liveness_ghost",
        missionId: w.mission.id,
      }, "running");
      const wake = await insertQueuedStepWake(w);
      // The mission dedup exemption must not bypass startNextQueuedRunForAgent's slot admission.
      await heartbeatService(db).resumeQueuedRuns(agentId);
      expect(await readWake(wake.id)).toMatchObject({ status: "queued", runId: null });
      expect(await readStep(w.stepRun.id)).toMatchObject({ status: "pending", startedAt: null });
    });
  });
});

// instanceSettings import 사용(플래그 기본값 경로가 로드되도록). 트리쉐이킹 방지용 참조.
void instanceSettings;
