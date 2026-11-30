import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentWakeupRequests, missions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertWorkflowWakeRequest } from "../services/heartbeat-workflow-wake.js";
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
