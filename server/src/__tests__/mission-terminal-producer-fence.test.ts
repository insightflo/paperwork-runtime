import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { missions, operatorDecisions, schedules } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { scheduleStore } from "../services/scheduler/schedule-store.js";
import { emitMissionOwnerChoiceCard } from "../services/missions/owner-choice-card-emit.js";
import {
  installSleepTrigger, isFenceBlockingPair, isFenceHeldBy, missionFenceKey, reconcile, seedCloseoutMission,
  sessionDb, waitForFenceLock,
} from "./mission-superseded-plan-closeout.fixture.js";

const CLOSEOUT_SESSION = "p020-producer-closeout-settlement";
const OWNER_CHOICE_SESSION = "p020-owner-choice-writer";
const SCHEDULE_SESSION = "p020-schedule-writer";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping terminal producer fence tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("mission-terminal-producer-fence-"); }, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });

const scheduleInput = (seed: Awaited<ReturnType<typeof seedCloseoutMission>>, enabled: boolean) => ({
  companyId: seed.companyId,
  agentId: seed.ownerAgentId,
  cronExpression: "0 * * * *",
  timezone: "UTC",
  missionId: seed.missionId,
  enabled,
});


const choicePayload = () => ({
  decisionKind: "choice",
  decisionPoint: "topic_selection",
  prompt: "Choose the next topic.",
  options: [
    { id: "topic-alpha", label: "Alpha", summary: "Alpha option" },
    { id: "topic-beta", label: "Beta", summary: "Beta option", recommended: true },
  ],
  autoAdvanceProposal: { defaultOptionId: "topic-beta", safe: true, rationale: "Safe recommended option." },
});

describeDb("mission terminal producer fence", () => {
  it("rejects creating or enabling an enabled schedule on a terminal mission", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    await seed.db.update(missions).set({ status: "completed" }).where(eq(missions.id, seed.missionId));

    await expect(scheduleStore.createSchedule(seed.db, scheduleInput(seed, true)))
      .rejects.toMatchObject({ status: 422, details: { code: "schedule_mission_terminal" } });
    const disabled = await scheduleStore.createSchedule(seed.db, scheduleInput(seed, false));
    await expect(scheduleStore.updateSchedule(seed.db, disabled.id, { enabled: true }))
      .rejects.toMatchObject({ status: 422, details: { code: "schedule_mission_terminal" } });
  });

  it("blocks owner-choice emit behind closeout, then rejects it after terminal commit", async () => {
    const closeoutDb = sessionDb(tempDb!.connectionString, CLOSEOUT_SESSION);
    const raceDb = sessionDb(tempDb!.connectionString, OWNER_CHOICE_SESSION);
    const seed = await seedCloseoutMission(tempDb!.connectionString, false, closeoutDb);
    const fenceKey = missionFenceKey(seed.companyId, seed.missionId);
    const requestKey = `race-owner-choice-${seed.missionId}`;
    const remove = await installSleepTrigger(closeoutDb, "issues", seed.candidateIssueId, 0.5);
    try {
      const closing = reconcile(seed);
      await waitForFenceLock(seed.db, fenceKey, isFenceHeldBy(CLOSEOUT_SESSION), "closeout holds the mission fence");
      const emit = emitMissionOwnerChoiceCard(raceDb, {
        companyId: seed.companyId,
        missionId: seed.missionId,
        issueId: seed.oversightIssueId,
        actor: { type: "agent", id: seed.ownerAgentId },
        requestKey,
        payload: choicePayload(),
      }).then(() => "emitted", (error) => error);
      const contention = await waitForFenceLock(seed.db, fenceKey, isFenceBlockingPair(CLOSEOUT_SESSION, OWNER_CHOICE_SESSION),
        "owner-choice producer waits for closeout");
      expect(contention.filter((row) => !row.granted)[0]?.query).toContain("pg_advisory_xact_lock");
      expect((await closing).status).toBe("completed");
      expect(await emit).toMatchObject({ status: 422, details: { code: "owner_choice_mission_terminal" } });
      expect(await seed.db.select().from(operatorDecisions).where(eq(operatorDecisions.requestKey, requestKey))).toHaveLength(0);
    } finally {
      await remove();
      await raceDb.$client.end({ timeout: 5 });
      await closeoutDb.$client.end({ timeout: 5 });
    }
  });

  it("blocks schedule enablement behind closeout, then rejects it after terminal commit", async () => {
    const closeoutDb = sessionDb(tempDb!.connectionString, CLOSEOUT_SESSION);
    const raceDb = sessionDb(tempDb!.connectionString, SCHEDULE_SESSION);
    const seed = await seedCloseoutMission(tempDb!.connectionString, false, closeoutDb);
    const fenceKey = missionFenceKey(seed.companyId, seed.missionId);
    const disabled = await scheduleStore.createSchedule(seed.db, scheduleInput(seed, false));
    const remove = await installSleepTrigger(closeoutDb, "issues", seed.candidateIssueId, 0.5);
    try {
      const closing = reconcile(seed);
      await waitForFenceLock(seed.db, fenceKey, isFenceHeldBy(CLOSEOUT_SESSION), "closeout holds the mission fence");
      const enable = scheduleStore.updateSchedule(raceDb, disabled.id, { enabled: true })
        .then(() => "enabled", (error) => error);
      const contention = await waitForFenceLock(seed.db, fenceKey, isFenceBlockingPair(CLOSEOUT_SESSION, SCHEDULE_SESSION),
        "schedule producer waits for closeout");
      expect(contention.filter((row) => !row.granted)[0]?.query).toContain("pg_advisory_xact_lock");
      expect((await closing).status).toBe("completed");
      const outcome = await enable;
      expect(outcome).toMatchObject({ status: 422, details: { code: "schedule_mission_terminal" } });
      const [row] = await seed.db.select().from(schedules).where(eq(schedules.id, disabled.id));
      expect(row.enabled).toBe(false);
      expect((await seed.db.select().from(missions).where(eq(missions.id, seed.missionId)))[0].status).toBe("completed");
    } finally {
      await remove();
      await raceDb.$client.end({ timeout: 5 });
      await closeoutDb.$client.end({ timeout: 5 });
    }
  });
});
