import { is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { issueProducerRebind } from "./producer-rebind-issuance.js";
import {
  ProducerRebindIssuanceFailed,
  ProducerRebindRequired,
  type ProducerRebindDiagnostic,
} from "./producer-rebind-errors.js";

export { ProducerRebindIssuanceFailed, ProducerRebindRequired, type ProducerRebindDiagnostic };

/** Rechecks proof with no consumer transaction/locks held; preserves conflict diagnostics. */
export async function issueAutomaticProducerRebind(db: Db, request: ProducerRebindRequired): Promise<void> {
  if (is(db, PgTransaction)) throw request;
  const { scope } = request;
  try {
    await issueProducerRebind(db, { ...scope, actor: { actorType: "system", actorId: "workproduct-selector" } }, scope);
  } catch (cause) { throw new ProducerRebindIssuanceFailed(scope, cause); }
}

/** Only outside the OUTERMOST consumer transaction. Nested/savepoint callers propagate the request. */
export async function withAutomaticProducerRebind<T>(db: Db, consume: () => Promise<T>): Promise<T> {
  if (is(db, PgTransaction)) return consume();
  const attempted = new Set<string>();
  for (;;) {
    try { return await consume(); }
    catch (error) {
      if (!(error instanceof ProducerRebindRequired)) throw error;
      const { scope } = error;
      // One issuance per product per operation, with a bounded multi-input restart budget.
      if (attempted.has(scope.productId) || attempted.size >= 32) throw error;
      attempted.add(scope.productId);
      await issueAutomaticProducerRebind(db, error);
    }
  }
}

/** Error translators must not swallow the typed rollback request in seed admission/materialization. */
export function propagateProducerRebind(error: unknown): void {
  if (error instanceof ProducerRebindRequired) throw error;
}
