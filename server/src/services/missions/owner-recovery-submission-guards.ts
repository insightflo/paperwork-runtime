import type { OwnerRecoveryApiActor } from "./mission-owner-recovery-agent-api.js";
import type { OwnerRecoveryTarget } from "./mission-owner-recovery-events.js";

type ToolTarget = Extract<OwnerRecoveryTarget, { kind: "tool_step" }>;
export function ownerRecoveryActorFailure(actor: OwnerRecoveryApiActor) {
  if (actor.actorType !== "agent" || !actor.agentId) return "agent_required";
  if (!actor.runId) return "run_required";
  return null;
}
export function ownerRecoveryIssueFailure(issue: { originKind: string | null; missionId: string | null }) {
  if (issue.originKind !== "mission_main_executor_unblock") return "unblock_required";
  if (!issue.missionId) return "mission_required";
  return null;
}
export function ownerRecoveryOversightDecisionFailure(issue: { originKind: string | null }, decision: string, recoveryTarget: unknown) {
  if (issue.originKind !== "mission_main_executor_oversight") return null;
  if (decision !== "request_input" && decision !== "escalate" && decision !== "no_action_waiting") return "decision_not_allowed";
  if (recoveryTarget) return "recovery_target_not_allowed";
  return null;
}
export function ownerRecoveryOversightRunIsActive(run: { status: string } | undefined) {
  return run?.status === "running";
}
export function ownerRecoveryOwnerMatches(mission: { ownerAgentId: string | null } | undefined, agentId: string | null) {
  return Boolean(mission && mission.ownerAgentId === agentId);
}
export function ownerRecoverySourceMatches(source: { missionId: string | null } | undefined, missionId: string | null) {
  return Boolean(source && source.missionId === missionId);
}
export function ownerRecoveryRunMatches(run: { status: string; dispatchAuthorityVersion: number } | undefined, target: ToolTarget) {
  return Boolean(run && run.status === "failed" && run.dispatchAuthorityVersion === target.expectedAuthorityVersion);
}
export function ownerRecoveryStepMatches(step: { status: string; executionGeneration: number; lastDispatchRequestId: string | null } | undefined, target: ToolTarget) {
  return Boolean(step && step.status === "failed" && step.executionGeneration === target.expectedExecutionGeneration
    && step.lastDispatchRequestId === target.failedDispatchRequestId);
}
export function ownerRecoveryIdentityMatches(input: {
  heartbeat: { companyId: string; agentId: string; issueId: string | null } | undefined;
  heartbeatIssue?: { companyId: string; missionId: string | null; originKind: string | null } | null;
  issue: { id: string; companyId: string; missionId: string | null; originId: string | null; originKind: string | null };
  currentIssue: { companyId: string; missionId: string | null; originId: string | null; originKind: string | null } | undefined;
  agentId: string | null;
}) {
  const { heartbeat, heartbeatIssue, issue, currentIssue, agentId } = input;
  const currentIssueMatches = currentIssue && currentIssue.companyId === issue.companyId
    && currentIssue.missionId === issue.missionId && currentIssue.originId === issue.originId
    && currentIssue.originKind === issue.originKind;
  if (!heartbeat || heartbeat.companyId !== issue.companyId || heartbeat.agentId !== agentId || !currentIssueMatches) {
    return false;
  }
  if (heartbeat.issueId === issue.id) return true;
  if (!heartbeat.issueId || !issue.missionId || !heartbeatIssue
    || heartbeatIssue.companyId !== issue.companyId || heartbeatIssue.missionId !== issue.missionId) return false;
  if (issue.originKind === "mission_main_executor_unblock") {
    return heartbeat.issueId === issue.originId && heartbeatIssue.originKind === "workflow_execution";
  }
  return issue.originKind === "mission_main_executor_oversight" && heartbeatIssue.originKind === "workflow_execution";
}
