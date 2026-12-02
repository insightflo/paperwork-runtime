// [purpose] Serialize exception-huddle reopen checks and convening for one
//   (company, mission, workflow run, source step) inside one database transaction.
// [lock-order] Mission terminal fence first, narrower convene key second; never invert.

import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { lockMissionTerminalFence } from "./terminal-cleanup-fence.js";

export type ExceptionHuddleTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ExceptionHuddleDbOrTx = Db | ExceptionHuddleTx;

export interface ExceptionHuddleConveneIdentity {
  companyId: string;
  missionId: string;
  workflowRunId: string;
  sourceStepId: string;
}

function isDrizzleTransaction(dbOrTx: ExceptionHuddleDbOrTx): dbOrTx is ExceptionHuddleTx {
  return typeof (dbOrTx as { nestedIndex?: unknown }).nestedIndex === "number";
}

/**
 * Wake admission inside huddle creation re-takes the broader mission fence. Keeping
 * that fence ahead of the narrower convene key preserves one global lock order.
 */
export async function withExceptionHuddleConveneTransaction<T>(
  dbOrTx: ExceptionHuddleDbOrTx,
  identity: ExceptionHuddleConveneIdentity,
  run: (tx: ExceptionHuddleTx) => Promise<T>,
): Promise<T> {
  const execute = async (tx: ExceptionHuddleTx) => {
    await lockMissionTerminalFence(tx, identity.companyId, identity.missionId);
    const lockKey = `exception_huddle_convene:${identity.companyId}:${identity.missionId}:${identity.workflowRunId}:${identity.sourceStepId}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    return run(tx);
  };
  if (isDrizzleTransaction(dbOrTx)) return execute(dbOrTx);
  return dbOrTx.transaction(execute);
}
