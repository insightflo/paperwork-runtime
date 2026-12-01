import type { Db } from "@paperclipai/db";
import { agentWakeupRequests } from "@paperclipai/db";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

export type MissionWakeupScopeInput = {
  companyId: string;
  missionId: string;
  issueIds: string[];
  wakeupIds: string[];
  runIds: string[];
};

const missionWakeupRequestProjection = {
  id: agentWakeupRequests.id,
  runId: agentWakeupRequests.runId,
  agentId: agentWakeupRequests.agentId,
  source: agentWakeupRequests.source,
  triggerDetail: agentWakeupRequests.triggerDetail,
  reason: agentWakeupRequests.reason,
  payload: agentWakeupRequests.payload,
  requestedByActorType: agentWakeupRequests.requestedByActorType,
  requestedByActorId: agentWakeupRequests.requestedByActorId,
  requestedAt: agentWakeupRequests.requestedAt,
  createdAt: agentWakeupRequests.createdAt,
} as const;

function missionWakeupScopePredicates(input: MissionWakeupScopeInput): SQL[] {
  const predicates: SQL[] = [];
  if (input.wakeupIds.length > 0) predicates.push(inArray(agentWakeupRequests.id, input.wakeupIds));
  if (input.runIds.length > 0) predicates.push(inArray(agentWakeupRequests.runId, input.runIds));
  if (input.missionId.trim().length > 0) {
    predicates.push(eq(agentWakeupRequests.missionId, input.missionId));
    predicates.push(sql`(${agentWakeupRequests.payload} ? 'missionId') and (${agentWakeupRequests.payload}->>'missionId' = ${input.missionId})`);
  }
  if (input.issueIds.length > 0) {
    predicates.push(inArray(agentWakeupRequests.issueId, input.issueIds));
    predicates.push(sql`(${agentWakeupRequests.payload} ? 'issueId') and (${inArray(sql`${agentWakeupRequests.payload}->>'issueId'`, input.issueIds)})`);
  }
  return predicates;
}

function missionWakeupRequestBranch(db: Db, input: MissionWakeupScopeInput, scopePredicate: SQL) {
  return db
    .select(missionWakeupRequestProjection)
    .from(agentWakeupRequests)
    .where(and(eq(agentWakeupRequests.companyId, input.companyId), scopePredicate));
}

export function buildMissionScopedWakeupRequestQuery(db: Db, input: MissionWakeupScopeInput) {
  const branches = missionWakeupScopePredicates(input).map((predicate) => missionWakeupRequestBranch(db, input, predicate));
  if (branches.length === 0) return null;
  if (branches.length === 1) return branches[0];
  return unionAll(branches[0], branches[1], ...branches.slice(2));
}

export async function listMissionScopedWakeupRequests(db: Db, input: MissionWakeupScopeInput) {
  const query = buildMissionScopedWakeupRequestQuery(db, input);
  if (!query) return [];
  const rows = await query;
  return Array.from(new Map(rows.map((row) => [row.id, row])).values());
}
