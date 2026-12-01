import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, operatorDecisions } from "@paperclipai/db";

type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type CancelCard = Pick<typeof operatorDecisions.$inferSelect, "id" | "companyId" | "requestKey">;

/** CAS-cancel one pending card and write its audit row in the same transaction. */
export async function cancelMissionHumanCard(tx: DbTx, card: CancelCard, now: Date,
  reason: string, details: Record<string, unknown>, actorId: string,
  revalidate?: (tx: DbTx) => Promise<boolean>) {
  if (revalidate && !(await revalidate(tx))) return false;
  const updated = await tx.update(operatorDecisions).set({ status: "cancelled", cancelledAt: now, updatedAt: now })
    .where(and(eq(operatorDecisions.id, card.id), eq(operatorDecisions.status, "pending"))).returning({ id: operatorDecisions.id });
  if (updated.length !== 1) return false;
  await tx.insert(activityLog).values({ companyId: card.companyId, actorType: "user", actorId,
    action: "operator_decision.cancelled", entityType: "operator_decision", entityId: card.id,
    details: { schemaVersion: 1, operatorDecisionId: card.id, requestKey: card.requestKey,
      cancelledByActorType: "user", cancelledByActorId: actorId,
      cancelledAt: now.toISOString(), reason, ...details } });
  return true;
}
