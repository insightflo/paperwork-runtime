import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { operatorDecisions } from "@paperclipai/db";
import { cancelMissionHumanCard } from "./operator-decision-cancel-human-card.js";
import {
  compareMissionHumanRequestOrder,
  missionHumanCardKind,
  missionHumanCardWorkflowRunId,
  readMissionHumanRequestOrder,
} from "./operator-decision-stale-card-reconciler.js";
import { missionHumanCardTargetKey } from "./operator-decision-human-card-target.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;

function storageKind(kind: string): string {
  return kind.startsWith("decision:") ? kind.slice("decision:".length) : kind;
}

/**
 * Shared write fence for mission human cards. The caller must hold the mission row lock.
 * Same kind+target repeats return the admitted card; a proven newer same-kind request
 * withdraws only older pending cards for that same target. Other kinds/targets survive.
 */
export async function fenceMissionHumanCardAdmission(db: Db, input: {
  companyId: string; missionId: string; sourceId: string; sourceContext: unknown; actorId: string; kindOverride?: string;
}): Promise<{ existingCardId: string | null; storedSourceContext: Record<string, unknown>; kind: string; targetKey: string }> {
  const baseContext = isRecord(input.sourceContext) ? input.sourceContext : {};
  const kind = input.kindOverride ?? await missionHumanCardKind(db, input.companyId, input.missionId, input.sourceId, baseContext) ?? "legacy";
  const targetKey = missionHumanCardTargetKey(baseContext);
  const storedSourceContext = { ...baseContext, decisionKind: storageKind(kind), humanCardTargetKey: targetKey };
  const incomingOrder = await readMissionHumanRequestOrder(db, {
    companyId: input.companyId, missionId: input.missionId,
    runId: missionHumanCardWorkflowRunId(baseContext), requestEventId: input.sourceId,
  });
  const rows = await db.select({
    id: operatorDecisions.id, companyId: operatorDecisions.companyId, requestKey: operatorDecisions.requestKey,
    sourceId: operatorDecisions.sourceId, sourceContext: operatorDecisions.sourceContext,
    status: operatorDecisions.status, createdAt: operatorDecisions.createdAt,
  }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, input.companyId),
    eq(operatorDecisions.sourceType, "mission_owner_human_input"),
    sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`,
  )).orderBy(desc(operatorDecisions.createdAt));

  const cancellable: Array<{ id: string; companyId: string; requestKey: string }> = [];
  for (const row of rows) {
    const rowKind = await missionHumanCardKind(db, row.companyId, input.missionId, row.sourceId, row.sourceContext) ?? "legacy";
    const rowTarget = text(isRecord(row.sourceContext) ? row.sourceContext.humanCardTargetKey : null)
      ?? missionHumanCardTargetKey(row.sourceContext);
    if (rowKind !== kind || rowTarget !== targetKey) continue;
    const rowOrder = await readMissionHumanRequestOrder(db, {
      companyId: row.companyId, missionId: input.missionId,
      runId: missionHumanCardWorkflowRunId(row.sourceContext), requestEventId: row.sourceId,
    });
    const comparison = rowOrder && incomingOrder ? compareMissionHumanRequestOrder(rowOrder, incomingOrder) : null;
    if (comparison === -1) {
      if (row.status === "pending") cancellable.push(row);
      continue;
    }
    // Terminal cards have ended their lifetime. A resolved row only folds a provably equal/newer
    // request; without that proof a fresh post-answer request must be allowed.
    if (row.status === "cancelled" || (row.status === "resolved" && comparison === null)) continue;
    // Equal, newer, or unprovable pending order is an admitted repeat/current surface. Returning it
    // is fail-closed for concurrent retries and prevents a late duplicate from replacing it.
    return { existingCardId: row.id, storedSourceContext, kind, targetKey };
  }
  const now = new Date();
  for (const row of cancellable) {
    await cancelMissionHumanCard(db as unknown as Parameters<typeof cancelMissionHumanCard>[0], row, now, "superseded_by_newer_same_kind_request", {
      missionId: input.missionId, kind, targetKey,
    }, input.actorId);
  }
  return { existingCardId: null, storedSourceContext, kind, targetKey };
}
