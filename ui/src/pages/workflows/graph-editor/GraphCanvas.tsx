// [파일 목적] 워크플로우 그래프 에디터의 캔버스(노드/엣지 SVG, 팬/줌/드래그/클릭/컨텍스트 메뉴)를
// 렌더링하는 프레젠테이션 컴포넌트. 모든 상태와 핸들러는 부모(WorkflowGraphEditor 코디네이터)가
// 소유하며 이 컴포넌트는 props로 전달받은 값/콜백만 사용한다.
// [주요 흐름] graph-workbench-main 래퍼 안에 (1) 편집 툴 독, (2) 컨텍스트 메뉴, (3) 컨테이너/그룹/엣지/노드
// SVG 레이어, (4) 보기 툴 독, (5) 상태 스트립을 그린다.
// [외부 연결] ../workflow-graph.js(모델/타입), ./graphStyles.js, ./graphUiUtils.js, ./GraphToolbar.js,
// ../workflow-page-styles.js, react.
// [수정시 주의] 캔버스 전용 상태(pan/scale/drag)는 절대 여기서 만들지 말고 코디네이터에서 props로 넘길 것.
// 루트 Workflows.tsx를 역참조(import)하지 말 것.
import * as React from "react";
import { type JSX } from "react";
import type { StepDraft } from "../step-draft.js";
import type { PendingWorkflowConnection } from "../workflow-control-nodes.js";
import {
  type WorkflowGraphContainerSummary,
  type WorkflowGraphEdge,
  type WorkflowGraphModel,
  type WorkflowGraphWorkbenchSummary,
} from "../workflow-graph.js";
import { graphPolicyBadgeStyle, statusBadgeStyle } from "../workflow-page-styles.js";
import {
  graphCanvasStyle,
  graphEdgeRemoveButtonStyle,
  graphNodeStyle,
  graphWorkbenchMainStyle,
} from "./graphStyles.js";
import {
  containerColor,
  type GraphContextMenuState,
  type GraphEdgeActionAnchor,
} from "./graphUiUtils.js";
import { GraphCanvasEditTools, GraphCanvasViewTools } from "./GraphCanvasControls.js";
import { GraphCanvasContextMenu } from "./GraphCanvasContextMenu.js";
import { nodeLogicalClassBadgeLabel, nodeLogicalClassBadgeStyle, resolveNodeLogicalClass } from "./node-logical-class.js";
import { GraphCanvasStatusStrip, type WorkflowLogicalClassCounts } from "./GraphCanvasStatusStrip.js";
import { GraphNodeHandles } from "./GraphNodeHandles.js";
import { GraphConnectionEffects } from "./GraphConnectionEffects.js";
import { GraphCanvasEdges, type GraphEdgeFocus } from "./GraphCanvasEdges.js";
import { computeGraphEdgeLayouts, type EdgeRouteStyle } from "./graphEdgeGeometry.js";

export interface GraphCanvasProps {
  graph: WorkflowGraphModel;
  canvasWidth: number;
  canvasHeight: number;
  canvasScale: number;
  canvasPanX: number;
  canvasPanY: number;
  isCanvasPanning: boolean;
  draggingStepId: string | null;
  pendingConnection: PendingWorkflowConnection | null;
  graphCanvasRef: React.RefObject<HTMLDivElement | null>;
  selectedStep: StepDraft | null;
  selectedEdgeId: string | null;
  selectedEdgeActionAnchor: GraphEdgeActionAnchor | null;
  graphContextMenu: GraphContextMenuState | null;
  selectedContainerSummary: WorkflowGraphContainerSummary | null;
  selectedPathNodeIds: Set<string>;
  matchingNodeIds: Set<string>;
  availableTools: { name: string }[];
  workbenchSummary: WorkflowGraphWorkbenchSummary;
  // handlers
  beginCanvasPan: (event: React.PointerEvent<HTMLDivElement>) => void;
  handleCanvasPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
  endCanvasPan: (event: React.PointerEvent<HTMLDivElement>) => void;
  handleCanvasClick: () => void;
  handleCanvasContextMenu: (event: React.MouseEvent<HTMLDivElement>) => void;
  stopGraphControlEvent: (event: React.SyntheticEvent<HTMLElement>) => void;
  handleEdgeClick: (event: React.MouseEvent<Element>, edge: WorkflowGraphEdge) => void;
  handleEdgeDoubleClick: (event: React.MouseEvent<Element>, edge: WorkflowGraphEdge) => void;
  handleEdgeContextMenu: (event: React.MouseEvent<Element>, edge: WorkflowGraphEdge) => void;
  beginNodeDrag: (event: React.PointerEvent<HTMLButtonElement>, stepId: string, x: number, y: number) => void;
  handleNodePointerMove: (event: React.PointerEvent<HTMLButtonElement>) => void;
  endNodeDrag: (event: React.PointerEvent<HTMLButtonElement>) => void;
  handleNodeClick: (event: React.MouseEvent<HTMLButtonElement>, stepId: string) => void;
  handleNodeDoubleClick: (event: React.MouseEvent<HTMLButtonElement>, stepId: string) => void;
  handleNodeKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>, stepId: string) => void;
  handleNodeContextMenu: (event: React.MouseEvent<HTMLElement>, stepId: string) => void;
  beginEdgeConnection: (event: React.PointerEvent<HTMLElement>, connection: PendingWorkflowConnection) => void;
  completeEdgeConnection: (event: React.PointerEvent<HTMLElement> | React.MouseEvent<HTMLElement>, targetId: string) => void;
  disconnect: (sourceId: string, targetId: string, when?: string) => void;
  setCanvasScaleFromPoint: (nextScale: number, clientX?: number, clientY?: number) => void;
  runWorkbenchAction: (actionId: string) => void;
  runNodeContextAction: (actionId: string, stepId: string) => void;
  runEdgeContextAction: (actionId: string, sourceId: string, targetId: string) => void;
  runCanvasContextAction: (actionId: string) => void;
  addAfter: (stepId: string | null) => void;
  handleDeleteGraphObjectPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => void;
  edgeRouteStyle?: EdgeRouteStyle;
  onEdgeRouteStyleChange?: (style: EdgeRouteStyle) => void;
  snapToGrid?: boolean;
  onSnapToGridChange?: (snap: boolean) => void;
}

function heightsEqual(a: Record<string, number>, b: Record<string, number>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => a[key] === b[key]);
}

// [목적] 워크플로우 그래프 캔버스(노드/엣지/팬/줌/컨텍스트 메뉴) 렌더.
// [입력] GraphCanvasProps — 코디네이터가 소유한 상태/파생값/핸들러.
// [출력] JSX.Element (graph-workbench-main 래퍼).
// [연결] WorkflowGraphEditor 코디네이터가 렌더.
// [주의] 상태를 직접 생성하지 말 것. 동작 변경 없이 props 기반 렌더만 수행.
export function GraphCanvas({
  graph,
  canvasWidth,
  canvasHeight,
  canvasScale,
  canvasPanX,
  canvasPanY,
  isCanvasPanning,
  draggingStepId,
  pendingConnection,
  graphCanvasRef,
  selectedStep,
  selectedEdgeId,
  selectedEdgeActionAnchor,
  graphContextMenu,
  selectedContainerSummary,
  selectedPathNodeIds,
  matchingNodeIds,
  availableTools,
  workbenchSummary,
  beginCanvasPan,
  handleCanvasPointerMove,
  endCanvasPan,
  handleCanvasClick,
  handleCanvasContextMenu,
  stopGraphControlEvent,
  handleEdgeClick,
  handleEdgeDoubleClick,
  handleEdgeContextMenu,
  beginNodeDrag,
  handleNodePointerMove,
  endNodeDrag,
  handleNodeClick,
  handleNodeDoubleClick,
  handleNodeKeyDown,
  handleNodeContextMenu,
  beginEdgeConnection,
  completeEdgeConnection,
  disconnect,
  setCanvasScaleFromPoint,
  runWorkbenchAction,
  runNodeContextAction,
  runEdgeContextAction,
  runCanvasContextAction,
  addAfter,
  handleDeleteGraphObjectPointerDown,
  edgeRouteStyle = "elbow",
  onEdgeRouteStyleChange,
  snapToGrid,
  onSnapToGridChange,
}: GraphCanvasProps): JSX.Element {
  const [hoveredNodeId, setHoveredNodeId] = React.useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = React.useState<string | null>(null);
  const [measuredHeights, setMeasuredHeights] = React.useState<Record<string, number>>({});
  const nodesLayerRef = React.useRef<HTMLDivElement | null>(null);
  const nodeIdsKey = graph.nodes.map((node) => node.id).join("\0");

  React.useEffect(() => {
    const layer = nodesLayerRef.current;
    if (!layer) return;
    const elements = Array.from(layer.querySelectorAll<HTMLElement>("[data-graph-node-id]"));
    const collect = (updates?: Map<string, number>) => {
      setMeasuredHeights((prev) => {
        const next: Record<string, number> = {};
        for (const el of elements) {
          const id = el.dataset.graphNodeId?.trim();
          if (!id) continue;
          const h = updates?.get(id) ?? (el.offsetHeight > 0 ? Math.round(el.offsetHeight) : prev[id] ?? 0);
          if (h > 0) next[id] = h;
        }
        return heightsEqual(prev, next) ? prev : next;
      });
    };
    collect();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const updates = new Map<string, number>();
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const id = el.dataset.graphNodeId?.trim();
        if (!id) continue;
        const blockSize = entry.borderBoxSize?.[0]?.blockSize;
        const h = typeof blockSize === "number" && blockSize > 0 ? Math.round(blockSize) : Math.round(el.offsetHeight);
        if (h > 0) updates.set(id, h);
      }
      if (updates.size > 0) collect(updates);
    });
    for (const el of elements) observer.observe(el);
    return () => observer.disconnect();
  }, [nodeIdsKey]);

  const edgeLayouts = React.useMemo(
    () => computeGraphEdgeLayouts(graph, { routeStyle: edgeRouteStyle, measuredHeights }),
    [graph, edgeRouteStyle, measuredHeights],
  );
  const selectedEdgeLayout = selectedEdgeActionAnchor
    ? edgeLayouts.get(selectedEdgeActionAnchor.edge.id)
    : undefined;
  const activeHoveredEdgeId = hoveredEdgeId && graph.edges.some((edge) => edge.id === hoveredEdgeId) ? hoveredEdgeId : null;
  const activeHoveredNodeId = hoveredNodeId && graph.nodes.some((node) => node.id === hoveredNodeId) ? hoveredNodeId : null;
  const selectedEdgeFocusId = selectedEdgeId && graph.edges.some((edge) => edge.id === selectedEdgeId) ? selectedEdgeId : null;
  const selectedNodeFocusId = graph.nodes.find((node) => node.step.id === selectedStep?.id)?.id ?? null;
  // [목적] 노드 스텝을 논리 클래스(함수/AI 에이전트/사람 대기)로 집계해 상태 스트립 범례에 전달한다.
  // [주의] 읽기 전용 파생값 — 저장된 스텝 형태는 바꾸지 않는다(graphApprovalRequired → human_wait 읽기 승격).
  const logicalClassCounts = React.useMemo<WorkflowLogicalClassCounts>(() => {
    const counts: WorkflowLogicalClassCounts = { function: 0, ai_agent: 0, human_wait: 0 };
    for (const node of graph.nodes) counts[resolveNodeLogicalClass(node.step)] += 1;
    return counts;
  }, [graph]);
  const edgeEmphasisFocus: GraphEdgeFocus = activeHoveredEdgeId
    ? { type: "edge", id: activeHoveredEdgeId }
    : activeHoveredNodeId
      ? { type: "node", id: activeHoveredNodeId }
      : selectedEdgeFocusId
        ? { type: "edge", id: selectedEdgeFocusId }
        : selectedNodeFocusId
          ? { type: "node", id: selectedNodeFocusId }
          : null;
  return (
    <div key="graph-workbench-main" style={graphWorkbenchMainStyle}>
      <div style={{ position: "relative", minHeight: 0 }}>
      <div key="graph-canvas" ref={graphCanvasRef}
        style={{ ...graphCanvasStyle, minHeight: 0, overflow: "auto", cursor: isCanvasPanning ? "grabbing" : "grab" }}
        onPointerDown={beginCanvasPan}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={endCanvasPan}
        onPointerCancel={endCanvasPan}
        onPointerLeave={() => {
          setHoveredNodeId(null);
          setHoveredEdgeId(null);
        }}
        onContextMenu={handleCanvasContextMenu}
        onClick={handleCanvasClick}
      >
        <GraphCanvasContextMenu
          graphContextMenu={graphContextMenu}
          availableTools={availableTools}
          stopGraphControlEvent={stopGraphControlEvent}
          runNodeContextAction={runNodeContextAction}
          runEdgeContextAction={runEdgeContextAction}
          runCanvasContextAction={runCanvasContextAction}
        />
        <div
          key="graph-canvas-inner"
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
          }}
        >
        <div
          key="graph-canvas-content"
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: "100%", minWidth: `${canvasWidth}px`,
            height: "100%", minHeight: `${canvasHeight}px`,
            overflow: "visible",
            transform: `translate(${canvasPanX}px, ${canvasPanY}px) scale(${canvasScale})`,
            transformOrigin: "0 0",
            transition: draggingStepId || isCanvasPanning ? "none" : "transform 140ms ease",
            pointerEvents: "none",
          }}
        >
          <div key="graph-containers" style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
            {graph.containers.map((container) => {
              const color = containerColor(container.type);
              const selected = selectedContainerSummary?.id === container.id;
              return (
                <button key={container.id} type="button" aria-label={`Select ${container.type} container ${container.title}`}
                  style={{
                    position: "absolute", left: container.x, top: container.y, width: container.width, height: container.height,
                    padding: 0, border: `${selected ? "2px solid" : "1px dashed"} ${color}`, borderRadius: "8px",
                    background: `color-mix(in srgb, ${color} 8%, transparent)`,
                    boxShadow: selected ? `0 0 0 2px color-mix(in srgb, ${color} 24%, transparent)` : "none",
                    cursor: "pointer", pointerEvents: "auto", textAlign: "left",
                  }}>
                  <div key="container-label"
                    style={{
                      display: "inline-flex", alignItems: "center", gap: "6px", maxWidth: "calc(100% - 16px)", margin: "6px",
                      padding: "3px 7px", borderRadius: "6px", background: "var(--background, #020617)", color,
                      fontSize: "11px", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                    }}>
                    <span key="type" style={{ textTransform: "uppercase" }}>{container.type}</span>
                    <span key="title">{container.title}</span>
                  </div>
                  {container.description ? (
                    <div key="description"
                      style={{
                        margin: "0 8px", maxWidth: "calc(100% - 16px)", color: "var(--muted-foreground, #94a3b8)",
                        fontSize: "11px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                      }}>
                      {container.description}
                    </div>
                  ) : null}
                  {container.badges.length > 0 ? (
                    <div key="badges" style={{ display: "flex", flexWrap: "wrap", gap: "4px", margin: "6px 8px 0" }}>
                      {container.badges.map((badge) => (
                        <span key={badge} style={{ ...graphPolicyBadgeStyle, color }}>{badge}</span>
                      ))}
                    </div>
                  ) : null}
                </button>
              );
            })}
          </div>
          <div key="graph-groups" style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
            {graph.groups.filter((group) => !group.collapsed).map((group) => (
              <div key={group.id}
                style={{
                  position: "absolute", left: group.x, top: group.y, width: group.width, height: group.height,
                  border: `1px solid ${group.color}`, borderRadius: "8px",
                  background: `color-mix(in srgb, ${group.color} 10%, transparent)`, pointerEvents: "none",
                }}>
                <div style={{
                  display: "inline-flex", maxWidth: "calc(100% - 16px)", margin: "6px", padding: "3px 7px", borderRadius: "6px",
                  background: "var(--background, #020617)", color: group.color, fontSize: "11px", fontWeight: 700,
                  overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                }}>
                  {group.title}
                </div>
              </div>
            ))}
          </div>
          <GraphCanvasEdges graph={graph} edgeLayouts={edgeLayouts} selectedEdgeId={selectedEdgeId}
            handleEdgeClick={handleEdgeClick} handleEdgeDoubleClick={handleEdgeDoubleClick}
            handleEdgeContextMenu={handleEdgeContextMenu} focus={edgeEmphasisFocus}
            setHoveredEdgeId={setHoveredEdgeId} />
          <GraphConnectionEffects graph={graph} pendingConnection={pendingConnection}
            canvasScale={canvasScale} graphCanvasRef={graphCanvasRef} />
          {selectedEdgeActionAnchor ? (
            <button
              key="graph-edge-remove"
              type="button"
              data-graph-edge-remove="true"
              aria-label={`Remove relationship from ${selectedEdgeActionAnchor.edge.source} to ${selectedEdgeActionAnchor.edge.target}`}
              title="Remove relationship"
              style={{
                ...graphEdgeRemoveButtonStyle,
                left: (selectedEdgeLayout?.removeX ?? selectedEdgeActionAnchor.x) - 11,
                top: (selectedEdgeLayout?.removeY ?? selectedEdgeActionAnchor.y) - 11,
              }}
              onPointerDown={stopGraphControlEvent}
              onPointerUp={stopGraphControlEvent}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                disconnect(selectedEdgeActionAnchor.edge.source, selectedEdgeActionAnchor.edge.target, selectedEdgeActionAnchor.edge.when);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                handleEdgeContextMenu(event, selectedEdgeActionAnchor.edge);
              }}
            >
              -
            </button>
          ) : null}
          <div key="graph-nodes" ref={nodesLayerRef} style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
            {graph.nodes.map((node) => {
              const selected = selectedStep?.id === node.step.id;
              const matched = matchingNodeIds.has(node.id);
              const inSelection = !selected && selectedPathNodeIds.has(node.id);
              const showNodeMetadata = selected || matched || inSelection;
              // [목적] 노드 카드마다 논리 클래스 배지(함수/AI 에이전트/사람 대기)를 읽기 전용으로 덧그린다.
              // human_wait(구조적 일시정지 게이트)는 data-pause-gate + title 툴팁으로 시각 구분한다.
              // [주의] 저장된 스텝 형태는 바꾸지 않는다(graphApprovalRequired → human_wait 읽기 승격).
              const logicalClass = resolveNodeLogicalClass(node.step);
              const logicalPauseGate = logicalClass === "human_wait";
              const badgeSections = [
                ["badges", node.advanced.badges, undefined], ["testing-badges", node.testing.badges, "#fbbf24"],
                ["execution-badges", node.execution.badges, "#38bdf8"], ["data-flow-badges", node.dataFlow.badges, "#a78bfa"],
                ["resource-badges", node.resources.badges, "#34d399"], ["runtime-badges", node.runStatus.runtimeBadges, "#f97316"],
              ] as const;
              return (
                <button key={node.id || node.order} type="button" data-graph-node="true" data-graph-node-id={node.step.id}
                  style={{
                    ...graphNodeStyle(selected, node.kind, matched, inSelection), left: node.x, top: node.y,
                    cursor: draggingStepId === node.step.id ? "grabbing" : "grab", touchAction: "none", pointerEvents: "auto",
                  }}
                  onPointerDown={(event) => beginNodeDrag(event, node.step.id, node.x, node.y)}
                  onPointerMove={handleNodePointerMove}
                  onPointerEnter={() => setHoveredNodeId(node.id)}
                  onPointerLeave={() => setHoveredNodeId(null)}
                  onMouseEnter={() => setHoveredNodeId(node.id)}
                  onMouseLeave={() => setHoveredNodeId(null)}
                  onPointerUp={endNodeDrag}
                  onPointerCancel={endNodeDrag}
                  onContextMenu={(event) => handleNodeContextMenu(event, node.step.id)}
                  onClick={(event) => handleNodeClick(event, node.step.id)}
                  onDoubleClick={(event) => handleNodeDoubleClick(event, node.step.id)}
                  onKeyDown={(event) => handleNodeKeyDown(event, node.step.id)}
                >
                  <GraphNodeHandles step={node.step} pendingConnection={pendingConnection}
                    beginEdgeConnection={beginEdgeConnection} completeEdgeConnection={completeEdgeConnection} />
                  <span key="meta-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                    <span key="kind" style={{ fontSize: "11px", color: "var(--muted-foreground, #94a3b8)", textTransform: "uppercase" }}>{node.kind}</span>
                    <span key="status" style={{ ...statusBadgeStyle(node.runStatus.status), fontSize: "10px" }}>{node.runStatus.status}</span>
                  </span>
                  <span key="logical-class" data-node-logical-class={logicalClass}
                    data-pause-gate={logicalPauseGate ? "true" : undefined}
                    title={logicalPauseGate ? "Structural pause gate — the run waits for a person" : undefined}
                    style={{ ...nodeLogicalClassBadgeStyle[logicalClass], marginTop: "4px" }}>
                    {nodeLogicalClassBadgeLabel(logicalClass)}
                  </span>
                  <span key="label" style={{ display: "block", marginTop: "6px", fontSize: "13px", fontWeight: 700, overflowWrap: "anywhere" }}>{node.label}</span>
                  <span key="location" style={{ display: "block", marginTop: "4px", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "11px", color: "var(--muted-foreground, #94a3b8)", overflowWrap: "anywhere" }}>L{node.layer} · {node.id || "(no id)"}</span>
                  {node.kind === "if" && node.runStatus.controlOutcome ? (
                    <span key="if-outcome" style={{ display: "block", marginTop: "5px", fontSize: "11px", color: node.runStatus.controlOutcome === "condition_true" ? "#22c55e" : "#fb923c", fontWeight: 800 }}>IF outcome: {node.runStatus.controlOutcome === "condition_true" ? "true" : "false"}</span>
                  ) : null}
                  {matched ? (
                    <span key="match" style={{ display: "block", marginTop: "5px", fontSize: "11px", color: "#fbbf24", fontWeight: 700 }}>Search match</span>
                  ) : null}
                  {inSelection ? (
                    <span key="selection" style={{ display: "block", marginTop: "5px", fontSize: "11px", color: "#22c55e", fontWeight: 700 }}>Selected path</span>
                  ) : null}
                  {showNodeMetadata ? badgeSections.map(([key, badges, color]) => badges.length > 0 ? (
                    <span key={key} style={{ display: "flex", flexWrap: "wrap", gap: "4px", marginTop: "6px" }}>
                      {badges.map((badge) => (
                        <span key={badge} style={{ ...graphPolicyBadgeStyle, ...(color ? { color } : {}) }}>{badge}</span>
                      ))}
                    </span>
                  ) : null) : null}
                  {showNodeMetadata && node.runStatus.issueIdentifier ? (
                    <span key="issue" style={{ display: "block", marginTop: "5px", fontSize: "11px", color: "var(--muted-foreground, #94a3b8)", overflowWrap: "anywhere" }}>Issue: {node.runStatus.issueIdentifier}</span>
                  ) : null}
                  {showNodeMetadata && node.runStatus.summary ? (
                    <span key="summary" style={{ display: "block", marginTop: "5px", fontSize: "11px", color: "var(--muted-foreground, #94a3b8)", overflowWrap: "anywhere" }}>{node.runStatus.summary}</span>
                  ) : null}
                  {showNodeMetadata && typeof node.step.graphNote === "string" && node.step.graphNote.trim() ? (
                    <span key="note" style={{ display: "block", marginTop: "6px", fontSize: "11px", color: "var(--muted-foreground, #94a3b8)", overflowWrap: "anywhere" }}>Note: {node.step.graphNote.trim()}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
        </div>
      </div>
        <GraphCanvasEditTools selectedStep={selectedStep} selectedEdgeActionAnchor={selectedEdgeActionAnchor}
          addAfter={addAfter} handleDeleteGraphObjectPointerDown={handleDeleteGraphObjectPointerDown}
          stopGraphControlEvent={stopGraphControlEvent} />
        <GraphCanvasViewTools canvasScale={canvasScale} selectedStep={selectedStep}
          setCanvasScaleFromPoint={setCanvasScaleFromPoint} runWorkbenchAction={runWorkbenchAction}
          edgeRouteStyle={edgeRouteStyle} onEdgeRouteStyleChange={onEdgeRouteStyleChange}
          snapToGrid={snapToGrid} onSnapToGridChange={onSnapToGridChange} />
      </div>
      <GraphCanvasStatusStrip workbenchSummary={workbenchSummary} canvasScale={canvasScale} logicalClassCounts={logicalClassCounts} />
    </div>
  );
}
