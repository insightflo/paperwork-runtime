import { and, eq, inArray } from "drizzle-orm";
import { issues, missions, workflowRuns, workflowStepRuns } from "@paperclipai/db";
import { conflict, HttpError } from "../../errors.js";
import { lockMissionTerminalFence, type MissionTerminalCleanupDb } from "./terminal-cleanup-fence.js";
import { canonicalUuidText } from "./mission-identity.js";

function canonicalIds(values: unknown[]) {
  return [...new Set(values.map(canonicalUuidText).filter((value): value is string => Boolean(value)))];
}

/**
 * Resolve only schema-supported UUID links. Non-UUID normalized text remains valid input,
 * but it is never bound to a UUID column and cannot name a mission-scoped row.
 */
export interface OperatorDecisionFenceScopeInput {
  issueId?: string | null;
  sourceContext: {
    missionId?: unknown;
    workflowRunId?: unknown;
    targetSnapshot?: {
      issueId?: unknown;
      workflowRunId?: unknown;
      stepRunId?: unknown;
    } | null;
  };
}

export async function resolveOperatorDecisionFenceMissionIds(
  tx: MissionTerminalCleanupDb,
  companyId: string,
  input: OperatorDecisionFenceScopeInput,
) {
  const missionsOut = new Set<string>();
  const directMission = canonicalUuidText(input.sourceContext.missionId);
  if (directMission) missionsOut.add(directMission);
  const snapshot = input.sourceContext.targetSnapshot ?? null;

  const issueIds = canonicalIds([input.issueId, snapshot?.issueId]);
  if (issueIds.length > 0) {
    const rows = await tx.select({ missionId: issues.missionId }).from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds)));
    for (const row of rows) if (row.missionId) missionsOut.add(row.missionId);
  }

  const runIds = canonicalIds([input.sourceContext.workflowRunId, snapshot?.workflowRunId]);
  if (runIds.length > 0) {
    const rows = await tx.select({ missionId: workflowRuns.missionId }).from(workflowRuns)
      .where(and(eq(workflowRuns.companyId, companyId), inArray(workflowRuns.id, runIds)));
    for (const row of rows) if (row.missionId) missionsOut.add(row.missionId);
  }

  const stepIds = canonicalIds([snapshot?.stepRunId]);
  if (stepIds.length > 0) {
    const rows = await tx.select({ missionId: workflowRuns.missionId }).from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
      .where(and(eq(workflowRuns.companyId, companyId), inArray(workflowStepRuns.id, stepIds)));
    for (const row of rows) if (row.missionId) missionsOut.add(row.missionId);
  }
  return [...missionsOut].sort();
}

/** Lock every supported linked mission in deterministic order; replay lookup may happen before terminal validation. */
export async function lockOperatorDecisionMissionFences(
  tx: MissionTerminalCleanupDb,
  companyId: string,
  input: OperatorDecisionFenceScopeInput,
) {
  const missionIds = await resolveOperatorDecisionFenceMissionIds(tx, companyId, input);
  for (const missionId of missionIds) await lockMissionTerminalFence(tx, companyId, missionId);
  return missionIds;
}

export async function assertOperatorDecisionMissionsOpen(
  tx: MissionTerminalCleanupDb,
  companyId: string,
  missionIds: string[],
) {
  if (missionIds.length === 0) return;
  const rows = await tx.select({ status: missions.status }).from(missions)
    .where(and(eq(missions.companyId, companyId), inArray(missions.id, missionIds)));
  if (rows.some((row) => row.status === "completed" || row.status === "cancelled")) {
    throw conflict("mission_terminal_operator_decision_rejected");
  }
}

/** Producers that defer generic errors must rethrow this one so rejection stays visible. */
export function isMissionTerminalOperatorDecisionRejection(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409 && error.message === "mission_terminal_operator_decision_rejected";
}
