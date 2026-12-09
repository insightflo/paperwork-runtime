// [파일 목적] 워크플로우 그래프 엣지의 통합 기하(포트 분산, 라운드 엘보/베지어, 루프백 레인, 제거 버튼 앵커) 계산기.
import type { WorkflowGraphEdge, WorkflowGraphModel, WorkflowGraphNode } from "../workflow-graph.js";
import {
  buildLoopbackLanePath,
  buildRoundedElbowPath,
  buildTangentBezierPath,
  computePortOffsets,
} from "./connector-styles.js";

export type EdgeRouteStyle = "elbow" | "bezier";
export const NODE_WIDTH = 172;
export const NODE_MIN_HEIGHT = 76;

const DEFAULT_ELBOW_RADIUS = 10;
const ARROW_END_INSET = 8;
const LOOPBACK_X_MARGIN = 24;
const LOOPBACK_TOP_CLEARANCE = 36;
const LOOPBACK_LANE_STEP = 36;
const LOOPBACK_MIN_CEILING = 12;

export type GraphEdgeLayout = {
  path: string;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  labelX: number;
  labelY: number;
  removeX: number;
  removeY: number;
  isLoopback: boolean;
};

export type ComputeGraphEdgeLayoutsOptions = {
  routeStyle?: EdgeRouteStyle;
  measuredHeights?: Record<string, number>;
  elbowRadius?: number;
};

function round3(value: number): number {
  const rounded = Math.round((Object.is(value, -0) ? 0 : value) * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function resolveNodeHeight(nodeId: string, measuredHeights?: Record<string, number>): number {
  const h = measuredHeights?.[nodeId];
  return h && Number.isFinite(h) && h > 0 ? h : NODE_MIN_HEIGHT;
}

function sourcePortCenterY(node: WorkflowGraphNode, when: string | undefined, height: number): number {
  const ratio = when === "condition_true" ? 0.32 : when === "condition_false" ? 0.70 : 0.5;
  return node.y + ratio * height;
}

function buildGroupOffsets(
  groups: Map<string, WorkflowGraphEdge[]>,
  getNodeHeight: (nodeId: string) => number,
  getOppositeCenterY: (edge: WorkflowGraphEdge) => number,
  getOwnerNodeId: (edge: WorkflowGraphEdge) => string,
): Map<string, number> {
  const offsetByEdgeId = new Map<string, number>();
  for (const group of groups.values()) {
    const sorted = [...group].sort((a, b) => {
      const delta = getOppositeCenterY(a) - getOppositeCenterY(b);
      return delta !== 0 ? delta : a.id.localeCompare(b.id);
    });
    const ownerHeight = getNodeHeight(getOwnerNodeId(sorted[0]!));
    const span = Math.min(0.3 * ownerHeight, (sorted.length - 1) * 14);
    const offsets = computePortOffsets(sorted.length, span);
    sorted.forEach((edge, index) => offsetByEdgeId.set(edge.id, offsets[index] ?? 0));
  }
  return offsetByEdgeId;
}

export function computeGraphEdgeLayouts(
  graph: Pick<WorkflowGraphModel, "nodes" | "edges">,
  options: ComputeGraphEdgeLayoutsOptions = {},
): Map<string, GraphEdgeLayout> {
  const routeStyle: EdgeRouteStyle = options.routeStyle ?? "elbow";
  const elbowRadius = options.elbowRadius ?? DEFAULT_ELBOW_RADIUS;
  const { measuredHeights } = options;

  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]));
  const heightOf = (nodeId: string) => resolveNodeHeight(nodeId, measuredHeights);
  const centerY = (nodeId: string) => {
    const node = nodeMap.get(nodeId)!;
    return node.y + heightOf(nodeId) / 2;
  };

  const validEdges: Array<{ edge: WorkflowGraphEdge; source: WorkflowGraphNode; target: WorkflowGraphNode }> = [];
  const outGroups = new Map<string, WorkflowGraphEdge[]>();
  const inGroups = new Map<string, WorkflowGraphEdge[]>();

  for (const edge of graph.edges) {
    const source = nodeMap.get(edge.source);
    const target = nodeMap.get(edge.target);
    if (!source || !target) continue;
    validEdges.push({ edge, source, target });

    const outKey = `${edge.source}::${edge.when ?? "default"}`;
    const outList = outGroups.get(outKey);
    if (outList) outList.push(edge);
    else outGroups.set(outKey, [edge]);

    const inList = inGroups.get(edge.target);
    if (inList) inList.push(edge);
    else inGroups.set(edge.target, [edge]);
  }

  const outOffsets = buildGroupOffsets(outGroups, heightOf, (e) => centerY(e.target), (e) => e.source);
  const inOffsets = buildGroupOffsets(inGroups, heightOf, (e) => centerY(e.source), (e) => e.target);
  const layouts = new Map<string, GraphEdgeLayout>();
  let loopbackLaneIndex = 0;

  for (const { edge, source, target } of validEdges) {
    const startX = round3(source.x + NODE_WIDTH);
    const startY = round3(sourcePortCenterY(source, edge.when, heightOf(source.id)) + (outOffsets.get(edge.id) ?? 0));
    const endX = round3(target.x - ARROW_END_INSET);
    const endY = round3(target.y + 0.5 * heightOf(target.id) + (inOffsets.get(edge.id) ?? 0));
    const isLoopback = target.x <= source.x + LOOPBACK_X_MARGIN || edge.kind === "early-stop";

    if (isLoopback) {
      const minY = Math.min(startY, endY);
      const ceiling = Math.max(LOOPBACK_MIN_CEILING, minY - LOOPBACK_TOP_CLEARANCE - loopbackLaneIndex * LOOPBACK_LANE_STEP);
      loopbackLaneIndex += 1;
      const loopback = minY >= ceiling
        ? buildLoopbackLanePath(startX, startY, endX, endY, 0, minY - ceiling)
        : {
          path: `M ${startX},${startY} C ${startX},${round3(ceiling)} ${endX},${round3(ceiling)} ${endX},${endY}`,
          labelX: round3((startX + endX) / 2),
          labelY: round3(ceiling - 10),
        };
      const labelY = Math.max(LOOPBACK_MIN_CEILING, loopback.labelY);
      layouts.set(edge.id, {
        path: loopback.path,
        startX,
        startY,
        endX,
        endY,
        labelX: loopback.labelX,
        labelY,
        removeX: loopback.labelX,
        removeY: labelY,
        isLoopback: true,
      });
      continue;
    }

    const path = routeStyle === "bezier"
      ? buildTangentBezierPath(startX, startY, endX, endY)
      : buildRoundedElbowPath(startX, startY, endX, endY, elbowRadius);
    const midX = round3((startX + endX) / 2);
    const midY = round3((startY + endY) / 2);
    layouts.set(edge.id, {
      path, startX, startY, endX, endY,
      labelX: midX, labelY: midY, removeX: midX, removeY: midY,
      isLoopback: false,
    });
  }

  return layouts;
}
