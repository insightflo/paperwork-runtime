import { useCallback, useMemo } from "react";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../../api/mission-workflow-types";
import { MissionIssueInspector } from "../MissionIssueInspector";
import { MissionIssueTree } from "../MissionIssueTree";
import { MissionToolStepInspector } from "./MissionToolStepInspector";
import { getToolStepSelectionKey, MissionToolStepList } from "./MissionToolStepList";

export { getToolStepSelectionKey } from "./MissionToolStepList";

export interface MissionWorkTabProps {
  missionId: string;
  workflowRuns?: MissionWorkflowRun[];
  selectedIssueId: string | null;
  onSelectIssue: (issueId: string | null) => void;
  selectedToolStepKey: string | null;
  onSelectToolStep: (key: string | null) => void;
}

interface SelectedToolStepMatch {
  run: MissionWorkflowRun;
  step: MissionWorkflowStep;
}

function findSelectedToolStep(
  workflowRuns: MissionWorkflowRun[] | undefined,
  selectedToolStepKey: string | null,
): SelectedToolStepMatch | null {
  if (!selectedToolStepKey || !workflowRuns?.length) return null;
  for (const run of workflowRuns) {
    for (const step of run.steps) {
      if (step.type !== "tool") continue;
      if (getToolStepSelectionKey(run.id, step) === selectedToolStepKey) {
        return { run, step };
      }
    }
  }
  return null;
}

export function MissionWorkTab({
  missionId,
  workflowRuns,
  selectedIssueId,
  onSelectIssue,
  selectedToolStepKey,
  onSelectToolStep,
}: MissionWorkTabProps) {
  const safeWorkflowRuns = useMemo(
    () => (Array.isArray(workflowRuns) ? workflowRuns : []),
    [workflowRuns],
  );

  const selectedToolStep = useMemo(
    () => findSelectedToolStep(safeWorkflowRuns, selectedToolStepKey),
    [selectedToolStepKey, safeWorkflowRuns],
  );

  const handleSelectIssue = useCallback(
    (issueId: string) => {
      if (selectedToolStepKey !== null) {
        onSelectToolStep(null);
      }
      onSelectIssue(issueId);
    },
    [onSelectIssue, onSelectToolStep, selectedToolStepKey],
  );

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(320px,1fr)_minmax(420px,1.3fr)]">
      <div className="min-w-0 space-y-2">
        <p className="text-[11px] font-semibold uppercase text-muted-foreground">Mission work items</p>
        <div className="space-y-3">
          <MissionToolStepList
            workflowRuns={safeWorkflowRuns}
            selectedToolStepKey={selectedToolStepKey}
            onSelectToolStep={onSelectToolStep}
          />
          <MissionIssueTree
            missionId={missionId}
            selectedIssueId={selectedToolStep ? null : selectedIssueId}
            onSelectIssue={handleSelectIssue}
            autoSelect={!selectedToolStepKey}
          />
        </div>
      </div>
      <div className="min-w-0 space-y-2">
        <p className="text-[11px] font-semibold uppercase text-muted-foreground">Selected work item</p>
        {selectedToolStep ? (
          <MissionToolStepInspector step={selectedToolStep.step} workflowRun={selectedToolStep.run} />
        ) : (
          <MissionIssueInspector issueId={selectedIssueId} />
        )}
      </div>
    </div>
  );
}
