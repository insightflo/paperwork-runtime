// server/src/services/heartbeat-ops-liaison-defer.ts
//
// [파일 목적] heartbeat.ts 에서 기계적 분리된 operations liaison defer — 동작 무변경.
// [추출 계약] 본문은 heartbeat.ts L596-L667(추출 시점) 그대로이며, 로직·문구·governanceEvidence 와
//   missionService.ensureMainExecutorUnblockIssue 계약을 보존한다.
import { and, eq } from "drizzle-orm";
import { activityLog, agents, issues, missions, type Db } from "@paperwork/db";
import { missionService } from "./missions.js";
import { isHermesOperationsLiaisonAgent, isMissionOwnerControlIssue } from "./heartbeat-mission-owner-context.js";

export async function deferOperationsMissionIssueToMainExecutor(db: Db, input: {
  agent: typeof agents.$inferSelect;
  issueId: string;
  missionId: string;
}) {
  if (!isHermesOperationsLiaisonAgent(input.agent)) return null;

  const issue = await db
    .select()
    .from(issues)
    .where(and(
      eq(issues.id, input.issueId),
      eq(issues.companyId, input.agent.companyId),
      eq(issues.missionId, input.missionId),
    ))
    .then((rows) => rows[0] ?? null);
  if (!issue) return null;

  const mission = await db
    .select()
    .from(missions)
    .where(and(eq(missions.id, input.missionId), eq(missions.companyId, input.agent.companyId)))
    .then((rows) => rows[0] ?? null);
  if (!mission?.ownerAgentId) return null;

  const now = new Date();
  const sourceLabel = issue.identifier ?? issue.id;
  const roleEvidence = [
    `Hermes Ops boundary: ${input.agent.name} is chief_of_staff_liaison; it may monitor and report, but must not directly execute mission issue ${sourceLabel}.`,
    "Required routing: signal the mission main executor. The main executor decides recovery, re-dispatch, replan, escalation, or no action.",
  ];

  let ownerAction = issue;
  if (isMissionOwnerControlIssue(issue)) {
    if (issue.assigneeAgentId !== mission.ownerAgentId) {
      ownerAction = await db
        .update(issues)
        .set({
          assigneeAgentId: mission.ownerAgentId,
          updatedAt: now,
        })
        .where(eq(issues.id, issue.id))
        .returning()
        .then((rows) => rows[0] ?? issue);
    }
  } else {
    ownerAction = await missionService(db).ensureMainExecutorUnblockIssue(mission, issue, {
      renewAfterNoActionWaiting: true,
      governanceEvidence: roleEvidence,
    });
  }

  await db.insert(activityLog).values({
    companyId: input.agent.companyId,
    actorType: "system",
    actorId: "heartbeat",
    action: "mission.ops_issue_deferred_to_main_executor",
    entityType: "issue",
    entityId: issue.id,
    agentId: input.agent.id,
    details: {
      missionId: mission.id,
      sourceIssueId: issue.id,
      sourceIssueIdentifier: sourceLabel,
      ownerAgentId: mission.ownerAgentId,
      ownerActionIssueId: ownerAction.id,
      operationsAgentRole: "chief_of_staff_liaison",
    },
  });

  return { mission, issue, ownerAction };
}
