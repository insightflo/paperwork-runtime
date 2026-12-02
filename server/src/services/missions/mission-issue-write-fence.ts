import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { missions } from "@paperclipai/db";
import { conflict } from "../../errors.js";
import { TERMINAL_MISSION_STATUSES } from "../issue-update-completion-guards.js";
import { missionFenceIdentity } from "./mission-identity.js";
import { lockMissionTerminalFence, type MissionTerminalCleanupDb } from "./terminal-cleanup-fence.js";

export const MISSION_TERMINAL_ISSUE_WRITE_REJECTED = "mission_terminal_issue_write_rejected";

type MissionIssueWriteTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type MissionIssueWriteDbOrTx = Db | MissionIssueWriteTx;

function uniqueMissionIds(missionIds: Array<string | null | undefined>) {
  return [...new Set(missionIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    .map(missionFenceIdentity))].sort();
}

/** Fence first, then revalidate terminal state in the same transaction as the issue write. */
export async function lockMissionIssueWriteFence(
  executor: MissionTerminalCleanupDb,
  companyId: string,
  missionIds: Array<string | null | undefined>,
  options: { allowTerminalClose?: boolean } = {},
) {
  const ids = uniqueMissionIds(missionIds);
  for (const missionId of ids) await lockMissionTerminalFence(executor, companyId, missionId);
  if (ids.length === 0) return;
  const rows = await executor
    .select({ id: missions.id, status: missions.status })
    .from(missions)
    .where(and(eq(missions.companyId, companyId), inArray(missions.id, ids)));
  const terminal = rows.find((row) => TERMINAL_MISSION_STATUSES.has(row.status));
  if (terminal && !options.allowTerminalClose) {
    throw conflict(MISSION_TERMINAL_ISSUE_WRITE_REJECTED, { missionId: terminal.id, status: terminal.status });
  }
}

/** Use the caller's transaction when present; otherwise open one so the xact fence cannot escape. */
export async function withMissionIssueWriteTransaction<T>(
  dbOrTx: MissionIssueWriteDbOrTx,
  companyId: string,
  missionIds: Array<string | null | undefined>,
  run: (tx: MissionIssueWriteTx) => Promise<T>,
  options: { allowTerminalClose?: boolean } = {},
): Promise<T> {
  const execute = async (tx: MissionIssueWriteTx) => {
    await lockMissionIssueWriteFence(tx, companyId, missionIds, options);
    return run(tx);
  };
  if (typeof (dbOrTx as { nestedIndex?: unknown }).nestedIndex === "number") {
    return execute(dbOrTx as MissionIssueWriteTx);
  }
  return dbOrTx.transaction(execute);
}
