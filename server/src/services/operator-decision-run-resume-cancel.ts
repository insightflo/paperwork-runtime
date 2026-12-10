import { and, asc, eq, gt, like, or, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { heartbeatRuns, operatorDecisions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import { cancelMissionHumanCard } from "./operator-decision-cancel-human-card.js";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "./operator-decision-currentness.js";
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Card = Pick<typeof operatorDecisions.$inferSelect, "id" | "companyId" | "requestKey" | "sourceId" | "sourceContext" | "createdAt">;
type Event = Pick<typeof workflowTransitionEvents.$inferSelect, "id" | "companyId" | "missionId" | "workflowRunId" | "eventType" | "payload" | "createdAt">;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEAD_TARGET_EVENT = "mission_owner_dead_target_escalation";
const TERMINAL_REPORT_EVENT = "terminal_mission_human_operator_report";
const TERMINAL_REPORT_OPEN_STATUSES = new Set(["failed", "timed_out"]);
const ACTIVE_RUN_STATUSES = new Set(["pending", "running"]);
const DEFAULT_BATCH_LIMIT = 100;
export const RUN_RESUME_CANCEL_ACTOR_ID = "system:workflow-run-resume-cancel";
export interface ResumeCancellationInput {
  companyId: string; missionId: string; workflowRunId: string; trigger: string; now: Date; actorId?: string;
}
export interface ResumeSweepInput {
  companyId?: string; missionId?: string; now?: Date; batchLimit?: number; actorId?: string; trigger?: string;
}
export interface ResumeCancellationResult {
  checked: number; cancelled: number; cancelledIds: string[]; cancellations: { id: string; reason: string }[]; errors: number;
}
type Candidate = {
  card: Card; workflowRunId: string; loopKey: string | null;
  sourceEventType: typeof DEAD_TARGET_EVENT | typeof TERMINAL_REPORT_EVENT;
  sourceEventCreatedAt: Date | null;
};
function emptyResult(): ResumeCancellationResult {
  return { checked: 0, cancelled: 0, cancelledIds: [], cancellations: [], errors: 0 };
}
function uuid(value: unknown): string | null {
  return typeof value === "string" && UUID_RE.test(value) ? value.toLowerCase() : null;
}
function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function cardMissionId(sourceContext: unknown): string | null { return uuid(objectRecord(sourceContext).missionId); }
function cardRunId(sourceContext: unknown): string | null {
  const ctx = objectRecord(sourceContext);
  const snapshot = objectRecord(ctx.targetSnapshot);
  const values: string[] = [];
  if (ctx.workflowRunId != null) {
    const direct = uuid(ctx.workflowRunId);
    if (!direct) return null;
    values.push(direct);
  }
  if (snapshot.workflowRunId != null) {
    const nested = uuid(snapshot.workflowRunId);
    if (!nested) return null;
    values.push(nested);
  }
  return values.length > 0 && new Set(values).size === 1 ? values[0]! : null;
}
function exactMoiKey(card: Card): boolean { return uuid(card.sourceId) !== null && card.requestKey === `moi1:${card.sourceId}`; }
function terminalCorroborates(event: Event, payload: Record<string, unknown>, runId: string): boolean {
  let positive = false;
  for (const value of [event.workflowRunId, payload.workflowRunId]) {
    if (value == null) continue;
    if (uuid(value) !== runId) return false;
    positive = true;
  }
  if ("failedRuns" in payload) {
    if (!Array.isArray(payload.failedRuns)) return false;
    let found = false;
    for (const row of payload.failedRuns) {
      const id = uuid(objectRecord(row).id);
      if (!id) return false;
      if (id === runId) found = true;
    }
    if (!found) return false;
    positive = true;
  }
  return positive;
}
function validateEvent(event: Event | null, missionId: string, runId: string): Omit<Candidate, "card"> | null {
  if (!event || event.missionId !== missionId) return null;
  const payload = objectRecord(event.payload);
  if (event.eventType === DEAD_TARGET_EVENT) {
    const loopKey = typeof payload.loopKey === "string" && payload.loopKey.trim().length > 0 ? payload.loopKey : null;
    return payload.kind === DEAD_TARGET_EVENT && loopKey
      ? { workflowRunId: runId, sourceEventType: DEAD_TARGET_EVENT, loopKey, sourceEventCreatedAt: event.createdAt ?? null }
      : null;
  }
  if (event.eventType === TERMINAL_REPORT_EVENT && terminalCorroborates(event, payload, runId)) {
    return { workflowRunId: runId, sourceEventType: TERMINAL_REPORT_EVENT, loopKey: null, sourceEventCreatedAt: event.createdAt ?? null };
  }
  return null;
}
async function evaluateCard(db: Db, card: Card, input: {
  companyId: string; missionId: string; workflowRunId?: string;
}): Promise<Candidate | null> {
  if (card.companyId !== input.companyId || cardMissionId(card.sourceContext) !== input.missionId) return null;
  if (!exactMoiKey(card)) return null;
  const runId = cardRunId(card.sourceContext);
  if (!runId || (input.workflowRunId && runId !== input.workflowRunId.toLowerCase())) return null;
  const [event] = await db.select({
    id: workflowTransitionEvents.id,
    companyId: workflowTransitionEvents.companyId,
    missionId: workflowTransitionEvents.missionId,
    workflowRunId: workflowTransitionEvents.workflowRunId,
    eventType: workflowTransitionEvents.eventType,
    payload: workflowTransitionEvents.payload,
    createdAt: workflowTransitionEvents.createdAt,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, input.companyId),
    eq(workflowTransitionEvents.id, card.sourceId),
  )).limit(1);
  const proven = validateEvent(event ?? null, input.missionId, runId);
  return proven ? { card, ...proven } : null;
}
function pendingCardsWhere(input: { companyId?: string; missionId?: string; afterId?: string }) {
  return and(
    eq(operatorDecisions.status, "pending"),
    eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
    like(operatorDecisions.requestKey, "moi1:%"),
    ...(input.companyId ? [eq(operatorDecisions.companyId, input.companyId)] : []),
    ...(input.missionId ? [sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`] : []),
    ...(input.afterId ? [gt(operatorDecisions.id, input.afterId)] : []),
  );
}
async function countPendingCards(db: Db, input: { companyId?: string; missionId?: string }): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(operatorDecisions).where(pendingCardsWhere(input));
  return Number(row?.count ?? 0);
}
async function loadPendingCards(db: Db, input: { companyId?: string; missionId?: string; batchLimit: number; afterId?: string }) {
  return await db.select({
    id: operatorDecisions.id,
    companyId: operatorDecisions.companyId,
    requestKey: operatorDecisions.requestKey,
    sourceId: operatorDecisions.sourceId,
    sourceContext: operatorDecisions.sourceContext,
    createdAt: operatorDecisions.createdAt,
  }).from(operatorDecisions).where(pendingCardsWhere(input))
    .orderBy(asc(operatorDecisions.id)).limit(input.batchLimit);
}
function cancellationReason(runId: string): string { return `superseded_by_workflow_run_resumed:${runId}`; }
async function cancelCandidate(tx: Tx, candidate: Candidate, input: {
  workflowRunId: string; trigger: string; now: Date; actorId: string;
}): Promise<boolean> {
  return await cancelMissionHumanCard(tx, candidate.card, input.now, cancellationReason(input.workflowRunId), {
    workflowRunId: input.workflowRunId,
    sourceEventId: candidate.card.sourceId,
    sourceEventType: candidate.sourceEventType,
    loopKey: candidate.loopKey,
    trigger: input.trigger,
  }, input.actorId);
}
/** Canonical in-transaction cancellation for a run already proven resumed by its authority CAS. */
export async function cancelRunFailureEscalationCardsForResumedRun(
  tx: Tx,
  input: ResumeCancellationInput,
): Promise<ResumeCancellationResult> {
  const runId = uuid(input.workflowRunId);
  const missionId = uuid(input.missionId);
  const result = emptyResult();
  if (!runId || !missionId) return { ...result, errors: 1 };
  const cards = await loadPendingCards(tx as unknown as Db, { companyId: input.companyId, missionId, batchLimit: DEFAULT_BATCH_LIMIT });
  const candidates: Candidate[] = [];
  for (const card of cards) {
    const candidate = await evaluateCard(tx as unknown as Db, card, {
      companyId: input.companyId, missionId, workflowRunId: runId,
    });
    if (candidate) candidates.push(candidate);
  }
  result.checked = candidates.length;
  candidates.sort((a, b) => a.card.id.localeCompare(b.card.id));
  for (const candidate of candidates) {
    const applied = await cancelCandidate(tx, candidate, {
      workflowRunId: runId, trigger: input.trigger, now: input.now,
      actorId: input.actorId ?? RUN_RESUME_CANCEL_ACTOR_ID,
    });
    if (applied) {
      result.cancelled += 1;
      result.cancelledIds.push(candidate.card.id);
      result.cancellations.push({ id: candidate.card.id, reason: cancellationReason(runId) });
    }
  }
  return result;
}
function sweepEligible(sourceEventType: Candidate["sourceEventType"], runStatus: string): boolean {
  return sourceEventType === DEAD_TARGET_EVENT
    ? runStatus !== "failed"
    : !TERMINAL_REPORT_OPEN_STATUSES.has(runStatus);
}
function progressReferenceTime(card: Card, sourceEventCreatedAt: Date | null): Date {
  return sourceEventCreatedAt && sourceEventCreatedAt.getTime() > card.createdAt.getTime()
    ? sourceEventCreatedAt
    : card.createdAt;
}
async function hasPostCardRunProgress(db: Db, companyId: string, runId: string, referenceTime: Date): Promise<boolean> {
  const [stepProgress] = await db.select({ id: workflowStepRuns.id }).from(workflowStepRuns).where(and(
    eq(workflowStepRuns.workflowRunId, runId),
    or(gt(workflowStepRuns.lastDispatchAcceptedAt, referenceTime), gt(workflowStepRuns.completedAt, referenceTime)),
  )).limit(1);
  if (stepProgress) return true;
  const [hbProgress] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .innerJoin(workflowStepRuns, eq(heartbeatRuns.workflowStepRunId, workflowStepRuns.id))
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(workflowStepRuns.workflowRunId, runId),
      gt(heartbeatRuns.startedAt, referenceTime),
    )).limit(1);
  return Boolean(hbProgress);
}
/** Periodic fail-closed backfill for legacy direct resume writers. Reads event/run facts before card CAS. */
export async function sweepRunFailureEscalationCardsAfterResume(
  db: Db,
  input: ResumeSweepInput = {},
): Promise<ResumeCancellationResult> {
  const now = input.now ?? new Date();
  const result = emptyResult();
  const scope = { companyId: input.companyId,
    missionId: input.missionId ? uuid(input.missionId) ?? "__never__" : undefined };
  const pageSize = Math.min(100, Math.max(1, input.batchLimit ?? DEFAULT_BATCH_LIMIT));
  let remaining = await countPendingCards(db, scope);
  let afterId: string | undefined;
  while (remaining > 0) {
    const cards = await loadPendingCards(db, { ...scope, batchLimit: pageSize, afterId });
    if (cards.length === 0) break;
    remaining -= cards.length;
    afterId = cards[cards.length - 1]!.id;
    for (const card of cards) {
      try {
        const missionId = cardMissionId(card.sourceContext);
        if (!missionId) continue;
        const candidate = await evaluateCard(db, card, { companyId: card.companyId, missionId });
        if (!candidate) continue;
        result.checked += 1;
        const applied = await db.transaction(async (tx) => {
          const txDb = tx as unknown as Db;
          const revalidated = await evaluateCard(txDb, card, { companyId: card.companyId, missionId });
          if (!revalidated) return false;
          const [run] = await txDb.select({
            status: workflowRuns.status,
            missionId: workflowRuns.missionId,
          }).from(workflowRuns).where(and(
            eq(workflowRuns.companyId, card.companyId),
            eq(workflowRuns.id, revalidated.workflowRunId),
          )).limit(1);
          if (!run || run.missionId !== missionId || !sweepEligible(revalidated.sourceEventType, run.status)) return false;
          if (ACTIVE_RUN_STATUSES.has(run.status)) {
            const referenceTime = progressReferenceTime(revalidated.card, revalidated.sourceEventCreatedAt);
            if (!(await hasPostCardRunProgress(txDb, card.companyId, revalidated.workflowRunId, referenceTime))) return false;
          }
          return await cancelCandidate(tx, revalidated, {
            workflowRunId: revalidated.workflowRunId,
            trigger: input.trigger ?? "dead_card_sweep",
            now,
            actorId: input.actorId ?? RUN_RESUME_CANCEL_ACTOR_ID,
          });
        });
        if (applied) {
          result.cancelled += 1;
          result.cancelledIds.push(card.id);
          result.cancellations.push({ id: card.id, reason: cancellationReason(candidate.workflowRunId) });
        }
      } catch {
        result.errors += 1;
      }
    }
  }
  return result;
}
