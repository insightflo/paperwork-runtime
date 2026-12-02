import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  approvals,
  createDb,
  workflowRecoveryAuthorities,
  workflowRuns,
  workflowStepRuns,
  workflowTerminalDecisions,
  workflowTransitionEvents,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario, type ToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import { deliverAcceptedToolRecovery } from "../services/workflow/tool-recovery-delivery.js";
import { setWorkflowToolStepExecutor, syncWorkflowRunState } from "../services/workflow/dag-engine.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip tool recovery delivery lock-order test: ${support.reason ?? "unsupported"}`);

type TestDb = ReturnType<typeof createDb>;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describeEmbeddedPostgres("tool recovery delivery lock order (embedded PostgreSQL)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let seedDb: TestDb;
  let deliveryDb: TestDb;
  let opposingDb: TestDb;
  const tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("tool-recovery-lock-order-");
    seedDb = createDb(tempDb.connectionString);
    deliveryDb = createDb(tempDb.connectionString);
    opposingDb = createDb(tempDb.connectionString);
    setWorkflowToolStepExecutor(vi.fn().mockResolvedValue({ accepted: true }));
  }, 60_000);

  afterAll(async () => {
    setWorkflowToolStepExecutor(null);
    await Promise.allSettled([
      seedDb.$client.end({ timeout: 5 }),
      deliveryDb.$client.end({ timeout: 5 }),
      opposingDb.$client.end({ timeout: 5 }),
    ]);
    await tempDb?.cleanup();
    for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
  });

  async function waitForLockWait(pid: number) {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const rows = await seedDb.execute(sql`select query, wait_event_type from pg_stat_activity where pid = ${pid}`);
      const row = rows[0] as { query?: string; wait_event_type?: string } | undefined;
      if (row?.wait_event_type === "Lock") return row.query ?? "";
      if (Date.now() >= deadline) throw new Error("opposing writer lock wait was not observed");
      await sleep(10);
    }
  }

  async function seedAcceptedToolRecovery(scenario: ToolRecoveryScenario) {
    const [terminalDecision] = await seedDb.insert(workflowTerminalDecisions).values({
      companyId: scenario.companyId,
      workflowRunId: scenario.workflowRunId,
      decidedAuthorityVersion: 0,
      decision: "failed",
      policyCause: "lock_order_fixture",
      discoveryPath: "test",
      origin: "test",
      reason: "accepted tool recovery lock-order fixture",
      recoveryGate: {},
    }).returning({ id: workflowTerminalDecisions.id });
    const [authority] = await seedDb.insert(workflowRecoveryAuthorities).values({
      companyId: scenario.companyId,
      workflowRunId: scenario.workflowRunId,
      targetAuthorityVersion: 0,
      targetDecisionId: terminalDecision!.id,
      recoveryKind: "supervision_tool_retry",
      requestReference: `tool-recovery-lock-order:${scenario.workflowRunId}`,
      requestedBy: "test",
      resultingAuthorityVersion: 1,
    }).returning({ id: workflowRecoveryAuthorities.id });
    await seedDb.update(workflowRuns).set({
      status: "running",
      dispatchAuthorityVersion: 1,
      completedAt: null,
    }).where(eq(workflowRuns.id, scenario.workflowRunId));
    await seedDb.update(workflowStepRuns).set({
      status: "pending",
      executionGeneration: 1,
      startedAt: null,
      completedAt: null,
      lastDispatchAttemptAt: null,
      lastDispatchAcceptedAt: null,
      lastDispatchErrorAt: null,
      lastDispatchErrorSummary: null,
      lastDispatchRequestId: null,
      metadata: {
        ownerToolRetry: {
          schemaVersion: 1,
          authorityId: authority!.id,
          authorityVersion: 1,
          executionGeneration: 1,
        },
      },
    }).where(eq(workflowStepRuns.id, scenario.stepRunId));
  }

  async function markReplacementAlreadyDelivered(scenario: ToolRecoveryScenario) {
    const [targetRun] = await seedDb.select().from(workflowRuns).where(eq(workflowRuns.id, scenario.workflowRunId));
    if (!targetRun) throw new Error("replacement target run missing from lock-order fixture");
    const sourceRunId = randomUUID();
    await seedDb.insert(workflowRuns).values({
      id: sourceRunId,
      companyId: scenario.companyId,
      workflowId: targetRun.workflowId,
      missionId: scenario.missionId,
      status: "failed",
      triggeredBy: "test",
      completedAt: new Date(),
    });
    const [terminalDecision] = await seedDb.insert(workflowTerminalDecisions).values({
      companyId: scenario.companyId,
      workflowRunId: sourceRunId,
      decidedAuthorityVersion: 0,
      decision: "failed",
      policyCause: "lock_order_fixture",
      discoveryPath: "test",
      origin: "test",
      reason: "replacement lock-order fixture",
      recoveryGate: {},
    }).returning({ id: workflowTerminalDecisions.id });
    const [decisionEvent] = await seedDb.insert(workflowTransitionEvents).values({
      companyId: scenario.companyId,
      missionId: scenario.missionId,
      workflowRunId: sourceRunId,
      eventType: "mission_owner_decision",
      layer: "mission_owner",
      decision: "restart_from_start",
      reason: "replacement lock-order fixture",
      reasonCode: "lock_order_fixture",
      idempotencyKey: `tool-recovery-lock-order-owner-decision:${sourceRunId}`,
      payload: { kind: "lock_order_fixture" },
    }).returning({ id: workflowTransitionEvents.id });
    const [approval] = await seedDb.insert(approvals).values({
      companyId: scenario.companyId,
      type: "workflow_replacement",
      requestedByAgentId: scenario.ownerAgentId,
      status: "approved",
      payload: { schemaVersion: 1, kind: "lock_order_fixture" },
      decidedByUserId: "lock-order-test",
      decidedAt: new Date(),
    }).returning({ id: approvals.id });
    const [replacementAuthority] = await seedDb.insert(workflowRecoveryAuthorities).values({
      companyId: scenario.companyId,
      workflowRunId: sourceRunId,
      targetAuthorityVersion: 0,
      targetDecisionId: terminalDecision!.id,
      recoveryKind: "replacement_from_start_v1",
      requestReference: `tool-recovery-lock-order-replacement:${scenario.workflowRunId}`,
      requestedBy: "test",
      ownerDecisionEventId: decisionEvent!.id,
      operatorApprovalId: approval!.id,
      replacementRunId: scenario.workflowRunId,
      requestHash: "0".repeat(64),
      replacementContract: { schemaVersion: 1, kind: "lock_order_fixture" },
      resultingAuthorityVersion: 0,
    }).returning({ id: workflowRecoveryAuthorities.id });
    const deliveredAt = new Date().toISOString();
    await seedDb.update(workflowRuns).set({
      metadata: {
        ...targetRun.metadata,
        replacementAuthorityId: replacementAuthority!.id,
        replacementStart: {
          schemaVersion: 1,
          authorityId: replacementAuthority!.id,
          authorityVersion: 0,
          claimedAt: deliveredAt,
          deliveredAt,
        },
      },
    }).where(eq(workflowRuns.id, scenario.workflowRunId));
  }

  it("deliverOnce -> sync -> replacement first delivery serializes behind the mission fence without 40P01", async () => {
    const scenario = await seedToolRecoveryScenario({ db: seedDb, artifactExists: false });
    tempRoots.push(scenario.tempRoot);
    await seedAcceptedToolRecovery(scenario);
    await markReplacementAlreadyDelivered(scenario);

    const events: string[] = [];
    const syncEntered = barrier();
    const releaseSync = barrier();
    const opposingPidReady = barrier();
    let opposingPid = 0;

    const delivery = deliverAcceptedToolRecovery(deliveryDb, scenario.stepRunId, async (tx, runId) => {
      events.push("A:delivery-critical-section");
      syncEntered.resolve();
      await releaseSync.promise;
      const result = await syncWorkflowRunState(tx, runId, "workflow_retry");
      events.push("A:delivery-complete");
      return result;
    });
    const opposing = () => opposingDb.transaction(async (tx) => {
      const [session] = await tx.execute(sql`select pg_backend_pid() as pid`);
      opposingPid = Number(session!.pid);
      opposingPidReady.resolve();
      await lockMissionTerminalFence(tx, scenario.companyId, scenario.missionId);
      events.push("B:fence-acquired");
      await tx.execute(sql`select id from missions where id = ${scenario.missionId} for update`);
      events.push("B:mission-row-acquired");
    });

    let blockedQuery = "";
    try {
      await syncEntered.promise;
      const opposingPromise = opposing();
      await opposingPidReady.promise;
      blockedQuery = await waitForLockWait(opposingPid);
      expect(blockedQuery).toContain("pg_advisory_xact_lock");
      releaseSync.resolve();
      await opposingPromise;
    } finally {
      releaseSync.resolve();
    }

    const result = await delivery;
    expect(result?.status).toBe("running");
    expect(events).toContain("A:delivery-critical-section");
    expect(events).toContain("A:delivery-complete");
    expect(events).toContain("B:fence-acquired");
    expect(events).toContain("B:mission-row-acquired");

    const [step] = await seedDb.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, scenario.stepRunId));
    expect(step).toMatchObject({ status: "running" });
    expect(step?.lastDispatchRequestId).toBeTruthy();
    expect(step?.metadata?.toolQueue).toMatchObject({ status: "queued" });
  }, 60_000);
});
