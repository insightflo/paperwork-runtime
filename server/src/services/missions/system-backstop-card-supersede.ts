// Shared pending-card classifier/withdrawal for owner decision cards replacing mechanical backstops.
import { activityLog, operatorDecisions, type Db } from "@paperwork/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { conflict } from "../../errors.js";
import { isMechanicalSystemBackstopCard } from "./dead-target-owner-liveness.js";
import {
  hasConcreteKoreanHumanReason,
  isGenericFallbackMissionHumanCard,
  SUPERSEDE_FALLBACK_REASON,
} from "./mission-owner-human-input-card.js";

const MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE = "mission_owner_human_input";

export const SUPERSEDE_SYSTEM_BACKSTOP_REASON = "superseded_by_owner_decision_card";

export type OwnerDecisionSubmissionContent = {
  readonly reason?: string | null;
  readonly structuredOptions?: readonly unknown[] | null;
  readonly humanRequest?: ({ readonly summary?: string | null; readonly reason?: string | null } & Record<string, unknown>) | null;
};

type PendingMissionHumanCard = Pick<typeof operatorDecisions.$inferSelect,
  "id" | "requestKey" | "sourceType" | "sourceId" | "sourceContext" | "definition">;
export type SupersedeableCardClass = "system_backstop" | "generic_fallback" | "owner_authored";
export type ClassifiedPendingMissionHumanCard = PendingMissionHumanCard & {
  readonly classification: SupersedeableCardClass;
};

export function hasConcreteOwnerDecisionContent(submission: OwnerDecisionSubmissionContent): boolean {
  if (Array.isArray(submission.structuredOptions) && submission.structuredOptions.length >= 2) return true;
  if (hasConcreteKoreanHumanReason(submission.reason)) return true;
  return [submission.humanRequest?.summary, submission.humanRequest?.reason]
    .some((text) => hasConcreteKoreanHumanReason(text));
}

export async function classifySupersedeablePendingCard(
  db: Pick<Db, "select">,
  companyId: string,
  card: Pick<PendingMissionHumanCard, "requestKey" | "sourceType" | "sourceId" | "definition">,
): Promise<SupersedeableCardClass> {
  if (await isMechanicalSystemBackstopCard(db, companyId, card)) return "system_backstop";
  return isGenericFallbackMissionHumanCard(card) ? "generic_fallback" : "owner_authored";
}

export type PendingOwnerSubmissionEvaluation =
  | { readonly action: "none" }
  | { readonly action: "block"; readonly blockingCard: ClassifiedPendingMissionHumanCard }
  | { readonly action: "supersede"; readonly cardsToSupersede: readonly ClassifiedPendingMissionHumanCard[] };

export async function evaluatePendingMissionHumanCardsForOwnerSubmission(
  db: Pick<Db, "select">,
  input: { readonly companyId: string; readonly missionId: string; readonly submission: OwnerDecisionSubmissionContent },
): Promise<PendingOwnerSubmissionEvaluation> {
  const pendingCards = await db.select({
    id: operatorDecisions.id,
    requestKey: operatorDecisions.requestKey,
    sourceType: operatorDecisions.sourceType,
    sourceId: operatorDecisions.sourceId,
    sourceContext: operatorDecisions.sourceContext,
    definition: operatorDecisions.definition,
  }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, input.companyId),
    eq(operatorDecisions.status, "pending"),
    eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
    sql`${operatorDecisions.sourceContext}->>'missionId' = ${input.missionId}`,
  )).orderBy(desc(operatorDecisions.createdAt));
  if (pendingCards.length === 0) return { action: "none" };
  const classified: ClassifiedPendingMissionHumanCard[] = [];
  for (const card of pendingCards) {
    classified.push({ ...card, classification: await classifySupersedeablePendingCard(db, input.companyId, card) });
  }
  const ownerAuthored = classified.find((card) => card.classification === "owner_authored");
  if (ownerAuthored) return { action: "block", blockingCard: ownerAuthored };
  if (hasConcreteOwnerDecisionContent(input.submission)) return { action: "supersede", cardsToSupersede: classified };
  return { action: "block", blockingCard: classified[0]! };
}

export async function shouldSupersedePendingSystemBackstopCard(
  db: Pick<Db, "select">,
  companyId: string,
  input: {
    readonly spec: {
      readonly allowSupersedeFallback?: boolean;
      readonly actorType?: "agent" | "system";
      readonly reason?: string | null;
      readonly structuredOptions?: unknown;
    };
    readonly existing: Pick<PendingMissionHumanCard, "requestKey" | "sourceType" | "sourceId" | "definition">;
    readonly incomingRequestKey: string;
  },
): Promise<boolean> {
  if (input.existing.requestKey === input.incomingRequestKey) return false;
  if (await classifySupersedeablePendingCard(db, companyId, input.existing) === "owner_authored") return false;
  if (input.spec.allowSupersedeFallback) return true;
  return !input.incomingRequestKey.startsWith("moi2:")
    && input.spec.actorType !== "system"
    && hasConcreteOwnerDecisionContent({
      reason: input.spec.reason,
      structuredOptions: Array.isArray(input.spec.structuredOptions) ? input.spec.structuredOptions : null,
    });
}

export async function withdrawPendingSystemBackstopCards(
  db: Pick<Db, "select" | "update" | "insert">,
  input: {
    readonly companyId: string;
    readonly cards: readonly ClassifiedPendingMissionHumanCard[];
    readonly actorId: string;
    readonly actorType: "agent" | "system";
  },
): Promise<Array<{ id: string; requestKey: string }>> {
  const withdrawn: Array<{ id: string; requestKey: string }> = [];
  for (const card of input.cards) {
    const now = new Date();
    const [updated] = await db.update(operatorDecisions).set({
      status: "cancelled", cancelledAt: now, updatedAt: now,
    }).where(and(
      eq(operatorDecisions.companyId, input.companyId),
      eq(operatorDecisions.id, card.id),
      eq(operatorDecisions.status, "pending"),
    )).returning({ id: operatorDecisions.id });
    if (!updated) throw conflict("Pending mission human card changed while superseding");
    const reason = card.classification === "system_backstop"
      ? SUPERSEDE_SYSTEM_BACKSTOP_REASON
      : SUPERSEDE_FALLBACK_REASON;
    await db.insert(activityLog).values({
      companyId: input.companyId,
      actorType: input.actorType,
      actorId: input.actorId,
      action: "operator_decision.cancelled",
      entityType: "operator_decision",
      entityId: card.id,
      details: {
        schemaVersion: 1,
        operatorDecisionId: card.id,
        requestKey: card.requestKey,
        missionId: card.sourceContext?.missionId ?? null,
        reason,
      },
    });
    withdrawn.push({ id: card.id, requestKey: card.requestKey });
  }
  return withdrawn;
}
