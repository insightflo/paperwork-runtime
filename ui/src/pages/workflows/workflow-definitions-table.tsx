import { Fragment, lazy, Suspense, useEffect, useRef, useState, type JSX } from "react";
import { Workflow } from "lucide-react";
import { EmptyState } from "../../components/EmptyState";
import { EMPTY_STATE_PRESETS } from "../../components/onboarding/empty-state-presets";
import { buildManualRunFeedback, findNewRunId, manualRunUnavailableMessage } from "./run-feedback.js";
import { WorkflowRunDialog } from "./workflow-run-dialog.js";
import type { WorkflowRunSubmission } from "./workflow-run-inputs.js";
import type { WorkflowRunDrawerMode } from "./workflow-runs.js";
import { jsonToSteps, stepsToJson, type StepDraft } from "./step-draft.js";
import { applyStepRunsToGraphSteps, buildWorkflowGraphDefinitionNavigator, buildWorkflowGraphRunDebugSummary, type WorkflowGraphNavigatorFilter } from "./workflow-graph.js";
import type { CreateParentIssuePolicy } from "./workflow-parent-policy.js";
import type { StepEditorMode, ProjectOption, LabelOption, WorkflowToolOption, WorkflowToolGrant, WorkflowOverviewData, WorkflowRestoreKind, WorkflowRunSummary } from "./workflow-page-types.js";
import { createCompanyLabel, usePluginAction, useWorkflowRunDetail } from "./workflow-page-api.js";
import { filterRunsForWorkflows } from "./workflow-filters.js";
import { WorkflowDefinitionList } from "./workflow-definition-list.js";
import { WorkflowRestoreDialog } from "./workflow-restore-dialog.js";
import { buildWorkflowDefinitionEditDraft, emptyWorkflowDefinitionEditDraft, type WorkflowDefinitionEditDraft } from "./workflow-definition-edit-draft.js";
import { buildWorkflowDefinitionEditPatch } from "./workflow-definition-edit-patch.js";
export { WorkflowDashboardWidget, WorkflowSidebarLink } from "./workflow-sidebar-and-widget.js";
import { WorkflowDefinitionEditorShell } from "./workflow-definition-editor-shell.js";
import type { WorkflowHistoryRestorePending, WorkflowHistoryRestoredDefinition } from "./workflow-history-panel.js";
import type { StepWorkspaceGraphEditorProps } from "./step-workspace-editor.js";

/** [S7-1 R1 커밓 B] 복원마다 하나씩 남는 잠금 레코드 — 확인 클릭부터 복원된 행이 초안에 들어오거나
 *   그 요청이 거절될 때까지 산다. requestId 로 "그 요청"의 끝만 이 레코드를 지운다. */
type HistoryRestoreLockRecord = { workflowId: string; requestId: number };

// graph-editor UI 묶음은 무거우므로 편집기를 처음 열 때 로드한다(lazy 경계).
const LazyWorkflowGraphEditor = lazy(async () => ({ default: (await import("./graph-editor/WorkflowGraphEditor.js")).renderWorkflowGraphEditor }));
function renderLazyWorkflowGraphEditor(props: StepWorkspaceGraphEditorProps): JSX.Element {
  return <Suspense fallback={null}><LazyWorkflowGraphEditor {...props} /></Suspense>;
}

export { jsonToSteps, stepsToJson };

const WORKFLOW_DEFINITIONS_COCKPIT_CSS = `
.workflow-definitions-cockpit #wf-editor {
  border: 1px solid var(--border) !important; border-radius: 12px !important;
  background: var(--card) !important; overflow: hidden;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.88), 0 1px 2px rgba(15,23,42,0.05) !important;
}
.dark .workflow-definitions-cockpit #wf-editor {
  background: var(--card) !important;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.07), 0 10px 28px rgba(0,0,0,0.36) !important;
}
.workflow-definitions-cockpit #wf-rail button:has(strong) {
  --background: var(--card); border-radius: 10px !important; padding: 10px !important;
  transition: background-color 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
}
@media (hover: hover) {
  .workflow-definitions-cockpit #wf-rail button:has(strong):hover {
    background: var(--pw-cobalt-soft) !important; border-color: var(--pw-cobalt-glow) !important;
  }
  .dark .workflow-definitions-cockpit #wf-rail button:has(strong):hover {
    background: var(--pw-cobalt-soft) !important; border-color: var(--pw-cobalt-glow) !important;
  }
}
.workflow-definitions-cockpit #wf-rail button[style*="#22c55e"]:has(strong) {
  background: var(--pw-cobalt-soft) !important; border-color: var(--pw-cobalt-glow) !important;
  box-shadow: inset 2px 0 0 var(--pw-cobalt);
}
.dark .workflow-definitions-cockpit #wf-rail button[style*="#22c55e"]:has(strong) {
  background: var(--pw-cobalt-soft) !important; border-color: var(--pw-cobalt-glow) !important;
  box-shadow: inset 2px 0 0 var(--pw-cobalt);
}
.workflow-definitions-cockpit #wf-editor input:not([type="checkbox"]):not([type="radio"]),
.workflow-definitions-cockpit #wf-editor select,
.workflow-definitions-cockpit #wf-editor textarea {
  border: 1px solid var(--border) !important; border-radius: 8px !important;
  background: var(--background) !important; color: var(--foreground) !important;
  min-height: 28px; font-size: 12px !important;
}
.workflow-definitions-cockpit #wf-editor input:not([type="checkbox"]):not([type="radio"]):focus,
.workflow-definitions-cockpit #wf-editor select:focus,
.workflow-definitions-cockpit #wf-editor textarea:focus {
  border-color: var(--pw-cobalt) !important; box-shadow: 0 0 0 2px var(--pw-cobalt-soft) !important; outline: none !important;
}
.dark .workflow-definitions-cockpit #wf-editor input:not([type="checkbox"]):not([type="radio"]):focus,
.dark .workflow-definitions-cockpit #wf-editor select:focus,
.dark .workflow-definitions-cockpit #wf-editor textarea:focus {
  border-color: var(--pw-cobalt) !important; box-shadow: 0 0 0 2px var(--pw-cobalt-soft) !important;
}
.workflow-definitions-cockpit #wf-editor > div:last-child > div:first-child button {
  border-radius: 8px !important; min-height: 28px; font-size: 12px !important;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.workflow-definition-list-cockpit > div { gap: 6px !important; }
.workflow-definition-list-cockpit > div > div {
  border: 1px solid var(--border) !important; border-radius: 12px !important;
  background: var(--card) !important; padding: 10px 12px !important;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.82), 0 1px 2px rgba(15,23,42,0.04);
  transition: border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
}
.dark .workflow-definition-list-cockpit > div > div {
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.06), 0 6px 18px rgba(0,0,0,0.24);
}
@media (hover: hover) {
  .workflow-definition-list-cockpit > div > div:hover {
    border-color: var(--pw-cobalt-glow) !important; background: var(--pw-cobalt-soft) !important;
  }
  .dark .workflow-definition-list-cockpit > div > div:hover {
    border-color: var(--pw-cobalt-glow) !important; background: var(--pw-cobalt-soft) !important;
  }
}
.workflow-definition-list-cockpit button {
  border-radius: 8px !important; min-height: 28px; font-size: 12px !important;
}
`;

function noticeClass(tone: "error" | "info" | "success"): string {
  if (tone === "error") {
    return "rounded-md border border-rose-300/70 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/10 dark:text-rose-300";
  }
  if (tone === "success") {
    return "rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/10 dark:text-emerald-300";
  }
  return "rounded-md border border-cyan-600/25 bg-cyan-500/10 px-2.5 py-1.5 text-xs text-cyan-700 dark:border-cyan-400/25 dark:bg-cyan-400/10 dark:text-cyan-300";
}

export function DefinitionsTable({
  workflows,
  companyId,
  refreshOverview,
  refreshOverviewStrict,
  projects,
  labels,
  refreshLabels,
  activeRuns,
  recentRuns,
  onManualRunStarted,
  highlightedRunId,
  onAbortRun,
  navigatorSearch,
  onEditingWorkflowChange,
  availableTools,
  availableToolGrants,
}: {
  workflows: WorkflowOverviewData["workflows"];
  companyId: string;
  refreshOverview: () => Promise<void>;
  /** [S7-1 R1] 이력 복원 흐름 전용 거절 갱신 — 실패 안내·저장 잠금 유지 판정에 실패 전달이
   *   필요하다. 없으면(테스트 하네스 등) refreshOverview 로 대체한다. */
  refreshOverviewStrict?: () => Promise<void>;
  projects: ProjectOption[];
  labels: LabelOption[];
  refreshLabels: () => Promise<LabelOption[]>;
  activeRuns: WorkflowOverviewData["activeRuns"];
  recentRuns: WorkflowOverviewData["recentRuns"];
  onManualRunStarted: (runId: string | null) => void;
  highlightedRunId: string | null;
  onAbortRun: (runId: string) => void;
  navigatorSearch: string;
  onEditingWorkflowChange?: (workflowId: string | null) => void;
  availableTools: WorkflowToolOption[];
  availableToolGrants: WorkflowToolGrant[];
}): JSX.Element {
  const updateWorkflow = usePluginAction("update-workflow");
  const deleteWorkflow = usePluginAction("delete-workflow");
  const runWorkflow = usePluginAction("start-workflow");
  const [editingWorkflowId, setEditingWorkflowId] = useState<string | null>(null);
  const [railCollapsed, setRailCollapsed] = useState<boolean>(true);
  const [editingName, setEditingName] = useState<string>("");
  const [editingDescription, setEditingDescription] = useState<string>("");
  const [editingStatus, setEditingStatus] = useState<string>("active");
  const [editingTriggerLabels, setEditingTriggerLabels] = useState<string>("");
  const [editingLabelIds, setEditingLabelIds] = useState<string[]>([]);
  const [showNewLabelForm, setShowNewLabelForm] = useState<boolean>(false);
  const [newLabelName, setNewLabelName] = useState<string>("");
  const [newLabelColor, setNewLabelColor] = useState<string>("#6366f1");
  const [creatingLabel, setCreatingLabel] = useState<boolean>(false);
  const [editingSchedule, setEditingSchedule] = useState<string>("");
  const [editingMaxDailyRuns, setEditingMaxDailyRuns] = useState<string>("");
  const [editingTimezone, setEditingTimezone] = useState<string>("Asia/Seoul");
  const [editingProjectId, setEditingProjectId] = useState<string>("");
  const [editingCreateParentIssuePolicy, setEditingCreateParentIssuePolicy] = useState<CreateParentIssuePolicy>("when_multiple_steps");
  const [editingSteps, setEditingSteps] = useState<StepDraft[]>([]);
  const [editStepMode, setEditStepMode] = useState<StepEditorMode>("graph");
  const [editJsonText, setEditJsonText] = useState("");
  const [editingFlowInputsText, setEditingFlowInputsText] = useState("[]");
  const [editingFlowEnvVariablesText, setEditingFlowEnvVariablesText] = useState("[]");
  const [editingTestInputPresetsText, setEditingTestInputPresetsText] = useState("[]");
  const [pendingWorkflowId, setPendingWorkflowId] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<WorkflowOverviewData["workflows"][number] | null>(null);
  const [runTarget, setRunTarget] = useState<WorkflowOverviewData["workflows"][number] | null>(null);
  const [tableError, setTableError] = useState<string>("");
  const [tableNotice, setTableNotice] = useState<{ tone: "info" | "success"; message: string } | null>(null);
  // [S7-1 U3] 이력 복원 추적 — 완료 후 초안을 새 행으로 채우고, 갱신 실패 시 잠금을 유지한다.
  const [historyRestorePending, setHistoryRestorePending] = useState<WorkflowHistoryRestorePending | null>(null);
  // [S7-1 R1 커밓 B] 복원 잠금 레코드(워크플로별) — pendingWorkflowId 와 달리 복원 흐름 전용이고
  //   요청 번호로 해제된다. 사용자가 갈아타도 남는다(돌아오면 표가 스스로 다시 갱신한다).
  const [historyRestoreLocks, setHistoryRestoreLocks] = useState<HistoryRestoreLockRecord[]>([]);
  const historyRestoreRequestSeqRef = useRef(0);
  // [S7-1 R1 커밓 B] 늦은 완료가 바뀐 회사에 반영되지 않게 하는 현재 회사 참조.
  const companyIdRef = useRef(companyId);
  companyIdRef.current = companyId;
  // [S7-1 R1 커밓 B] 마지막으로 편집하던 워크플로 — "사용자가 (다시) 들어왔다"를 판정한다.
  const previousEditingWorkflowIdRef = useRef<string | null>(null);
  // [S7-1 U3] 정상 저장 후 열려 있는 이력 목록을 다시 불러온다(패널이 토큰 변화를 본다).
  const [historyReloadToken, setHistoryReloadToken] = useState(0);
  const [graphShellDismissed, setGraphShellDismissed] = useState<boolean>(false);
  const [runDrawerMode, setRunDrawerMode] = useState<WorkflowRunDrawerMode>("closed");
  const [inspectedRunId, setInspectedRunId] = useState<string | null>(null);
  const navigatorFilter: WorkflowGraphNavigatorFilter = "all";
  const inspectedRunDetail = useWorkflowRunDetail(inspectedRunId);

  function clearTableFeedback(): void {
    setTableError("");
    setTableNotice(null);
  }

  function applyEditDraft(draft: WorkflowDefinitionEditDraft): void {
    setEditingName(draft.name);
    setEditingDescription(draft.description);
    setEditingStatus(draft.status);
    setEditingTriggerLabels(draft.triggerLabels);
    setEditingLabelIds(draft.labelIds);
    setShowNewLabelForm(draft.showNewLabelForm);
    setNewLabelName(draft.newLabelName);
    setNewLabelColor(draft.newLabelColor);
    setEditingSchedule(draft.schedule);
    setEditingMaxDailyRuns(draft.maxDailyRuns);
    setEditingTimezone(draft.timezone);
    setEditingProjectId(draft.projectId);
    setEditingCreateParentIssuePolicy(draft.createParentIssuePolicy);
    setEditingSteps(draft.steps);
    setEditStepMode(draft.stepMode);
    setEditJsonText(draft.jsonText);
    setEditingFlowInputsText(draft.flowInputsText);
    setEditingFlowEnvVariablesText(draft.flowEnvVariablesText);
    setEditingTestInputPresetsText(draft.testInputPresetsText);
  }

  function beginEdit(workflow: WorkflowOverviewData["workflows"][number]): void {
    clearTableFeedback();
    setGraphShellDismissed(false);
    setRunDrawerMode("closed");
    setInspectedRunId(null);
    setEditingWorkflowId(workflow.id);
    onEditingWorkflowChange?.(workflow.id);
    applyEditDraft(buildWorkflowDefinitionEditDraft(workflow));
  }

  function cancelEdit(): void {
    setGraphShellDismissed(true);
    setEditingWorkflowId(null);
    onEditingWorkflowChange?.(null);
    applyEditDraft(emptyWorkflowDefinitionEditDraft());
    setRunDrawerMode("closed");
    setInspectedRunId(null);
    clearTableFeedback();
  }

  /** [S7-1 R1 커밓 B] 이력 패널의 복원 확인 클릭 — 이 요청의 레코드를 만들고 클릭부터 저장을
   *   잠근다. 반환값은 요청 번호(패널이 거절 콜백에 되돌려준다 — 그 요청의 잠금만 해제된다). */
  function onHistoryRestoreSubmitted(): number {
    const workflowId = editingWorkflowId;
    const requestId = ++historyRestoreRequestSeqRef.current;
    if (workflowId) {
      setHistoryRestoreLocks((previous) => [...previous, { workflowId, requestId }]);
      setTableError("");
    }
    return requestId;
  }

  /** [S7-1 R1 커밓 B] 복원 성공 — 이 요청의 잠금은 복원된 행이 초안에 들어올 때까지 유지된다.
   *   갱신을 기다린 뒤 효과가 새 행으로 초안을 채운다. 갱신이 실패하면 안내로 알리고 잠금을 유지한다
   *   (돌아오면 표가 스스로 다시 갱신한다 — 잠금에는 항상 출구가 있다). 패널이 이미 바뀌었어도 이
   *   함수는 늦은 완료로 불릴 수 있으므로 회사가 바뀌었으면 무시한다. */
  async function onHistoryRestored(restored: WorkflowHistoryRestoredDefinition): Promise<void> {
    if (companyIdRef.current !== companyId) return; // 회사가 바뀌었다 — 옛 회사의 완료는 무시한다.
    setTableError("");
    let refreshFailedMessage: string | null = null;
    try {
      // [S7-1 U2] 이 호출이 돌아오면 그 호출 이후에 요청된 데이터가 완료돼 있다.
      // [S7-1 R1] 거절 갱신 — refreshOverview 는 이제 거절하지 않는다(기존 호출자 계약).
      await (refreshOverviewStrict ?? refreshOverview)();
    } catch (error) {
      refreshFailedMessage = error instanceof Error ? error.message : String(error);
    }
    // 옛 클로저 행의 updatedAt 를 마커로 남긴다 — 효과는 복원 이후에 로드된 행만 받는다.
    const rowBefore = workflows.find((workflow) => workflow.id === restored.workflowId);
    setHistoryRestorePending({
      companyId,
      workflowId: restored.workflowId,
      name: restored.name,
      status: restored.status,
      rowUpdatedAt: (rowBefore as Record<string, unknown> | undefined)?.updatedAt ?? null,
    });
    if (refreshFailedMessage !== null) {
      setTableNotice({
        tone: "info",
        message: `${restored.name} 복원은 성공했습니다. 화면 갱신에 실패해 저장이 잠겨 있습니다 — 페이지를 다시 불러와 주세요. (${refreshFailedMessage})`,
      });
    }
  }

  /** [S7-1 R1 커밓 B] 복원 거절 — 그 요청의 레코드만 해제한다(다른 진행 중 복원의 잠금을 건드리지
   *   않는다). 취소는 제출 전이므로 레코드가 없다. */
  function onHistoryRestoreRefused(requestId?: number): void {
    if (requestId === undefined) return;
    setHistoryRestoreLocks((previous) => previous.filter((record) => record.requestId !== requestId));
  }

  useEffect(() => {
    if (editingWorkflowId || workflows.length === 0) return;
    beginEdit(workflows[0]!);
  }, [editingWorkflowId, workflows]);

  useEffect(() => {
    if (editingWorkflowId && !workflows.some((w) => w.id === editingWorkflowId)) {
      setGraphShellDismissed(false);
      setEditingWorkflowId(null);
      // [S7-1 U3] 행이 목록을 벗어나면 남은 복원 저장 잠금도 함께 해제한다(대기 중 추적은
      // historyRestorePending 효과가 안내와 함께 정리한다).
      setPendingWorkflowId(null);
      onEditingWorkflowChange?.(null);
    }
  }, [editingWorkflowId, onEditingWorkflowChange, workflows]);

  // [S7-1 R1 커밋 B] 회사 전환 — 복원 추적(레코드·대기)을 모두 버린다. 옛 회사의 늦은 완료는
  //   onHistoryRestored 의 ref 가드와 아래 두 효과의 pending.companyId 가드가 조용히 무시한다.
  useEffect(() => {
    setHistoryRestoreLocks([]);
    setHistoryRestorePending(null);
  }, [companyId]);

  // [S7-1 U3] 복원 완료 후 초안 반영 — beginEdit 은 옛 클로저 행만 보므로, 갱신이 끝난 뒤
  // 이 효과가 “복원 이후에 로드된 행”(updatedAt 마커가 다른 행)만 초안에 넣는다.
  // [S7-1 R1 커밋 B] 사용자가 다른 워크플로를 보고 있으면 초안을 대체하지 않고 잠금만 유지한다 —
  //   돌아오면 레일의 beginEdit 과 이 효과가 새 행으로 초안을 채우고 잠금을 끝낸다.
  useEffect(() => {
    const pending = historyRestorePending;
    if (!pending) return;
    if (pending.companyId !== companyId) {
      // 다른 회사 시절의 늦은 완료 — 이 회사의 화면에 반영하지 않는다.
      setHistoryRestorePending(null);
      return;
    }
    const row = workflows.find((workflow) => workflow.id === pending.workflowId);
    if (!row) {
      // 갱신된 목록에 없다 — 복원된 상태가 표시 중인 목록 밖으로 옮긴 경우다. 잠금을 풀고(행이
      // 목록에 없으니 초안이 채워질 일도 없다) 안내는 편집기가 기존 동작(첫 행으로 이동하거나
      // 닫힘 — auto-open 효과가 beginEdit 으로 피드백을 지운다)을 마친 뒤의 재실행에서 남긴다.
      setHistoryRestoreLocks((previous) => previous.filter((record) => record.workflowId !== pending.workflowId));
      if (editingWorkflowId === pending.workflowId) return;
      setHistoryRestorePending(null);
      const listLabel = pending.status.trim().toLowerCase() === "archived" ? "보관" : "활성";
      setTableNotice({ tone: "success", message: `${pending.name} 복원이 완료되어 ${listLabel} 목록으로 이동했습니다.` });
      return;
    }
    if (((row as Record<string, unknown>).updatedAt ?? null) === (pending.rowUpdatedAt ?? null)) {
      return; // 아직 복원 이전에 로드된 행이다 — 복원 이후에 로드된 행만 받는다.
    }
    if (editingWorkflowId !== pending.workflowId) {
      // 복원된 행은 도착했지만 사용자가 다른 워크플로를 보고 있다 — 이 초안을 덮어쓰지 않는다.
      return;
    }
    setHistoryRestorePending(null);
    setHistoryRestoreLocks((previous) => previous.filter((record) => record.workflowId !== pending.workflowId));
    beginEdit(row);
    setTableNotice({ tone: "success", message: "복원되었습니다." });
    // beginEdit 은 매 렌더마다 새 함수지만 이 효과의 진행 분기는 pending 을 먼저 지우므로
    // 재실행은 멱등이다.
  }, [historyRestorePending, workflows, editingWorkflowId, companyId, beginEdit]);

  // [S7-1 R1 커밋 B] 복원된 행이 아직 도착하지 않은 워크플로로 (다시) 들어오면 표가 스스로 다시
  //   갱신한다 — 잠금에는 항상 출구가 있어야 한다. 이미 보고 있던 실패는 재진입이 아니므로 자동으로
  //   재시도하지 않는다(무한 재시도 금지). 갱신이 실패해 상태가 바뀌지 않으면 이 효과는 다시 실행되지
  //   않는다(workflows 가 바뀌지 않는다).
  useEffect(() => {
    const previousEditingWorkflowId = previousEditingWorkflowIdRef.current;
    previousEditingWorkflowIdRef.current = editingWorkflowId;
    const pending = historyRestorePending;
    if (!pending) return;
    if (pending.companyId !== companyId) return;
    if (editingWorkflowId !== pending.workflowId) return; // 그 워크플로를 보고 있지 않다.
    const row = workflows.find((workflow) => workflow.id === pending.workflowId);
    if (!row) return; // 목록 밖 — 위 효과가 정리한다.
    if (((row as Record<string, unknown>).updatedAt ?? null) !== (pending.rowUpdatedAt ?? null)) {
      return; // 새 행이 도착했다 — 위 효과가 초안을 채우고 잠금을 끝낸다.
    }
    if (previousEditingWorkflowId === editingWorkflowId) return; // 재진입이 아니다.
    void (refreshOverviewStrict ?? refreshOverview)().catch(() => undefined);
  }, [historyRestorePending, editingWorkflowId, workflows, companyId, refreshOverview, refreshOverviewStrict]);

  function switchEditingStepMode(nextMode: StepEditorMode): void {
    if (nextMode === editStepMode) return;
    setTableError("");
    if (nextMode === "json") {
      setEditJsonText(JSON.stringify(stepsToJson(editingSteps), null, 2));
      setEditStepMode(nextMode);
      return;
    }
    if (editStepMode === "json") {
      try {
        const parsed = JSON.parse(editJsonText) as unknown;
        if (!Array.isArray(parsed)) {
          setTableError("steps는 JSON 배열이어야 합니다.");
          return;
        }
        setEditingSteps(jsonToSteps(parsed as WorkflowOverviewData["workflows"][number]["steps"]));
      } catch (error) {
        setTableError(`JSON 파싱 실패: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    setEditStepMode(nextMode);
  }

  async function onSaveEdit(workflowId: string): Promise<void> {
    const nextName = editingName.trim();
    if (!nextName) {
      setTableError("name은 필수입니다.");
      return;
    }

    setPendingWorkflowId(workflowId);
    setTableError("");
    try {
      const patchResult = buildWorkflowDefinitionEditPatch({
        name: nextName,
        description: editingDescription,
        status: editingStatus,
        triggerLabels: editingTriggerLabels,
        labelIds: editingLabelIds,
        schedule: editingSchedule,
        maxDailyRuns: editingMaxDailyRuns,
        timezone: editingTimezone,
        projectId: editingProjectId,
        createParentIssuePolicy: editingCreateParentIssuePolicy,
        editStepMode,
        editJsonText,
        editingSteps,
        currentLegacyMetadata: workflows.find((workflow) => workflow.id === workflowId)?.legacyMetadata,
        flowInputsText: editingFlowInputsText,
        flowEnvVariablesText: editingFlowEnvVariablesText,
        testInputPresetsText: editingTestInputPresetsText,
      });
      if ("error" in patchResult) {
        setTableError(patchResult.error);
        return;
      }
      const { patch } = patchResult;
      await updateWorkflow({
        companyId,
        workflowId,
        id: workflowId,
        patch,
        ...patch,
      });
      await refreshOverview();
      setTableNotice({ tone: "success", message: "저장되었습니다." });
      // [S7-1 U3] 정상 저장 후 열려 있는 이력 목록은 다시 로드된다(토큰 상승).
      setHistoryReloadToken((token) => token + 1);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setTableError(`수정 실패: ${message}`);
    } finally {
      setPendingWorkflowId(null);
    }
  }

  async function onCreateLabelForEditForm(): Promise<void> {
    const name = newLabelName.trim();
    if (!name) {
      setTableError("새 레이블 이름을 입력하세요.");
      return;
    }
    if (!companyId.trim()) {
      setTableError("companyId가 없어 레이블을 생성할 수 없습니다.");
      return;
    }

    setTableError("");
    setCreatingLabel(true);
    try {
      const created = await createCompanyLabel(companyId, name, newLabelColor);
      const nextLabels = await refreshLabels();
      const createdId = nextLabels.find((label) => label.id === created.id)?.id ?? created.id;
      setEditingLabelIds((prev) => (prev.includes(createdId) ? prev : [...prev, createdId]));
      setNewLabelName("");
      setNewLabelColor("#6366f1");
      setShowNewLabelForm(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setTableError(`레이블 생성 실패: ${message}`);
    } finally {
      setCreatingLabel(false);
    }
  }

  async function onDeleteWorkflow(workflow: WorkflowOverviewData["workflows"][number]): Promise<void> {
    const accepted = typeof window !== "undefined"
      ? window.confirm(`"${workflow.name}" 워크플로를 보관할까요?`)
      : true;
    if (!accepted) {
      return;
    }

    setPendingWorkflowId(workflow.id);
    setTableError("");
    try {
      await deleteWorkflow({
        companyId,
        workflowId: workflow.id,
        id: workflow.id,
        status: "archived",
      });
      if (editingWorkflowId === workflow.id) {
        cancelEdit();
      }
      await refreshOverview();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setTableError(`삭제 실패: ${message}`);
    } finally {
      setPendingWorkflowId(null);
    }
  }

  async function onToggleStatus(workflow: WorkflowOverviewData["workflows"][number]): Promise<void> {
    const normalized = workflow.status.trim().toLowerCase();
    if (normalized !== "active" && normalized !== "paused") {
      return;
    }

    const nextStatus = normalized === "active" ? "paused" : "active";
    setPendingWorkflowId(workflow.id);
    setTableError("");
    try {
      await updateWorkflow({
        companyId,
        workflowId: workflow.id,
        id: workflow.id,
        patch: { status: nextStatus },
        status: nextStatus,
      });
      await refreshOverview();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setTableError(`status 변경 실패: ${message}`);
    } finally {
      setPendingWorkflowId(null);
    }
  }

  function onRunWorkflow(workflow: WorkflowOverviewData["workflows"][number]): void {
    const normalizedStatus = workflow.status.trim().toLowerCase();
    if (normalizedStatus !== "active") {
      setTableError("");
      setTableNotice({ tone: "info", message: manualRunUnavailableMessage(normalizedStatus) });
      onManualRunStarted(null);
      return;
    }

    clearTableFeedback();
    setRunTarget(workflow);
  }

  async function submitRun(submission: WorkflowRunSubmission): Promise<void> {
    if (!runTarget) return;
    const workflow = runTarget;
    const beforeRunIds = new Set([...activeRuns, ...recentRuns].map((run) => run.id));
    setPendingWorkflowId(workflow.id);
    let result: Record<string, unknown> | null | undefined;
    try {
      result = await runWorkflow({ companyId, workflowId: workflow.id, ...submission }) as typeof result;
    } finally {
      setPendingWorkflowId(null);
    }
    // Only the POST above may reject back to the form. A created run is never retried for a refresh error.
    setRunTarget(null);
    try {
      const runId = typeof result?.runId === "string" ? result.runId : typeof result?.id === "string" ? result.id : null;
      const highlightedRunId = findNewRunId(beforeRunIds, runId, activeRuns, recentRuns);
      onManualRunStarted(highlightedRunId);
      setTableNotice({
        tone: "success",
        message: buildManualRunFeedback(workflow.name, {
          id: typeof result?.id === "string" ? result.id : undefined,
          runId: runId ?? undefined,
          parentIssueId: typeof result?.parentIssueId === "string" ? result.parentIssueId : undefined,
          parentIssueIdentifier: typeof result?.parentIssueIdentifier === "string" ? result.parentIssueIdentifier : undefined,
        }),
      });
      await refreshOverview();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setTableError(`실행은 시작되었지만 화면 갱신에 실패했습니다: ${message}`);
    }
  }

  async function onRestoreWorkflow(workflow: WorkflowOverviewData["workflows"][number], kind: WorkflowRestoreKind): Promise<void> {
    setPendingWorkflowId(workflow.id);
    setTableError("");
    try {
      // 복원 종류에 따라 source/sourceKind 도 갱신. shared PATCH schema 가 source/sourceKind 를
      // 허용하고 workflow-store update 가 patch 를 통과시킨다.
      const sourcePatch = kind === "manual"
        ? { source: "manual_mission", sourceKind: "manual_mission" }
        : { source: "native", sourceKind: "workflow" };
      await updateWorkflow({
        companyId,
        workflowId: workflow.id,
        id: workflow.id,
        patch: { status: "active", ...sourcePatch },
        status: "active",
        ...sourcePatch,
      });
      await refreshOverview();
      setTableNotice({ tone: "success", message: `${workflow.name} 복원 완료 (${kind === "manual" ? "Manual mission plan" : "Reusable procedure"})` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setTableError(`복원 실패: ${message}`);
    } finally {
      setPendingWorkflowId(null);
    }
  }

  function confirmRestoreWorkflow(kind: WorkflowRestoreKind): void {
    const target = restoreTarget;
    if (!target) return;
    setRestoreTarget(null);
    void onRestoreWorkflow(target, kind);
  }

  if (workflows.length === 0) {
    return (
      <div className="workflow-definitions-cockpit grid min-w-0 grid-cols-1 gap-2 tabular-nums [&>*]:min-w-0">
        {/* [S7-1 U3] 목록이 비어도(예: 복원으로 목록을 벗어난 경우) 안내는 사라지지 않는다. */}
        {tableError ? <p key="table-error" className={noticeClass("error")}>{tableError}</p> : null}
        {tableNotice ? <p key="table-notice" className={noticeClass(tableNotice.tone)}>{tableNotice.message}</p> : null}
        <EmptyState icon={Workflow} {...EMPTY_STATE_PRESETS.workflowsDefault} />
      </div>
    );
  }

  const editingWorkflow = workflows.find((workflow) => workflow.id === editingWorkflowId) ?? null;
  // [S7-1 R1 커밋 B] 편집 중인 워크플로의 저장 잠금 — 일반 작업 pending(pendingWorkflowId) 또는
  //   이 워크플로의 복원 레코드(복원된 행이 초안에 들어올 때까지) 둘 중 하나면 잠긴다.
  //   다른 워크플로의 복원 레코드는 이 워크플로를 잠그지 않는다.
  const editingWorkflowRestoreLocked = editingWorkflow
    ? historyRestoreLocks.some((record) => record.workflowId === editingWorkflow.id)
    : false;
  const editingWorkflowPending = editingWorkflow
    ? pendingWorkflowId === editingWorkflow.id || editingWorkflowRestoreLocked
    : false;
  const editingWorkflowActiveRuns = editingWorkflow ? filterRunsForWorkflows(activeRuns, [editingWorkflow]) : [];
  const editingWorkflowRecentRuns = editingWorkflow ? filterRunsForWorkflows(recentRuns, [editingWorkflow]) : [];
  const inspectedRunSummary: WorkflowRunSummary | null = inspectedRunId
    ? [...editingWorkflowActiveRuns, ...editingWorkflowRecentRuns].find((run) => run.id === inspectedRunId) ?? null
    : null;
  const runOverlaySteps = inspectedRunId && inspectedRunDetail.data?.stepRuns
    ? applyStepRunsToGraphSteps(editingSteps, inspectedRunDetail.data.stepRuns)
    : undefined;
  const editingWorkflowRunDebugSummary = inspectedRunId ? buildWorkflowGraphRunDebugSummary({
    steps: editingSteps,
    stepRuns: inspectedRunDetail.data?.stepRuns ?? [],
    selectedStepId: editingSteps[0]?.id ?? "",
  }) : null;
  const navigatorSummary = buildWorkflowGraphDefinitionNavigator({
    workflows,
    activeRuns,
    recentRuns,
    search: navigatorSearch,
    filter: navigatorFilter,
  });

    return (
      <div className="workflow-definitions-cockpit grid min-w-0 grid-cols-1 gap-2 tabular-nums [&>*]:min-w-0">
        <style data-workflow-definitions-cockpit="true">{WORKFLOW_DEFINITIONS_COCKPIT_CSS}</style>
        {tableError ? <p key="table-error" className={noticeClass("error")}>{tableError}</p> : null}
        {tableNotice ? <p key="table-notice" className={noticeClass(tableNotice.tone)}>{tableNotice.message}</p> : null}
        {runTarget ? <WorkflowRunDialog key={runTarget.id} workflow={runTarget}
          onCancel={() => setRunTarget(null)} onSubmit={submitRun} /> : null}
            {restoreTarget ? (
              <WorkflowRestoreDialog
                workflow={restoreTarget}
                onCancel={() => setRestoreTarget(null)}
                onConfirm={confirmRestoreWorkflow}
              />
            ) : null}
        {editingWorkflow ? (
        <WorkflowDefinitionEditorShell
          railCollapsed={railCollapsed}
          onRailCollapsedChange={setRailCollapsed}
          visibleItems={navigatorSummary.visibleItems}
          workflows={workflows}
          editingWorkflow={editingWorkflow}
          editingWorkflowPending={editingWorkflowPending}
          editStepMode={editStepMode}
          onActionModeChange={switchEditingStepMode}
          editingName={editingName}
          onEditingNameChange={setEditingName}
          editingDescription={editingDescription}
          onEditingDescriptionChange={setEditingDescription}
          editingStatus={editingStatus}
          onEditingStatusChange={setEditingStatus}
          editingSchedule={editingSchedule}
          onEditingScheduleChange={setEditingSchedule}
          editingTimezone={editingTimezone}
          onEditingTimezoneChange={setEditingTimezone}
          editingProjectId={editingProjectId}
          onEditingProjectIdChange={setEditingProjectId}
          editingMaxDailyRuns={editingMaxDailyRuns}
          onEditingMaxDailyRunsChange={setEditingMaxDailyRuns}
          editingTriggerLabels={editingTriggerLabels}
          onEditingTriggerLabelsChange={setEditingTriggerLabels}
          projects={projects}
          inspectedRunId={inspectedRunId}
          inspectedRunSummary={inspectedRunSummary}
          inspectedRunDetail={inspectedRunDetail}
          runDrawerMode={runDrawerMode}
          onCloseRunOverlay={() => setInspectedRunId(null)}
          onViewRunRow={() => setRunDrawerMode(inspectedRunSummary && editingWorkflowActiveRuns.some((run) => run.id === inspectedRunSummary.id) ? "active" : "recent")}
          editingWorkflowRunDebugSummary={editingWorkflowRunDebugSummary}
          editingSteps={editingSteps}
          onEditingStepsChange={setEditingSteps}
          onWorkspaceModeChange={setEditStepMode}
          editJsonText={editJsonText}
          onEditJsonTextChange={setEditJsonText}
          onJsonError={setTableError}
          runOverlaySteps={runOverlaySteps}
          editingFlowInputsText={editingFlowInputsText}
          editingFlowEnvVariablesText={editingFlowEnvVariablesText}
          editingTestInputPresetsText={editingTestInputPresetsText}
          availableTools={availableTools}
          availableToolGrants={availableToolGrants}
          renderGraphEditor={renderLazyWorkflowGraphEditor}
          onSelectWorkflow={beginEdit}
          onRunWorkflow={(workflow) => { void onRunWorkflow(workflow); }}
          onSaveEdit={(workflowId) => { void onSaveEdit(workflowId); }}
          onCancelEdit={cancelEdit}
          onToggleStatus={(workflow) => { void onToggleStatus(workflow); }}
          onDeleteWorkflow={(workflow) => { void onDeleteWorkflow(workflow); }}
          historyReloadToken={historyReloadToken}
          historyRestoreLocked={editingWorkflowRestoreLocked}
          onHistoryRestoreSubmitted={onHistoryRestoreSubmitted}
          onHistoryRestored={(restored) => { void onHistoryRestored(restored); }}
          onHistoryRestoreRefused={onHistoryRestoreRefused}
        />
      ) : (
        <Fragment key="selected-workflow-shell-placeholder" />
      )}
      {editingWorkflow ? (
        <Fragment key="definitions-table-hidden-while-editing" />
      ) : (
        <div key="definitions-flow-list-surface" className="workflow-definition-list-cockpit">
          <WorkflowDefinitionList
            key="definitions-flow-list"
            workflows={workflows}
            activeRuns={activeRuns}
            recentRuns={recentRuns}
            pendingWorkflowId={pendingWorkflowId}
            editingWorkflowId={editingWorkflowId}
            onOpenGraph={beginEdit}
            onRunWorkflow={(workflow) => { void onRunWorkflow(workflow); }}
            onRestoreWorkflow={(workflow) => setRestoreTarget(workflow)}
            onDeleteWorkflow={(workflow) => { void onDeleteWorkflow(workflow); }}
            onToggleStatus={(workflow) => { void onToggleStatus(workflow); }}
          />
        </div>
      )}
    </div>
  );
}
