import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { missions, operatorDecisions } from "@paperclipai/db";
import { conflict } from "../errors.js";
import { lockMissionTerminalFence } from "./missions/terminal-cleanup-fence.js";
import { resolveOperatorDecisionFenceMissionIds } from "./missions/operator-decision-mission-scope.js";
import { canonicalUuidText } from "./missions/mission-identity.js";
import type { DecisionCreateParams } from "./paperwork-engine-decision.js";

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

/**
 * Serialize a DB-backed engine create with terminal closeout. The advisory transaction
 * remains open across the external engine RPC: closeout cannot commit between the
 * terminal revalidation and the engine's independent insert commit. Existing keys are
 * left to the engine so replay/hash-conflict outcomes keep their original semantics.
 */
export async function withDecisionCreateMissionAdmission<T>(
  db: Db,
  params: DecisionCreateParams,
  write: () => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    const missionIds = await resolveOperatorDecisionFenceMissionIds(tx, params.company_id, {
      issueId: params.issue_id ?? null,
      sourceContext: params.source_context,
    });
    for (const missionId of missionIds) await lockMissionTerminalFence(tx, params.company_id, missionId);
    if (missionIds.length > 0) {
      const existing = await tx.select({ id: operatorDecisions.id }).from(operatorDecisions)
        .where(and(eq(operatorDecisions.companyId, params.company_id), eq(operatorDecisions.requestKey, params.request_key)))
        .limit(1);
      if (existing.length === 0) {
        const rows = await tx.select({ status: missions.status }).from(missions)
          .where(and(eq(missions.companyId, params.company_id), inArray(missions.id, missionIds)));
        if (rows.some((row) => row.status === "completed" || row.status === "cancelled")) {
          throw conflict("mission_terminal_operator_decision_rejected");
        }
      }
    }
    return write();
  });
}
