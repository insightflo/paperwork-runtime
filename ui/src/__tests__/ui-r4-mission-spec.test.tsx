// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import { ToastProvider, useToast } from "../context/ToastContext";
import { MissionDetail } from "../pages/MissionDetail";
import { MissionExecutionRulesPanel } from "../components/missions/MissionExecutionRulesPanel";
import type { MissionDetailItem, MissionWorkflowRun } from "../api/missions";
import {
  copyTextToClipboard,
  escapeYamlScalar,
  formatMissionBriefMarkdown,
  formatMissionSpecYaml,
  pickActiveWorkflowRun,
} from "../lib/mission-spec-export";

const sampleMission: MissionDetailItem = {
  id: "mission-9f8e7d6c-1234",
  companyId: "company-1",
  ownerAgentId: "agent-owner-1",
  title: "Release v4: YAML & Accessibility",
  description: "Verify mission spec export\nKeep tokens semantic",
  status: "active",
  goalId: null,
  project: { id: "proj-1", name: "Core Control Plane", color: null },
  startedAt: new Date("2026-05-01T10:00:00.000Z"),
  completedAt: null,
  createdAt: new Date("2026-05-01T09:00:00.000Z"),
  updatedAt: new Date("2026-05-01T10:30:00.000Z"),
  agents: [],
  sessionBindings: [],
  activeMissionPlan: {
    available: true,
    revision: 3,
    status: "active",
    missionGoal: "Ship YAML spec copy: R4-07 # verify\nPreserve zero raw hex",
    openRequiredInputs: ["security-signoff"],
    stepSummary: ["Audit tokens", "Run verification"],
    executionUnitCount: 2,
    blockedOrFailedUnitCount: 0,
    ruleNames: ["Semantic Tokens"],
    ruleModes: ["strict"],
    refs: { ruleRefs: [{ name: "Zero Raw Hex", mode: "approval_gate" }] },
  },
};

const sampleRun: MissionWorkflowRun = {
  id: "run-42",
  workflowId: "wf-release",
  companyId: "company-1",
  missionId: sampleMission.id,
  status: "running",
  triggeredBy: "board",
  startedAt: "2026-05-01T10:05:00.000Z",
  completedAt: null,
  createdAt: "2026-05-01T10:05:00.000Z",
  workflowName: "Release Gate",
  stepRuns: [],
  steps: [
    {
      stepId: "s-1", name: "Lint & Typecheck", type: "agent", agentId: "agent-owner-1",
      dependencies: [], description: null, toolNames: [], knowledgeBaseIds: [],
      status: "completed", issueId: null, issue: null, workProducts: [], startedAt: null, completedAt: null,
    },
  ],
  progress: { totalSteps: 2, pendingSteps: 0, runningSteps: 1, completedSteps: 1, failedSteps: 0, skippedSteps: 0 },
};

vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => {
    if (queryKey[0] === "missions" && queryKey[1] === "detail") return { data: sampleMission, isLoading: false, isFetching: false, error: null };
    if (queryKey[0] === "missions" && queryKey[1] === "workflowRuns") return { data: [sampleRun], isLoading: false, isFetching: false, error: null };
    if (queryKey[0] === "missions" && queryKey[1] === "activity") return { data: [], isLoading: false, isFetching: false, error: null };
    if (queryKey[0] === "agents") return { data: [{ id: "agent-owner-1", name: "Chief Planner" }], isLoading: false, isFetching: false, error: null };
    return { data: undefined, isLoading: false, isFetching: false, error: null };
  },
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("@/lib/router", () => ({
  useParams: () => ({ missionId: sampleMission.id }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { issuePrefix: "PW" }, canWrite: true }) }));
vi.mock("../context/DialogContext", () => ({ useDialog: () => ({ openNewMission: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../components/InlineEditor", () => ({ InlineEditor: ({ value }: { value?: string }) => <span>{value}</span> }));
vi.mock("../components/PageSkeleton", () => ({ PageSkeleton: () => <div /> }));
vi.mock("../components/MissionExecutionOverview", () => ({ MissionExecutionOverview: () => <div /> }));
vi.mock("../components/MissionIssueTree", () => ({ MissionIssueTree: () => <div /> }));
vi.mock("../components/MissionIssueInspector", () => ({ MissionIssueInspector: () => <div /> }));
vi.mock("../components/WorkflowDagPanel", () => ({ WorkflowDagPanel: () => <div /> }));
vi.mock("../components/MissionRevisionActions", () => ({ MissionRevisionActions: () => <div /> }));
vi.mock("../components/MissionRevisionStart", () => ({ MissionRevisionStart: () => <div /> }));

const writeText = vi.fn<(value: string) => Promise<void>>();
let host: HTMLDivElement;
let root: Root;

function ToastProbe({ onTitles }: { onTitles: (titles: string[]) => void }) {
  const { toasts } = useToast();
  onTitles(toasts.map((t) => t.title));
  return null;
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("mission-spec-export", () => {
  it("serializes YAML v1 brief with escaping and multiline blocks", () => {
    const yaml = formatMissionSpecYaml({ ...sampleMission, ownerAgentName: "Chief Planner" }, sampleRun);
    expect(yaml).toContain("formatVersion: 1\n");
    expect(yaml).toContain('title: "Release v4: YAML & Accessibility"');
    expect(yaml).toContain("objective: |-\n  Ship YAML spec copy: R4-07 # verify\n  Preserve zero raw hex");
    expect(yaml).toContain("owner:\n  agentId: agent-owner-1\n  name: Chief Planner");
    expect(yaml).toContain("workflow:\n  runId: run-42");
    expect(yaml).toContain("  progress: { total: 2, completed: 1, running: 1, failed: 0, pending: 0, skipped: 0 }");
    expect(yaml).toContain("    - name: Zero Raw Hex\n      mode: approval_gate");
    const parsed = YAML.parse(yaml) as Record<string, unknown>;
    expect(parsed.formatVersion).toBe(1);
    expect(parsed.id).toBe(sampleMission.id);
    expect(parsed.title).toBe(sampleMission.title);
    expect(parsed.objective).toBe(sampleMission.activeMissionPlan?.missionGoal);
    expect(escapeYamlScalar("true")).toBe('"true"');
    expect(escapeYamlScalar("42")).toBe('"42"');
    expect(escapeYamlScalar("a: b # c")).toBe('"a: b # c"');
    expect(escapeYamlScalar("safe-id_1")).toBe("safe-id_1");
  });

  it("serializes Markdown brief and selects active workflow run", () => {
    const md = formatMissionBriefMarkdown({ ...sampleMission, ownerAgentName: "Chief Planner" }, sampleRun);
    expect(md).toContain("# Release v4: YAML & Accessibility");
    expect(md).toContain("- **ID**: `mission-9f8e7d6c-1234`");
    expect(md).toContain("- **Owner**: Chief Planner (agent-owner-1)");
    expect(md).toContain("## Active Workflow");
    expect(md).toContain("- [completed] Lint & Typecheck (`s-1`)");
    expect(md).toContain("- Zero Raw Hex (approval_gate)");
    expect(pickActiveWorkflowRun([{ ...sampleRun, id: "r1", status: "completed" }, sampleRun])?.id).toBe("run-42");
  });

  it("falls back to execCommand when navigator.clipboard fails", async () => {
    writeText.mockRejectedValueOnce(new Error("denied"));
    const execSpy = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execSpy });
    expect(await copyTextToClipboard("formatVersion: 1\n")).toBe(true);
    expect(execSpy).toHaveBeenCalledWith("copy");

    writeText.mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(document, "execCommand", { configurable: true, value: undefined });
    expect(await copyTextToClipboard("formatVersion: 1\n")).toBe(false);
  });
});

describe("MissionDetail Copy Spec (YAML) & MissionExecutionRulesPanel", () => {
  it("copies YAML from header button with aria-live confirmation and toast feedback", async () => {
    let seenToasts: string[] = [];
    await act(async () => {
      root.render(
        <ToastProvider>
          <ToastProbe onTitles={(titles) => { seenToasts = titles; }} />
          <MissionDetail />
        </ToastProvider>,
      );
    });

    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy mission spec YAML"]');
    expect(copyBtn).toBeTruthy();
    expect(copyBtn?.type).toBe("button");

    await act(async () => { copyBtn!.click(); });

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]?.[0]).toContain("formatVersion: 1");
    expect(writeText.mock.calls[0]?.[0]).toContain("name: Chief Planner");
    const liveText = [...host.querySelectorAll<HTMLElement>('[role="status"][aria-live="polite"]')]
      .map((el) => el.textContent ?? "")
      .join(" ");
    expect(liveText).toContain("Copied mission spec YAML");
    expect(seenToasts).toContain("Copied mission spec (YAML)");
  });

  it("reports failure in aria-live without ToastProvider and renders empty rules panel", async () => {
    writeText.mockRejectedValueOnce(new Error("blocked"));
    Object.defineProperty(document, "execCommand", { configurable: true, value: undefined });

    await act(async () => { root.render(<MissionDetail />); });
    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Copy mission spec YAML"]')!;
    await act(async () => { copyBtn.click(); });
    const liveText = [...host.querySelectorAll<HTMLElement>('[role="status"][aria-live="polite"]')]
      .map((el) => el.textContent ?? "")
      .join(" ");
    expect(liveText).toContain("Failed to copy mission spec YAML");

    await act(async () => { root.render(<MissionExecutionRulesPanel plan={{ available: false }} />); });
    expect(host.textContent).toContain("No active mission execution plan yet");
  });
});
