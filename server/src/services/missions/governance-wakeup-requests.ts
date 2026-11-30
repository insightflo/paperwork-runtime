import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, heartbeatRuns } from "@paperclipai/db";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

export type MissionWakeupScopeInput = {
  companyId: string;
  missionId: string;
  issueIds: string[];
  wakeupIds: string[];
  runIds: string[];
  workflowRunIds?: string[];
  stepRunIds?: string[];
};

const missionWakeupRequestProjection = {
  id: agentWakeupRequests.id,
  runId: agentWakeupRequests.runId,
  agentId: agentWakeupRequests.agentId,
  source: agentWakeupRequests.source,
  triggerDetail: agentWakeupRequests.triggerDetail,
  reason: agentWakeupRequests.reason,
  payload: agentWakeupRequests.payload,
  status: agentWakeupRequests.status,
  issueId: agentWakeupRequests.issueId,
  missionId: agentWakeupRequests.missionId,
  workflowRunId: agentWakeupRequests.workflowRunId,
  workflowStepRunId: agentWakeupRequests.workflowStepRunId,
  requestedByActorType: agentWakeupRequests.requestedByActorType,
  requestedByActorId: agentWakeupRequests.requestedByActorId,
  requestedAt: agentWakeupRequests.requestedAt,
  claimedAt: agentWakeupRequests.claimedAt,
  finishedAt: agentWakeupRequests.finishedAt,
  createdAt: agentWakeupRequests.createdAt,
  updatedAt: agentWakeupRequests.updatedAt,
} as const;

function missionWakeupScopePredicates(input: MissionWakeupScopeInput): SQL[] {
  const predicates: SQL[] = [];
  if (input.wakeupIds.length > 0) predicates.push(inArray(agentWakeupRequests.id, input.wakeupIds));
  if (input.runIds.length > 0) predicates.push(inArray(agentWakeupRequests.runId, input.runIds));
  if (input.missionId.trim().length > 0) {
    predicates.push(eq(agentWakeupRequests.missionId, input.missionId));
    predicates.push(sql`${agentWakeupRequests.payload}->>'missionId' = ${input.missionId}`);
  }
  if (input.issueIds.length > 0) {
    predicates.push(inArray(agentWakeupRequests.issueId, input.issueIds));
    predicates.push(inArray(sql`${agentWakeupRequests.payload}->>'issueId'`, input.issueIds));
  }
  if ((input.workflowRunIds?.length ?? 0) > 0) {
    predicates.push(inArray(agentWakeupRequests.workflowRunId, input.workflowRunIds!));
    predicates.push(inArray(sql`${agentWakeupRequests.payload}->>'workflowRunId'`, input.workflowRunIds!));
  }
  if ((input.stepRunIds?.length ?? 0) > 0) {
    predicates.push(inArray(agentWakeupRequests.workflowStepRunId, input.stepRunIds!));
    predicates.push(inArray(sql`${agentWakeupRequests.payload}->>'workflowStepRunId'`, input.stepRunIds!));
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

type ScopedWake = Awaited<ReturnType<typeof listMissionScopedWakeupRequests>>[number];
type ScopedHeartbeat = {
  id: string; status: string; wakeupRequestId: string | null; finalizationVersion: number; settledAt: Date | null;
  createdAt: Date; updatedAt: Date; startedAt: Date | null; finishedAt: Date | null; terminalDecidedAt: Date | null;
};

/** Resolve mission-scoped wake/heartbeat linkage to a fixed point in both directions. */
export async function listMissionScopedWakesAndHeartbeats(db: Db, input: {
  companyId: string; missionId: string; issueIds: string[]; stepIds: string[]; workflowRunIds?: string[];
}) {
  const wakes = new Map<string, ScopedWake>();
  const hearts = new Map<string, ScopedHeartbeat>();
  for (;;) {
    let changed = false;
    const wakeRows = await listMissionScopedWakeupRequests(db, {
      companyId: input.companyId,
      missionId: input.missionId,
      issueIds: input.issueIds,
      stepRunIds: input.stepIds,
      workflowRunIds: input.workflowRunIds ?? [],
      wakeupIds: [...hearts.values()].map((heart) => heart.wakeupRequestId).filter((id): id is string => Boolean(id)),
      runIds: [...hearts.keys()],
    });
    for (const wake of wakeRows) if (!wakes.has(wake.id)) { wakes.set(wake.id, wake); changed = true; }
    const wakeIds = [...wakes.keys()];
    const wakeRunIds = [...new Set([...wakes.values()].map((wake) => wake.runId).filter((id): id is string => Boolean(id)))];
    const heartConditions = [sql`${heartbeatRuns.contextSnapshot}->>'missionId' = ${input.missionId}`];
    if (input.issueIds.length > 0) {
      heartConditions.push(inArray(heartbeatRuns.issueId, input.issueIds));
      heartConditions.push(inArray(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`, input.issueIds));
    }
    if (input.stepIds.length > 0) heartConditions.push(inArray(heartbeatRuns.workflowStepRunId, input.stepIds));
    if ((input.workflowRunIds?.length ?? 0) > 0) {
      heartConditions.push(inArray(sql`${heartbeatRuns.contextSnapshot}->>'workflowRunId'`, input.workflowRunIds!));
    }
    if (wakeIds.length > 0) heartConditions.push(inArray(heartbeatRuns.wakeupRequestId, wakeIds));
    if (wakeRunIds.length > 0) heartConditions.push(inArray(heartbeatRuns.id, wakeRunIds));
    const heartRows = await db.select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      wakeupRequestId: heartbeatRuns.wakeupRequestId,
      finalizationVersion: heartbeatRuns.finalizationVersion,
      settledAt: heartbeatRuns.settledAt,
      createdAt: heartbeatRuns.createdAt,
      updatedAt: heartbeatRuns.updatedAt,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
      terminalDecidedAt: heartbeatRuns.terminalDecidedAt,
    }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      sql`(${sql.join(heartConditions, sql` OR `)})`,
    ));
    for (const heart of heartRows) if (!hearts.has(heart.id)) { hearts.set(heart.id, heart); changed = true; }
    if (!changed) return { wakes: [...wakes.values()], hearts: [...hearts.values()] };
  }
}
