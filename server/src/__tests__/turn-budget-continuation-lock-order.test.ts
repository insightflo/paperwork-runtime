import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import { insertWorkflowWakeRequest } from "../services/heartbeat-workflow-wake.js";
import { lockContinuationAdmissionScope } from "../services/heartbeat-turn-budget-replay.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip turn-budget continuation lock-order test: ${support.reason ?? "unsupported"}`);

type TestDb = ReturnType<typeof createDb>;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function seedContinuationFixture(db: TestDb) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const parentRunId = randomUUID();
  const key = companyId.replace(/-/g, "").slice(0, 6).toUpperCase();
  await db.insert(companies).values({
    id: companyId,
    name: "Turn Budget Lock Order Company",
    issuePrefix: `TL${key}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Turn Budget Lock Agent",
    role: "engineer",
    status: "active",
    adapterType: "pi_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(missions).values({
    id: missionId,
    companyId,
    ownerAgentId: agentId,
    title: "Turn budget lock-order mission",
    status: "active",
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    missionId,
    assigneeAgentId: agentId,
    identifier: `TL-${key}`,
    title: "Turn budget lock-order issue",
    status: "todo",
  });
  await db.insert(heartbeatRuns).values({
    id: parentRunId,
    companyId,
    agentId,
    issueId,
    invocationSource: "automation",
    triggerDetail: "system",
    status: "failed",
    errorCode: "turn_budget_exceeded",
    contextSnapshot: { issueId, missionId },
  });
  return { companyId, agentId, missionId, issueId, parentRunId };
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

describeEmbeddedPostgres("turn-budget continuation lock order (embedded PostgreSQL)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let seedDb: TestDb;
  let continuationDb: TestDb;
  let opposingDb: TestDb;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("turn-budget-lock-order-");
    seedDb = createDb(tempDb.connectionString);
    continuationDb = createDb(tempDb.connectionString);
    opposingDb = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([
      seedDb.$client.end({ timeout: 5 }),
      continuationDb.$client.end({ timeout: 5 }),
      opposingDb.$client.end({ timeout: 5 }),
    ]);
    await tempDb?.cleanup();
  });

  it("lockContinuationAdmissionScope fences before wake admission without a 40P01 deadlock", async () => {
    const seeded = await seedContinuationFixture(seedDb);
    const events: string[] = [];
    const entered = barrier(), release = barrier(), opposingPidReady = barrier();
    let opposingPid = 0, wakeId: string | null = null;
    const continuationPromise = continuationDb.transaction(async (tx) => {
      await lockContinuationAdmissionScope(tx as unknown as TestDb, {
        companyId: seeded.companyId,
        missionId: seeded.missionId,
        issueId: seeded.issueId,
      });
      events.push("A:continuation-scope-locked");
      entered.resolve();
      await release.promise;
      const inserted = await insertWorkflowWakeRequest(tx as unknown as TestDb, {
        companyId: seeded.companyId,
        agentId: seeded.agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "adapter_failed_retry",
        payload: {
          issueId: seeded.issueId,
          retryOfRunId: seeded.parentRunId,
        },
        status: "queued",
        requestedByActorType: "system",
        requestedByActorId: null,
        requestKind: "adapter_failed_retry",
        issueId: seeded.issueId,
        missionId: seeded.missionId,
        workflowRunId: null,
        idempotencyKey: `turn-budget-continuation-lock-order:${randomUUID()}`,
        updatedAt: new Date(),
      }, seeded.parentRunId, {
        parentLockMode: "update",
        beforeInsert: async (_tx, parent) => {
          expect(parent?.id).toBe(seeded.parentRunId);
          return true;
        },
      });
      wakeId = inserted[0]?.id ?? null;
      events.push("A:wake-admitted");
    });
    void continuationPromise.catch(() => undefined);
    const opposing = canonicalMissionWriter(opposingDb, seeded, events, opposingPidReady, pid => { opposingPid = pid; });

    let opposingPromise: Promise<void> | undefined;
    try {
      await entered.promise;
      opposingPromise = opposing();
      void opposingPromise.catch(() => undefined);
      await opposingPidReady.promise;
      expect(await waitForLockWait(seedDb, opposingPid)).toContain("pg_advisory_xact_lock");
      release.resolve();
      const settled = await Promise.allSettled([continuationPromise, opposingPromise]);
      const errorCodes = settled.flatMap((result) => result.status === "rejected"
        ? [(result.reason as { code?: string } | undefined)?.code ?? "unknown"]
        : []);
      expect(errorCodes).not.toContain("40P01");
      expect(errorCodes).toEqual([]);
    } finally {
      release.resolve();
      await Promise.allSettled([continuationPromise, ...(opposingPromise ? [opposingPromise] : [])]);
    }

    expect(wakeId).toBeTruthy();
    const wakes = await seedDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId!));
    expect(wakes).toHaveLength(1);
    expect(events).toContain("A:continuation-scope-locked");
    expect(events).toContain("A:wake-admitted");
    expect(events).toContain("B:fence-acquired");
    expect(events).toContain("B:mission-row-acquired");
  }, 60_000);
});
