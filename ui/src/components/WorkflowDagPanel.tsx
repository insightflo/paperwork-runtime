import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  missionsApi,
  type MissionAgentEntry,
  type MissionAgentRole,
  type MissionWorkflowRun,
  type MissionWorkflowStep,
} from "../api/missions";
import { agentsApi } from "../api/agents";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import {
  buildLoopbackLanePath,
  buildTangentBezierPath,
  computePortOffsets,
  getConnectorVisualStyle,
  type ConnectorState,
} from "../pages/workflows/graph-editor/connector-styles";
import {
  DAG_PAN_DEFAULT,
  DAG_ZOOM_DEFAULT,
  findNextAttentionStepIndex,
  getStepAssignee,
  panDagBy,
  readDagUrlParams,
  resetDagPan,
  resetDagZoom,
  syncDagUrlParams,
  zoomInDag,
  zoomOutDag,
  type DagPanOffset,
} from "./workflows/dag-navigation";
import { WorkflowDagControls, WorkflowRunSelector } from "./workflows/WorkflowDagControls";
import {
  backEdgeDependencies,
  computeStepLevels,
  CONDITIONAL_CONNECTOR_STATE,
  CONDITIONAL_EDGE_LABEL,
  connectorPaint,
  ConnectorLabel,
  ConnectorPath,
  forwardConditionalDependencies,
  stepConnectorState,
  useElementWidth,
  type DagForwardEdge,
} from "./workflows/workflow-dag-graph-primitives";
import {
  formatStatusLabel,
  STEP_STATUS_TONE,
  WorkflowRunList,
  WorkflowRunSummaryHeader,
} from "./workflows/workflow-run-list";
import { WorkflowStepRow } from "./workflows/workflow-step-row";
import { GitBranch, User } from "lucide-react";

interface WorkflowDagPanelProps {
  missionId: string;
  /** Default Execution Flow view: "graph" (default, read-only DAG) or "text" (classic run/step list). */
  defaultMode?: "graph" | "text";
}

const ROLE_ORDER: MissionAgentRole[] = ["owner", "executor", "reviewer", "specialist", "observer"];

const ROLE_COLORS: Record<MissionAgentRole, string> = {
  owner: "border-sky-500/40 bg-sky-500/10 text-sky-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.55)] dark:border-sky-400/35 dark:bg-sky-400/10 dark:text-sky-300 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]",
  executor: "border-emerald-600/35 bg-emerald-500/10 text-emerald-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.55)] dark:border-emerald-400/35 dark:bg-emerald-400/10 dark:text-emerald-300 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]",
  reviewer: "border-violet-500/35 bg-violet-500/10 text-violet-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.55)] dark:border-violet-400/30 dark:bg-violet-400/10 dark:text-violet-300 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]",
  specialist: "border-amber-500/35 bg-amber-500/10 text-amber-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.55)] dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]",
  observer: "border-border bg-muted/40 text-slate-600 shadow-[inset_0_1px_0_rgba(255,255,255,0.55)] dark:border-slate-400/30 dark:bg-slate-400/10 dark:text-slate-300 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]",
};

// ---------------------------------------------------------------------------
// WorkflowDagPanel
// ---------------------------------------------------------------------------

export function WorkflowDagPanel({ missionId, defaultMode = "graph" }: WorkflowDagPanelProps) {
  const { selectedCompanyId } = useCompany();
  const [mode, setMode] = useState<"graph" | "text">(defaultMode);

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const {
    data: workflowRuns,
    isLoading: workflowRunsLoading,
    error: workflowRunsError,
  } = useQuery({
    queryKey: queryKeys.missions.workflowRuns(missionId),
    queryFn: () => missionsApi.listWorkflowRuns(missionId),
    enabled: !!missionId,
  });

  const agentMap = agents
    ? Object.fromEntries(agents.map((a) => [a.id, a.name]))
    : {};

  if (workflowRunsLoading) {
    return (
      <div className="space-y-2 py-2">
        {["mission-a", "mission-b", "mission-c"].map((key) => (
          <div key={key} className="h-12 animate-pulse rounded-[10px] border border-border bg-muted dark:border-border dark:bg-card" />
        ))}
      </div>
    );
  }

  if (workflowRunsError) {
    return (
      <p role="alert" className="tactile-card rounded-[12px] border-[var(--pw-hairline)] bg-card px-3 py-2 text-sm text-destructive dark:border-border dark:bg-card dark:text-red-300">Failed to load workflow runs.</p>
    );
  }

  return (
    <div className="space-y-6 tabular-nums text-foreground">
      <div className="tactile-card inline-flex items-center gap-0.5 rounded-[10px] border-[var(--pw-hairline)] bg-card p-0.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] dark:border-border dark:bg-card dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07)]" role="group" aria-label="Execution flow view">
        <button
          type="button"
          onClick={() => setMode("graph")}
          aria-pressed={mode === "graph"}
          className={cn(
            "rounded-l-[8px] px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] transition-colors",
            mode === "graph" ? "bg-cyan-600 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.24)] dark:bg-[var(--pw-cobalt-soft)] dark:text-[var(--pw-cobalt)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]" : "text-slate-500 hover:bg-muted hover:text-slate-900 dark:text-muted-foreground dark:hover:bg-accent dark:hover:text-slate-100",
          )}
        >
          Graph
        </button>
        <button
          type="button"
          onClick={() => setMode("text")}
          aria-pressed={mode === "text"}
          className={cn(
            "rounded-r-[8px] px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] transition-colors",
            mode === "text" ? "bg-cyan-600 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.24)] dark:bg-[var(--pw-cobalt-soft)] dark:text-[var(--pw-cobalt)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]" : "text-slate-500 hover:bg-muted hover:text-slate-900 dark:text-muted-foreground dark:hover:bg-accent dark:hover:text-slate-100",
          )}
        >
          Text
        </button>
      </div>

      {mode === "graph" ? (
        <WorkflowRunGraph runs={workflowRuns ?? []} missionId={missionId} agentMap={agentMap} />
      ) : (
        <WorkflowRunList runs={workflowRuns ?? []} missionId={missionId} agentMap={agentMap} />
      )}

      {/* Agent roster grouped by role */}
      <AgentRoster missionId={missionId} agentMap={agentMap} />
    </div>
  );
}


// WorkflowRunGraph — read-only DAG visualization (default Execution Flow view)
const GRAPH_CONTAINER_X_PADDING = 24;
const GRAPH_ROW_HEIGHT = 96;
const GRAPH_NODE_MIN_WIDTH = 180;
const GRAPH_NODE_MAX_WIDTH = 240;
const GRAPH_COLUMN_MIN_GAP = 32;
const GRAPH_BACK_EDGE_HEADROOM = 56;
const GRAPH_BACK_EDGE_LANE_STRIDE = 36;
const GRAPH_PORT_SPAN = 36;

function WorkflowRunGraph({
  runs,
  missionId,
  agentMap,
}: {
  runs: MissionWorkflowRun[];
  missionId: string;
  agentMap: Record<string, string>;
}) {
  const [selectedRunId, setSelectedRunId] = useState<string | null>(() => readDagUrlParams().runId);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(() => readDagUrlParams().stepId);
  const [zoom, setZoom] = useState<number>(DAG_ZOOM_DEFAULT);
  const [pan, setPan] = useState<DagPanOffset>(DAG_PAN_DEFAULT);
  const dragRef = useRef<{ pointerId: number; clientX: number; clientY: number; startPan: DagPanOffset } | null>(null);
  const [graphFrameRef, graphFrameWidth] = useElementWidth<HTMLDivElement>();

  if (runs.length === 0) {
    return (
      <div className="tactile-card rounded-[12px] border border-dashed border-border bg-card p-4 text-center text-slate-900 dark:border-border dark:bg-card dark:text-foreground">
        <GitBranch className="h-6 w-6 mx-auto mb-2 text-muted-foreground" />
        <p className="text-sm font-medium">No workflow runs for this mission yet.</p>
        <p className="text-xs text-muted-foreground mt-1">
          Mission-linked workflow runs will appear here once execution starts.
        </p>
      </div>
    );
  }

  // 기본 run: running 중인 것 우선, 없으면 첫 run. 사용자가 run selector 로 변경 가능.
  const runningRun = runs.find((run) => run.status === "running");
  const run = runs.find((candidate) => candidate.id === selectedRunId) ?? runningRun ?? runs[0];

  const branchPointStepIds = new Set(
    run.steps.flatMap((step) =>
      forwardConditionalDependencies(step)
        .filter((edge) => edge.when === "condition_true" || edge.when === "condition_false")
        .map((edge) => edge.stepId),
    ),
  );

  const levels = computeStepLevels(run.steps);
  const maxLevel = run.steps.length === 0 ? 0 : Math.max(0, ...run.steps.map((step) => levels.get(step.stepId) ?? 0));
  const columns: MissionWorkflowStep[][] = Array.from({ length: maxLevel + 1 }, () => []);
  run.steps.forEach((step) => {
    columns[levels.get(step.stepId) ?? 0]?.push(step);
  });
  const positionByKey = new Map<string, { col: number; row: number }>();
  columns.forEach((columnSteps, col) => {
    columnSteps.forEach((step, row) => {
      positionByKey.set(`${run.id}:${step.stepId}`, { col, row });
    });
  });
  const numRows = Math.max(1, ...columns.map((columnSteps) => columnSteps.length));
  const columnCount = maxLevel + 1;
  const minGraphWidth =
    columnCount * GRAPH_NODE_MIN_WIDTH + Math.max(0, columnCount - 1) * GRAPH_COLUMN_MIN_GAP;
  const availableGraphWidth = graphFrameWidth > 0
    ? Math.max(0, graphFrameWidth - GRAPH_CONTAINER_X_PADDING)
    : 0;
  const graphWidth = Math.max(availableGraphWidth, minGraphWidth);
  const nodeWidth = Math.min(
    GRAPH_NODE_MAX_WIDTH,
    Math.max(
      GRAPH_NODE_MIN_WIDTH,
      (graphWidth - Math.max(0, columnCount - 1) * GRAPH_COLUMN_MIN_GAP) / columnCount,
    ),
  );
  const columnGap = columnCount <= 1
    ? 0
    : Math.max(GRAPH_COLUMN_MIN_GAP, (graphWidth - nodeWidth * columnCount) / (columnCount - 1));
  const columnStride = nodeWidth + columnGap;
  // back-edge(rework loop) arc 를 담기 위한 상단 여백. lane 수만큼 노드 전체를 아래로 민다.
  const stepBackEdges = run.steps.flatMap((step) =>
    backEdgeDependencies(step).map((edge) => ({ edge, targetStepId: step.stepId })),
  );
  const validBackEdges = stepBackEdges.filter(({ edge, targetStepId }) =>
    positionByKey.has(`${run.id}:${edge.stepId}`) && positionByKey.has(`${run.id}:${targetStepId}`));
  const backEdgeHeadroom = validBackEdges.length > 0
    ? GRAPH_BACK_EDGE_HEADROOM + (validBackEdges.length - 1) * GRAPH_BACK_EDGE_LANE_STRIDE : 0;
  const graphHeight = backEdgeHeadroom + numRows * GRAPH_ROW_HEIGHT;
  const stepById = new Map(run.steps.map((step) => [step.stepId, step]));
  const plainEdgeKeys = new Set<string>();
  const forwardEdgeInputs: DagForwardEdge[] = [];

  run.steps.forEach((step) => {
    const pushForwardEdge = (dependencyId: string, state: ConnectorState | null, label: string | null) => {
      const sourceStep = stepById.get(dependencyId);
      if (!sourceStep || !positionByKey.has(`${run.id}:${dependencyId}`)) return;
      forwardEdgeInputs.push({
        sourceStepId: dependencyId,
        targetStepId: step.stepId,
        state: state ?? stepConnectorState(sourceStep),
        label,
      });
    };
    step.dependencies.forEach((dependencyId) => {
      plainEdgeKeys.add(`${dependencyId}->${step.stepId}`);
      pushForwardEdge(dependencyId, null, null);
    });
    forwardConditionalDependencies(step).forEach((edge) => {
      const state = edge.when ? CONDITIONAL_CONNECTOR_STATE[edge.when] ?? null : null;
      if (!state) {
        // when:"success"/undefined 는 legacy dependencies 와 동일 의미 — 같은 src->tgt 평범 edge 가 이미 있으면 생략(중복 방지)
        if (plainEdgeKeys.has(`${edge.stepId}->${step.stepId}`)) return;
        plainEdgeKeys.add(`${edge.stepId}->${step.stepId}`);
      }
      pushForwardEdge(edge.stepId, state, edge.when ? CONDITIONAL_EDGE_LABEL[edge.when] ?? null : null);
    });
  });

  const portIndexes = (keyForEdge: (edge: DagForwardEdge) => string) => {
    const groups = new Map<string, number[]>();
    forwardEdgeInputs.forEach((edge, index) => {
      const key = keyForEdge(edge);
      groups.set(key, [...(groups.get(key) ?? []), index]);
    });
    return new Map<number, number>([...groups.values()].flatMap((indexes) =>
      computePortOffsets(indexes.length, GRAPH_PORT_SPAN).map((offset, portIndex) =>
        [indexes[portIndex], offset] as const)));
  };
  const outgoingOffsets = portIndexes((edge) => edge.sourceStepId);
  const incomingOffsets = portIndexes((edge) => edge.targetStepId);

  const edges = forwardEdgeInputs.flatMap((edge, index) => {
    const source = positionByKey.get(`${run.id}:${edge.sourceStepId}`);
    const target = positionByKey.get(`${run.id}:${edge.targetStepId}`);
    if (!source || !target) return [];
    const x1 = source.col * columnStride + nodeWidth;
    const x2 = target.col * columnStride;
    const y1 = backEdgeHeadroom + source.row * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2 + (outgoingOffsets.get(index) ?? 0);
    const y2 = backEdgeHeadroom + target.row * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2 + (incomingOffsets.get(index) ?? 0);
    return [{
      key: `${run.id}:forward:${edge.sourceStepId}->${edge.targetStepId}:${index}`,
      path: buildTangentBezierPath(x1, y1, x2, y2),
      labelX: (x1 + x2) / 2,
      labelY: (y1 + y2) / 2 - 8,
      label: edge.label,
      state: edge.state,
      sourceStepId: edge.sourceStepId,
      targetStepId: edge.targetStepId,
      visual: getConnectorVisualStyle(edge.state),
    }];
  });

  // back-edge 는 상단 여백을 지나는 staggered overhead lane 으로 그린다(레이아웃은 forward-only 유지).
  const backEdgeArcs = validBackEdges.map(({ edge, targetStepId }, laneIndex) => {
    const sourcePos = positionByKey.get(`${run.id}:${edge.stepId}`)!;
    const targetPos = positionByKey.get(`${run.id}:${targetStepId}`)!;
    const sx = sourcePos.col * columnStride + nodeWidth / 2;
    const sy = backEdgeHeadroom + sourcePos.row * GRAPH_ROW_HEIGHT;
    const tx = targetPos.col * columnStride + nodeWidth / 2;
    const ty = backEdgeHeadroom + targetPos.row * GRAPH_ROW_HEIGHT;
    return {
      key: `${run.id}:back:${edge.stepId}->${targetStepId}`,
      ...buildLoopbackLanePath(sx, sy, tx, ty, laneIndex),
      label: `rework ×${edge.maxIterations ?? "?"}`,
      visual: getConnectorVisualStyle("rework"),
    };
  });

  const selectedStep = selectedStepId ? run.steps.find((step) => step.stepId === selectedStepId) ?? null : null;

  const handleSelectRun = (runId: string) => {
    setSelectedRunId(runId);
    setSelectedStepId(null);
    syncDagUrlParams({ runId, stepId: null });
  };
  const handleSelectStep = (nextStepId: string | null) => {
    setSelectedStepId(nextStepId);
    syncDagUrlParams({ runId: run.id, stepId: nextStepId });
  };
  const handleJumpToAttention = () => {
    const nextIndex = findNextAttentionStepIndex(run.steps, selectedStepId);
    const nextStep = nextIndex >= 0 ? run.steps[nextIndex] : undefined;
    if (!nextStep) return;
    handleSelectStep(nextStep.stepId);
    const targetBtn = [...(graphFrameRef.current?.querySelectorAll<HTMLButtonElement>("button[data-step-id]") ?? [])]
      .find((btn) => btn.dataset.stepId === nextStep.stepId);
    if (targetBtn && typeof targetBtn.scrollIntoView === "function") {
      targetBtn.scrollIntoView({ block: "nearest", inline: "center" });
    }
  };
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement | null)?.closest("button, a, input")) return;
    dragRef.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, startPan: pan };
  };
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setPan(panDagBy(drag.startPan, event.clientX - drag.clientX, event.clientY - drag.clientY));
  };
  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  };

  return (
    <div className="space-y-3">
      <div className="tactile-card rounded-[12px] border-[var(--pw-hairline)] bg-card p-4 space-y-2 text-slate-900 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_10px_28px_rgba(15,23,42,0.10)] dark:border-border dark:bg-card dark:text-foreground dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_10px_28px_rgba(0,0,0,0.42)]">
        <WorkflowRunSummaryHeader
          run={run}
          actions={
            <a
              href={missionsApi.workflowRunFlowmapDownloadPath(missionId, run.id)}
              download
              className="rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-[var(--pw-cobalt)] shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] transition-colors hover:border-[var(--pw-cobalt)]/35 hover:bg-accent dark:border-[var(--pw-cobalt)]/25 dark:bg-background dark:text-[var(--pw-cobalt)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] dark:hover:bg-accent"
              title="Download this run as a single-file interactive flowmap HTML (IF branches + rework loops included)"
            >
              Export flowmap
            </a>
          }
        />
        <WorkflowRunSelector runs={runs} activeRunId={run.id} onSelectRun={handleSelectRun} />
      </div>

      <WorkflowDagControls
        zoom={zoom}
        pan={pan}
        steps={run.steps}
        selectedStep={selectedStep}
        missionId={missionId}
        agentMap={agentMap}
        onZoomIn={() => setZoom((z) => zoomInDag(z))}
        onZoomOut={() => setZoom((z) => zoomOutDag(z))}
        onReset={() => {
          setZoom(resetDagZoom());
          setPan(resetDagPan());
        }}
        onJumpToAttention={handleJumpToAttention}
      />

      {run.steps.length === 0 ? (
        <div className="tactile-card rounded-[12px] border border-dashed border-border bg-card p-4 text-center text-slate-900 dark:border-border dark:bg-card dark:text-foreground text-sm text-muted-foreground">
          No steps in this run.
        </div>
      ) : (
        <div
          ref={graphFrameRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          className="tactile-card overflow-auto overscroll-contain rounded-[12px] border-[var(--pw-hairline)] bg-muted/40 p-3 cursor-grab active:cursor-grabbing dark:border-border dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),inset_0_12px_32px_rgba(0,0,0,0.22)]"
        >
          <div
            className="relative"
            data-testid="dag-canvas"
            data-zoom={zoom}
            data-pan-x={pan.x}
            data-pan-y={pan.y}
            style={{
              width: graphFrameWidth > 0 ? graphWidth : "100%",
              minWidth: minGraphWidth,
              height: graphHeight,
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transformOrigin: "0 0",
            }}
          >
            <svg
              className="absolute inset-0 pointer-events-none text-border"
              width="100%"
              height={graphHeight}
              viewBox={`0 0 ${graphWidth} ${graphHeight}`}
              aria-hidden="true"
            >
              <defs>
                <marker id="wf-dag-arrow-context" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                  <path d="M0,0 L8,4 L0,8 Z" fill="context-stroke" />
                </marker>
              </defs>
              {edges.map((edge) => (
                <g key={edge.key} data-connector-state={edge.state}
                  data-source-step-id={edge.sourceStepId} data-target-step-id={edge.targetStepId}>
                  <ConnectorPath path={edge.path} visual={{ ...edge.visual, stroke: connectorPaint(edge.state, edge.visual.stroke) }} />
                  {edge.label ? (
                    <ConnectorLabel x={edge.labelX} y={edge.labelY} label={edge.label} stroke={connectorPaint(edge.state, edge.visual.stroke)} />
                  ) : null}
                </g>
              ))}
              {backEdgeArcs.map((arc) => (
                <g key={arc.key} data-connector-state="rework">
                  <ConnectorPath path={arc.path} visual={{ ...arc.visual, stroke: connectorPaint("rework", arc.visual.stroke) }} />
                  <ConnectorLabel x={arc.labelX} y={arc.labelY} label={arc.label} stroke={connectorPaint("rework", arc.visual.stroke)} />
                </g>
              ))}
            </svg>
            {run.steps.map((step) => {
              const position = positionByKey.get(`${run.id}:${step.stepId}`);
              if (!position) return null;
              const assignee = getStepAssignee(step, agentMap);
              const isEntry = step.dependencies.length === 0 && forwardConditionalDependencies(step).length === 0;
              const isBranchPoint = branchPointStepIds.has(step.stepId);
              const isSelected = selectedStepId === step.stepId;
              const tone = STEP_STATUS_TONE[step.status] ?? STEP_STATUS_TONE.pending;
              const emphasis =
                step.status === "failed"
                  ? "border-red-500/70 dark:border-red-400/60"
                  : step.status === "running"
                    ? "border-cyan-500/70 dark:border-[var(--pw-cobalt)]/60"
                    : "border-border dark:border-border";
              return (
                <button
                  key={`${run.id}-${step.stepId}`}
                  type="button"
                  data-step-id={step.stepId}
                  onClick={() => handleSelectStep(isSelected ? null : step.stepId)}
                  aria-pressed={isSelected}
                  title={step.name}
                  className={cn(
                    "absolute rounded-[10px] border bg-card px-2.5 py-2 text-left text-slate-900 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_4px_14px_rgba(15,23,42,0.08)] transition-[color,background-color,border-color,box-shadow,transform] hover:border-[var(--pw-cobalt)]/35 hover:bg-accent motion-safe:enabled:active:scale-[0.96] dark:bg-card dark:text-foreground dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_8px_22px_rgba(0,0,0,0.34)] dark:hover:border-[var(--pw-cobalt)]/40 dark:hover:bg-accent",
                    emphasis,
                    isSelected ? "ring-2 ring-cyan-500/35 dark:ring-emerald-400/45" : "",
                  )}
                  style={{
                    left: position.col * columnStride,
                    top: backEdgeHeadroom + position.row * GRAPH_ROW_HEIGHT,
                    width: nodeWidth,
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", tone)} />
                    <span className="truncate text-xs font-medium">{step.name}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                    <span className="uppercase tracking-wide">{formatStatusLabel(step.status)}</span>
                    {isEntry ? <span className="rounded border border-emerald-600/35 bg-emerald-500/10 px-1 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-400/10 dark:text-emerald-400">Entry</span> : null}
                    {isBranchPoint ? (
                      <span className="rounded border border-cyan-600/40 bg-cyan-500/10 px-1 text-[var(--pw-cobalt)] dark:border-[var(--pw-cobalt)]/35 dark:bg-[var(--pw-cobalt-soft)] dark:text-[var(--pw-cobalt)]">IF</span>
                    ) : null}
                    <span className="truncate">{assignee.label}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                    {step.issue ? <span className="font-mono">{step.issue.identifier ?? step.issue.id}</span> : null}
                    {step.workProducts.length > 0 ? (
                      <span className="rounded border border-border bg-muted/40 px-1 dark:border-border dark:bg-muted/40">wp·{step.workProducts.length}</span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {selectedStep ? (
        <div className="space-y-1.5">
          <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">Selected step</p>
          <WorkflowStepRow
            missionId={missionId}
            step={selectedStep}
            steps={run.steps}
            agentMap={agentMap}
            stepRunId={selectedStep.stepRunId ?? null}
          />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          Select a step node to see full detail (issue, assignee, tools, knowledge bases, work products).
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// AgentRoster — fetches /missions/:id agents directly via the missions detail
// ---------------------------------------------------------------------------

interface AgentRosterProps {
  missionId: string;
  agentMap: Record<string, string>;
}

interface MissionAgentRosterResult {
  entries: MissionAgentEntry[];
  endpointAvailable: boolean;
}

function AgentRoster({ missionId, agentMap }: AgentRosterProps) {
  const { data: rosterData, isLoading } = useQuery<MissionAgentRosterResult>({
    queryKey: [...queryKeys.missions.detail(missionId), "agents"],
    queryFn: async () => {
      try {
        return {
          entries: await missionsApi.listAgents(missionId),
          endpointAvailable: true,
        };
      } catch (error) {
        const status =
          error instanceof Error && "status" in error
            ? Number((error as Error & { status?: number }).status)
            : null;
        if (status === 404) {
          return {
            entries: [],
            endpointAvailable: false,
          };
        }
        throw new Error("Failed to load mission roster");
      }
    },
    enabled: !!missionId,
  });

  if (isLoading) {
    return (
      <div className="space-y-1">
        {["roster-a", "roster-b"].map((key) => (
          <div key={key} className="h-10 animate-pulse rounded-[10px] border border-border bg-muted dark:border-border dark:bg-card" />
        ))}
      </div>
    );
  }

  const entries: MissionAgentEntry[] = rosterData?.entries ?? [];

  if (rosterData?.endpointAvailable === false) {
    return (
      <div className="tactile-card flex flex-col items-center rounded-[12px] border-[var(--pw-hairline)] bg-card py-6 text-center text-slate-900 dark:border-border dark:bg-card dark:text-foreground">
        <User className="h-6 w-6 mb-2 text-muted-foreground" />
        <p className="text-sm text-muted-foreground">Mission roster is not available yet.</p>
        <p className="text-xs text-muted-foreground mt-1">
          This workspace can still show mission details while the roster endpoint is being rolled out.
        </p>
      </div>
    );
  }

  if (entries.length === 0) {
    return (
      <div className="tactile-card flex flex-col items-center rounded-[12px] border-[var(--pw-hairline)] bg-card py-6 text-center text-slate-900 dark:border-border dark:bg-card dark:text-foreground">
        <User className="h-6 w-6 mb-2 text-muted-foreground" />
        <p className="text-sm text-muted-foreground">No agents assigned to this mission.</p>
      </div>
    );
  }

  // Sort by canonical role order
  const sorted = [...entries].sort(
    (a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role),
  );

  // Group by role
  const grouped = ROLE_ORDER.reduce<Record<string, MissionAgentEntry[]>>((acc, role) => {
    const members = sorted.filter((e) => e.role === role);
    if (members.length > 0) acc[role] = members;
    return acc;
  }, {});

  return (
    <div className="space-y-4">
      {Object.entries(grouped).map(([role, members]) => (
        <div key={role} className="space-y-1.5">
          <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            {role}
          </p>
          <div className="flex flex-wrap gap-2">
            {members.map((entry) => (
              <div
                key={entry.agentId}
                className={cn(
                  "flex items-center gap-1.5 rounded-md border px-3 py-1.5 font-mono text-[11px] font-semibold tabular-nums shadow-[inset_0_1px_0_rgba(255,255,255,0.45)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]",
                  ROLE_COLORS[entry.role as MissionAgentRole] ?? "border-border bg-muted text-muted-foreground",
                )}
              >
                <User className="h-3 w-3" />
                {agentMap[entry.agentId] ?? entry.agentId}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
