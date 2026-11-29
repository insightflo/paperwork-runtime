import { describe, expect, it } from "vitest";
import { selectTerminalWorkflowAuthoritySource } from "../services/missions/supervision.js";
import type { MissionSupervisionIssue, MissionSupervisionWorkflowStepRow } from "../services/missions/mission-supervision-context.js";

type StepDef = { id: string; dependencies?: string[]; type?: string };

function issue(overrides: Partial<MissionSupervisionIssue> & Pick<MissionSupervisionIssue, "id" | "originKind">): MissionSupervisionIssue {
  return {
    companyId: "company-1",
    missionId: "mission-1",
    status: "todo",
    title: overrides.id,
    hiddenAt: null,
    ...overrides,
  } as MissionSupervisionIssue;
}

function row(stepId: string, issueId: string | null, steps: StepDef[]): MissionSupervisionWorkflowStepRow {
  return {
    run: { id: "run-1", status: "failed" },
    stepRun: { stepId, issueId, status: "failed", metadata: null },
    definition: { stepsJson: steps },
  } as MissionSupervisionWorkflowStepRow;
}

describe("selectTerminalWorkflowAuthoritySource", () => {
  it("prefers mission oversight deterministically for issue-less workflow failures", () => {
    const oversightB = issue({ id: "oversight-b", originKind: "mission_main_executor_oversight" });
    const oversightA = issue({ id: "oversight-a", originKind: "mission_main_executor_oversight" });
    const plan = issue({ id: "plan-a", originKind: "mission_main_executor_plan" });

    const selected = selectTerminalWorkflowAuthoritySource({
      missionIssues: [oversightB, plan, oversightA],
      missionIssueById: new Map(),
      workflowStepRows: [row("tool-step", null, [{ id: "tool-step", type: "tool" }])],
    });

    expect(selected?.id).toBe("oversight-a");
  });

  it("fails closed when no scoped source, oversight, or plan authority exists", () => {
    const selected = selectTerminalWorkflowAuthoritySource({
      missionIssues: [],
      missionIssueById: new Map(),
      workflowStepRows: [row("tool-step", null, [{ id: "tool-step", type: "tool" }])],
    });

    expect(selected).toBeNull();
  });

  it("does not use plan authority directly because owner-unblock sources reject plan cards", () => {
    const plan = issue({ id: "plan-only", originKind: "mission_main_executor_plan", status: "blocked" });

    const selected = selectTerminalWorkflowAuthoritySource({
      missionIssues: [plan],
      missionIssueById: new Map(),
      workflowStepRows: [row("tool-step", null, [{ id: "tool-step", type: "tool" }])],
    });

    expect(selected).toBeNull();
  });

  it("falls back to live oversight when the failed step issue is already terminal without unblock history", () => {
    const doneStepIssue = issue({ id: "done-step", originKind: "workflow_execution", status: "done" });
    const oversight = issue({ id: "oversight-live", originKind: "mission_main_executor_oversight", status: "blocked" });

    const selected = selectTerminalWorkflowAuthoritySource({
      missionIssues: [doneStepIssue, oversight],
      missionIssueById: new Map([[doneStepIssue.id, doneStepIssue]]),
      workflowStepRows: [row("qa-review", doneStepIssue.id, [{ id: "qa-review", type: "qa" }])],
    });

    expect(selected?.id).toBe("oversight-live");
  });

  it("keeps a terminal step issue selectable when it already owns visible unblock history", () => {
    const doneStepIssue = issue({ id: "done-step", originKind: "workflow_execution", status: "done" });
    const existingUnblock = issue({
      id: "unblock-history",
      originKind: "mission_main_executor_unblock",
      originId: doneStepIssue.id,
      status: "blocked",
    });
    const oversight = issue({ id: "oversight-live", originKind: "mission_main_executor_oversight", status: "blocked" });

    const selected = selectTerminalWorkflowAuthoritySource({
      missionIssues: [doneStepIssue, existingUnblock, oversight],
      missionIssueById: new Map([[doneStepIssue.id, doneStepIssue]]),
      workflowStepRows: [row("qa-review", doneStepIssue.id, [{ id: "qa-review", type: "qa" }])],
    });

    expect(selected?.id).toBe("done-step");
  });
});
