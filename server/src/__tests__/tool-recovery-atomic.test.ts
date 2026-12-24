import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, companies, heartbeatRuns, missions, workflowRuns, workflowStepRuns, workflowRecoveryAuthorities, workflowTerminalDecisions } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { setRunRecoveryFlags } from "./helpers/run-reopen-guard-fixture.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { retryIssueLessToolWorkflowStepInternal } from "../services/workflow/retry-issue-less-manual.js";
import { loadWorkflowExecutionContext } from "../services/workflow/workflow-execution-context.js";
import { replacementExecutionInFlight } from "../services/workflow/replacement-execution-safety.js";
import { setWorkflowToolStepExecutor } from "../services/workflow/dag-engine.js";
import { reconcileDueWorkflowStepRetries } from "../services/workflow/retry-reconciler.js";

describe("atomic issue-less recovery (isolated Postgres)", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const roots: string[] = [];
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("atomic-tool-recovery-");
    db = createDb(temp.connectionString);
    await setRunRecoveryFlags(db, true, true);
  }, 60_000);
  afterAll(async () => { setWorkflowToolStepExecutor(null); await db.$client.end(); await temp.cleanup(); roots.forEach((r) => rmSync(r, { recursive: true, force: true })); });
  async function seed() {
    const s = await seedToolRecoveryScenario({ db, artifactExists: false }); roots.push(s.tempRoot);
    await db.insert(workflowTerminalDecisions).values({ companyId: s.companyId, workflowRunId: s.workflowRunId,
      decidedAuthorityVersion: 0, decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "stuck_diagnostic", origin: "reconciler", reason: "test", recoveryGate: {} });
    return s;
  }
  async function snapshot(s: Awaited<ReturnType<typeof seed>>) {
    return { run: await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId)),
      steps: await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, s.workflowRunId)),
      authorities: await db.select().from(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.workflowRunId, s.workflowRunId)) };
  }
  function retry(s: Awaited<ReturnType<typeof seed>>, extra: Record<string, unknown> = {}) {
    return retryIssueLessToolWorkflowStepInternal({ db, companyId: s.companyId, runId: s.workflowRunId,
      stepId: "collect-us-stockflow", recoveryRequestReference: "same-key",
      expectedFailure: { stepRunId: s.stepRunId, authorityVersion: 0, executionGeneration: 0, dispatchRequestId: null },
      loadWorkflowExecutionContext, isIssueLessToolStep: () => true,
      resetUnlaunchedTerminalStepRuns: async () => [],
      syncWorkflowRunState: async () => ({ status: "running" }) as never, ...extra } as Parameters<typeof retryIssueLessToolWorkflowStepInternal>[0]);
  }
  it("same-key concurrent winner consumes and resets once; loser writes nothing", async () => {
    const s = await seed();
    const results = await Promise.all([retry(s), retry(s)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const after = await snapshot(s);
    expect(after.authorities).toHaveLength(1);
    expect(after.run[0]).toMatchObject({ status: "running", dispatchAuthorityVersion: 1 });
    expect(after.steps.find((r) => r.id === s.stepRunId)).toMatchObject({ status: "pending", executionGeneration: 1 });
    expect(await retry(s)).toBeNull(); expect(await snapshot(s)).toEqual(after);
  });
  it.each(["cancelled", "mission_cancelled", "stale_generation", "stale_dispatch", "stale_version", "consumed", "superseded", "missing_decision", "budget", "live"])("%s denial leaves every recovery row unchanged", async (variant) => {
    const s = await seed();
    if (variant === "budget") await db.update(companies).set({ budgetMonthlyCents: 1, spentMonthlyCents: 1 }).where(eq(companies.id, s.companyId));
    if (variant === "live") {
      const [mission] = await db.select().from(missions).where(eq(missions.companyId, s.companyId));
      await db.insert(heartbeatRuns).values({ companyId: s.companyId, agentId: mission.ownerAgentId, workflowStepRunId: s.stepRunId, status: "running" });
    }
    if (variant === "cancelled") await db.update(workflowRuns).set({ status: "cancelled" }).where(eq(workflowRuns.id, s.workflowRunId));
    if (variant === "mission_cancelled") {
      const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId));
      await db.update(missions).set({ status: "cancelled" }).where(eq(missions.id, run.missionId!));
    }
    if (variant === "stale_generation") await db.update(workflowStepRuns).set({ executionGeneration: 1 }).where(eq(workflowStepRuns.id, s.stepRunId));
    if (variant === "stale_dispatch") await db.update(workflowStepRuns).set({ lastDispatchRequestId: randomUUID() }).where(eq(workflowStepRuns.id, s.stepRunId));
    if (variant === "stale_version") await db.update(workflowRuns).set({ dispatchAuthorityVersion: 1 }).where(eq(workflowRuns.id, s.workflowRunId));
    if (variant === "consumed") {
      const [decision] = await db.select().from(workflowTerminalDecisions).where(eq(workflowTerminalDecisions.workflowRunId, s.workflowRunId));
      await db.insert(workflowRecoveryAuthorities).values({ companyId: s.companyId, workflowRunId: s.workflowRunId, targetAuthorityVersion: 0,
        resultingAuthorityVersion: 1, targetDecisionId: decision.id, recoveryKind: "supervision_tool_retry", requestReference: "same-key", requestedBy: "test" });
    }
    if (variant === "missing_decision") await db.delete(workflowTerminalDecisions).where(eq(workflowTerminalDecisions.workflowRunId, s.workflowRunId));
    const before = await snapshot(s);
    expect(await retry(s, variant === "superseded" ? { validateIntent: async () => false } : {})).toBeNull(); expect(await snapshot(s)).toEqual(before);
  });
  it("reset write failure rolls back consumed authority and run reopen", async () => {
    const s = await seed(); const before = await snapshot(s);
    await db.$client.unsafe(`CREATE FUNCTION reject_test_reset() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.id = '${s.stepRunId}'::uuid AND NEW.status = 'pending' THEN RAISE EXCEPTION 'reset write failed'; END IF;
      RETURN NEW; END $$; CREATE TRIGGER reject_test_reset BEFORE UPDATE ON workflow_step_runs FOR EACH ROW EXECUTE FUNCTION reject_test_reset()`);
    try {
      await expect(retry(s)).rejects.toThrow("reset write failed");
      expect(await snapshot(s)).toEqual(before);
    } finally { await db.$client.unsafe("DROP TRIGGER reject_test_reset ON workflow_step_runs; DROP FUNCTION reject_test_reset()"); }
  });
  it("cancellation wins between observation and locked acceptance", async () => {
    const s = await seed(); const before = await snapshot(s);
    let release!: () => void; let locked!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ready = new Promise<void>((r) => { locked = r; });
    const cancellation = db.transaction(async (tx) => {
      await tx.select().from(missions).where(eq(missions.id, before.run[0].missionId!)).for("update");
      locked(); await gate;
      await tx.update(missions).set({ status: "cancelled" }).where(eq(missions.id, before.run[0].missionId!));
      await tx.update(workflowRuns).set({ status: "cancelled" }).where(eq(workflowRuns.id, s.workflowRunId));
    });
    await ready;
    let observed!: () => void;
    const observation = new Promise<void>((r) => { observed = r; });
    const recovery = retry(s, { loadWorkflowExecutionContext: async (...args: Parameters<typeof loadWorkflowExecutionContext>) => {
      const context = await loadWorkflowExecutionContext(...args); observed(); return context;
    } });
    await observation; release(); await cancellation;
    expect(await recovery).toBeNull();
    const after = await snapshot(s);
    expect(after.steps).toEqual(before.steps); expect(after.authorities).toEqual([]);
    expect(after.run[0].status).toBe("cancelled");
  });
  it.each(["recover", "cancel", "stale", "wrong_receipt", "budget", "live"])("postcommit crash: %s only the already accepted attempt", async (variant) => {
    const s = await seed();
    await expect(retry(s, { syncWorkflowRunState: async () => { throw new Error("postcommit crash"); } })).rejects.toThrow("postcommit crash");
    const after = await snapshot(s);
    expect(after.authorities).toHaveLength(1);
    expect(after.steps.find((r) => r.id === s.stepRunId)?.metadata).toMatchObject({ ownerToolRetry: {
      schemaVersion: 1, authorityId: after.authorities[0].id, executionGeneration: 1, authorityVersion: 1,
    } });
    if (variant === "budget") await db.update(companies).set({ budgetMonthlyCents: 1, spentMonthlyCents: 1 }).where(eq(companies.id, s.companyId));
    if (variant === "live") {
      const [mission] = await db.select().from(missions).where(eq(missions.companyId, s.companyId));
      await db.insert(heartbeatRuns).values({ companyId: s.companyId, agentId: mission.ownerAgentId, workflowStepRunId: s.stepRunId, status: "running" });
    }
    if (variant === "cancel") await db.update(workflowRuns).set({ status: "cancelled" }).where(eq(workflowRuns.id, s.workflowRunId));
    if (variant === "stale") await db.update(workflowStepRuns).set({ executionGeneration: 9 }).where(eq(workflowStepRuns.id, s.stepRunId));
    if (variant === "wrong_receipt") await db.update(workflowStepRuns).set({ metadata: { ownerToolRetry: { schemaVersion: 1, authorityId: randomUUID(), authorityVersion: 1, executionGeneration: 1 } } }).where(eq(workflowStepRuns.id, s.stepRunId));
    const beforeDelivery = await snapshot(s);
    setWorkflowToolStepExecutor(vi.fn().mockResolvedValue({ accepted: true }));
    await Promise.all([reconcileDueWorkflowStepRetries(db), reconcileDueWorkflowStepRetries(db)]);
    const delivered = await snapshot(s);
    if (variant === "recover") {
      const step = delivered.steps.find((r) => r.id === s.stepRunId)!;
      expect(step.status).toBe("running"); expect(step.lastDispatchRequestId).toBeTruthy();
      expect(step.metadata).toMatchObject({ toolQueue: { status: "queued" }, toolInvocation: { requestId: step.lastDispatchRequestId } });
      await reconcileDueWorkflowStepRetries(db);
      expect(await snapshot(s)).toEqual(delivered);
    } else expect(delivered).toEqual(beforeDelivery);
    expect(delivered.authorities).toEqual(after.authorities);
  });

  // [S1-15] reconciler 가 queued 상태 도구 스텝을 failed 로 종결 정산한 행(claim/dispatch 흔적 없음)은
  //   실행 중이 아니다 — owner retry 가 이를 영원히 거부하는 오타를 막는다.
  const QUEUED_AT = new Date("2026-07-06T04:52:50.000Z");
  const SETTLED_AT = new Date("2026-07-06T04:56:23.000Z");
  const DECIDED_AT = new Date("2026-07-06T05:10:00.000Z");

  type QueuedToolScenario = Awaited<ReturnType<typeof seedToolRecoveryScenario>> & { requestId: string; decisionEventId: string };

  async function seedSettledQueueStep(variant: {
    claimed?: boolean; dispatched?: boolean; accepted?: boolean; artifactClaim?: boolean;
    stepStatus?: string; queueStatus?: string;
  } = {}): Promise<QueuedToolScenario> {
    const s = await seedToolRecoveryScenario({ db, artifactExists: false });
    roots.push(s.tempRoot);
    const requestId = `${s.workflowRunId}:collect-us-stockflow:1`;
    const queue: Record<string, unknown> = {
      status: variant.queueStatus ?? "settled",
      queuedAt: QUEUED_AT.toISOString(),
      ...(variant.queueStatus === undefined || variant.queueStatus === "settled" ? { settledAt: SETTLED_AT.toISOString() } : {}),
    };
    const invocation: Record<string, unknown> = {
      requestId, toolName: "collect-us-stockflow", args: { ticker: "AAPL" }, queuedAt: QUEUED_AT.toISOString(),
    };
    if (variant.claimed || variant.artifactClaim) queue.claimedAt = QUEUED_AT.toISOString();
    if (variant.artifactClaim) {
      queue.heartbeatRunId = randomUUID(); queue.executionGeneration = 0; queue.retryCount = 0; queue.iterationIndex = 0;
    }
    if (variant.dispatched || variant.artifactClaim) invocation.dispatchedAt = SETTLED_AT.toISOString();
    await db.update(workflowStepRuns).set({
      ...(variant.stepStatus ? { status: variant.stepStatus } : {}),
      ...(variant.stepStatus && variant.stepStatus !== "failed" ? { completedAt: null } : {}),
      metadata: {
        toolInvocation: invocation, toolQueue: queue,
        terminalRunSettlement: { decision: "failed", source: "workflow_sync", settledAt: SETTLED_AT.toISOString() },
      },
      lastDispatchRequestId: requestId,
      lastDispatchAcceptedAt: variant.accepted || variant.artifactClaim ? SETTLED_AT : null,
      lastDispatchErrorSummary: null,
    }).where(eq(workflowStepRuns.id, s.stepRunId));
    await db.insert(workflowTerminalDecisions).values({ companyId: s.companyId, workflowRunId: s.workflowRunId,
      decidedAuthorityVersion: 0, decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "stuck_diagnostic",
      origin: "reconciler", reason: "queued tool never claimed", recoveryGate: {} });
    const [ownerRun] = await db.insert(heartbeatRuns).values({ companyId: s.companyId, agentId: s.ownerAgentId,
      issueId: s.recoveryIssueId, status: "succeeded", startedAt: DECIDED_AT, createdAt: DECIDED_AT, finishedAt: DECIDED_AT })
      .returning({ id: heartbeatRuns.id });
    const rec = await recordMissionOwnerDecision({ db, issue: { id: s.recoveryIssueId, companyId: s.companyId, missionId: s.missionId },
      submission: { decision: "retry_source_issue", reason: "retry queued tool that never started",
        recoveryTarget: { kind: "tool_step", workflowRunId: s.workflowRunId, stepRunId: s.stepRunId,
          expectedAuthorityVersion: 0, expectedExecutionGeneration: 0, failedDispatchRequestId: requestId } },
      sourceIssueId: s.oversightIssueId, heartbeatRunId: ownerRun.id });
    return { ...s, requestId, decisionEventId: rec.eventId };
  }

  async function stepRows(s: QueuedToolScenario) {
    return db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, s.workflowRunId)).orderBy(workflowStepRuns.id);
  }

  async function fullSnapshot(s: QueuedToolScenario) {
    return { run: await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId)),
      steps: await stepRows(s),
      authorities: await db.select().from(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.workflowRunId, s.workflowRunId)) };
  }

  function retryQueuedTool(s: QueuedToolScenario, extra: Record<string, unknown> = {}) {
    return retryIssueLessToolWorkflowStepInternal({ db, companyId: s.companyId, runId: s.workflowRunId,
      stepId: "collect-us-stockflow", recoveryRequestReference: `queued-tool-retry:${s.stepRunId}`,
      expectedFailure: { stepRunId: s.stepRunId, authorityVersion: 0, executionGeneration: 0, dispatchRequestId: s.requestId,
        ownerDecision: { ownerActionIssueId: s.recoveryIssueId, decisionEventId: s.decisionEventId } },
      loadWorkflowExecutionContext, isIssueLessToolStep: () => true,
      resetUnlaunchedTerminalStepRuns: async () => [],
      syncWorkflowRunState: async () => ({ status: "running" }) as never, ...extra } as Parameters<typeof retryIssueLessToolWorkflowStepInternal>[0]);
  }

  it("queued-never-claimed settled tool step: retry accepted, new generation, queued once", async () => {
    const s = await seedSettledQueueStep();
    // Red pin: a terminal row with a settled queue that was never claimed, never dispatched,
    // and never accepted is not execution in flight.
    expect(await replacementExecutionInFlight(db, s.companyId, s.workflowRunId, await stepRows(s))).toBe(false);

    const accepted = await retryQueuedTool(s);
    expect(accepted).not.toBeNull();
    // Rows are ordered by random id: read the retried step, not the first row.
    const retriedStep = async () => (await stepRows(s)).find((row) => row.id === s.stepRunId);
    let step = await retriedStep();
    expect(step).toMatchObject({ status: "pending", executionGeneration: 1, lastDispatchRequestId: null });
    expect(step!.metadata?.ownerToolRetry).toMatchObject({ schemaVersion: 1, executionGeneration: 1,
      ownerActionIssueId: s.recoveryIssueId, decisionEventId: s.decisionEventId });
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId));
    expect(run).toMatchObject({ status: "running", dispatchAuthorityVersion: 1 });
    // Re-applying the same decision before delivery is refused through the consumed retry key.
    const afterAccept = await fullSnapshot(s);
    expect(await retryQueuedTool(s)).toBeNull();
    expect(await fullSnapshot(s)).toEqual(afterAccept);

    setWorkflowToolStepExecutor(vi.fn().mockResolvedValue({ accepted: true }));
    await reconcileDueWorkflowStepRetries(db);
    step = await retriedStep();
    expect(step).toMatchObject({ status: "running" });
    expect(step!.lastDispatchRequestId).toBeTruthy();
    expect(step!.metadata?.toolQueue).toMatchObject({ status: "queued" });
    expect(step!.metadata?.toolInvocation).toMatchObject({ requestId: step!.lastDispatchRequestId });
    const delivered = await fullSnapshot(s);
    // Native delivery is once: a second pass and a second decision application queue nothing new.
    await reconcileDueWorkflowStepRetries(db);
    expect(await fullSnapshot(s)).toEqual(delivered);
    expect(await retryQueuedTool(s)).toBeNull();
    expect(await fullSnapshot(s)).toEqual(delivered);
  }, 30_000);

  it("claimed/dispatched/accepted settled queues stay in flight and the retry is refused", async () => {
    // Engine claim residue: claimedAt kept on a settled queue without a matching result.
    const sClaimed = await seedSettledQueueStep({ claimed: true });
    expect(await replacementExecutionInFlight(db, sClaimed.companyId, sClaimed.workflowRunId, await stepRows(sClaimed))).toBe(true);
    const beforeClaimed = await fullSnapshot(sClaimed);
    expect(await retryQueuedTool(sClaimed)).toBeNull();
    expect(await fullSnapshot(sClaimed)).toEqual(beforeClaimed);

    // Dispatched invocation without a matching result: the external effect is unknown.
    const sDispatched = await seedSettledQueueStep({ dispatched: true });
    expect(await replacementExecutionInFlight(db, sDispatched.companyId, sDispatched.workflowRunId, await stepRows(sDispatched))).toBe(true);

    // Accepted dispatch marker without claim metadata: the dispatch was taken.
    const sAccepted = await seedSettledQueueStep({ accepted: true });
    expect(await replacementExecutionInFlight(db, sAccepted.companyId, sAccepted.workflowRunId, await stepRows(sAccepted))).toBe(true);

    // Agent artifact tool shape: claimed, then settled, claimedAt (and dispatchedAt) kept.
    const sArtifact = await seedSettledQueueStep({ artifactClaim: true });
    expect(await replacementExecutionInFlight(db, sArtifact.companyId, sArtifact.workflowRunId, await stepRows(sArtifact))).toBe(true);
    const beforeArtifact = await fullSnapshot(sArtifact);
    expect(await retryQueuedTool(sArtifact)).toBeNull();
    expect(await fullSnapshot(sArtifact)).toEqual(beforeArtifact);
  }, 30_000);

  it("terminal step with a queued queue and running step with a settled queue stay in flight", async () => {
    const sQueued = await seedSettledQueueStep({ queueStatus: "queued" });
    expect(await replacementExecutionInFlight(db, sQueued.companyId, sQueued.workflowRunId, await stepRows(sQueued))).toBe(true);

    const sRunning = await seedSettledQueueStep({ stepStatus: "running" });
    expect(await replacementExecutionInFlight(db, sRunning.companyId, sRunning.workflowRunId, await stepRows(sRunning))).toBe(true);
  }, 30_000);
});
