import { and, eq, inArray } from "drizzle-orm";
import { agentWakeupRequests, type Db, type heartbeatRuns } from "@paperclipai/db";
import { compactToolErrorOutput } from "./tool-error-compactor.js";

const WAKEUP_FAILURE_COMPACTION_THRESHOLD_CHARS = 4000;
const WAKEUP_FAILURE_MAX_CHARS = 2400;
const WAKEUP_FAILURE_MAX_STACK_FRAMES = 8;

export function compactWakeupFailureError(error: string | null): string | null {
  if (error === null || error.length <= WAKEUP_FAILURE_COMPACTION_THRESHOLD_CHARS) return error;
  return compactToolErrorOutput(error, {
    maxChars: WAKEUP_FAILURE_MAX_CHARS,
    maxStackFrames: WAKEUP_FAILURE_MAX_STACK_FRAMES,
  }).text;
}

/** Called only with the row returned by a successful running -> failed transition.
 * A later cancellation (or wake reassignment) must still win at this write boundary. */
export async function failWakeupForFailedHeartbeat(db: Db, run: typeof heartbeatRuns.$inferSelect) {
  if (!run.wakeupRequestId || run.status !== "failed") return;
  await db.update(agentWakeupRequests)
    .set({
      status: "failed",
      finishedAt: new Date(),
      error: compactWakeupFailureError(run.error),
      updatedAt: new Date(),
    })
    .where(and(
      eq(agentWakeupRequests.id, run.wakeupRequestId),
      eq(agentWakeupRequests.companyId, run.companyId),
      eq(agentWakeupRequests.runId, run.id),
      inArray(agentWakeupRequests.status, ["queued", "claimed"]),
    ));
}
