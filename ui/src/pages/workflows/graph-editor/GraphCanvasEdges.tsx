// [파일 목적] 워크플로우 그래프 캔버스의 SVG 커넥터(케이싱 헤일로, 히트 영역, 글로우, 본선, 화살표 마커, 라벨 필) 렌더러.
import * as React from "react";
import { type JSX } from "react";
import type { WorkflowGraphEdge, WorkflowGraphModel } from "../workflow-graph.js";
import { CONNECTOR_STATE_STYLES, getConnectorVisualStyle, type ConnectorState } from "./connector-styles.js";
import { GRAPH_CANVAS_CONNECTOR_STATES } from "./GraphCanvasStatusStrip.js";
import type { GraphEdgeLayout } from "./graphEdgeGeometry.js";
import { graphEdgeDisplayLabel } from "./graphUiUtils.js";

export type GraphEdgeEmphasis = "highlighted" | "dimmed";
export type GraphEdgeFocus = { type: "node" | "edge"; id: string } | null;

export type GraphCanvasEdgesProps = {
  graph: WorkflowGraphModel;
  edgeLayouts: Map<string, GraphEdgeLayout>;
  selectedEdgeId: string | null;
  handleEdgeClick: (event: React.MouseEvent<Element>, edge: WorkflowGraphEdge) => void;
  handleEdgeDoubleClick: (event: React.MouseEvent<Element>, edge: WorkflowGraphEdge) => void;
  handleEdgeContextMenu: (event: React.MouseEvent<Element>, edge: WorkflowGraphEdge) => void;
  focus: GraphEdgeFocus;
  setHoveredEdgeId: (edgeId: string | null) => void;
};

const markerEmphasisOptions = [
  ["base", {}],
  ["highlighted", { highlighted: true }],
  ["dimmed", { dimmed: true }],
] as const;

function connectorStateForEdge(edge: WorkflowGraphEdge): ConnectorState {
  if (edge.kind === "conditional") return edge.when === "condition_false" ? "condition_false" : "condition_true";
  return edge.kind === "failure" ? "blocked" : edge.kind === "early-stop" ? "rework" : "default";
}

function graphEdgeAccessibleDescription(edge: WorkflowGraphEdge, sourceLabel: string, targetLabel: string): string {
  const detail = graphEdgeDisplayLabel(edge);
  return `Workflow connector: ${sourceLabel} → ${targetLabel}${detail ? ` (${detail})` : ""}`;
}

function activateEdgeFromKeyboard(event: React.KeyboardEvent<SVGGElement>): void {
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
}

function graphEdgeEmphasis(edge: WorkflowGraphEdge, focus: GraphEdgeFocus): GraphEdgeEmphasis | null {
  if (!focus) return null;
  if (focus.type === "edge") return edge.id === focus.id ? "highlighted" : "dimmed";
  return edge.source === focus.id || edge.target === focus.id ? "highlighted" : "dimmed";
}

function labelPillWidth(label: string): number {
  return Math.max(36, Math.min(180, label.length * 7 + 14));
}

export function GraphCanvasEdges({
  graph,
  edgeLayouts,
  selectedEdgeId,
  handleEdgeClick,
  handleEdgeDoubleClick,
  handleEdgeContextMenu,
  focus,
  setHoveredEdgeId,
}: GraphCanvasEdgesProps): JSX.Element {
  const markerPrefix = React.useId();
  const nodeLabelById = React.useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node.label])),
    [graph.nodes],
  );

  return (
    <svg role="group" aria-label="Workflow connectors" width="100%" height="100%"
      style={{ position: "absolute", inset: 0, overflow: "visible", pointerEvents: "auto" }}>
      <defs>
        {GRAPH_CANVAS_CONNECTOR_STATES.flatMap((state) => markerEmphasisOptions.map(([emphasis, options]) => {
          const visual = getConnectorVisualStyle(state, options);
          return (
            <marker key={`${state}-${emphasis}`} id={`${markerPrefix}-${state}-${emphasis}`}
              markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
              <path d="M0,0 L8,4 L0,8 Z" fill={visual.stroke} opacity={emphasis === "base" ? 1 : visual.opacity} />
            </marker>
          );
        }))}
      </defs>
      <g>
        {graph.edges.map((edge) => {
          const layout = edgeLayouts.get(edge.id);
          const sourceLabel = nodeLabelById.get(edge.source);
          const targetLabel = nodeLabelById.get(edge.target);
          if (!layout || sourceLabel === undefined || targetLabel === undefined) return null;

          const selected = selectedEdgeId === edge.id;
          const emphasis = graphEdgeEmphasis(edge, focus);
          const connectorState = connectorStateForEdge(edge);
          const visual = getConnectorVisualStyle(connectorState, {
            highlighted: emphasis === "highlighted",
            dimmed: emphasis === "dimmed",
          });
          const color = visual.stroke;
          const accessibleDescription = graphEdgeAccessibleDescription(edge, sourceLabel, targetLabel);
          const widthBoost = visual.strokeWidth - CONNECTOR_STATE_STYLES[connectorState].strokeWidth;
          const lineWidth = (selected ? 4 : 3) + widthBoost;
          const glowWidth = (selected ? 10 : 8) + widthBoost * 2;
          const lineOpacity = emphasis ? visual.opacity : undefined;
          const glowOpacity = emphasis
            ? Math.max(0.04, visual.opacity * (emphasis === "highlighted" ? 0.35 : 0.25))
            : 0.25;
          const emphasisKey = emphasis ?? "base";
          const transition = "opacity 150ms ease, stroke-width 150ms ease";
          const displayLabel = graphEdgeDisplayLabel(edge);
          const pillWidth = displayLabel ? labelPillWidth(displayLabel) : 0;

          return (
            <g key={edge.id} role="button" tabIndex={0} focusable="true" aria-label={accessibleDescription}
              data-graph-edge-accessible="true"
              onClick={(event) => handleEdgeClick(event, edge)}
              onDoubleClick={(event) => handleEdgeDoubleClick(event, edge)}
              onContextMenu={(event) => handleEdgeContextMenu(event, edge)}
              onKeyDown={activateEdgeFromKeyboard}
              onFocus={() => setHoveredEdgeId(edge.id)} onBlur={() => setHoveredEdgeId(null)}
              onPointerEnter={() => setHoveredEdgeId(edge.id)} onPointerLeave={() => setHoveredEdgeId(null)}
              onMouseEnter={() => setHoveredEdgeId(edge.id)} onMouseLeave={() => setHoveredEdgeId(null)}>
              <title>{accessibleDescription}</title>
              <path data-graph-edge-casing="true" d={layout.path} fill="none"
                stroke="var(--pw-bg, var(--background))" strokeWidth={lineWidth + 4}
                strokeLinecap="round" strokeLinejoin="round" opacity={0.85} pointerEvents="none" />
              <path data-graph-edge="true" data-edge-id={edge.id} data-edge-emphasis={emphasis ?? undefined}
                d={layout.path} fill="none" stroke="transparent" strokeWidth="16"
                pointerEvents="stroke" style={{ cursor: "pointer" }} />
              <path data-graph-edge-glow="true" d={layout.path} fill="none" stroke={color}
                strokeWidth={glowWidth} strokeLinecap="round" strokeLinejoin="round" opacity={glowOpacity}
                strokeDasharray={visual.strokeDasharray} pointerEvents="none"
                style={{ filter: "blur(3px)", transition }} />
              <path data-graph-edge-line="true" data-edge-state={connectorState} d={layout.path} fill="none"
                stroke={color} strokeWidth={lineWidth} strokeLinecap="round" strokeLinejoin="round"
                opacity={lineOpacity} strokeDasharray={visual.strokeDasharray}
                markerEnd={`url(#${markerPrefix}-${connectorState}-${emphasisKey})`}
                pointerEvents="none" style={{ transition }} />
              {displayLabel ? (
                <g data-graph-edge-label="true" pointerEvents="none"
                  opacity={emphasis ? visual.opacity : undefined} style={{ transition: "opacity 150ms ease" }}>
                  <rect x={layout.labelX - pillWidth / 2} y={layout.labelY - 10} width={pillWidth} height={20}
                    rx={10} fill="var(--pw-bg, var(--background))" fillOpacity={0.92}
                    stroke={color} strokeOpacity={0.45} strokeWidth={1} />
                  <text x={layout.labelX} y={layout.labelY + 3.5} fill={color}
                    fontSize="11" fontWeight="700" textAnchor="middle">
                    {displayLabel}
                  </text>
                </g>
              ) : null}
            </g>
          );
        })}
      </g>
    </svg>
  );
}
