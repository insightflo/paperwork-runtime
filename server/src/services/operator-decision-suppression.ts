// Durable short-window receipt used to suppress identical mission-human card re-issue after resolution.
import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { operatorDecisions, workflowTransitionEvents } from "@paperclipai/db";
import { missionHumanCardTargetKey } from "./operator-decision-human-card-target.js";

export const OPERATOR_DECISION_SUPPRESSION_WINDOW_MS = 10 * 60 * 1000;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, ordered(item)]));
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(ordered(value)), "utf8").digest("hex");

function receiptFacts(sourceContext: unknown) {
  if (!isRecord(sourceContext)) return null;
  const missionId = text(sourceContext.missionId);
  const targetSnapshot = isRecord(sourceContext.targetSnapshot) ? sourceContext.targetSnapshot : null;
  if (!missionId || !targetSnapshot) return null;
  if (!text(targetSnapshot.workflowRunId) && !text(targetSnapshot.stepRunId) && targetSnapshot.executionGeneration == null) return null;
  const kind = text(sourceContext.decisionKind) ?? "legacy";
  const targetKey = text(sourceContext.humanCardTargetKey) ?? missionHumanCardTargetKey(sourceContext);
  const targetFingerprint = digest({ targetKey, targetSnapshot });
  const key = `operator-decision-suppression:v1:${digest([missionId, kind, targetFingerprint])}`;
  return { missionId, kind, targetKey, targetFingerprint, targetSnapshot, key };
}

export async function recordOperatorDecisionSuppressionReceipt(tx: Tx, row: typeof operatorDecisions.$inferSelect) {
  if (row.sourceType !== "mission_owner_human_input") return false;
  const facts = receiptFacts(row.sourceContext);
  if (!facts?.missionId) return false;
  const payload = { schemaVersion: 1, kind: "operator_decision_suppression_receipt_v1",
    missionId: facts.missionId, decisionKind: facts.kind, targetKey: facts.targetKey,
    targetFingerprint: facts.targetFingerprint, targetSnapshot: facts.targetSnapshot,
    operatorDecisionId: row.id, resolvedAt: row.resolvedAt?.toISOString() ?? new Date().toISOString() };
  await tx.insert(workflowTransitionEvents).values({
    companyId: row.companyId, missionId: facts.missionId, issueId: row.issueId,
    eventType: payload.kind, layer: "operator_decisions", reason: payload.kind, reasonCode: payload.kind,
    idempotencyKey: `${facts.key}:${row.id}`, payload,
  }).onConflictDoNothing();
  return true;
}

export async function findOperatorDecisionSuppressionReplay(tx: Tx, input: {
  companyId: string; sourceContext: unknown; now?: Date;
}) {
  const facts = receiptFacts(input.sourceContext);
  if (!facts) return null;
  const events = await tx.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.missionId, facts.missionId),
    eq(workflowTransitionEvents.eventType, "operator_decision_suppression_receipt_v1"),
    sql`${workflowTransitionEvents.payload}->>'decisionKind' = ${facts.kind}`,
    sql`${workflowTransitionEvents.payload}->>'targetFingerprint' = ${facts.targetFingerprint}`,
  )).orderBy(desc(workflowTransitionEvents.createdAt)).limit(1);
  const event = events[0];
  const payload = event?.payload;
  const operatorDecisionId = isRecord(payload) ? text(payload.operatorDecisionId) : null;
  const age = event ? (input.now ?? new Date()).getTime() - event.createdAt.getTime() : Infinity;
  if (!event || !operatorDecisionId || age > OPERATOR_DECISION_SUPPRESSION_WINDOW_MS) return null;
  const [decision] = await tx.select({ id: operatorDecisions.id }).from(operatorDecisions).where(and(
    eq(operatorDecisions.id, operatorDecisionId), eq(operatorDecisions.companyId, input.companyId),
    eq(operatorDecisions.status, "resolved"),
  ));
  return decision?.id ?? null;
}
