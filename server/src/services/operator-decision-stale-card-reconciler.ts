import { and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues, missions, operatorDecisions, workflowRuns, workflowTransitionEvents } from "@paperclipai/db";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "./operator-decision-currentness.js";
import { compareDurableOrderTuple, durableTimestampUsSql } from "./workflow/workflow-run-order.js";
import { cancelMissionHumanCard } from "./operator-decision-cancel-human-card.js";
export const STALE_HUMAN_CARD_RECONCILER_ACTOR_ID = "system:operator-decision-stale-card-reconciler";
export const DEFAULT_HUMAN_CARD_TTL_MS = 24 * 60 * 60 * 1000;
export const CHOICE_CARD_TTL_MS = 2 * 60 * 60 * 1000;
const TERMINAL_MISSION_STATUSES = new Set(["completed", "cancelled"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MISSION_OWNER_DECISION_EVENT_TYPE = "mission_owner_decision";
const SWEEP_PAGE_SIZE = 50;
type PendingMissionHumanCard = Pick<typeof operatorDecisions.$inferSelect, "id" | "companyId" | "requestKey" | "issueId" | "sourceId" | "sourceContext" | "createdAt">;
type Replacement = { id: string; runId: string | null; runReplaced: boolean };
function readString(value: unknown): string | null { return typeof value === "string" && value.trim().length > 0 ? value.trim() : null; }
/** expiresAt 명시가 최우선 — 없거나 파싱 불가면 ttlMs → choice(2h) → 기본(24h) 순으로 계산한다. */
export function humanCardExpiryAtMs(input: { createdAt: Date; sourceContext?: unknown; decisionKind?: string | null }): number {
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
export type MissionHumanCardLifetimeFacts = { missionStatus: string; replacement: Replacement | null; ttlExpired: boolean;
  anchorDoneOrMissing: boolean; missionId: string; workflowRunId: string | null };
/** 사람 카드 수명의 단일 분류점: 미션 종결 → 진짜 접수된 대체 → TTL+앵커 완료. 실패 런은 종결이 아니다. */
export function decideMissionHumanCardLifetime(facts: MissionHumanCardLifetimeFacts): { reason: string; details: Record<string, unknown> } | null {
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
export function missionHumanCardWorkflowRunId(sourceContext: unknown): string | null {
  const ctx = sourceContext && typeof sourceContext === "object" ? sourceContext as Record<string, unknown> : {};
  const direct = typeof ctx.workflowRunId === "string" ? ctx.workflowRunId : null;
  if (direct && UUID_RE.test(direct)) return direct;
  const snapshot = ctx.targetSnapshot && typeof ctx.targetSnapshot === "object" ? ctx.targetSnapshot as Record<string, unknown> : {};
  const runId = typeof snapshot.workflowRunId === "string" ? snapshot.workflowRunId : null;
  return runId && UUID_RE.test(runId) ? runId : null;
}
function normalizedKindToken(value: unknown): string | null {
  const text = readString(value)?.toLowerCase().replace(/\s+/g, "-");
  return text || null;
}
/** 명시 decisionKind 와 원장 decision 을 하나의 의미 kind 인코딩으로 정규화한다. */
export function missionHumanDecisionKind(decision: unknown): string | null {
  const token = normalizedKindToken(decision);
  return token ? `decision:${token}` : null;
}
export async function missionHumanCardKind(db: Db, companyId: string, missionId: string,
  sourceId: string, sourceContext: unknown): Promise<string | null> {
  const ctx = sourceContext && typeof sourceContext === "object" ? sourceContext as Record<string, unknown> : {};
  const explicit = missionHumanDecisionKind(ctx.decisionKind);
  if (explicit) return explicit;
  if (!UUID_RE.test(sourceId)) return null;
  const event = await db.select({
    eventType: workflowTransitionEvents.eventType,
    missionId: workflowTransitionEvents.missionId,
    payload: workflowTransitionEvents.payload,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.id, sourceId)))
    .then((rows) => rows[0] ?? null);
  if (!event || event.missionId !== missionId) return null;
  if (event.eventType !== MISSION_OWNER_DECISION_EVENT_TYPE) {
    const token = normalizedKindToken(event.eventType);
    return token ? `event:${token}` : null;
  }
  const decision = event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>).decision : null;
  return missionHumanDecisionKind(decision);
}
/** 카드의 내구 요청 순서 — 런 생성 순서를 먼저 보고, 같은 런이면 lifetime/decision 이벤트 순서를 본다. */
export type MissionHumanRequestOrder = {
  runId: string | null;
  runCreatedAtUs: string | null;
  requestEventId: string | null;
  requestEventCreatedAtUs: string | null;
};
function cardRequestEventId(_requestKey: string, sourceId: string): string | null {
  return UUID_RE.test(sourceId) ? sourceId : null;
}

export async function readMissionHumanRequestOrder(db: Db, input: {
  companyId: string; missionId: string; runId: string | null; requestEventId: string | null;
}): Promise<MissionHumanRequestOrder | null> {
  let runCreatedAtUs: string | null = null;
  if (input.runId) {
    const run = await db.select({ missionId: workflowRuns.missionId,
      createdAtUs: durableTimestampUsSql(workflowRuns.createdAt) })
      .from(workflowRuns).where(and(eq(workflowRuns.companyId, input.companyId), eq(workflowRuns.id, input.runId)))
      .then((rows) => rows[0] ?? null);
    if (!run || run.missionId !== input.missionId) return null;
    runCreatedAtUs = run.createdAtUs;
  }
  let requestEventCreatedAtUs: string | null = null;
  if (input.requestEventId) {
    if (!UUID_RE.test(input.requestEventId)) return null;
    const event = await db.select({
      missionId: workflowTransitionEvents.missionId,
      eventType: workflowTransitionEvents.eventType,
      createdAtUs: durableTimestampUsSql(workflowTransitionEvents.createdAt),
    }).from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.id, input.requestEventId)))
      .then((rows) => rows[0] ?? null);
    if (!event || event.missionId !== input.missionId) return null;
    requestEventCreatedAtUs = event.createdAtUs;
  }
  if (!runCreatedAtUs && !requestEventCreatedAtUs) return null;
  return { runId: input.runId, runCreatedAtUs, requestEventId: input.requestEventId, requestEventCreatedAtUs };
}

/** 공유 순서 규칙: 1이면 left 가 더 새 요청, -1이면 더 오래된 요청, null 이면 내구 순서를 증명할 수 없다. */
export function compareMissionHumanRequestOrder(
  left: MissionHumanRequestOrder, right: MissionHumanRequestOrder,
): -1 | 0 | 1 | null {
  const run = compareDurableOrderTuple(
    { createdAtUs: left.runCreatedAtUs, id: left.runId },
    { createdAtUs: right.runCreatedAtUs, id: right.runId },
  );
  if (run === 1 || run === -1) return run;
  const event = compareDurableOrderTuple(
    { createdAtUs: left.requestEventCreatedAtUs, id: left.requestEventId },
    { createdAtUs: right.requestEventCreatedAtUs, id: right.requestEventId },
  );
  if (event !== null) return event;
  return run;
}

function cardKeysetAfter(cursor: { createdAtKey: string; id: string } | null) {
  return cursor
    ? sql`(${operatorDecisions.createdAt}, ${operatorDecisions.id}) > (${cursor.createdAtKey}, ${cursor.id})`
    : null;
}

async function readCardOrder(db: Db, card: PendingMissionHumanCard, missionId: string) {
  return readMissionHumanRequestOrder(db, {
    companyId: card.companyId, missionId,
    runId: missionHumanCardWorkflowRunId(card.sourceContext),
    requestEventId: cardRequestEventId(card.requestKey, card.sourceId),
  });
}

async function findNewerAdmittedSameKindCardByOrder(db: Db, input: {
  companyId: string; missionId: string; kind: string; order: MissionHumanRequestOrder; excludeCardId?: string;
}): Promise<Replacement | null> {
  const base = [
    eq(operatorDecisions.companyId, input.companyId),
    inArray(operatorDecisions.status, ["pending", "resolved"]),
    eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
    sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`,
    ...(input.excludeCardId ? [ne(operatorDecisions.id, input.excludeCardId)] : []),
  ];
  const countRow = await db.select({ count: sql<number>`count(*)::int` }).from(operatorDecisions)
    .where(and(...base)).then((rows) => rows[0] ?? null);
  let remaining = Number(countRow?.count ?? 0);
  let cursor: { createdAtKey: string; id: string } | null = null;
  while (remaining > 0) {
    const keyset = cardKeysetAfter(cursor);
    const rows = await db.select({
      id: operatorDecisions.id, companyId: operatorDecisions.companyId, requestKey: operatorDecisions.requestKey,
      issueId: operatorDecisions.issueId, sourceId: operatorDecisions.sourceId,
      sourceContext: operatorDecisions.sourceContext, createdAt: operatorDecisions.createdAt,
      createdAtKey: sql<string>`${operatorDecisions.createdAt}::text`,
    }).from(operatorDecisions).where(and(...base, ...(keyset ? [keyset] : [])))
      .orderBy(asc(operatorDecisions.createdAt), asc(operatorDecisions.id)).limit(SWEEP_PAGE_SIZE);
    if (rows.length === 0) break;
    remaining -= rows.length;
    cursor = rows[rows.length - 1]!;
    for (const row of rows) {
      if (await missionHumanCardKind(db, row.companyId, input.missionId, row.sourceId, row.sourceContext) !== input.kind) continue;
      const order = await readCardOrder(db, row, input.missionId);
      if (!order || compareMissionHumanRequestOrder(order, input.order) !== 1) continue;
      const runReplaced = Boolean(order.runId && input.order.runId && order.runId !== input.order.runId
        && compareDurableOrderTuple(
          { createdAtUs: order.runCreatedAtUs, id: order.runId },
          { createdAtUs: input.order.runCreatedAtUs, id: input.order.runId },
        ) === 1);
      return { id: row.id, runId: order.runId, runReplaced };
    }
  }
  return null;
}

/** 접수된 pending/resolved 같은-kind 카드가 현재 요청보다 내구 순서상 새 것인지 조회한다. */
export async function findNewerAdmittedSameKindMissionHumanCard(db: Db, input: {
  companyId: string; missionId: string; kind: string; runId: string | null; requestEventId: string | null;
  excludeCardId?: string;
}): Promise<Replacement | null> {
  const order = await readMissionHumanRequestOrder(db, input);
  if (!order) return null;
  return findNewerAdmittedSameKindCardByOrder(db, { ...input, order });
}

async function evaluateMissionHumanCardLifetime(db: Db, card: PendingMissionHumanCard, now: Date) {
  const missionId = typeof card.sourceContext?.missionId === "string" ? card.sourceContext.missionId : null;
  if (!missionId || !UUID_RE.test(missionId)) return null;
  const mission = await db.select({ status: missions.status }).from(missions)
    .where(and(eq(missions.id, missionId), eq(missions.companyId, card.companyId))).then((rows) => rows[0] ?? null);
  if (!mission) return null;
  const runId = missionHumanCardWorkflowRunId(card.sourceContext);
  const kind = await missionHumanCardKind(db, card.companyId, missionId, card.sourceId, card.sourceContext);
  const order = kind ? await readCardOrder(db, card, missionId) : null;
  const replacement = kind && order
    ? await findNewerAdmittedSameKindCardByOrder(db, {
      companyId: card.companyId, missionId, kind, order, excludeCardId: card.id })
    : null;
  const anchor = card.issueId ? await db.select({ status: issues.status }).from(issues)
    .where(and(eq(issues.id, card.issueId), eq(issues.companyId, card.companyId))).then((rows) => rows[0] ?? null) : null;
  return decideMissionHumanCardLifetime({
    missionStatus: mission.status,
    replacement,
    ttlExpired: now.getTime() >= humanCardExpiryAtMs({ createdAt: card.createdAt, sourceContext: card.sourceContext }),
    anchorDoneOrMissing: !card.issueId || !anchor || anchor.status === "done",
    missionId,
    workflowRunId: runId,
  });
}

function retireEligibilitySql(now: Date) {
  // drizzle 는 postgres.js 의 timestamptz serializer 를 identity 로 바꾸므로 raw sql 에
  // Date 를 직접 바인드하면 bind 직렬화가 깨진다 — ISO 문자열로 넘겨 비교 문맥이 타입을 추론하게 한다.
  const nowIso = now.toISOString();
  const missionId = sql`${operatorDecisions.sourceContext}->>'missionId'`;
  const terminalMission = sql`exists (select 1 from missions terminal_mission where terminal_mission.company_id = ${operatorDecisions.companyId} and (terminal_mission.id)::text = ${missionId} and terminal_mission.status in ('completed', 'cancelled'))`;
  const explicitExpiry = sql`(${operatorDecisions.sourceContext}->>'expiresAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' and (${operatorDecisions.sourceContext}->>'expiresAt')::timestamptz <= ${nowIso}`;
  const ttlSeconds = sql`case when (${operatorDecisions.sourceContext}->>'ttlMs') ~ '^[0-9]+(\.[0-9]+)?$' then (${operatorDecisions.sourceContext}->>'ttlMs')::numeric / 1000.0 when ${operatorDecisions.sourceContext}->>'decisionKind' = 'choice' then 7200 else 86400 end`;
  const ttlExpired = sql`((${explicitExpiry}) or (${operatorDecisions.createdAt} + make_interval(secs => (${ttlSeconds})::float8)) <= ${nowIso})`;
  const anchorDoneOrMissing = sql`${operatorDecisions.issueId} is null or not exists (select 1 from issues anchor where anchor.company_id = ${operatorDecisions.companyId} and anchor.id = ${operatorDecisions.issueId}) or exists (select 1 from issues anchor where anchor.company_id = ${operatorDecisions.companyId} and anchor.id = ${operatorDecisions.issueId} and anchor.status = 'done')`;
  const sameKind = sql`nullif(${operatorDecisions.sourceContext}->>'decisionKind', '') is not null and exists (select 1 from operator_decisions newer where newer.company_id = ${operatorDecisions.companyId} and newer.id <> ${operatorDecisions.id} and newer.status in ('pending', 'resolved') and newer.source_type = ${MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE} and newer.source_context->>'missionId' = ${missionId} and newer.source_context->>'decisionKind' = ${operatorDecisions.sourceContext}->>'decisionKind')`;
  return sql`(${terminalMission} or ((${ttlExpired}) and (${anchorDoneOrMissing})) or (${sameKind}))`;
}

export async function reconcileStaleMissionHumanCards(db: Db, input: {
  companyId?: string; missionId?: string; now?: Date; batchLimit?: number; actorId?: string;
} = {}): Promise<{ checked: number; cancelled: number; cancelledIds: string[]; cancellations: { id: string; reason: string }[] }> {
  const now = input.now ?? new Date();
  const actorId = input.actorId ?? STALE_HUMAN_CARD_RECONCILER_ACTOR_ID;
  const pageSize = Math.max(1, input.batchLimit ?? SWEEP_PAGE_SIZE);
  const base = [
    eq(operatorDecisions.status, "pending"),
    eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
    ...(input.companyId ? [eq(operatorDecisions.companyId, input.companyId)] : []),
    ...(input.missionId ? [sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`] : []),
    retireEligibilitySql(now),
  ];
  const countRow = await db.select({ count: sql<number>`count(*)::int` }).from(operatorDecisions)
    .where(and(...base)).then((rows) => rows[0] ?? null);
  let remaining = Number(countRow?.count ?? 0);
  let cursor: { createdAtKey: string; id: string } | null = null;
  let checked = 0;
  const cancellations: { id: string; reason: string }[] = [];
  while (remaining > 0) {
    const keyset = cardKeysetAfter(cursor);
    const cards = await db.select({ id: operatorDecisions.id, companyId: operatorDecisions.companyId,
      requestKey: operatorDecisions.requestKey, issueId: operatorDecisions.issueId, sourceId: operatorDecisions.sourceId,
      sourceContext: operatorDecisions.sourceContext, createdAt: operatorDecisions.createdAt,
      createdAtKey: sql<string>`${operatorDecisions.createdAt}::text` }).from(operatorDecisions)
      .where(and(...base, ...(keyset ? [keyset] : [])))
      .orderBy(asc(operatorDecisions.createdAt), asc(operatorDecisions.id)).limit(pageSize);
    if (cards.length === 0) break;
    remaining -= cards.length;
    cursor = cards[cards.length - 1]!;
    for (const card of cards) {
      checked += 1;
      const decision = await evaluateMissionHumanCardLifetime(db, card, now);
      if (!decision) continue;
      const applied = await db.transaction(async (tx) => cancelMissionHumanCard(tx, card, now, decision.reason, decision.details, actorId,
        async (lockedTx) => {
          if (decision.reason !== "ttl_expired") return true;
          const anchor = card.issueId ? await lockedTx.select({ status: issues.status }).from(issues)
            .where(and(eq(issues.id, card.issueId), eq(issues.companyId, card.companyId))).for("update").then((rows) => rows[0] ?? null) : null;
          return now.getTime() >= humanCardExpiryAtMs({ createdAt: card.createdAt, sourceContext: card.sourceContext })
            && (!card.issueId || !anchor || anchor.status === "done");
        }));
      if (applied) cancellations.push({ id: card.id, reason: decision.reason });
    }
  }
  return { checked, cancelled: cancellations.length,
    cancelledIds: cancellations.map((row) => row.id), cancellations };
}
