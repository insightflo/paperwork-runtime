/** @vitest-environment jsdom */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowDefinitionEditorShell } from "../workflow-definition-editor-shell.js";
import { WorkflowRestoreDialog } from "../workflow-restore-dialog.js";
import {
  ActiveRunsTable,
  RecentRunsTable,
  formatTriggerSource,
  WorkflowRunDebugStrip,
  WorkflowRunDetailPanel,
  WorkflowRunDrawer,
  workflowRunDrawerActionsStyle,
  workflowRunOverlayBannerStyle,
} from "../workflow-runs.js";
import type { WorkflowSummary } from "../workflow-page-types.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 셸 테스트 범위는 대상 파일 3개다. 범위 밖 자식(마운트 시 fetch 하는 워크훅 패널,
// 자체 폼 컨트롤을 렌더하는 스텝 워크스페이스)이 단언을 오염하지 않게 고정한다.
// [S7-1 #1695] 두 패널은 각각 마운트 순번을 인스턴스 id 로 기억하는 상태 있는 목으로
// 바꾼다 — 셸이 준 key 로 마운트/재마운트(상태 초기화)되는지를 DOM 노드와 순번으로 검증한다.
// vi.mock 공장은 파일 최상단으로 끌어올려지므로 모듈 스코프 import 를 직접 쓸 수 없다:
// react 는 공장 안에서 동적으로 받고, 카운터는 vi.hoisted 로 올린다.
const panelMounts = vi.hoisted(() => ({ webhook: [] as string[], history: [] as string[] }));
vi.mock("../workflow-webhook-panel.js", async () => {
  const { createElement, useState } = await import("react");
  return {
    WorkflowWebhookPanel: ({ workflowId }: { workflowId: string }) => {
      const [instance] = useState(() => `#${panelMounts.webhook.push(workflowId)}`);
      return createElement("div", { "data-testid": "webhook-panel", "data-instance": instance, "data-workflow-id": workflowId });
    },
  };
});
vi.mock("../workflow-history-panel.js", async () => {
  const { createElement, useState } = await import("react");
  return {
    WorkflowHistoryPanel: ({ workflowId }: { workflowId: string }) => {
      const [instance] = useState(() => `#${panelMounts.history.push(workflowId)}`);
      return createElement("div", { "data-testid": "history-panel", "data-instance": instance, "data-workflow-id": workflowId });
    },
  };
});
vi.mock("../step-workspace-editor.js", () => ({
  GraphModeTabs: () => null,
  StepWorkspaceEditor: () => null,
}));

let root: Root | undefined;
let container: HTMLDivElement;

async function render(element: ReactElement) {
  if (!root) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => root!.render(element));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
});

const noop = (): void => {};

const archivedWorkflow: WorkflowSummary = {
  id: "wf-archived",
  name: "Archived flow",
  description: "Old flow",
  status: "archived",
  steps: [],
};

const shellFor = (workflow: WorkflowSummary): ReactElement => (
  <WorkflowDefinitionEditorShell
    railCollapsed={false}
    onRailCollapsedChange={noop}
    visibleItems={[]}
    workflows={[]}
    editingWorkflow={workflow}
    editingWorkflowPending={false}
    editStepMode="form"
    onActionModeChange={noop}
    editingName="Nightly digest"
    onEditingNameChange={noop}
    editingDescription=""
    onEditingDescriptionChange={noop}
    editingStatus="paused"
    onEditingStatusChange={noop}
    editingSchedule=""
    onEditingScheduleChange={noop}
    editingTimezone=""
    onEditingTimezoneChange={noop}
    editingProjectId=""
    onEditingProjectIdChange={noop}
    editingMaxDailyRuns=""
    onEditingMaxDailyRunsChange={noop}
    editingTriggerLabels=""
    onEditingTriggerLabelsChange={noop}
    projects={[]}
    inspectedRunId={null}
    inspectedRunSummary={null}
    inspectedRunDetail={{ loading: false, error: null, data: null }}
    runDrawerMode="closed"
    onCloseRunOverlay={noop}
    onViewRunRow={noop}
    editingWorkflowRunDebugSummary={null}
    editingSteps={[]}
    onEditingStepsChange={noop}
    onWorkspaceModeChange={noop}
    editJsonText="[]"
    onEditJsonTextChange={noop}
    onJsonError={noop}
    runOverlaySteps={undefined}
    editingFlowInputsText=""
    editingFlowEnvVariablesText=""
    editingTestInputPresetsText=""
    availableTools={[]}
    availableToolGrants={[]}
    renderGraphEditor={() => <div />}
    onSelectWorkflow={noop}
    onRunWorkflow={noop}
    onSaveEdit={noop}
    onCancelEdit={noop}
    onToggleStatus={noop}
    onDeleteWorkflow={noop}
  />
);

const shellElement = shellFor({ ...archivedWorkflow, status: "paused", name: "Nightly digest" });

describe("Workflow subcomponent accessibility", () => {
  it("labels every editor shell form control and types every button", async () => {
    await render(shellElement);
    const controls = [...container.querySelectorAll("input, select, textarea")];
    expect(controls).toHaveLength(8);
    const expectedLabels = new Set([
      "Workflow name",
      "Description",
      "Status",
      "Schedule (cron)",
      "Timezone",
      "Project",
      "Max Daily Runs",
      "Trigger Labels",
    ]);
    const actualLabels = new Set<string>();
    for (const control of controls) {
      const label = control.getAttribute("aria-label")?.trim() ?? "";
      expect(label).toBeTruthy();
      actualLabels.add(label);
    }
    expect(actualLabels).toEqual(expectedLabels);
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(["button", "submit"]).toContain(button.getAttribute("type"));
      if (!button.textContent?.trim()) {
        expect(button.getAttribute("aria-label")?.trim()).toBeTruthy();
      }
    }
    expect(container.textContent).toContain("Run");
    expect(container.textContent).toContain("보관");
  });

  it("keeps the restore dialog announced with typed, named buttons", async () => {
    await render(
      <WorkflowRestoreDialog workflow={archivedWorkflow} onCancel={noop} onConfirm={noop} />,
    );
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    const labelledBy = dialog?.getAttribute("aria-labelledby") ?? "";
    expect(document.getElementById(labelledBy)?.textContent).toContain("Restore archived workflow");
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual([
      "Cancel",
      "Restore as reusable",
      "Restore as manual",
    ]);
    for (const button of buttons) {
      expect(button.getAttribute("type")).toBe("button");
      expect(button.textContent?.trim()).toBeTruthy();
    }
    expect(container.querySelectorAll("input, select, textarea")).toHaveLength(0);
  });

  it("keeps the runs barrel a pure re-export surface", () => {
    for (const exportValue of [WorkflowRunDebugStrip, WorkflowRunDetailPanel, ActiveRunsTable, RecentRunsTable, WorkflowRunDrawer]) {
      expect(typeof exportValue).toBe("function");
    }
    expect(typeof formatTriggerSource).toBe("function");
    expect(formatTriggerSource(undefined)).toBe("unknown");
    expect(formatTriggerSource("schedule")).toBe("cron");
    expect(typeof workflowRunDrawerActionsStyle).toBe("object");
    expect(typeof workflowRunOverlayBannerStyle).toBe("object");
  });
});

describe("Workflow editor shell panel keys (S7-1 #1695)", () => {
  const firstWorkflow: WorkflowSummary = { ...archivedWorkflow, id: "wf-first", status: "paused", name: "Nightly digest" };
  const secondWorkflow: WorkflowSummary = { ...archivedWorkflow, id: "wf-second", status: "paused", name: "Morning brief" };

  it("renders both identity-bound panels without a React duplicate-key warning", async () => {
    const errors: unknown[][] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args); });
    try {
      // 첫 마운트와 갱신(다른 워크플로로 전환) 모두에서 키 충돌 경고가 없어야 한다.
      await render(shellFor(firstWorkflow));
      await render(shellFor(secondWorkflow));
    } finally {
      errorSpy.mockRestore();
    }
    const messages = errors.map((args) => args.map(String).join(" "));
    expect(messages.filter((message) => message.includes("same key"))).toEqual([]);
  });

  it("remounts both panels when the workflow changes — one panel each, state reset", async () => {
    panelMounts.webhook.length = 0;
    panelMounts.history.length = 0;
    await render(shellFor(firstWorkflow));
    // 패널은 각각 하나씩이다 — 중복 key 로 인한 복제/유실이 없다.
    expect(container.querySelectorAll('[data-testid="webhook-panel"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="history-panel"]')).toHaveLength(1);
    const webhookFirst = container.querySelector('[data-testid="webhook-panel"]');
    const historyFirst = container.querySelector('[data-testid="history-panel"]');
    expect(webhookFirst?.getAttribute("data-workflow-id")).toBe("wf-first");
    expect(historyFirst?.getAttribute("data-workflow-id")).toBe("wf-first");
    expect(webhookFirst?.getAttribute("data-instance")).toBe("#1");
    expect(historyFirst?.getAttribute("data-instance")).toBe("#1");

    // 같은 워크플로(같은 id)로 다시 그리면 패널은 재마운트되지 않는다 — DOM 노드와 상태가 유지된다.
    await render(shellFor({ ...firstWorkflow, name: "Nightly digest renamed" }));
    expect(container.querySelector('[data-testid="webhook-panel"]')).toBe(webhookFirst);
    expect(container.querySelector('[data-testid="history-panel"]')).toBe(historyFirst);
    expect(webhookFirst?.getAttribute("data-instance")).toBe("#1");
    expect(historyFirst?.getAttribute("data-instance")).toBe("#1");

    // 워크플로가 바뀌면 두 패널 모두 재마운트된다 — 새 DOM 노드, 새 인스턴스 순번(상태 초기화), 옛 노드 제거.
    await render(shellFor(secondWorkflow));
    expect(container.querySelectorAll('[data-testid="webhook-panel"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="history-panel"]')).toHaveLength(1);
    const webhookSecond = container.querySelector('[data-testid="webhook-panel"]');
    const historySecond = container.querySelector('[data-testid="history-panel"]');
    expect(webhookSecond).not.toBe(webhookFirst);
    expect(historySecond).not.toBe(historyFirst);
    expect(webhookFirst?.isConnected).toBe(false);
    expect(historyFirst?.isConnected).toBe(false);
    expect(webhookSecond?.getAttribute("data-workflow-id")).toBe("wf-second");
    expect(historySecond?.getAttribute("data-workflow-id")).toBe("wf-second");
    expect(webhookSecond?.getAttribute("data-instance")).toBe("#2");
    expect(historySecond?.getAttribute("data-instance")).toBe("#2");
  });
});
