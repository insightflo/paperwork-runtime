import type { Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";

export type ScheduleNextRunUpdate = {
  id: string;
  nextRunAt: Date | null;
};

export async function batchUpdateScheduleNextRuns(
  db: Db,
  rows: readonly ScheduleNextRunUpdate[],
): Promise<void> {
  if (rows.length === 0) return;

  const values = sql.join(
    rows.map((row) => sql`(${row.id}::uuid, ${row.nextRunAt?.toISOString() ?? null}::timestamptz)`),
    sql`, `,
  );

  await db.execute(sql`
    UPDATE schedules AS s
    SET next_run_at = v.next_run_at
    FROM (VALUES ${values}) AS v(id, next_run_at)
    WHERE s.id = v.id
  `);
}
