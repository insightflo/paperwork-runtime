import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentWakeupRequests, missions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertWorkflowWakeRequest } from "../services/heartbeat-workflow-wake.js";
import { listMissionScopedWakesAndHeartbeats } from "../services/missions/governance-wakeup-requests.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import { lockExecutableWakeMissionThenIssue } from "../services/missions/wake-mission-scope.js";
import { assertHeartbeatRecoveryAdmission } from "../services/heartbeat-recovery-guard.js";
import {
  agentWakeupValues, installSleepTrigger, isFenceBlockingPair, isFenceHeldBy, missionFenceKey, reconcile,
  seedCloseoutMission, sessionDb, waitForFenceLock,
} from "./mission-superseded-plan-closeout.fixture.js";

const CLOSEOUT_SESSION = "p020-wake-closeout-settlement";
const WRITER_SESSION = "p020-wake-writer";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping wake admission tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("mission-terminal-wake-admission-"); }, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });

function wakeValues(seed: Awaited<ReturnType<typeof seedCloseoutMission>>, overrides: Record<string, unknown> = {}) {
  return agentWakeupValues(seed, new Date(), { status: "queued", workflowRunId: seed.runId, ...overrides });
}

describeDb("mission terminal executable wake admission", () => {
  it("rejects a queued workflow-run-only wake after the mission is terminal", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(missions).set({ status: "completed" }).where(eq(missions.id, seed.missionId));
    await expect(insertWorkflowWakeRequest(seed.db, wakeValues(seed)))
      .rejects.toMatchObject({ status: 409, message: "mission_terminal_wakeup_rejected" });
    expect(await seed.db.select().from(agentWakeupRequests)).toHaveLength(0);
  });

  it("admits an inert skipped audit row on a terminal mission", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(missions).set({ status: "completed" }).where(eq(missions.id, seed.missionId));
    const rows = await insertWorkflowWakeRequest(seed.db, wakeValues(seed, { status: "skipped", finishedAt: new Date() }));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("skipped");
  });


  it("rejects a wake whose typed/context mission and payload mission disagree", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const otherMissionId = randomUUID();
    await seed.db.insert(missions).values({ id: otherMissionId, companyId: seed.companyId, ownerAgentId: seed.ownerAgentId,
      title: "Other mission", status: "active" });
    const key = `wake-scope-conflict-${randomUUID()}`;
    await expect(insertWorkflowWakeRequest(seed.db, wakeValues(seed, {
      missionId: seed.missionId,
      payload: { missionId: otherMissionId },
      idempotencyKey: key,
    }))).rejects.toMatchObject({ status: 409, message: "mission_scope_wakeup_conflict" });
    expect(await seed.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key))).toHaveLength(0);
  });

  it("applies terminal admission to a mission referenced only by payload", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(missions).set({ status: "completed" }).where(eq(missions.id, seed.missionId));
    const key = `wake-payload-terminal-${randomUUID()}`;
    await expect(insertWorkflowWakeRequest(seed.db, wakeValues(seed, {
      workflowRunId: null,
      payload: { missionId: seed.missionId },
      idempotencyKey: key,
    }))).rejects.toMatchObject({ status: 409, message: "mission_terminal_wakeup_rejected" });
    expect(await seed.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key))).toHaveLength(0);
  });

  it("rejects when an issue link resolves to a different mission than the direct mission", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const otherMissionId = randomUUID();
    await seed.db.insert(missions).values({ id: otherMissionId, companyId: seed.companyId, ownerAgentId: seed.ownerAgentId,
      title: "Other mission", status: "active" });
    const key = `wake-issue-conflict-${randomUUID()}`;
    await expect(insertWorkflowWakeRequest(seed.db, wakeValues(seed, {
      missionId: otherMissionId,
      issueId: seed.candidateIssueId,
      workflowRunId: null,
      workflowStepRunId: null,
      idempotencyKey: key,
    }))).rejects.toMatchObject({ status: 409, message: "mission_scope_wakeup_conflict" });
    expect(await seed.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, key))).toHaveLength(0);
  });


  it("closeout scopes the same payload mission and run-only links that admission resolves", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const payloadOnlyKey = `wake-payload-closeout-${randomUUID()}`;
    const runOnlyKey = `wake-run-closeout-${randomUUID()}`;
    const [payloadOnly] = await insertWorkflowWakeRequest(seed.db, wakeValues(seed, {
      workflowRunId: null,
      payload: { missionId: `\t${seed.missionId}\n` },
      idempotencyKey: payloadOnlyKey,
    }));
    const [runOnly] = await insertWorkflowWakeRequest(seed.db, wakeValues(seed, {
      missionId: null,
      workflowRunId: seed.runId,
      workflowStepRunId: null,
      idempotencyKey: runOnlyKey,
    }));
    const scoped = await listMissionScopedWakesAndHeartbeats(seed.db, {
      companyId: seed.companyId,
      missionId: seed.missionId,
      issueIds: [],
      stepIds: [],
      workflowRunIds: [seed.runId],
    });
    const ids = new Set(scoped.wakes.map((wake) => wake.id));
    expect(ids).toEqual(new Set([payloadOnly.id, runOnly.id]));
  });


  it("closeout-first and writer-first lock acquisition both avoid the mission/issue deadlock", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const closeoutFirst = sessionDb(tempDb!.connectionString, "p020-lock-closeout-first");
    const writerFirstSession = sessionDb(tempDb!.connectionString, "p020-lock-writer-first");
    const writerForCloseout = sessionDb(tempDb!.connectionString, "p020-lock-writer-after-closeout");
    const closeoutSecond = sessionDb(tempDb!.connectionString, "p020-lock-closeout-second");
    const fenceKey = missionFenceKey(seed.companyId, seed.missionId);
    const deferred = <T>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      const promise = new Promise<T>((res) => { resolve = res; });
      return { promise, resolve };
    };
    const values = () => wakeValues(seed, {
      missionId: seed.missionId,
      issueId: seed.candidateIssueId,
      workflowRunId: null,
      workflowStepRunId: null,
    });
    const recoveryAdmission = () => ({ companyId: seed.companyId, agentId: seed.ownerAgentId,
      issueId: seed.candidateIssueId, missionId: seed.missionId,
      contextSnapshot: { issueId: seed.candidateIssueId, missionId: seed.missionId }, operatorDecisionInitialAdmission: true });

    const closeoutHeld = deferred<null>();
    const closeoutMayFinish = deferred<null>();
    const closeoutFirstDone = closeoutFirst.transaction(async (tx) => {
      await lockMissionTerminalFence(tx as never, seed.companyId, seed.missionId);
      closeoutHeld.resolve(null);
      await closeoutMayFinish.promise;
      await tx.execute(sql`select id from issues where id = ${seed.candidateIssueId}::uuid for update`);
    });
    await closeoutHeld.promise;
    const blockedWriterDone = writerForCloseout.transaction(async (tx) => {
      await lockExecutableWakeMissionThenIssue(tx as never, values() as never, seed.candidateIssueId);
      await assertHeartbeatRecoveryAdmission(tx as never, recoveryAdmission());
    }).then(() => "writer-proceeded");
    await waitForFenceLock(seed.db, fenceKey, isFenceBlockingPair("p020-lock-closeout-first", "p020-lock-writer-after-closeout"),
      "writer waits for the mission fence before touching the issue row");
    closeoutMayFinish.resolve(null);
    await closeoutFirstDone;
    await expect(blockedWriterDone).resolves.toBe("writer-proceeded");

    const writerLocked = deferred<null>();
    const writerMayFinish = deferred<null>();
    const writerFirstDone = writerFirstSession.transaction(async (tx) => {
      await lockExecutableWakeMissionThenIssue(tx as never, values() as never, seed.candidateIssueId);
      await assertHeartbeatRecoveryAdmission(tx as never, recoveryAdmission());
      writerLocked.resolve(null);
      await writerMayFinish.promise;
    }).then(() => "writer-finished");
    await writerLocked.promise;
    const reverseCloseoutDone = closeoutSecond.transaction(async (tx) => {
      await lockMissionTerminalFence(tx as never, seed.companyId, seed.missionId);
      await tx.execute(sql`select id from issues where id = ${seed.candidateIssueId}::uuid for update`);
    }).then(() => "closeout-proceeded");
    await waitForFenceLock(seed.db, fenceKey, isFenceBlockingPair("p020-lock-writer-first", "p020-lock-closeout-second"),
      "closeout waits behind a writer that already ordered fence before issue");
    writerMayFinish.resolve(null);
    await expect(writerFirstDone).resolves.toBe("writer-finished");
    await expect(reverseCloseoutDone).resolves.toBe("closeout-proceeded");
    await Promise.all([closeoutFirst.$client.end({ timeout: 5 }), writerFirstSession.$client.end({ timeout: 5 }),
      writerForCloseout.$client.end({ timeout: 5 }), closeoutSecond.$client.end({ timeout: 5 })]);
  }, 15_000);

  it("blocks a delayed workflow-run-only admission behind closeout, then rejects it", async () => {
    const closeoutDb = sessionDb(tempDb!.connectionString, CLOSEOUT_SESSION);
    const raceDb = sessionDb(tempDb!.connectionString, WRITER_SESSION);
    const seed = await seedCloseoutMission(tempDb!.connectionString, false, closeoutDb);
    const fenceKey = missionFenceKey(seed.companyId, seed.missionId);
    const remove = await installSleepTrigger(closeoutDb, "issues", seed.candidateIssueId, 0.5);
    try {
      const closing = reconcile(seed);
      await waitForFenceLock(seed.db, fenceKey, isFenceHeldBy(CLOSEOUT_SESSION), "closeout holds the mission fence");
      const raceKey = `wake-race-${randomUUID()}`;
      const write = insertWorkflowWakeRequest(raceDb, wakeValues(seed, { idempotencyKey: raceKey }))
        .then(() => "inserted", (error) => error);
      const contention = await waitForFenceLock(seed.db, fenceKey, isFenceBlockingPair(CLOSEOUT_SESSION, WRITER_SESSION),
        "wake writer waits behind closeout");
      expect(contention.filter((row) => !row.granted)[0]?.query).toContain("pg_advisory_xact_lock");
      expect((await closing).status).toBe("completed");
      expect(await write).toMatchObject({ status: 409, message: "mission_terminal_wakeup_rejected" });
      expect(await seed.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, raceKey))).toHaveLength(0);
    } finally { await remove(); await raceDb.$client.end({ timeout: 5 }); await closeoutDb.$client.end({ timeout: 5 }); }
  });
});
