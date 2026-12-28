import { Fragment, lazy, Suspense, useEffect, useRef, useState, type JSX } from "react";
import { Workflow } from "lucide-react";
import { ApiError } from "../../api/client.js";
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
import { filterRunsForWorkflows, isManualMissionPlanWorkflow } from "./workflow-filters.js";
import { WorkflowDefinitionList } from "./workflow-definition-list.js";
import { WorkflowRestoreDialog } from "./workflow-restore-dialog.js";
import { buildWorkflowDefinitionEditDraft, emptyWorkflowDefinitionEditDraft, type WorkflowDefinitionEditDraft } from "./workflow-definition-edit-draft.js";
import { buildWorkflowDefinitionEditPatch } from "./workflow-definition-edit-patch.js";
export { WorkflowDashboardWidget, WorkflowSidebarLink } from "./workflow-sidebar-and-widget.js";
import { WorkflowDefinitionEditorShell } from "./workflow-definition-editor-shell.js";
import {
  restoreWorkflowDefinitionRevision,
  type WorkflowHistoryRestoredDefinition,
  type WorkflowHistoryRestoreOutcome,
  type WorkflowHistoryRestoreRequest,
} from "./workflow-history-panel.js";
import type { StepWorkspaceGraphEditorProps } from "./step-workspace-editor.js";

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

/** [S7-1b A→C] 서버가 오래된 뷰 거부에 쓰는 details.code — 문구가 아닌 이 코드로만 거부를 판별한다. */
const WORKFLOW_DEFINITION_UPDATE_OUTDATED_VIEW_CODE = "workflow_definition_update_outdated_view";

/** [S7-1b C10] 오래된 뷰 거부 안내 문구. 원인은 "다른 곳"이다 — 같은 사람의 다른 탭이나 서버의
 *   설정 변경(qa-cap 승인 등)일 수 있으므로 "다른 사람"이라 단정하지 않는다(계획 검토 확정 문구). */
const OUTDATED_SAVE_VIEW_MESSAGE = "그동안 이 워크플로가 다른 곳에서(같은 사람의 다른 탭이나 서버의 설정 변경) 변경되어 이 저장은 거부되었습니다. 지금 화면의 편집 내용은 저장되지 않았습니다. 필요한 내용을 복사해 둔 뒤 이력에서 변경된 부분을 확인하고, 현재 버전을 다시 열어 편집하세요.";

/** [S7-1b C10] 거부된 편집의 워크플로가 표시 중인 목록을 떠나 편집기가 닫힐 때 — 앞에 이름을 붙인다. */
const OUTDATED_SAVE_VIEW_ROW_GONE_MESSAGE = "워크플로가 이 목록에 더 이상 없어 편집기를 닫았습니다. 다른 곳에서 보관하거나 보관을 해제하거나 삭제했거나 분류(재사용/수동)를 바꿨을 수 있습니다. 저장되지 않은 편집 내용은 버려졌습니다. 재사용/수동 분류와 활성·보관 목록을 모두 확인하세요.";

/** [S7-1b C10] "현재 버전 열기" 확인 문구 — 저장하지 않은 변경 내용이 버려짐을 먼저 알린다. */
const OUTDATED_SAVE_VIEW_OPEN_CONFIRM = "저장하지 않은 변경 내용은 버려집니다. 현재 버전을 열까요?";

/** [S7-1b C10] 오래된 뷰 거부인가 — 서버가 409 와 함께 실어 오는 details.code 로만 판별한다(문구로 하지 않는다). */
function isOutdatedViewSaveRefusal(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  const body = error.body as { details?: unknown } | null | undefined;
  const details = body?.details;
  return typeof details === "object" && details !== null
    && (details as Record<string, unknown>).code === WORKFLOW_DEFINITION_UPDATE_OUTDATED_VIEW_CODE;
}

/** [S7-1b C8·C9] 쓰기 답에서 최신 개정 id 를 읽는다 — 계약값은 string(그 개정 위에서) 또는
 *   null(리비전이 하나도 없는 정의)이고, 답이 id 를 실어 오지 않으면 undefined(= 다음 저장에
 *   필드를 실지 않는다)다. */
function readLatestRevisionIdFromAnswer(answer: unknown): string | null | undefined {
  if (answer === null || answer === undefined || typeof answer !== "object") return undefined;
  const value = (answer as Record<string, unknown>).latestRevisionId;
  if (typeof value === "string") return value;
  if (value === null) return null;
  return undefined;
}

/** [S7-1b C9] 쓰기 답의 previousLatestRevisionId 가 초안이 기억한 id 와 같은가(엄격 비교:
 *   null===null, undefined===undefined) — 일시정지 답이 내 저장 기반 위에서 일어났는지를 가린다. */
function answerPreviousMatchesSaveBase(answer: unknown, saveBaseRevisionId: string | null | undefined): boolean {
  if (answer === null || answer === undefined || typeof answer !== "object") return false;
  return (answer as Record<string, unknown>).previousLatestRevisionId === saveBaseRevisionId;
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
  /** [S7-1 R2] 이력 복원 흐름 전용 갱신 — 거절하며 불러온 데이터를 돌려준다. 표의 복원 동작은
   *   그 답의 행으로만 초안을 채운다. 없으면(테스트 하네스 등) 데이터를 얻을 수 없어 동작은
   *   조용히 폐기된다(실제 페이지는 항상 전달한다). */
  refreshOverviewStrict?: () => Promise<WorkflowOverviewData | null | undefined>;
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
  // [S7-1b C7] 편집 초안의 저장 기반 — 초안을 채운 행의 최신 개정 id. 페이지 갱신(workflows prop
  //   변화)은 이 값을 절대 바꾸지 않는다: 갱신된 행에서 id 를 다시 취하면 내 저장과 남의 저장 사이의
  //   변경을 내 것으로 오인해 다음 저장이 그 위에 조용히 덮어쓴다. 저장 성공 답(8번)과 내 기반
  //   위에서 일어난 일시정지 답(9번)만 이 값을 바꾼다.
  const [editingSaveBaseRevisionId, setEditingSaveBaseRevisionId] = useState<string | null | undefined>(undefined);
  // [S7-1b C10] 오래된 뷰 거부 안내 — 거부된 저장의 대상 워크플로. 초안은 그대로 두고 안내만 띤다.
  //   "현재 버전 열기"가 엄격 갱신 뒤 초안을 다시 채우면 지워진다.
  const [outdatedSaveView, setOutdatedSaveView] = useState<{ workflowId: string; name: string } | null>(null);
  // [S7-1b] 초안의 세대 — 초안이 새로 채워질 때마다 오른다. 편집기 왼쪽 목록은 답을 기다리는 동안에도
  //   막히지 않으므로, 늦은 답은 그 요청을 보낸 초안이 아직 열려 있을 때만 초안에 적용한다. 워크플로
  //   id 비교로는 부족하다: A → B → A 로 돌아오면 저장 전 내용의 초안에 새 개정 id 가 붙어, 다음
  //   저장이 방금 저장한 변경을 검사에 걸리지 않고 되돌린다.
  const draftGenerationRef = useRef(0);
  // [S7-1 R2] 이력 복원 실행 중 — 하나의 모달 동작이다(패널의 확인 대화상자가 페이지를 막는다).
  //   복원된 행이 초안에 들어오거나 요청이 거절되기 전까지 유지되고, 그동안 저장 함수는 곧바로
  //   돌아간다. 커밓 B 의 레코드·요청 번호·pending 마커·대기 효과는 모두 없다.
  const [historyRestoreRunning, setHistoryRestoreRunning] = useState(false);
  const historyRestoreRunningRef = useRef(false);
  // [S7-1 R2] 표가 마운트돼 있는 동안만 동작이 상태를 바꾼다 — POST 뒤와 갱신 뒤에 확인한다.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);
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
    setOutdatedSaveView(null);
  }

  function applyEditDraft(draft: WorkflowDefinitionEditDraft): void {
    draftGenerationRef.current += 1;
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
    setEditingSaveBaseRevisionId(draft.saveBaseRevisionId);
  }

  function beginEdit(workflow: WorkflowOverviewData["workflows"][number], options?: { preserveFeedback?: boolean }): void {
    // [S7-1 R2] 자동 열림(편집기가 비었을 때 첫 행을 여는 효과)은 피드백을 유지한다 — 복원으로
    //   행이 목록을 벗어난 경우 "다른 목록으로 이동" 안내가 자동 열림 뒤에도 살아남아야 한다.
    if (!options?.preserveFeedback) clearTableFeedback();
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

  /** [S7-1 R2] 이력 복원은 하나의 모달 동작이다 — 표가 전부 소유한다: POST → 엄격 갱신 → 초안.
   *   갱신은 불러온 데이터를 돌려주고(A2) 초안은 그 답의 행으로만 채워진다. 마커도 대기 효과도
   *   없다. 갱신이 실패하면 패널의 대화상자가 "다시 시도"를 보여주고 이 함수의 재시도
   *   (retryHistoryRestoreRefresh) 가 갱신만 반복한다. */
  function clearHistoryRestoreRunning(): void {
    if (!historyRestoreRunningRef.current) return;
    historyRestoreRunningRef.current = false;
    setHistoryRestoreRunning(false);
  }

  /** 갱신 답의 행이 "지금 표시 중인 목록"에 속하는지 — 목록의 상태·스코프 필터는 현재 행들에서
   *   읽는다(대상은 지금 편집 중이므로 목록은 비어 있지 않다). 목록 밖의 행으로 초안을 채우면 행이
   *   없을 때 닫는 효과가 곧바로 그 초안을 닫고 첫 행을 연다. */
  function isRowInShownList(row: WorkflowOverviewData["workflows"][number]): boolean {
    const shownArchived = workflows.length > 0 && workflows.every((w) => w.status.trim().toLowerCase() === "archived");
    const shownManual = workflows.length > 0 && workflows.every((w) => isManualMissionPlanWorkflow(w));
    return (row.status.trim().toLowerCase() === "archived") === shownArchived
      && isManualMissionPlanWorkflow(row) === shownManual;
  }

  /** 엄격 갱신을 기다리고 그 답의 행으로 초안을 채운 뒤 동작을 끝낸다(또는 갱신 실패를 돌려준다). */
  async function finishHistoryRestore(restored: WorkflowHistoryRestoredDefinition): Promise<WorkflowHistoryRestoreOutcome> {
    const strictRefresh = refreshOverviewStrict ?? (async (): Promise<WorkflowOverviewData | undefined> => {
      await refreshOverview();
      return undefined; // 데이터를 돌려주지 않는 마운트 — 초안을 채울 수 없어 폐기한다.
    });
    let data: WorkflowOverviewData | null | undefined;
    try {
      // [S7-1 U2] 이 호출이 돌아오면 그 호출 이후에 요청된 로드가 완료돼 있다. 조정기가 이미
      // 실행 중인 갱신과 병합할 때에도 돌아오는 값은 복원 이후에 로드된 "그 답"이다.
      data = await strictRefresh();
    } catch (error) {
      // [S7-1 R2] 복원은 성공했다 — 갱신만 실패했다. 다시 시도는 이 갱신만 반복한다(POST 금지).
      return { kind: "refresh-failed", message: error instanceof Error ? error.message : String(error), restored };
    }
    if (data === undefined || data === null) {
      // 회사가 바뀌는 등 답이 폐기됐다 — 아무 것도 하지 않는다.
      clearHistoryRestoreRunning();
      return { kind: "abandoned" };
    }
    // [게이트 2] 갱신 뒤에도 표가 마운트돼 있는지 다시 확인한다 — 언마운트된 표의 동작은
    //   아무 상태도 바꾸지 않는다(회사 전환은 key 로 표를 새로 마운트한다).
    if (!aliveRef.current) {
      clearHistoryRestoreRunning();
      return { kind: "abandoned" };
    }
    const row = data.workflows.find((workflow) => workflow.id === restored.workflowId) ?? null;
    const rowArchived = (row?.status ?? restored.status).trim().toLowerCase() === "archived";
    const rowInShownList = row !== null && isRowInShownList(row);
    clearHistoryRestoreRunning();
    if (!rowInShownList) {
      // 복원된 상태가 표시 중인 목록 밖으로 옮긴 경우 — 기존 동작(첫 행으로 이동하거나 닫힘)과
      // 안내. 자동 열림의 beginEdit 은 피드백을 지우지 않으므로 안내는 최종 화면에 남는다.
      const listLabel = rowArchived ? "보관" : "활성";
      setTableNotice({ tone: "success", message: `${restored.name} 복원이 완료되어 ${listLabel} 목록으로 이동했습니다.` });
      return { kind: "restored" };
    }
    beginEdit(row);
    setTableNotice({ tone: "success", message: "복원되었습니다." });
    return { kind: "restored" };
  }

  /** 패널의 확인 클릭 — POST 를 보내고 갱신을 기다리고 초안을 채우는 하나의 동작을 시작한다. */
  async function runHistoryRestore(request: WorkflowHistoryRestoreRequest): Promise<WorkflowHistoryRestoreOutcome> {
    if (historyRestoreRunningRef.current) return { kind: "abandoned" }; // 모달이라 도달 불가능한 이중 실행 방어.
    historyRestoreRunningRef.current = true;
    setHistoryRestoreRunning(true);
    setTableError("");
    try {
      let restored: WorkflowHistoryRestoredDefinition;
      try {
        restored = await restoreWorkflowDefinitionRevision(request.workflowId, request.revisionId, request.expectedLatestRevisionId);
      } catch (error) {
        clearHistoryRestoreRunning();
        return { kind: "refused", error };
      }
      // [게이트 2] POST 뒤 표가 여전히 마운트돼 있는지 확인하고 나서 갱신을 시작한다 —
      //   언마운트된 표의 동작은 갱신을 시작하지 않는다.
      if (!aliveRef.current) {
        clearHistoryRestoreRunning();
        return { kind: "abandoned" };
      }
      const outcome = await finishHistoryRestore(restored);
      if (outcome.kind !== "refresh-failed") clearHistoryRestoreRunning();
      return outcome;
    } catch (error) {
      // finishHistoryRestore 는 갱신 실패를 스스로 처리하므로 여기는 방어망이다 — 실행 상태가
      // 남지 않게만 한다.
      clearHistoryRestoreRunning();
      return { kind: "refused", error };
    }
  }

  /** 갱신 실패 뒤의 "다시 시도" — 갱신만 반복한다(POST 를 다시 보내지 않는다). */
  async function retryHistoryRestoreRefresh(restored: WorkflowHistoryRestoredDefinition): Promise<WorkflowHistoryRestoreOutcome> {
    if (!historyRestoreRunningRef.current) return { kind: "abandoned" };
    const outcome = await finishHistoryRestore(restored);
    if (outcome.kind !== "refresh-failed") clearHistoryRestoreRunning();
    return outcome;
  }

  useEffect(() => {
    if (editingWorkflowId || workflows.length === 0) return;
    // [S7-1 R2] 자동 열림은 피드백을 유지한다 — 복원 안내가 편집기 이동 뒤에도 살아남는다.
    beginEdit(workflows[0]!, { preserveFeedback: true });
  }, [editingWorkflowId, workflows]);

  useEffect(() => {
    if (editingWorkflowId && !workflows.some((w) => w.id === editingWorkflowId)) {
      // [S7-1b] 이 초안은 닫혔다 — 아직 오지 않은 저장·일시정지 답이 다음에 열리는 초안에 붙지 않게 한다.
      draftGenerationRef.current += 1;
      setGraphShellDismissed(false);
      setEditingWorkflowId(null);
      setPendingWorkflowId(null);
      // [S7-1b C10] 행이 목록에서 사라졌다(보관 등) — 거부 안내는 그 행의 안내이므로 함께 지운다.
      //   곧 다른 행이 자동으로 열리므로, 거부된 편집이 왜 닫혔는지는 말로 남긴다.
      if (outdatedSaveView) setTableError(`"${outdatedSaveView.name}" ${OUTDATED_SAVE_VIEW_ROW_GONE_MESSAGE}`);
      setOutdatedSaveView(null);
      onEditingWorkflowChange?.(null);
    }
  }, [editingWorkflowId, onEditingWorkflowChange, outdatedSaveView, workflows]);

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
    // [S7-1 R2] 복원이 실행 중이면 저장 함수는 곧바로 돌아간다 — 옛 초안이 복원된 정의를
    //   덮어쓰지 않는다. 대화상자가 페이지를 막고 있어 저장 버튼은 어차피 닿지 않는다(이중 안전장치).
    if (historyRestoreRunningRef.current) return;
    const nextName = editingName.trim();
    if (!nextName) {
      setTableError("name은 필수입니다.");
      return;
    }

    const draftGeneration = draftGenerationRef.current;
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
      // [S7-1b C7·C11] 초안이 기억한 기대 리비전 id 를 패치에 실어 보낸다. undefined 면 실지
      //   않는다 — id 를 실어 오지 않는 마운트의 저장은 기존 동작(검사 없음)을 유지한다. 이 값은
      //   정의 필드가 아니라 저장 전제 검사여서 서버(stage A)가 패치에서 분리해 준다.
      const patchWithSaveBase = editingSaveBaseRevisionId === undefined
        ? patch
        : { ...patch, expectedLatestRevisionId: editingSaveBaseRevisionId };
      const answer = await updateWorkflow({
        companyId,
        workflowId,
        id: workflowId,
        patch: patchWithSaveBase,
        ...patchWithSaveBase,
      }) as Record<string, unknown> | null | undefined;
      // [S7-1b C8] 답의 최신 개정 id 를 곧바로 초안에 반영한다 — 갱신 성공 여부와 무관하게 PATCH
      //   답에서만 취한다. 갱신된 행에서 취하면 내 저장 뒤에 끼어든 남의 변경을 제 것으로 오인해
      //   다음 저장이 그 위에 덮어쓴다.
      if (draftGenerationRef.current === draftGeneration) {
        setEditingSaveBaseRevisionId(readLatestRevisionIdFromAnswer(answer));
        setOutdatedSaveView(null);
      }
      await refreshOverview();
      setTableNotice({ tone: "success", message: "저장되었습니다." });
      // [S7-1 U3] 정상 저장 후 열려 있는 이력 목록은 다시 로드된다(토큰 상승).
      setHistoryReloadToken((token) => token + 1);
    } catch (error) {
      if (isOutdatedViewSaveRefusal(error)) {
        // [S7-1b C10] 오래된 뷰 거부 — 초안은 그대로 둔다(아무 편집 상태도 되돌리지 않는다)고
        //   안내만 바꾼다. 서버가 아무 것도 쓰지 않았으므로 화면을 다시 읽지도 않는다.
        if (draftGenerationRef.current === draftGeneration) {
          setOutdatedSaveView({ workflowId, name: workflows.find((workflow) => workflow.id === workflowId)?.name ?? nextName });
        } else {
          // 그 초안은 이미 닫혔다 — 열린 편집기의 안내로 오인되지 않게 이름을 붙여 알리기만 한다.
          setTableError(`${nextName}: ${OUTDATED_SAVE_VIEW_MESSAGE} 재사용/수동 분류와 활성·보관 목록을 확인하세요.`);
        }
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      setTableError(`수정 실패: ${message}`);
    } finally {
      setPendingWorkflowId(null);
    }
  }

  /** [S7-1b C10] 거부 안내의 "현재 버전 열기" — 확인을 받고(저장하지 않은 변경은 버려진다) 엄격
   *   갱신을 기다려 그 답의 행으로 초안을 다시 채운다(finishHistoryRestore 와 같은 방식). 화면의
   *   오래된 workflows 행으로 채우면 옛 id·옛 내용을 다시 여는 것이므로 답의 행만 쓴다. */
  async function openCurrentVersionAfterOutdatedSave(): Promise<void> {
    const target = outdatedSaveView;
    if (!target) return;
    const accepted = typeof window !== "undefined"
      ? window.confirm(OUTDATED_SAVE_VIEW_OPEN_CONFIRM)
      : true;
    if (!accepted) return;
    const draftGeneration = draftGenerationRef.current;
    const strictRefresh = refreshOverviewStrict ?? (async (): Promise<WorkflowOverviewData | null | undefined> => {
      await refreshOverview();
      return undefined; // 데이터를 돌려주지 않는 마운트 — 초안을 다시 채울 수 없어 동작을 폐기한다.
    });
    let data: WorkflowOverviewData | null | undefined;
    try {
      data = await strictRefresh();
    } catch (error) {
      // 갱신만 실패했다 — 거부 안내는 남고 실패가 드러난다. 다시 누르면 갱신부터 다시 한다.
      const message = error instanceof Error ? error.message : String(error);
      setTableError(`현재 버전을 불러오지 못했습니다: ${message}`);
      return;
    }
    if (data === undefined || data === null) {
      // 회사가 바뀌는 등 답이 폐기됐다 — 아무 것도 하지 않는다.
      return;
    }
    // [게이트 2] 갱신 뒤에도 표가 마운트돼 있는지 다시 확인한다 — 언마운트된 표의 동작은 아무
    //   상태도 바꾸지 않는다.
    if (!aliveRef.current) return;
    // 기다리는 동안 다른 초안을 열었다 — 그 편집을 이 답으로 바꾸지 않는다.
    if (draftGenerationRef.current !== draftGeneration) return;
    const row = data.workflows.find((workflow) => workflow.id === target.workflowId) ?? null;
    // 행이 표시 중인 목록을 떠났다(보관·보관 해제·삭제) — 열지 않는다. workflows prop 갱신 뒤 행이
    //   없으면 닫는 효과가 편집기를 닫고 이유를 알린다.
    if (!row || !isRowInShownList(row)) return;
    // 답의 행으로 초안을 다시 채운다 — beginEdit 이 피드백(거부 안내 포함)을 지운다.
    beginEdit(row);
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
    const draftGeneration = draftGenerationRef.current;
    setPendingWorkflowId(workflow.id);
    setTableError("");
    try {
      // [S7-1b C9] 일시정지·재개는 기대 리비전 id 를 실어 보내지 않는다 — 워크플로 정지는 결코
      //   거부돼서는 안 된다. 답은 잠긴 트랜잭션 안에서 읽은 개정 id 두 개를 실어 온다(stage B).
      const answer = await updateWorkflow({
        companyId,
        workflowId: workflow.id,
        id: workflow.id,
        patch: { status: nextStatus },
        status: nextStatus,
      }) as Record<string, unknown> | null | undefined;
      // [S7-1b C9] 그 행이 편집기에 열려 있고 답의 previousLatestRevisionId 가 초안이 기억한 id
      //   와 같을 때(= 이 일시정지가 내 저장 기반 위에서 일어났을 때)만 초안이 새 상태와 새 id 를
      //   받는다. 다르면(그 사이 다른 곳에서 바뀌었으면) 초안은 그대로 — 다음 저장은 서버가
      //   거부하고 거부 안내가 길을 안내한다. 초안의 status 는 저장 패치에 실리므로 이 반영이
      //   "일시정지 뒤 저장"이 일시정지를 되살리는 일을 막는다.
      if (editingWorkflowId === workflow.id && draftGenerationRef.current === draftGeneration
        && answerPreviousMatchesSaveBase(answer, editingSaveBaseRevisionId)) {
        setEditingStatus(typeof answer?.status === "string" ? answer.status : nextStatus);
        setEditingSaveBaseRevisionId(readLatestRevisionIdFromAnswer(answer));
      }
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
  // [S7-1 R2] 편집 중인 워크플로의 저장 잠금 — 일반 작업 pending(pendingWorkflowId) 또는 이력
  //   복원 실행 중(복원된 행이 초안에 들어올 때까지)이면 잠긴다. 복원은 모달 동작이므로 대화상자가
  //   닫히기 전까지 저장 버튼은 어차피 닿지 않는다(이중 안전장치).
  const editingWorkflowPending = editingWorkflow
    ? pendingWorkflowId === editingWorkflow.id || historyRestoreRunning
    : false;
  // [S7-1 R2] 표의 다른 동작이 실행 중이면 복원을 시작할 수 없다 — 패널의 버튼이 막힌다.
  const tableActionPending = pendingWorkflowId !== null;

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
        {/* [S7-1b C10] 오래된 뷰 거부 안내 — 초안은 그대로 살아 있고, 안내는 이력 확인·복사·현재
            버전 재열기를 안내한다. 버튼은 확인을 받은 뒤 엄격 갱신 답의 행으로 초안을 다시 채운다. */}
        {outdatedSaveView ? (
          <div key="outdated-save-view" role="status" className={`${noticeClass("error")} space-y-1`}>
            <p key="outdated-save-view-message">{OUTDATED_SAVE_VIEW_MESSAGE}</p>
            <div key="outdated-save-view-actions">
              <button
                key="outdated-save-view-open-current"
                type="button"
                className="inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground hover:bg-muted"
                onClick={() => { void openCurrentVersionAfterOutdatedSave(); }}
              >
                현재 버전 열기
              </button>
            </div>
          </div>
        ) : null}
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
          tableActionPending={tableActionPending}
          onHistoryRestoreRun={runHistoryRestore}
          onHistoryRestoreRetryRefresh={retryHistoryRestoreRefresh}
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
