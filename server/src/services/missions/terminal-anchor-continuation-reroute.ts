import { and, asc, eq, isNull, notInArray } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { activityLog, issues, missions, operatorDecisionContinuations, operatorDecisions } from "@paperwork/db";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "../operator-decision-currentness.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Reader = Pick<Db, "select">;
type Decision = Pick<typeof operatorDecisions.$inferSelect, "issueId" | "sourceType" | "sourceContext">;
export type OpenOversightRerouteTarget = { id: string; status: string; missionId: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TERMINAL_ISSUE_STATUSES = ["done", "cancelled"];
const TERMINAL_MISSION_STATUSES = ["completed", "cancelled", "canceled"];
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_PATTERN.test(value);

export async function findOpenOversightRerouteTarget(
  db: Reader,
  input: { companyId: string; rawMissionId: string | null | undefined },
): Promise<OpenOversightRerouteTarget | null> {
  if (!isUuid(input.rawMissionId)) return null;
  const [mission] = await db.select({ status: missions.status }).from(missions)
    .where(and(eq(missions.companyId, input.companyId), eq(missions.id, input.rawMissionId))).limit(1);
  if (!mission || TERMINAL_MISSION_STATUSES.includes(mission.status)) return null;
  const [oversight] = await db.select({ id: issues.id, status: issues.status }).from(issues)
    .where(and(
      eq(issues.companyId, input.companyId),
      eq(issues.missionId, input.rawMissionId),
      eq(issues.originKind, "mission_main_executor_oversight"),
      isNull(issues.hiddenAt),
      notInArray(issues.status, TERMINAL_ISSUE_STATUSES),
    )).orderBy(asc(issues.createdAt), asc(issues.id)).limit(1);
  return oversight ? { ...oversight, missionId: input.rawMissionId } : null;
}

export async function isValidOpenOversightReroute(
  db: Reader,
  input: { companyId: string; decision: Decision; continuationIssueId: string | null | undefined },
): Promise<boolean> {
  const missionId = input.decision.sourceContext?.missionId;
  if (input.decision.sourceType !== MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE
    || !isUuid(input.continuationIssueId) || input.continuationIssueId === input.decision.issueId
    || !isUuid(missionId)) return false;
  const [oversight] = await db.select({ id: issues.id }).from(issues)
    .where(and(
      eq(issues.id, input.continuationIssueId),
      eq(issues.companyId, input.companyId),
      eq(issues.missionId, missionId),
      eq(issues.originKind, "mission_main_executor_oversight"),
      isNull(issues.hiddenAt),
      notInArray(issues.status, TERMINAL_ISSUE_STATUSES),
    )).limit(1);
  return oversight !== undefined;
}

export async function insertContinuationWithTerminalAnchorReroute(
  tx: Tx,
  input: {
    companyId: string; operatorDecisionId: string; issueId: string | null;
    rawMissionId: string | null | undefined; sourceType: string; terminalAnchor: boolean; now: Date;
  },
): Promise<{ continuationId: string; rerouted: OpenOversightRerouteTarget | null }> {
  const rerouted = input.terminalAnchor && input.sourceType === MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE
    ? await findOpenOversightRerouteTarget(tx, { companyId: input.companyId, rawMissionId: input.rawMissionId })
    : null;
  const blocked = input.terminalAnchor && !rerouted;
  const [inserted] = await tx.insert(operatorDecisionContinuations).values({
    companyId: input.companyId,
    operatorDecisionId: input.operatorDecisionId,
    issueId: rerouted?.id ?? input.issueId,
    state: blocked ? "blocked" : "pending",
    errorCode: blocked ? "issue_terminal" : null,
    nextAttemptAt: input.now,
  }).returning({ id: operatorDecisionContinuations.id });
  if (!inserted) throw new Error("operator decision continuation insert returned no row");
  if (blocked) {
    await tx.insert(activityLog).values({
      companyId: input.companyId,
      actorType: "system",
      actorId: "operator-decision-continuation-worker",
      action: "operator_decision.continuation_blocked",
      entityType: "operator_decision",
      entityId: input.operatorDecisionId,
      details: {
        schemaVersion: 1,
        operatorDecisionId: input.operatorDecisionId,
        continuationId: inserted.id,
        generation: 1,
        attempt: 0,
        targetAgentId: null,
        wakeupRequestId: null,
        effectiveStatus: "blocked",
        errorCode: "issue_terminal",
        blockedAtResolve: true,
      },
    });
  }
  return { continuationId: inserted.id, rerouted };
}
