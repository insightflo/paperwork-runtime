import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, missions, schedules } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { scheduleStore } from "../services/scheduler/schedule-store.js";
import {
  isFenceBlockingPair, isFenceHeldBy, missionFenceKey, seedCloseoutMission, sessionDb, waitForFenceLock,
} from "./mission-superseded-plan-closeout.fixture.js";

const CONTROL_SESSION = "p020-schedule-fence-control";
const ENABLE_SESSION = "p020-schedule-enable";
const MOVE_SESSION = "p020-schedule-move";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping schedule row-version tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("schedule-row-version-"); }, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });

describeDb("schedule update row version", () => {

  it("rejects disabled create and disabled move onto another company's mission", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const foreignCompanyId = randomUUID();
    const foreignAgentId = randomUUID();
    const foreignMissionId = randomUUID();
    await seed.db.insert(companies).values({ id: foreignCompanyId, name: "Foreign Co",
      issuePrefix: `F${foreignCompanyId.slice(0, 5)}`, requireBoardApprovalForNewAgents: false });
    await seed.db.insert(agents).values({ id: foreignAgentId, companyId: foreignCompanyId, name: "Foreign owner",
      role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await seed.db.insert(missions).values({ id: foreignMissionId, companyId: foreignCompanyId, ownerAgentId: foreignAgentId,
      title: "Foreign mission", status: "active" });

    await expect(scheduleStore.createSchedule(seed.db, {
      companyId: seed.companyId, agentId: seed.ownerAgentId, cronExpression: "0 * * * *",
      timezone: "UTC", missionId: foreignMissionId, enabled: false,
    })).rejects.toMatchObject({ status: 422, details: { code: "schedule_mission_not_found" } });

    const schedule = await scheduleStore.createSchedule(seed.db, {
      companyId: seed.companyId, agentId: seed.ownerAgentId, cronExpression: "0 * * * *",
      timezone: "UTC", missionId: null, enabled: false,
    });
    await expect(scheduleStore.updateSchedule(seed.db, schedule.id, { missionId: foreignMissionId }))
      .rejects.toMatchObject({ status: 422, details: { code: "schedule_mission_not_found" } });
    const [row] = await seed.db.select().from(schedules).where(eq(schedules.id, schedule.id));
    expect(row.missionId).toBeNull();
    expect(row.enabled).toBe(false);
  });

  it("rejects enablement when a concurrent disabled move changed the mission", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const missionB = randomUUID();
    await seed.db.insert(missions).values({ id: missionB, companyId: seed.companyId,
      ownerAgentId: seed.ownerAgentId, title: "completed target", status: "completed", completedAt: new Date() });
    const schedule = await scheduleStore.createSchedule(seed.db, {
      companyId: seed.companyId, agentId: seed.ownerAgentId, cronExpression: "0 * * * *",
      timezone: "UTC", missionId: seed.missionId, enabled: false,
    });
    const controlDb = sessionDb(tempDb!.connectionString, CONTROL_SESSION);
    const raceDb = sessionDb(tempDb!.connectionString, ENABLE_SESSION);
    const moverDb = sessionDb(tempDb!.connectionString, MOVE_SESSION);
    const key = missionFenceKey(seed.companyId, seed.missionId);
    const control = await controlDb.$client.reserve();
    try {
      await control.unsafe(`select pg_advisory_lock(hashtextextended($1, 0))`, [key]);
      await waitForFenceLock(seed.db, key, isFenceHeldBy(CONTROL_SESSION), "control session holds mission A fence");
      const enable = scheduleStore.updateSchedule(raceDb, schedule.id, { enabled: true })
        .then(() => "enabled", (error) => error);
      const contention = await waitForFenceLock(seed.db, key, isFenceBlockingPair(CONTROL_SESSION, ENABLE_SESSION),
        "enablement waits for mission A fence");
      expect(contention.filter((row) => !row.granted)[0]?.query).toContain("pg_advisory_xact_lock");
      const moved = await scheduleStore.updateSchedule(moverDb, schedule.id, { missionId: missionB });
      expect(moved?.missionId).toBe(missionB);
      expect(moved?.enabled).toBe(false);
      await control.unsafe(`select pg_advisory_unlock(hashtextextended($1, 0))`, [key]);
      expect(await enable).toMatchObject({ status: 409, details: { code: "schedule_update_conflict" } });
      const [row] = await seed.db.select().from(schedules).where(eq(schedules.id, schedule.id));
      expect(row.missionId).toBe(missionB);
      expect(row.enabled).toBe(false);
    } finally {
      await control.unsafe(`select pg_advisory_unlock(hashtextextended($1, 0))`, [key]).catch(() => undefined);
      control.release();
      await Promise.all([controlDb, raceDb, moverDb].map((db) => db.$client.end({ timeout: 5 })));
    }
  });
});
