import { and, asc, eq, gt, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, issues, missions, operatorDecisions, workflowRuns, workflowTransitionEvents } from "@paperclipai/db";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "./operator-decision-currentness.js";

export const STALE_HUMAN_CARD_RECONCILER_ACTOR_ID = "system:operator-decision-stale-card-reconciler";
const TERMINAL_MISSION_STATUSES = new Set(["completed", "cancelled"]);
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);
const TERMINAL_ANCHOR_STATUSES = new Set(["done", "cancelled"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type PendingMissionHumanCard = Pick<typeof operatorDecisions.$inferSelect,
  "id" | "companyId" | "requestKey" | "issueId" | "sourceId" | "sourceContext" | "createdAt">;

function missionSeriesKey(title: string): string | null {
  const match = /^\d{4}-\d{2}-\d{2}\s+(.+)$/.exec(title.trim());
  const key = match?.[1]?.replace(/\s+/g, " ").trim().toLowerCase();
  return key || null;
}
function cardWorkflowRunId(sourceContext: unknown): string | null {
  const ctx = sourceContext && typeof sourceContext === "object" ? sourceContext as Record<string, unknown> : {};
  const direct = typeof ctx.workflowRunId === "string" ? ctx.workflowRunId : null;
  if (direct && UUID_RE.test(direct)) return direct;
  const snapshot = ctx.targetSnapshot && typeof ctx.targetSnapshot === "object" ? ctx.targetSnapshot as Record<string, unknown> : {};
  const runId = typeof snapshot.workflowRunId === "string" ? snapshot.workflowRunId : null;
  return runId && UUID_RE.test(runId) ? runId : null;
}
async function missionHumanCardKind(db: Db, companyId: string, sourceId: string): Promise<string | null> {
  if (!UUID_RE.test(sourceId)) return null;
  const event = await db.select({ eventType: workflowTransitionEvents.eventType, payload: workflowTransitionEvents.payload })
    .from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.id, sourceId)))
    .then((rows) => rows[0] ?? null);
  if (!event) return null;
  if (event.eventType !== "mission_owner_decision") return `event:${event.eventType}`;
  const decision = event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>).decision : null;
  return typeof decision === "string" && decision.trim() ? `decision:${decision.trim()}` : null;
}
async function findSameKindReplacementCard(db: Db, card: PendingMissionHumanCard, missionIds: string[], kind: string) {
  for (const missionId of missionIds) {
    const rows = await db.select({ id: operatorDecisions.id, sourceId: operatorDecisions.sourceId }).from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, card.companyId), eq(operatorDecisions.status, "pending"),
        eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE), ne(operatorDecisions.id, card.id),
        sql`${operatorDecisions.sourceContext}->>'missionId' = ${missionId}`, gt(operatorDecisions.createdAt, card.createdAt)))
      .orderBy(asc(operatorDecisions.createdAt), asc(operatorDecisions.id)).limit(5);
    for (const row of rows) {
      if (await missionHumanCardKind(db, card.companyId, row.sourceId) === kind) return { id: row.id, missionId };
    }
  }
  return null;
}
async function cancelStaleMissionHumanCard(db: Db, card: PendingMissionHumanCard, now: Date, reason: string, details: Record<string, unknown>) {
  return db.transaction(async (tx) => {
    const updated = await tx.update(operatorDecisions).set({ status: "cancelled", cancelledAt: now, updatedAt: now })
      .where(and(eq(operatorDecisions.id, card.id), eq(operatorDecisions.status, "pending"))).returning({ id: operatorDecisions.id });
    if (updated.length !== 1) return false;
    await tx.insert(activityLog).values({ companyId: card.companyId, actorType: "user", actorId: STALE_HUMAN_CARD_RECONCILER_ACTOR_ID,
      action: "operator_decision.cancelled", entityType: "operator_decision", entityId: card.id,
      details: { schemaVersion: 1, operatorDecisionId: card.id, requestKey: card.requestKey,
        cancelledByActorType: "user", cancelledByActorId: STALE_HUMAN_CARD_RECONCILER_ACTOR_ID,
        cancelledAt: now.toISOString(), reason, ...details } });
    return true;
  });
}

export async function reconcileStaleMissionHumanCards(db: Db, input: {
  companyId?: string; missionId?: string; now?: Date; batchLimit?: number;
} = {}): Promise<{ checked: number; cancelled: number; cancelledIds: string[] }> {
  const now = input.now ?? new Date();
  const cards = await db.select({ id: operatorDecisions.id, companyId: operatorDecisions.companyId,
    requestKey: operatorDecisions.requestKey, issueId: operatorDecisions.issueId, sourceId: operatorDecisions.sourceId,
    sourceContext: operatorDecisions.sourceContext, createdAt: operatorDecisions.createdAt }).from(operatorDecisions)
    .where(and(eq(operatorDecisions.status, "pending"), eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
      ...(input.companyId ? [eq(operatorDecisions.companyId, input.companyId)] : []),
      ...(input.missionId ? [sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`] : [])))
    .orderBy(asc(operatorDecisions.createdAt), asc(operatorDecisions.id)).limit(input.batchLimit ?? 50);
  let checked = 0, cancelled = 0;
  const cancelledIds: string[] = [];
  for (const card of cards) {
    const missionId = typeof card.sourceContext?.missionId === "string" ? card.sourceContext.missionId : null;
    if (!missionId || !UUID_RE.test(missionId)) continue;
    checked += 1;
    const mission = await db.select({ id: missions.id, ownerAgentId: missions.ownerAgentId, projectId: missions.projectId,
      title: missions.title, status: missions.status, createdAt: missions.createdAt }).from(missions)
      .where(and(eq(missions.id, missionId), eq(missions.companyId, card.companyId))).then((rows) => rows[0] ?? null);
    if (!mission) continue;
    let decision: { reason: string; details: Record<string, unknown> } | null = null;
    if (TERMINAL_MISSION_STATUSES.has(mission.status)) {
      decision = { reason: "mission_terminal", details: { missionId, missionStatus: mission.status } };
    } else {
      const kind = await missionHumanCardKind(db, card.companyId, card.sourceId);
      const sameMissionReplacement = kind ? await findSameKindReplacementCard(db, card, [missionId], kind) : null;
      if (sameMissionReplacement) {
        decision = { reason: `superseded_by:${sameMissionReplacement.id}`, details: { missionId, replacementCardId: sameMissionReplacement.id } };
      } else {
        const runId = cardWorkflowRunId(card.sourceContext);
        const run = runId ? await db.select({ id: workflowRuns.id, missionId: workflowRuns.missionId,
          status: workflowRuns.status, createdAt: workflowRuns.createdAt }).from(workflowRuns)
          .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.companyId, card.companyId))).then((rows) => rows[0] ?? null) : null;
        if (run?.missionId === missionId && TERMINAL_RUN_STATUSES.has(run.status)) {
          const replacementRun = await db.select({ id: workflowRuns.id }).from(workflowRuns)
            .where(and(eq(workflowRuns.companyId, card.companyId), eq(workflowRuns.missionId, missionId),
              ne(workflowRuns.id, run.id), ne(workflowRuns.status, "cancelled"), gt(workflowRuns.createdAt, run.createdAt)))
            .orderBy(asc(workflowRuns.createdAt), asc(workflowRuns.id)).limit(1).then((rows) => rows[0] ?? null);
          if (replacementRun) decision = { reason: "run_replaced", details: { missionId, workflowRunId: run.id, replacementRunId: replacementRun.id } };
          else {
            const anchor = card.issueId ? await db.select({ status: issues.status }).from(issues)
              .where(and(eq(issues.id, card.issueId), eq(issues.companyId, card.companyId))).then((rows) => rows[0] ?? null) : null;
            const liveOpenAnchor = Boolean(anchor && !TERMINAL_ANCHOR_STATUSES.has(anchor.status));
            const anchorMissing = Boolean(card.issueId && !anchor);
            if (!anchorMissing && !(mission.status === "active" && liveOpenAnchor)) {
              decision = { reason: "run_terminal", details: { missionId, workflowRunId: run.id, workflowRunStatus: run.status } };
            }
          }
        }
        if (!decision && kind) {
          const seriesKey = missionSeriesKey(mission.title);
          if (seriesKey) {
            const newerMissions = await db.select({ id: missions.id, ownerAgentId: missions.ownerAgentId,
              projectId: missions.projectId, title: missions.title }).from(missions)
              .where(and(eq(missions.companyId, card.companyId), gt(missions.createdAt, mission.createdAt)))
              .orderBy(asc(missions.createdAt), asc(missions.id)).limit(100);
            const seriesMissionIds = newerMissions.filter((row) => row.ownerAgentId === mission.ownerAgentId
              && row.projectId === mission.projectId && missionSeriesKey(row.title) === seriesKey).map((row) => row.id);
            const replacement = seriesMissionIds.length > 0 ? await findSameKindReplacementCard(db, card, seriesMissionIds, kind) : null;
            if (replacement) decision = { reason: `superseded_by:${replacement.id}`,
              details: { missionId, replacementMissionId: replacement.missionId, replacementCardId: replacement.id, seriesKey } };
          }
        }
      }
    }
    if (decision && await cancelStaleMissionHumanCard(db, card, now, decision.reason, decision.details)) {
      cancelled += 1;
      cancelledIds.push(card.id);
    }
  }
  return { checked, cancelled, cancelledIds };
}
