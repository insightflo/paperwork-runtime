import { and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, issues, missions, operatorDecisions, workflowRuns, workflowTransitionEvents } from "@paperclipai/db";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "./operator-decision-currentness.js";

export const STALE_HUMAN_CARD_RECONCILER_ACTOR_ID = "system:operator-decision-stale-card-reconciler";
export const DEFAULT_HUMAN_CARD_TTL_MS = 24 * 60 * 60 * 1000;
export const CHOICE_CARD_TTL_MS = 2 * 60 * 60 * 1000;
const TERMINAL_MISSION_STATUSES = new Set(["completed", "cancelled"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PendingMissionHumanCard = Pick<typeof operatorDecisions.$inferSelect,
  "id" | "companyId" | "requestKey" | "issueId" | "sourceId" | "sourceContext" | "createdAt">;
type CardIdentity = { missionId: string; kind: string; runId: string | null; anchorIssueId: string | null };
type Replacement = { id: string; runId: string | null; runReplaced: boolean };

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** expiresAt 명시가 최우선 — 없거나 파싱 불가면 ttlMs → choice(2h) → 기본(24h) 순으로 계산한다. */
export function humanCardExpiryAtMs(input: {
  createdAt: Date;
  sourceContext?: unknown;
  decisionKind?: string | null;
}): number {
  const ctx = input.sourceContext && typeof input.sourceContext === "object"
    ? input.sourceContext as Record<string, unknown>
    : {};
  const explicit = readString(ctx.expiresAt);
  if (explicit) {
    const parsed = Date.parse(explicit);
    if (Number.isFinite(parsed)) return parsed;
  }
  const ttlOverride = typeof ctx.ttlMs === "number" && Number.isFinite(ctx.ttlMs) && ctx.ttlMs > 0 ? ctx.ttlMs : null;
  const kind = (readString(input.decisionKind) ?? readString(ctx.decisionKind))?.toLowerCase();
  return input.createdAt.getTime() + (ttlOverride ?? (kind === "choice" ? CHOICE_CARD_TTL_MS : DEFAULT_HUMAN_CARD_TTL_MS));
}

export type MissionHumanCardLifetimeFacts = {
  missionStatus: string;
  replacement: Replacement | null;
  ttlExpired: boolean;
  anchorDoneOrMissing: boolean;
  missionId: string;
  workflowRunId: string | null;
};

/** 사람 카드 수명의 단일 분류점: 미션 종결 → 진짜 접수된 대체 → TTL+앵커 완료. 실패 런은 종결이 아니다. */
export function decideMissionHumanCardLifetime(facts: MissionHumanCardLifetimeFacts):
  { reason: string; details: Record<string, unknown> } | null {
  if (TERMINAL_MISSION_STATUSES.has(facts.missionStatus)) {
    return { reason: "mission_terminal", details: { missionId: facts.missionId, missionStatus: facts.missionStatus } };
  }
  if (facts.replacement) {
    const details: Record<string, unknown> = { missionId: facts.missionId, replacementCardId: facts.replacement.id };
    if (facts.workflowRunId) details.workflowRunId = facts.workflowRunId;
    if (facts.replacement.runId) details.replacementRunId = facts.replacement.runId;
    return facts.replacement.runReplaced
      ? { reason: "run_replaced", details }
      : { reason: `superseded_by:${facts.replacement.id}`, details };
  }
  if (facts.ttlExpired && facts.anchorDoneOrMissing) {
    return { reason: "ttl_expired", details: { missionId: facts.missionId } };
  }
  return null;
}

function cardWorkflowRunId(sourceContext: unknown): string | null {
  const ctx = sourceContext && typeof sourceContext === "object" ? sourceContext as Record<string, unknown> : {};
  const direct = typeof ctx.workflowRunId === "string" ? ctx.workflowRunId : null;
  if (direct && UUID_RE.test(direct)) return direct;
  const snapshot = ctx.targetSnapshot && typeof ctx.targetSnapshot === "object" ? ctx.targetSnapshot as Record<string, unknown> : {};
  const runId = typeof snapshot.workflowRunId === "string" ? snapshot.workflowRunId : null;
  return runId && UUID_RE.test(runId) ? runId : null;
}

async function missionHumanCardKind(db: Db, companyId: string, sourceId: string, sourceContext: unknown): Promise<string | null> {
  const ctx = sourceContext && typeof sourceContext === "object" ? sourceContext as Record<string, unknown> : {};
  const explicit = readString(ctx.decisionKind);
  if (explicit) return `decision_kind:${explicit.toLowerCase()}`;
  if (!UUID_RE.test(sourceId)) return null;
  const event = await db.select({ eventType: workflowTransitionEvents.eventType, payload: workflowTransitionEvents.payload })
    .from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.id, sourceId)))
    .then((rows) => rows[0] ?? null);
  if (!event) return null;
  if (event.eventType !== "mission_owner_decision") return `event:${event.eventType}`;
  const decision = event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>).decision : null;
  return typeof decision === "string" && decision.trim() ? `decision:${decision.trim()}` : null;
}

async function newerRunInMission(db: Db, companyId: string, missionId: string, oldRunId: string | null, newRunId: string | null) {
  if (!oldRunId || !newRunId || oldRunId === newRunId) return false;
  const rows = await db.select({ id: workflowRuns.id, missionId: workflowRuns.missionId, createdAt: workflowRuns.createdAt })
    .from(workflowRuns).where(and(eq(workflowRuns.companyId, companyId), inArray(workflowRuns.id, [oldRunId, newRunId])));
  const oldRun = rows.find((row) => row.id === oldRunId);
  const newRun = rows.find((row) => row.id === newRunId);
  return Boolean(oldRun?.missionId === missionId && newRun?.missionId === missionId && newRun.createdAt > oldRun.createdAt);
}

async function findAdmittedReplacement(db: Db, card: PendingMissionHumanCard, identity: CardIdentity): Promise<Replacement | null> {
  const rows = await db.select({
    id: operatorDecisions.id, issueId: operatorDecisions.issueId, sourceId: operatorDecisions.sourceId,
    sourceContext: operatorDecisions.sourceContext,
  }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, card.companyId), ne(operatorDecisions.id, card.id),
    inArray(operatorDecisions.status, ["pending", "resolved"]),
    eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
    sql`${operatorDecisions.sourceContext}->>'missionId' = ${identity.missionId}`,
    gt(operatorDecisions.createdAt, card.createdAt),
  )).orderBy(asc(operatorDecisions.createdAt), asc(operatorDecisions.id)).limit(20);
  for (const row of rows) {
    if (await missionHumanCardKind(db, card.companyId, row.sourceId, row.sourceContext) !== identity.kind) continue;
    const runId = cardWorkflowRunId(row.sourceContext);
    const sameAnchor = row.issueId === identity.anchorIssueId;
    const runReplaced = await newerRunInMission(db, card.companyId, identity.missionId, identity.runId, runId);
    if (sameAnchor || runReplaced) return { id: row.id, runId, runReplaced };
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
} = {}): Promise<{ checked: number; cancelled: number; cancelledIds: string[]; cancellations: { id: string; reason: string }[] }> {
  const now = input.now ?? new Date();
  const cards = await db.select({ id: operatorDecisions.id, companyId: operatorDecisions.companyId,
    requestKey: operatorDecisions.requestKey, issueId: operatorDecisions.issueId, sourceId: operatorDecisions.sourceId,
    sourceContext: operatorDecisions.sourceContext, createdAt: operatorDecisions.createdAt }).from(operatorDecisions)
    .where(and(eq(operatorDecisions.status, "pending"), eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
      ...(input.companyId ? [eq(operatorDecisions.companyId, input.companyId)] : []),
      ...(input.missionId ? [sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`] : [])))
    .orderBy(asc(operatorDecisions.createdAt), asc(operatorDecisions.id)).limit(input.batchLimit ?? 50);
  const cancellations: { id: string; reason: string }[] = [];
  for (const card of cards) {
    const missionId = typeof card.sourceContext?.missionId === "string" ? card.sourceContext.missionId : null;
    if (!missionId || !UUID_RE.test(missionId)) continue;
    const mission = await db.select({ status: missions.status }).from(missions)
      .where(and(eq(missions.id, missionId), eq(missions.companyId, card.companyId))).then((rows) => rows[0] ?? null);
    if (!mission) continue;
    const runId = cardWorkflowRunId(card.sourceContext);
    const kind = await missionHumanCardKind(db, card.companyId, card.sourceId, card.sourceContext);
    const identity: CardIdentity = { missionId, kind: kind ?? "", runId, anchorIssueId: card.issueId ?? null };
    const replacement = kind ? await findAdmittedReplacement(db, card, identity) : null;
    const anchor = card.issueId ? await db.select({ status: issues.status }).from(issues)
      .where(and(eq(issues.id, card.issueId), eq(issues.companyId, card.companyId))).then((rows) => rows[0] ?? null) : null;
    const decision = decideMissionHumanCardLifetime({
      missionStatus: mission.status,
      replacement,
      ttlExpired: now.getTime() >= humanCardExpiryAtMs({ createdAt: card.createdAt, sourceContext: card.sourceContext }),
      anchorDoneOrMissing: !card.issueId || !anchor || anchor.status === "done",
      missionId,
      workflowRunId: runId,
    });
    if (decision && await cancelStaleMissionHumanCard(db, card, now, decision.reason, decision.details)) {
      cancellations.push({ id: card.id, reason: decision.reason });
    }
  }
  return { checked: cards.length, cancelled: cancellations.length,
    cancelledIds: cancellations.map((row) => row.id), cancellations };
}
