import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, missions, schedules } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { scheduleStore } from "../services/scheduler/schedule-store.js";
import { hasAdvisoryContention, seedCloseoutMission, waitForAdvisoryRows } from "./mission-superseded-plan-closeout.fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping schedule row-version tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("schedule-row-version-"); }, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });

describeDb("schedule update row version", () => {
  it("rejects enablement when a concurrent disabled move changed the mission", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const missionB = randomUUID();
    await seed.db.insert(missions).values({ id: missionB, companyId: seed.companyId,
      ownerAgentId: seed.ownerAgentId, title: "completed target", status: "completed", completedAt: new Date() });
    const schedule = await scheduleStore.createSchedule(seed.db, {
      companyId: seed.companyId, agentId: seed.ownerAgentId, cronExpression: "0 * * * *",
      timezone: "UTC", missionId: seed.missionId, enabled: false,
    });
    const controlDb = createDb(tempDb!.connectionString);
    const raceDb = createDb(tempDb!.connectionString);
    const moverDb = createDb(tempDb!.connectionString);
    const key = `mission-terminal-fence:${seed.companyId}:${seed.missionId}`;
    try {
      await controlDb.execute(sql`select pg_advisory_lock(hashtextextended(${key}, 0))`);
      const enable = scheduleStore.updateSchedule(raceDb, schedule.id, { enabled: true })
        .then(() => "enabled", (error) => error);
      await waitForAdvisoryRows(seed.db, hasAdvisoryContention, "enablement waits for mission A fence");
      const moved = await scheduleStore.updateSchedule(moverDb, schedule.id, { missionId: missionB });
      expect(moved?.missionId).toBe(missionB);
      expect(moved?.enabled).toBe(false);
      await controlDb.execute(sql`select pg_advisory_unlock(hashtextextended(${key}, 0))`);
      expect(await enable).toMatchObject({ status: 409, details: { code: "schedule_update_conflict" } });
      const [row] = await seed.db.select().from(schedules).where(eq(schedules.id, schedule.id));
      expect(row.missionId).toBe(missionB);
      expect(row.enabled).toBe(false);
    } finally {
      await controlDb.execute(sql`select pg_advisory_unlock(hashtextextended(${key}, 0))`).catch(() => undefined);
      await Promise.all([controlDb, raceDb, moverDb].map((db) => db.$client.end({ timeout: 5 })));
    }
  });
});
