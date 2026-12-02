import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, issues, workflowStepRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import {
  correctionRows, createCommitSourceHarness, deliver, deliveryInput, deliveryWriter, issueC02,
} from "./helpers/c02-delivery-fixture.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import { insertWorkflowWakeRequest } from "../services/heartbeat-workflow-wake.js";
import { withOperatorRestartTransaction } from "../services/operator-decision-restart-transaction.js";
import { lockUnreplacedRun } from "../services/workflow/run-replacement-guard.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip operator restart lock-order test: ${support.reason ?? "unsupported"}`);

type TestDb = ReturnType<typeof createDb>;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function canonicalMissionWriter(db: TestDb, ids: { companyId: string; missionId: string }, events: string[],
  pidReady: ReturnType<typeof barrier>, setPid: (pid: number) => void) {
  return () => db.transaction(async (tx) => {
    const [session] = await tx.execute(sql`select pg_backend_pid() as pid`);
    setPid(Number((session as { pid?: number } | undefined)?.pid));
    pidReady.resolve();
    await lockMissionTerminalFence(tx, ids.companyId, ids.missionId);
    events.push("B:fence-acquired");
    await tx.execute(sql`select id from missions where id = ${ids.missionId}
      and company_id = ${ids.companyId} for update`);
    events.push("B:mission-row-acquired");
  });
}

async function waitForLockWait(db: TestDb, pid: number) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const rows = await db.execute(sql`select query, wait_event_type from pg_stat_activity where pid = ${pid}`);
    const row = rows[0] as { query?: string; wait_event_type?: string } | undefined;
    if (row?.wait_event_type === "Lock") return row.query ?? "";
    if (Date.now() >= deadline) throw new Error("opposing writer lock wait was not observed");
    await sleep(10);
  }
}

describeEmbeddedPostgres("operator restart lock order (embedded PostgreSQL)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let seedDb: TestDb;
  let restartDb: TestDb;
  let opposingDb: TestDb;
  const tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("operator-restart-lock-order-");
    seedDb = createDb(tempDb.connectionString);
    restartDb = createDb(tempDb.connectionString);
    opposingDb = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([
      seedDb.$client.end({ timeout: 5 }),
      restartDb.$client.end({ timeout: 5 }),
      opposingDb.$client.end({ timeout: 5 }),
    ]);
    await tempDb?.cleanup();
    for (const root of tempRoots.filter(Boolean)) rmSync(root, { recursive: true, force: true });
  });

  it("withOperatorRestartTransaction fences before its mission row and executable wake admission", async () => {
    const scenario = await seedToolRecoveryScenario({ db: seedDb, artifactExists: false });
    tempRoots.push(scenario.tempRoot);
    const [issue] = await seedDb.insert(issues).values({
      companyId: scenario.companyId,
      missionId: scenario.missionId,
      title: "Restart wake lock-order witness",
      status: "todo",
    }).returning({ id: issues.id });
    await seedDb.update(workflowStepRuns).set({ issueId: issue!.id, executionGeneration: 4 })
      .where(eq(workflowStepRuns.id, scenario.stepRunId));

    const events: string[] = [];
    const entered = barrier(), release = barrier(), opposingPidReady = barrier();
    let opposingPid = 0, wakeId: string | null = null;
    const restartPromise = withOperatorRestartTransaction(restartDb, {
      companyId: scenario.companyId, missionId: scenario.missionId, sourceRunId: scenario.workflowRunId,
    }, async (tx) => {
      events.push("A:restart-critical-section");
      entered.resolve();
      await release.promise;
      const inserted = await insertWorkflowWakeRequest(tx as unknown as TestDb, {
        companyId: scenario.companyId,
        agentId: scenario.ownerAgentId,
        issueId: issue!.id,
        missionId: scenario.missionId,
        workflowRunId: scenario.workflowRunId,
        workflowStepRunId: scenario.stepRunId,
        workflowExecutionGeneration: 4,
        source: "automation",
        triggerDetail: "lock-order-test",
        reason: "workflow_step_runnable",
        requestKind: "workflow_step_runnable",
        requestedByActorType: "system",
        requestedByActorId: "operator-restart-lock-order-test",
        idempotencyKey: `operator-restart-lock-order:${randomUUID()}`,
        status: "queued",
        payload: {
          issueId: issue!.id,
          missionId: scenario.missionId,
          workflowRunId: scenario.workflowRunId,
          workflowStepRunId: scenario.stepRunId,
        },
      });
      wakeId = inserted[0]?.id ?? null;
      events.push("A:wake-admitted");
      return null;
    });
    void restartPromise.catch(() => undefined);
    const opposing = canonicalMissionWriter(opposingDb, scenario, events, opposingPidReady, pid => { opposingPid = pid; });

    let opposingPromise: Promise<void> | undefined;
    try {
      await entered.promise;
      opposingPromise = opposing();
      void opposingPromise.catch(() => undefined);
      await opposingPidReady.promise;
      expect(await waitForLockWait(seedDb, opposingPid)).toContain("pg_advisory_xact_lock");
      release.resolve();
      await Promise.all([restartPromise, opposingPromise]);
    } finally {
      release.resolve();
      await Promise.allSettled([restartPromise, ...(opposingPromise ? [opposingPromise] : [])]);
    }

    expect(wakeId).toBeTruthy();
    expect(events).toContain("A:restart-critical-section");
    expect(events).toContain("A:wake-admitted");
    expect(events).toContain("B:fence-acquired");
    expect(events).toContain("B:mission-row-acquired");
  }, 60_000);

  it("qa correction delivery root fences before wake insertion against the canonical writer", async () => {
    const owned = await createCommitSourceHarness();
    const c = await issueC02(owned);
    const i = await deliveryInput(c);
    const db = owned.connect(), witnessDb = owned.connect();
    const events: string[] = [];
    const entered = barrier(), release = barrier(), opposingPidReady = barrier();
    let opposingPid = 0;
    const linkedWriter = deliveryWriter(c);
    const deliveryPromise = deliver(c, i, db, async (tx, wake) => {
      events.push("A:delivery-critical-section");
      entered.resolve();
      await release.promise;
      return linkedWriter(tx, wake);
    });
    void deliveryPromise.catch(() => undefined);
    const opposing = canonicalMissionWriter(witnessDb, i, events, opposingPidReady, pid => { opposingPid = pid; });

    let opposingPromise: Promise<void> | undefined;
    try {
      await entered.promise;
      opposingPromise = opposing();
      void opposingPromise.catch(() => undefined);
      await opposingPidReady.promise;
      expect(await waitForLockWait(c.peer, opposingPid)).toContain("pg_advisory_xact_lock");
      release.resolve();
      const [result] = await Promise.all([deliveryPromise, opposingPromise]);
      expect(result.kind).toBe("new_delivery");
      const rows = await correctionRows(c);
      expect(rows.wakes).toHaveLength(1);
      expect(rows.heartbeats).toHaveLength(1);
      expect(rows.receipts).toHaveLength(1);
    } finally {
      release.resolve();
      await Promise.allSettled([deliveryPromise, ...(opposingPromise ? [opposingPromise] : [])]);
      await owned.close();
    }

    expect(events).toContain("A:delivery-critical-section");
    expect(events).toContain("B:fence-acquired");
    expect(events).toContain("B:mission-row-acquired");
  }, 60_000);

  it("lockUnreplacedRun fences before resume/wake admission in the same transaction", async () => {
    const scenario = await seedToolRecoveryScenario({ db: seedDb, artifactExists: false });
    tempRoots.push(scenario.tempRoot);
    const [issue] = await seedDb.insert(issues).values({
      companyId: scenario.companyId, missionId: scenario.missionId,
      title: "Unreplaced run wake lock-order witness", status: "todo",
    }).returning({ id: issues.id });
    await seedDb.update(workflowStepRuns).set({ issueId: issue!.id, executionGeneration: 4 })
      .where(eq(workflowStepRuns.id, scenario.stepRunId));

    const events: string[] = [];
    const entered = barrier(), release = barrier(), opposingPidReady = barrier();
    let opposingPid = 0;
    const writerPromise = restartDb.transaction(async tx => {
      const run = await lockUnreplacedRun(tx as unknown as TestDb, scenario.workflowRunId, scenario.companyId);
      expect(run?.id).toBe(scenario.workflowRunId);
      events.push("A:unreplaced-run-critical-section");
      entered.resolve();
      await release.promise;
      await insertWorkflowWakeRequest(tx as unknown as TestDb, {
        companyId: scenario.companyId, agentId: scenario.ownerAgentId, issueId: issue!.id,
        missionId: scenario.missionId, workflowRunId: scenario.workflowRunId,
        workflowStepRunId: scenario.stepRunId, workflowExecutionGeneration: 4,
        source: "automation", triggerDetail: "lock-order-test", reason: "workflow_step_runnable",
        requestKind: "workflow_step_runnable", requestedByActorType: "system",
        requestedByActorId: "unreplaced-run-lock-order-test",
        idempotencyKey: `unreplaced-run-lock-order:${randomUUID()}`, status: "queued",
        payload: { issueId: issue!.id, missionId: scenario.missionId,
          workflowRunId: scenario.workflowRunId, workflowStepRunId: scenario.stepRunId },
      });
      events.push("A:wake-admitted");
    });
    void writerPromise.catch(() => undefined);
    const opposing = canonicalMissionWriter(opposingDb, scenario, events, opposingPidReady, pid => { opposingPid = pid; });

    let opposingPromise: Promise<void> | undefined;
    try {
      await entered.promise;
      opposingPromise = opposing();
      void opposingPromise.catch(() => undefined);
      await opposingPidReady.promise;
      expect(await waitForLockWait(seedDb, opposingPid)).toContain("pg_advisory_xact_lock");
      release.resolve();
      await Promise.all([writerPromise, opposingPromise]);
    } finally {
      release.resolve();
      await Promise.allSettled([writerPromise, ...(opposingPromise ? [opposingPromise] : [])]);
    }
    expect(events).toContain("A:unreplaced-run-critical-section");
    expect(events).toContain("A:wake-admitted");
    expect(events).toContain("B:fence-acquired");
    expect(events).toContain("B:mission-row-acquired");
  }, 60_000);
});
