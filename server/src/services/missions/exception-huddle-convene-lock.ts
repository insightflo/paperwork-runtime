// [purpose] Serialize exception-huddle reopen checks and convening for one
//   (company, mission, workflow run, source step) inside one database transaction.
// [lock-order] This helper takes ONLY its dedicated convene key. It must not take the mission
//   terminal fence: `withReplacementFirstDelivery` already holds the `missions` row FOR UPDATE
//   before the loop-driver handoff runs, while mission-fenced issue writes take that fence before
//   the same mission row. Taking the fence here closes an AB/BA cycle with those callers.

import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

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
 * The wider mission fence is deliberately absent here. Mutual exclusion for concurrent handoffs of
 * the same huddle key is what this helper owes; the later wake admission inside convening
 * (`assertExecutableWakeMissionAdmission` -> `resolveExecutableWakeMissionScope`) still takes the
 * mission fence on its own, inside its existing global order, exactly as every other wake producer.
 */
export async function withExceptionHuddleConveneTransaction<T>(
  dbOrTx: ExceptionHuddleDbOrTx,
  identity: ExceptionHuddleConveneIdentity,
  run: (tx: ExceptionHuddleTx) => Promise<T>,
): Promise<T> {
  const execute = async (tx: ExceptionHuddleTx) => {
    const lockKey = `exception_huddle_convene:${identity.companyId}:${identity.missionId}:${identity.workflowRunId}:${identity.sourceStepId}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    return run(tx);
  };
  if (isDrizzleTransaction(dbOrTx)) return execute(dbOrTx);
  return dbOrTx.transaction(execute);
}
