/**
 * Schedule Store
 *
 * Database access layer for schedules.
 * Provides CRUD operations for agent wakeup schedules.
 */

import type { Db } from "@paperclipai/db";
import { missions, schedules } from "@paperclipai/db";
import { eq, and, desc, sql, isNull } from "drizzle-orm";
import { computeNextRun } from "./cron-wakeup.js";
import type {
  Schedule,
  CreateScheduleInput,
  UpdateScheduleInput,
} from "./types.js";
import { conflict, unprocessable } from "../../errors.js";
import { canonicalUuidText } from "../missions/mission-identity.js";
import { lockMissionTerminalFence, type MissionTerminalCleanupDb } from "../missions/terminal-cleanup-fence.js";

async function revalidateScheduleMissionAdmission(
  tx: MissionTerminalCleanupDb,
  companyId: string,
  missionId: string | null,
  enabled: boolean,
) {
  if (!missionId) return;
  const canonicalMissionId = canonicalUuidText(missionId);
  if (!canonicalMissionId) {
    throw unprocessable("Schedule mission id is not a canonicalizable UUID", { code: "schedule_mission_invalid" });
  }
  await lockMissionTerminalFence(tx, companyId, canonicalMissionId);
  const mission = await tx.select({ status: missions.status }).from(missions)
    .where(and(eq(missions.companyId, companyId), eq(missions.id, canonicalMissionId)))
    .limit(1).then((rows) => rows[0] ?? null);
  if (!mission && enabled) {
    throw unprocessable("Schedule mission was not found in this company", { code: "schedule_mission_not_found" });
  }
  if (!enabled) return;
  if (mission?.status === "completed" || mission?.status === "cancelled") {
    throw unprocessable("Cannot enable or mutate an enabled schedule for a terminal mission", {
      code: "schedule_mission_terminal",
    });
  }
}


function canonicalizeScheduleMissionInput(missionId: string | null | undefined): string | null {
  if (missionId == null) return null;
  const canonicalMissionId = canonicalUuidText(missionId);
  if (!canonicalMissionId) {
    throw unprocessable("Schedule mission id is not a canonicalizable UUID", { code: "schedule_mission_invalid" });
  }
  return canonicalMissionId;
}

/**
 * Schedule store service.
 */
export const scheduleStore = {
  /**
   * Create a new schedule.
   */
  async createSchedule(db: Db, input: CreateScheduleInput): Promise<Schedule> {
    const id = crypto.randomUUID();
    const now = new Date();

    // Compute the first next run time
    const nextRunAt = computeNextRun(
      input.cronExpression,
      input.timezone ?? "UTC",
      now,
    );

    const result = await db.transaction(async (tx) => {
      const canonicalMissionId = canonicalizeScheduleMissionInput(input.missionId);
      await revalidateScheduleMissionAdmission(tx, input.companyId, canonicalMissionId, input.enabled ?? true);
      await tx.insert(schedules).values({
        id,
        companyId: input.companyId,
        agentId: input.agentId,
        cronExpression: input.cronExpression,
        timezone: input.timezone ?? "UTC",
        missionId: canonicalMissionId,
        enabled: input.enabled ?? true,
        lastRunAt: null,
        nextRunAt,
        createdAt: now,
        updatedAt: now,
      });
      return tx.select().from(schedules).where(eq(schedules.id, id)).limit(1);
    });

    if (!result[0]) {
      throw new Error("Failed to create schedule");
    }

    return toSchedule(result[0]);
  },

  /**
   * Get a schedule by ID.
   */
  async getScheduleById(db: Db, id: string): Promise<Schedule | null> {
    const result = await db
      .select()
      .from(schedules)
      .where(eq(schedules.id, id))
      .limit(1);

    if (!result[0]) return null;
    return toSchedule(result[0]);
  },

  /**
   * List schedules for a company.
   */
  async listSchedules(
    db: Db,
    companyId: string,
    options: { enabled?: boolean; agentId?: string } = {},
  ): Promise<Schedule[]> {
    const conditions = [eq(schedules.companyId, companyId)];

    if (options.enabled !== undefined) {
      conditions.push(eq(schedules.enabled, options.enabled));
    }

    if (options.agentId) {
      conditions.push(eq(schedules.agentId, options.agentId));
    }

    const results = await db
      .select()
      .from(schedules)
      .where(and(...conditions))
      .orderBy(desc(schedules.nextRunAt));

    return results.map(toSchedule);
  },

  /**
   * Update a schedule.
   */
  async updateSchedule(
    db: Db,
    id: string,
    updates: UpdateScheduleInput,
  ): Promise<Schedule | null> {
    return db.transaction(async (tx) => {
      const existingRows = await tx.select().from(schedules).where(eq(schedules.id, id)).limit(1);
      if (!existingRows[0]) return null;
      const existing = toSchedule(existingRows[0]);

      const updateData: Partial<Schedule> = {
        ...updates,
        updatedAt: new Date(),
      };

      // If cron expression or timezone changed, recompute next run
      if (updates.cronExpression || updates.timezone) {
        const cronExpression = updates.cronExpression ?? existing.cronExpression;
        const timezone = updates.timezone ?? existing.timezone;
        updateData.nextRunAt = computeNextRun(cronExpression, timezone, new Date()) as Date | null;
      }

      const updateMissionId = updates.missionId === undefined
        ? undefined
        : canonicalizeScheduleMissionInput(updates.missionId);
      if (updates.missionId !== undefined) updateData.missionId = updateMissionId;
      const resultingMissionId = updates.missionId === undefined ? existing.missionId : updateMissionId ?? null;
      const resultingEnabled = updates.enabled ?? existing.enabled;
      await revalidateScheduleMissionAdmission(tx, existing.companyId, resultingMissionId, resultingEnabled);

      const observedMissionId = existing.missionId == null ? null : canonicalUuidText(existing.missionId);
      const versioned = await tx.update(schedules).set(updateData).where(and(
        eq(schedules.id, id),
        observedMissionId ? eq(schedules.missionId, observedMissionId) : isNull(schedules.missionId),
        eq(schedules.enabled, existing.enabled),
      )).returning({ id: schedules.id });
      if (versioned.length === 0) {
        throw conflict("Schedule changed concurrently; retry the update", { code: "schedule_update_conflict" });
      }
      const updated = await tx.select().from(schedules).where(eq(schedules.id, id)).limit(1);
      return updated[0] ? toSchedule(updated[0]) : null;
    });
  },

  /**
   * Delete a schedule.
   */
  async deleteSchedule(db: Db, id: string): Promise<boolean> {
    const rows = await db
      .delete(schedules)
      .where(eq(schedules.id, id))
      .returning({ id: schedules.id });

    return rows.length > 0;
  },

  /**
   * Get the scheduler state summary.
   */
  async getSchedulerState(db: Db): Promise<{
    activeScheduleCount: number;
    totalScheduleCount: number;
  }> {
    const [activeResult, totalResult] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(schedules)
        .where(eq(schedules.enabled, true)),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(schedules),
    ]);

    return {
      activeScheduleCount: activeResult[0]?.count ?? 0,
      totalScheduleCount: totalResult[0]?.count ?? 0,
    };
  },
};

/**
 * Convert database row to Schedule type.
 */
function toSchedule(row: Record<string, unknown>): Schedule {
  return {
    id: String(row.id),
    companyId: String(row.companyId),
    agentId: String(row.agentId),
    cronExpression: String(row.cronExpression),
    timezone: String(row.timezone),
    missionId: (row.missionId as string | null) ?? null,
    enabled: Boolean(row.enabled),
    lastRunAt: (row.lastRunAt as Date | null) ?? null,
    nextRunAt: (row.nextRunAt as Date | null) ?? null,
    createdAt: new Date(row.createdAt as Date),
    updatedAt: new Date(row.updatedAt as Date),
  };
}
