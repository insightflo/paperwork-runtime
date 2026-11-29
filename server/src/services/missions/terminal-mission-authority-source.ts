import type { WorkflowStep } from "../workflow/dag-engine.js";
import type {
  MissionSupervisionIssue,
  MissionSupervisionWorkflowStepRow,
} from "./mission-supervision-context.js";
import { isQaLikeStep } from "./supervision-helpers.js";
import { isTerminalIssueStatus } from "./mission-owner-recovery-comments.js";
import { isIneligibleUnblockSourceIssue } from "./unblock-source-eligibility.js";

export function selectTerminalWorkflowAuthoritySource(input: {
  missionIssues: MissionSupervisionIssue[];
  missionIssueById: ReadonlyMap<string, MissionSupervisionIssue>;
  workflowStepRows: MissionSupervisionWorkflowStepRow[];
}): MissionSupervisionIssue | null {
  const steps = Array.isArray(input.workflowStepRows[0]?.definition.stepsJson)
    ? input.workflowStepRows[0]!.definition.stepsJson as WorkflowStep[]
    : [];
  const visibleUnblockSourceIds = new Set(
    input.missionIssues
      .filter((issue) =>
        !issue.hiddenAt
        && issue.originKind === "mission_main_executor_unblock"
        && issue.originId)
      .map((issue) => issue.originId as string),
  );
  // Terminal report authority must be an issue on which owner-unblock-anchor can
  // actually anchor: live work may receive a new anchor, while terminal work may
  // only reuse an already visible historical anchor. Picking a done source without
  // that history makes every supervision sweep throw owner_unblock_anchor_changed.
  const canAnchorTerminalReport = (issue: MissionSupervisionIssue) =>
    !issue.hiddenAt
    && !isIneligibleUnblockSourceIssue(issue)
    && (!isTerminalIssueStatus(issue.status) || visibleUnblockSourceIds.has(issue.id));
  const sourceCandidates = input.workflowStepRows
    .filter((row) => row.stepRun.status === "failed" && row.stepRun.issueId)
    .map((row) => ({
      issue: input.missionIssueById.get(row.stepRun.issueId!) ?? null,
      qaLike: isQaLikeStep(
        steps.find((step) => step.id === row.stepRun.stepId)
          ?? { id: row.stepRun.stepId, name: row.stepRun.stepId },
      ),
    }))
    .filter((candidate): candidate is { issue: MissionSupervisionIssue; qaLike: boolean } =>
      candidate.issue !== null && canAnchorTerminalReport(candidate.issue))
    .sort((left, right) =>
      Number(right.qaLike) - Number(left.qaLike)
        || left.issue.id.localeCompare(right.issue.id));
  const missionAuthoritySource = input.missionIssues
    .filter((issue) =>
      canAnchorTerminalReport(issue)
      && (
        issue.originKind === "mission_main_executor_oversight"
        || issue.originKind === "mission_main_executor_plan"
      ))
    .sort((left, right) => {
      const authorityRank = (issue: MissionSupervisionIssue) =>
        issue.originKind === "mission_main_executor_oversight" ? 0 : 1;
      return authorityRank(left) - authorityRank(right) || left.id.localeCompare(right.id);
    })[0] ?? null;
  return sourceCandidates[0]?.issue ?? input.workflowStepRows
    .map((row) => row.stepRun.issueId
      ? input.missionIssueById.get(row.stepRun.issueId) ?? null
      : null)
    .find((issue): issue is MissionSupervisionIssue =>
      issue !== null && canAnchorTerminalReport(issue))
    ?? missionAuthoritySource;
}
