import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { missions, operatorDecisions } from "@paperwork/db";
import { conflict } from "../errors.js";
import { lockMissionTerminalFence } from "./missions/terminal-cleanup-fence.js";
import { resolveOperatorDecisionFenceMissionIds } from "./missions/operator-decision-mission-scope.js";
import { canonicalUuidText } from "./missions/mission-identity.js";
import type { DecisionCreateParams, DecisionCreateResult, DecisionRow } from "./paperwork-engine-decision.js";
import { runWithRecoveryPostCommitScope, scheduleRecoveryAnalysisPostCommit } from "./recovery/recovery-post-commit.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function uuidLikePresent(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "" && canonicalUuidText(value) !== null;
}

/** Does this engine create carry any schema-supported mission link that requires admission? */
export function decisionCreateCarriesMissionScope(params: DecisionCreateParams): boolean {
  const source = record(params.source_context);
  const snapshot = record(source.targetSnapshot);
  return uuidLikePresent(source.missionId) || uuidLikePresent(params.issue_id)
    || uuidLikePresent(source.workflowRunId) || uuidLikePresent(snapshot.issueId)
    || uuidLikePresent(snapshot.workflowRunId) || uuidLikePresent(snapshot.stepRunId);
}

function wireTimestamp(value: Date | string | null): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function wireDecisionRow(row: typeof operatorDecisions.$inferSelect): DecisionRow {
  return {
    id: row.id,
    company_id: row.companyId,
    quality_action_id: row.qualityActionId,
    quality_binding: row.qualityBinding ?? null,
    request_key: row.requestKey,
    request_hash: row.requestHash,
    schema_version: row.schemaVersion,
    status: row.status as DecisionRow["status"],
    priority: row.priority as DecisionRow["priority"],
    interaction_type: row.interactionType as DecisionRow["interaction_type"],
    title: row.title,
    description: row.description,
    source_type: row.sourceType,
    source_id: row.sourceId,
    source_context: row.sourceContext,
    issue_id: row.issueId,
    requested_by_agent_id: row.requestedByAgentId,
    requested_by_user_id: row.requestedByUserId,
    definition: row.definition,
    result: row.result ?? null,
    resolved_by_user_id: row.resolvedByUserId,
    resolved_at: wireTimestamp(row.resolvedAt),
    cancelled_at: wireTimestamp(row.cancelledAt),
    continuation_mode: row.continuationMode as DecisionRow["continuation_mode"],
    created_at: wireTimestamp(row.createdAt)!,
    updated_at: wireTimestamp(row.updatedAt)!,
  };
}

function classifyExistingDecision(
  row: typeof operatorDecisions.$inferSelect,
  requestHash: string,
): DecisionCreateResult {
  return row.requestHash === requestHash
    ? { created: false, replayed: true, decision: wireDecisionRow(row) }
    : { created: false, conflict: "request_key" };
}

/**
 * Mission-scoped engine creates are owned by the TS transaction, never by the engine's
 * independent commit. Fence acquisition, replay/hash classification, terminal revalidation,
 * and the insert all share one commit owner; source_context is preserved verbatim.
 */
export async function createMissionScopedDecisionInTs(
  db: Db,
  params: DecisionCreateParams,
): Promise<DecisionCreateResult> {
  return runWithRecoveryPostCommitScope(db, () => db.transaction(async (tx) => {
    const missionIds = await resolveOperatorDecisionFenceMissionIds(tx, params.company_id, {
      issueId: params.issue_id ?? null,
      sourceContext: params.source_context,
    });
    for (const missionId of missionIds) await lockMissionTerminalFence(tx, params.company_id, missionId);

    const existing = await tx.select().from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, params.company_id), eq(operatorDecisions.requestKey, params.request_key)))
      .limit(1).then((rows) => rows[0] ?? null);
    if (existing) return classifyExistingDecision(existing, params.request_hash);

    if (missionIds.length > 0) {
      const rows = await tx.select({ status: missions.status }).from(missions)
        .where(and(eq(missions.companyId, params.company_id), inArray(missions.id, missionIds)));
      if (rows.some((row) => row.status === "completed" || row.status === "cancelled")) {
        throw conflict("mission_terminal_operator_decision_rejected");
      }
    }

    const inserted = await tx.insert(operatorDecisions).values({
      companyId: params.company_id,
      qualityActionId: params.quality_action_id ?? null,
      qualityBinding: params.quality_binding ?? null,
      requestKey: params.request_key,
      requestHash: params.request_hash,
      priority: params.priority,
      interactionType: params.interaction_type,
      title: params.title,
      description: params.description,
      sourceType: params.source_type,
      sourceId: params.source_id,
      sourceContext: params.source_context as unknown as typeof operatorDecisions.$inferInsert.sourceContext,
      issueId: params.issue_id ?? null,
      requestedByAgentId: params.requested_by_agent_id ?? null,
      requestedByUserId: params.requested_by_user_id ?? null,
      definition: params.definition as unknown as typeof operatorDecisions.$inferInsert.definition,
      continuationMode: params.continuation_mode,
    }).onConflictDoNothing().returning();
    if (inserted[0]) {
      const source = record(params.source_context);
      const missionId = uuidLikePresent(source.missionId) ? source.missionId as string : null;
      const workflowRunId = uuidLikePresent(source.workflowRunId) ? source.workflowRunId as string : null;
      if (params.source_type === "mission_owner_human_input" && missionId) {
        scheduleRecoveryAnalysisPostCommit(tx as unknown as Db, {
          companyId: params.company_id,
          missionId,
          ...(workflowRunId ? { workflowRunId } : {}),
        });
      }
      return { created: true, decision: wireDecisionRow(inserted[0]) };
    }

    const raced = await tx.select().from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, params.company_id), eq(operatorDecisions.requestKey, params.request_key)))
      .limit(1).then((rows) => rows[0] ?? null);
    if (!raced) throw new Error("operator decision insert conflict without an existing row");
    return classifyExistingDecision(raced, params.request_hash);
  }));
}
