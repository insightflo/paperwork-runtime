import { Fragment, lazy, Suspense, useContext, useEffect, useMemo, useState, type CSSProperties, type JSX, type MouseEvent } from "react";
import { CompanyContext } from "../context/CompanyContext.js";
import { jsonToSteps, stepsToJson, type StepDraft } from "./workflows/step-draft.js";
import type { LabelOption, PluginPageProps, StatusFilter, WorkflowScopeFilter } from "./workflows/workflow-page-types.js";
import { fetchCompanyLabels, useAvailableWorkflowTools, useHostContext, usePluginAction, useWorkflowOverview } from "./workflows/workflow-page-api.js";
import { filterRunsForWorkflows, isManualMissionPlanWorkflow } from "./workflows/workflow-filters.js";
import { WorkflowHelpOverlay } from "./workflows/workflow-help-overlay.js";
import { WORKFLOW_DEFINITIONS_DEFAULT_HEIGHT, WORKFLOW_DEFINITIONS_MAX_HEIGHT, WORKFLOW_DEFINITIONS_MIN_HEIGHT, WorkflowDefinitionsResizeHandle, readWorkflowDefinitionsHeight, writeWorkflowDefinitionsHeight } from "./workflows/workflow-definitions-resize-handle.js";
import { WorkflowDefinitionsToolbar } from "./workflows/workflow-definitions-toolbar.js";
import { shouldShowWorkflowLoadingState, WorkflowErrorState, WorkflowLoadingState } from "./workflows/workflow-page-states.js";
import { DefinitionsTable } from "./workflows/workflow-definitions-table.js";
import { WorkflowCreateForm } from "./workflows/workflow-create-form.js";
export { WorkflowDashboardWidget, WorkflowSidebarLink } from "./workflows/workflow-sidebar-and-widget.js";
import { WorkflowRunSections, type WorkflowRunHistoryScope } from "./workflows/workflow-run-sections.js";
import type { StepWorkspaceGraphEditorProps } from "./workflows/step-workspace-editor.js";
import { WorkflowsHarnessHeaderStrip } from "../components/workflows/WorkflowsHarnessHeaderStrip.js";
// graph-editor UI 묶음은 무거우므로 라우트 청크에서 분리하고, 편집기를 처음 열 때 로드한다.
const LazyWorkflowGraphEditor = lazy(async () => ({ default: (await import("./workflows/graph-editor/WorkflowGraphEditor.js")).renderWorkflowGraphEditor }));
function renderLazyWorkflowGraphEditor(props: StepWorkspaceGraphEditorProps): JSX.Element {
  return (
    <Suspense fallback={null}>
      <LazyWorkflowGraphEditor {...props} />
    </Suspense>
  );
}

export { jsonToSteps, stepsToJson };
export type { StepDraft };

const PLUGIN_ID = "paperclip.core-workflows";

// Fix: prevent parent window from capturing arrow keys in textareas
if (typeof window !== "undefined") {
  window.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement;
    if (target?.tagName === "TEXTAREA" && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.stopPropagation();
    }
  }, true);
}

// Workflow sub-components style themselves with inline `var(--*)` declarations, so the page
// inherits the global semantic tokens and adds 1px specular top highlights for `.dark` surfaces.
const COCKPIT_CSS = `
#wf-page { color-scheme: light; }
.dark #wf-page { color-scheme: dark; }
/* Side rail + inspector dialog: recessed tactile surfaces. */
#wf-page [data-graph-details-dialog] { --background: var(--card); }
.dark #wf-page [data-graph-details-dialog] { box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06); }
/* Run panels: tactile cards with 1px specular top highlight in dark mode. */
#wf-page #wf-active-runs, #wf-page #wf-run-history {
  border-radius: 0.75rem;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.9), 0 1px 2px rgba(15, 23, 42, 0.04);
}
.dark #wf-page #wf-active-runs, .dark #wf-page #wf-run-history {
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 6px 24px -10px rgba(0, 0, 0, 0.65);
}
/* Run metrics and counts align in columns. */
#wf-page table { font-variant-numeric: tabular-nums; }
`;

const PAGE_CLASS = "-m-4 md:-m-6 flex min-h-[calc(100dvh-3rem)] flex-col bg-slate-50 text-slate-900 tabular-nums dark:bg-background dark:text-foreground";
const ACTION_CLASS = "inline-flex h-7.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-xs font-semibold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-blue-500/40 disabled:cursor-not-allowed disabled:opacity-60 dark:focus-visible:ring-primary/40";

function WorkflowControlBar({ runningCount, workflowCount, runCount, showHelp, onToggleHelp, showNewWorkflowForm, onNewWorkflow, isRefreshing, refreshButtonLabel, onRefresh, canWrite, currentRole }: {
  runningCount: number; workflowCount: number; runCount: number;
  showHelp: boolean; onToggleHelp: () => void; showNewWorkflowForm: boolean; onNewWorkflow: () => void;
  isRefreshing: boolean; refreshButtonLabel: string; onRefresh: () => void;
  canWrite: boolean; currentRole?: string;
}): JSX.Element {
  const hasRunning = runningCount > 0;
  return (
    <header
      id="wf-header"
      className="sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2.5 border-b border-slate-200/90 bg-white/95 px-3.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] backdrop-blur dark:border-white/[0.08] dark:bg-card/95 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
    >
      <h1 className="truncate text-sm font-semibold tracking-tight text-slate-950 dark:text-foreground">Workflows</h1>
      <button
        type="button"
        aria-label="Help"
        aria-pressed={showHelp}
        title={showHelp ? "도움말 닫기" : "도움말"}
        onClick={onToggleHelp}
        className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border border-slate-300/90 bg-slate-50 text-[11px] font-bold leading-none text-slate-600 transition-colors hover:border-blue-500/50 hover:text-slate-950 dark:border-white/[0.12] dark:bg-muted/40 dark:text-muted-foreground dark:hover:border-primary/50 dark:hover:text-foreground"
      >
        ?
      </button>
      <span
        role="status"
        className={`hidden min-w-0 items-center gap-2 rounded-full border px-3 py-1 text-[11px] tabular-nums sm:inline-flex ${
          hasRunning
            ? "border-cyan-600/35 bg-cyan-500/10 text-cyan-800 dark:border-cyan-400/35 dark:bg-cyan-400/10 dark:text-cyan-300"
            : "border-slate-200/90 bg-slate-100/80 text-slate-600 dark:border-white/[0.08] dark:bg-muted/40 dark:text-muted-foreground"
        }`}
      >
        <span
          aria-hidden
          className={`h-2 w-2 shrink-0 rounded-full ${
            hasRunning
              ? "bg-cyan-500 animate-pulse dark:bg-cyan-400"
              : "bg-slate-400 dark:bg-slate-500"
          }`}
        />
        <span className="truncate">
          <b className="font-mono font-semibold text-slate-950 dark:text-foreground">{runningCount}</b> running
          <span className="mx-1.5 opacity-40">·</span>
          <b className="font-mono font-semibold text-slate-950 dark:text-foreground">{workflowCount}</b> workflows
          <span className="mx-1.5 opacity-40">·</span>
          <b className="font-mono font-semibold text-slate-950 dark:text-foreground">{runCount}</b> runs
        </span>
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {!canWrite && (
          <span
            className="inline-flex items-center rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-200"
            title="Member, admin, or owner role required to create, edit, delete, or run workflows"
          >
            Read-only{currentRole ? ` (${currentRole})` : ""}
          </span>
        )}
        <button
          type="button"
          className={`${ACTION_CLASS} bg-primary text-primary-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.2)] hover:bg-primary/90`}
          disabled={!canWrite || showNewWorkflowForm}
          title={!canWrite ? "Member, admin, or owner role required to create workflows" : undefined}
          onClick={() => {
            if (!canWrite) return;
            onNewWorkflow();
          }}
        >
          + New Workflow
        </button>
        <button
          type="button"
          className={`${ACTION_CLASS} border border-slate-200/90 bg-white text-slate-700 hover:border-blue-500/40 hover:bg-slate-50 dark:border-white/[0.1] dark:bg-card dark:text-foreground dark:hover:border-primary/40 dark:hover:bg-muted/60`}
          disabled={isRefreshing}
          onClick={() => { void onRefresh(); }}
        >
          {refreshButtonLabel}
        </button>
      </div>
    </header>
  );
}

/**
 * [S7-1 U2] 갱신 조정기 — 갱신이 이미 실행 중이면 곧바로 돌아가지 않고 실행 중인 것을 기다린
 *   뒤 정확히 한 번 더 로드한다(여러 대기 호출자가 같은 후속 로드를 공유). 그 덕분에
 *   await refresh() 가 돌아온 시점에 그 호출 이후에 시작된 로드가 완료돼 있다 — 이력 복원
 *   (U3)이 새 행을 읽는 전제다. startLoad 는 매 호출마다 실제 로드를 시작하고 그 결과(거절
 *   포함)를 그대로 돌려줘야 한다. 선행 로드가 실패해도 후속 로드는 계속된다 — 선행 실패는 선행을
 *   기다린 최초 호출자에게 이미 전달됐기 때문이다.
 * [S7-1 R2] 갱신은 불러온 데이터를 돌려준다 — 첫 호출자는 첫 로드의 데이터를, 대기 호출자들은
 *   공유된 그 후속 로드 하나의 데이터를 받는다. startLoad 가 undefined 로 끝나면(회사가 바뀌어
 *   답이 폐기됨) 호출자도 undefined 를 받고 아무 것도 하지 않는다.
 */
export function createSharedRefreshCoordinator<Data>(
  startLoad: () => Promise<Data | undefined>,
): () => Promise<Data | undefined> {
  let inflight: Promise<Data | undefined> | null = null;
  let followUp: Promise<Data | undefined> | null = null;
  async function refresh(): Promise<Data | undefined> {
    if (inflight) {
      if (!followUp) {
        followUp = (async () => {
          try {
            await inflight;
          } catch {
            // 선행 로드의 실패는 그 로드를 직접 기다린 최초 호출자에게 전달된다. 후속 로드는 계속한다.
          } finally {
            followUp = null;
            inflight = null;
          }
          return await refresh();
        })();
      }
      return followUp;
    }
    const load = (async () => {
      return await startLoad();
    })();
    inflight = load;
    try {
      return await load;
    } finally {
      if (inflight === load) inflight = null;
    }
  }
  return refresh;
}

export function WorkflowPage(props: PluginPageProps): JSX.Element {
  const companyCtx = useContext(CompanyContext);
  const canWrite = companyCtx?.canWrite ?? false;
  const canAdmin = companyCtx?.canAdmin ?? false;
  const currentRole = companyCtx?.currentRole;
  const hostContext = useHostContext();
  const companyId = hostContext.companyId ?? props.context?.companyId ?? "";
  const overview = useWorkflowOverview(companyId);
  const { tools: availableTools, grants: availableToolGrants, toolSystem } = useAvailableWorkflowTools(companyId);
  const createWorkflow = usePluginAction("create-workflow");
  const abortRun = usePluginAction("abort-run");
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [workflowScopeFilter, setWorkflowScopeFilter] = useState<WorkflowScopeFilter>("reusable");
  const [workflowStatusFilter, setWorkflowStatusFilter] = useState<StatusFilter>("active");
  const [runHistoryScope, setRunHistoryScope] = useState<WorkflowRunHistoryScope>("all");
  const [activeRunsScope, setActiveRunsScope] = useState<WorkflowRunHistoryScope>("all");
  const [selectedHistoryWorkflowId, setSelectedHistoryWorkflowId] = useState<string | null>(null);
  const [navigatorSearch, setNavigatorSearch] = useState("");
  const [showHelp, setShowHelp] = useState(false);
  const [showNewWorkflowForm, setShowNewWorkflowForm] = useState(false);
  const [definitionsCollapsed, setDefinitionsCollapsed] = useState(false);
  const [definitionsHeight, setDefinitionsHeight] = useState<number | null>(() => readWorkflowDefinitionsHeight());
  const handleDefinitionsHeightChange = (next: number) => setDefinitionsHeight(writeWorkflowDefinitionsHeight(next));
  const [labels, setLabels] = useState<LabelOption[]>([]);
  const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);

  // [S7-1 U2] 갱신 조정 — 실행 중인 갱신을 기다렸따 정확히 한 번 더 로드한다(대기 호출자 공유).
  //   overview.refresh 는 companyId(paramsKey)가 바뀔 때만 교체되므로 조정기도 그 때 새로 만든다.
  //   setIsRefreshing 은 useState setter 라 안정적이다(의존성 목록에 넣지 않는다).
  // [S7-1 R1] 거절하는 갱신(refreshOverviewStrict)은 이력 복원 흐름만 쓴다 — 아래 참조.
  // [S7-1 R2] 조정기는 불러온 데이터를 돌려준다 — 이력 복원 동작(B2)이 그 답의 행으로 초안을 채운다.
  const refreshOverviewStrict = useMemo(
    () => createSharedRefreshCoordinator(async () => {
      setIsRefreshing(true);
      try {
        return await overview.refresh();
      } finally {
        setIsRefreshing(false);
      }
    }),
    [overview.refresh],
  );

  /**
   * [S7-1 R1] 기존 호출자(저장·생성·스텝 재실행·보관·상태 전환·레거시 복원·재시도 버튼)에 건네는
   *   갱신 — 거절하지 않는다(c1496a46e 의 계약). 동작 자체는 성공했고 갱신만 실패한 경우를
   *   거짓 실패로 바꾸지 않는다. 갱신 실패는 여전히 usePluginData 의 오류 상태, 그리고 데이터가
   *   표시 중일 때 아래 한 줄 안내로 드러난다. 거절이 필요한 이력 복원 흐름은
   *   refreshOverviewStrict 를 표(definitions-table)에 따로 전달한다.
   */
  const refreshOverview = useMemo(
    () => async (): Promise<void> => {
      await refreshOverviewStrict().catch(() => undefined);
    },
    [refreshOverviewStrict],
  );

  /** [S7-1 U2] 버튼 등 void 문맥에서 쓰는 래퍼 — 갱신 실패(거절)를 미처리로 남기지 않는다. */
  function runOverviewRefresh(): void {
    void refreshOverview();
  }

  useEffect(() => {
    const nextLabels = overview.data?.labels ?? [];
    setLabels(nextLabels.map((label) => ({
      id: String(label.id),
      name: String(label.name ?? label.id),
      color: typeof label.color === "string" && label.color.trim() ? label.color : "#6366f1",
    })));
  }, [overview.data?.labels]);

  useEffect(() => {
    if (!companyId.trim()) {
      setLabels([]);
    }
  }, [companyId]);

  async function refreshLabels(): Promise<LabelOption[]> {
    const next = await fetchCompanyLabels(companyId);
    setLabels(next);
    return next;
  }

  function handleAbortRun(runId: string): void {
    if (!canWrite) return;
    void (async () => {
      try {
        await abortRun({ runId });
        await refreshOverview();
      } catch { /* ignore */ }
    })();
  }

  function guardWorkflowMutationClick(event: MouseEvent<HTMLElement>): void {
    if (canWrite && canAdmin) return;
    const button = (event.target as HTMLElement | null)?.closest("button");
    if (!button) return;
    const text = (button.textContent ?? "").trim().toLowerCase();
    const isAdminControl = /\b(webhook|tool grant|grant)\b/.test(text);
    const isWriteControl = /\b(run|save|delete|archive|restore|abort|pause|resume|enable|disable|create|add step|remove|duplicate|retry)\b|실행|저장|삭제|보관|복원|중단|일시정지|재개|추가/.test(text);
    if ((!canAdmin && isAdminControl) || (!canWrite && isWriteControl)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  const refreshButtonLabel = isRefreshing ? "갱신 중..." : "↻ Refresh";

  const allWorkflows = overview.data?.workflows ?? [];
  const reusableWorkflows = useMemo(
    () => allWorkflows.filter((workflow) => !isManualMissionPlanWorkflow(workflow)),
    [allWorkflows],
  );
  const manualMissionWorkflows = useMemo(
    () => allWorkflows.filter(isManualMissionPlanWorkflow),
    [allWorkflows],
  );
  const scopedWorkflows = workflowScopeFilter === "manual_mission" ? manualMissionWorkflows : reusableWorkflows;
  const activeWorkflows = useMemo(
    () => scopedWorkflows.filter((w) => w.status.trim().toLowerCase() !== "archived"),
    [scopedWorkflows],
  );
  const archivedWorkflows = useMemo(
    () => scopedWorkflows.filter((w) => w.status.trim().toLowerCase() === "archived"),
    [scopedWorkflows],
  );
  const filteredWorkflows = workflowStatusFilter === "active" ? activeWorkflows : archivedWorkflows;

  if (shouldShowWorkflowLoadingState(overview.loading, overview.data !== null)) {
    return <WorkflowLoadingState pluginId={PLUGIN_ID} isRefreshing={isRefreshing} refreshButtonLabel={refreshButtonLabel} onRefresh={runOverviewRefresh} />;
  }

  // [S7-1 U2] 전체 오류 화면은 데이터가 없을 때뿐 — 실패한 수동 갱신은 이미 표시 중인 데이터를
  // 유지한다(workflow-page-api). 데이터가 있으면 페이지는 그대로 렌더된다.
  if (overview.error && !overview.data) {
    return <WorkflowErrorState pluginId={PLUGIN_ID} isRefreshing={isRefreshing} refreshButtonLabel={refreshButtonLabel} onRefresh={runOverviewRefresh} message={`Failed to load workflows: ${overview.error.message}`} onRetry={runOverviewRefresh} />;
  }

  const data = {
    workflows: overview.data?.workflows ?? [],
    activeRuns: overview.data?.activeRuns ?? [],
    recentRuns: overview.data?.recentRuns ?? [],
    projects: overview.data?.projects ?? [],
    labels: overview.data?.labels ?? [],
  };
  const scopedActiveRuns = filterRunsForWorkflows(data.activeRuns, scopedWorkflows);
  const scopedRecentRuns = filterRunsForWorkflows(data.recentRuns, scopedWorkflows);
  const selectedHistoryWorkflow = selectedHistoryWorkflowId
    ? scopedWorkflows.find((workflow) => workflow.id === selectedHistoryWorkflowId) ?? null
    : null;
  const selectedHistoryRuns = selectedHistoryWorkflow
    ? filterRunsForWorkflows(scopedRecentRuns, [selectedHistoryWorkflow])
    : [];
  const historyRuns = runHistoryScope === "selected" && selectedHistoryWorkflow
    ? selectedHistoryRuns
    : scopedRecentRuns;
  const canFilterSelectedHistory = Boolean(selectedHistoryWorkflow);
  const selectedActiveRuns = selectedHistoryWorkflow
    ? filterRunsForWorkflows(scopedActiveRuns, [selectedHistoryWorkflow])
    : [];
  const displayActiveRuns = activeRunsScope === "selected" && selectedHistoryWorkflow
    ? selectedActiveRuns
    : scopedActiveRuns;
  // Full-bleed: the host <main> adds p-4/md:p-6, cancelled by PAGE_CLASS negative margins. The canvas band
  // keeps only a 12px gutter so the DAG shell keeps the viewport-based height it derives from 100dvh.
  const definitionsSectionStyle: CSSProperties = {
    display: "grid", gap: 0, padding: "0 12px", height: definitionsCollapsed || definitionsHeight === null ? "auto" : `${definitionsHeight}px`, overflow: definitionsHeight === null ? "visible" : "auto", minHeight: definitionsCollapsed ? "auto" : `${WORKFLOW_DEFINITIONS_MIN_HEIGHT}px`,
  };

  return (
    <div
      data-plugin-id={PLUGIN_ID}
      data-wf-readonly={!canWrite ? "true" : undefined}
      data-wf-no-admin={!canAdmin ? "true" : undefined}
      id="wf-page"
      className={PAGE_CLASS}
    >
      <style data-wf-cockpit-style="true">{COCKPIT_CSS}</style>
      <WorkflowControlBar runningCount={scopedActiveRuns.length} workflowCount={filteredWorkflows.length} runCount={scopedRecentRuns.length}
        showHelp={showHelp} onToggleHelp={() => setShowHelp(!showHelp)} showNewWorkflowForm={showNewWorkflowForm} onNewWorkflow={() => { if (!canWrite) return; setShowNewWorkflowForm(true); }}
        isRefreshing={isRefreshing} refreshButtonLabel={refreshButtonLabel} onRefresh={runOverviewRefresh}
        canWrite={canWrite} currentRole={currentRole} />
      <WorkflowsHarnessHeaderStrip companyId={companyId} className="mx-3.5 mt-2" />
      {/* [S7-1 R1] 데이터가 표시 중일 때 실패한 갱신은 숨기지 않고 한 줄로 알린다 — 다음 성공
          갱신(usePluginData 가 오류를 지운다)에서 사라진다. 전체 오류 화면은 데이터가 없을 때뿐. */}
      {overview.error && overview.data ? (
        <p key="overview-refresh-failed" role="status" className="mx-3.5 mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-200">
          워크플로 목록을 갱신하지 못했습니다: {overview.error.message}
        </p>
      ) : null}
      <section
        id="wf-definitions"
        key="definitions-section"
        style={definitionsSectionStyle}
        className="pt-2"
        onClickCapture={guardWorkflowMutationClick}
      >
        <div
          key="definitions-toolbar-row"
          className="mb-2 flex min-h-10 items-center rounded-xl border border-slate-200/90 bg-white/95 px-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] dark:border-white/[0.08] dark:bg-card dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
        >
          <WorkflowDefinitionsToolbar
            navigatorSearch={navigatorSearch}
            onNavigatorSearchChange={setNavigatorSearch}
            workflowScopeFilter={workflowScopeFilter}
            onWorkflowScopeFilterChange={setWorkflowScopeFilter}
            workflowStatusFilter={workflowStatusFilter}
            onWorkflowStatusFilterChange={setWorkflowStatusFilter}
            reusableCount={reusableWorkflows.length}
            manualCount={manualMissionWorkflows.length}
            activeCount={activeWorkflows.length}
            archivedCount={archivedWorkflows.length}
            definitionsCollapsed={definitionsCollapsed}
            onToggleCollapsed={() => setDefinitionsCollapsed((prev) => !prev)}
          />
        </div>
        {!definitionsCollapsed && (
          <Fragment key="definitions-body">
            {showNewWorkflowForm && canWrite ? (
              <WorkflowCreateForm companyId={companyId} projects={data.projects ?? []} toolSystem={toolSystem} availableTools={availableTools} availableToolGrants={availableToolGrants} renderGraphEditor={renderLazyWorkflowGraphEditor} onCreated={refreshOverview} onCancel={() => setShowNewWorkflowForm(false)} onLabelsRefresh={refreshLabels} />
            ) : (
              <DefinitionsTable
                key={companyId}
                workflows={filteredWorkflows}
                companyId={companyId}
                refreshOverview={refreshOverview}
                // [S7-1 R2 A2] 표의 갱신 계약은 아직 void 다 — 데이터를 돌려주는 조정기를 임시로
                //   값 버리는 래퍼로 넘기고, B2 가 표 계약을 데이터 반환형으로 바꾸며 직접 전달한다.
                //   회사별 key 로 표를 다시 마운트한다(두 번째 안전장치 — 로딩 화면이 이미 언마운트한다).
                refreshOverviewStrict={async (): Promise<void> => { await refreshOverviewStrict(); }}
                projects={data.projects ?? []}
                labels={labels}
                refreshLabels={refreshLabels}
                activeRuns={scopedActiveRuns}
                recentRuns={scopedRecentRuns}
                onManualRunStarted={setHighlightedRunId}
                highlightedRunId={highlightedRunId}
                onAbortRun={handleAbortRun}
                navigatorSearch={navigatorSearch}
                onEditingWorkflowChange={setSelectedHistoryWorkflowId}
                availableTools={availableTools}
                availableToolGrants={availableToolGrants}
              />
            )}
          </Fragment>
        )}
      </section>

      <WorkflowDefinitionsResizeHandle
        collapsed={definitionsCollapsed}
        height={definitionsHeight}
        minHeight={WORKFLOW_DEFINITIONS_MIN_HEIGHT}
        maxHeight={WORKFLOW_DEFINITIONS_MAX_HEIGHT}
        defaultHeight={WORKFLOW_DEFINITIONS_DEFAULT_HEIGHT}
        onHeightChange={handleDefinitionsHeightChange}
      />

      <div key="run-panels" className="grid min-w-0 gap-3.5 px-3.5 py-3.5 xl:grid-cols-2" onClickCapture={guardWorkflowMutationClick}>
        <WorkflowRunSections
          activeRunsScope={activeRunsScope}
          runHistoryScope={runHistoryScope}
          onActiveRunsScopeChange={setActiveRunsScope}
          onRunHistoryScopeChange={setRunHistoryScope}
          selectedHistoryWorkflow={selectedHistoryWorkflow}
          scopedActiveRuns={scopedActiveRuns}
          selectedActiveRuns={selectedActiveRuns}
          displayActiveRuns={displayActiveRuns}
          canFilterSelectedHistory={canFilterSelectedHistory}
          scopedRecentRuns={scopedRecentRuns}
          selectedHistoryRuns={selectedHistoryRuns}
          historyRuns={historyRuns}
          companyId={companyId}
          onAbortRun={handleAbortRun}
          onRefreshOverview={refreshOverview}
          highlightedRunId={highlightedRunId}
        />
      </div>

      {showHelp && <WorkflowHelpOverlay onClose={() => setShowHelp(false)} />}
    </div>
  );
}

export function Workflows(): JSX.Element {
  return <WorkflowPage context={{}} />;
}
