import { useEffect, useRef, useState } from "react";
import type {
  MissionWorkflowConditionalDependency,
  MissionWorkflowStep,
} from "../../api/missions";
import type {
  ConnectorState,
  ConnectorVisualStyle,
} from "../../pages/workflows/graph-editor/connector-styles";

export function computeStepLevels(steps: MissionWorkflowStep[]): Map<string, number> {
  const byId = new Map(steps.map((step) => [step.stepId, step]));
  const levels = new Map<string, number>();
  const visiting = new Set<string>();
  const inboundForwardDepIds = (step: MissionWorkflowStep): string[] =>
    Array.from(new Set([...step.dependencies, ...forwardConditionalDependencies(step).map((edge) => edge.stepId)]));
  const resolve = (id: string): number => {
    if (levels.has(id)) return levels.get(id)!;
    const step = byId.get(id);
    if (!step || visiting.has(id)) {
      levels.set(id, 0);
      return 0;
    }
    visiting.add(id);
    const knownDeps = inboundForwardDepIds(step).filter((depId) => byId.has(depId));
    const level = knownDeps.length === 0 ? 0 : Math.max(...knownDeps.map((depId) => resolve(depId))) + 1;
    visiting.delete(id);
    levels.set(id, level);
    return level;
  };
  steps.forEach((step) => resolve(step.stepId));
  return levels;
}

export function forwardConditionalDependencies(step: MissionWorkflowStep): MissionWorkflowConditionalDependency[] {
  return (step.conditionalDependencies ?? []).filter((edge) => edge.isBackEdge !== true);
}

export function backEdgeDependencies(step: MissionWorkflowStep): MissionWorkflowConditionalDependency[] {
  return (step.conditionalDependencies ?? []).filter((edge) => edge.isBackEdge === true);
}

// [목적] 조건부 forward edge 를 공유 connector vocabulary 상태로 변환.
//   when:"success"/undefined/unknown 은 legacy dependencies 와 동일 의미이므로 null(소스 step 상태 상속).
export type DagForwardEdge = { sourceStepId: string; targetStepId: string; state: ConnectorState; label: string | null };

export const CONDITIONAL_CONNECTOR_STATE: Record<string, ConnectorState> = {
  condition_true: "condition_true", condition_false: "condition_false",
  failure: "blocked", qa_request_changes: "rework",
};
export const CONDITIONAL_EDGE_LABEL: Record<string, string> = {
  condition_true: "true", condition_false: "false", always: "always",
  failure: "failure", qa_request_changes: "request changes",
};

export function stepConnectorState(step: MissionWorkflowStep): ConnectorState {
  if (step.status === "running") return "running";
  if (step.status === "completed") return "completed";
  if (step.status === "failed") return "blocked";
  return "default";
}

export const connectorPaint = (state: ConnectorState, fallback: string) => state === "running" || state === "condition_true" ? "var(--pw-cobalt)" : state === "completed" ? "var(--pw-emerald)" : state === "blocked" ? "var(--pw-crimson)" : state === "condition_false" || state === "rework" ? "var(--pw-amber)" : state === "default" ? "var(--border)" : fallback;
export function ConnectorLabel({ x, y, label, stroke }: { x: number; y: number; label: string; stroke: string }) {
  const width = Math.max(20, label.length * 6 + 8);
  return (
    <>
      <rect data-edge-label-backdrop="true" x={x - width / 2} y={y - 10} width={width} height={13} rx={3}
        fill="var(--background)" opacity={0.92} />
      <text x={x} y={y} fill={stroke} fontSize="10" fontWeight="700" textAnchor="middle">{label}</text>
    </>
  );
}

export function ConnectorPath({ path, visual }: { path: string; visual: ConnectorVisualStyle }) {
  return (
    <path d={path} fill="none" stroke={visual.stroke} strokeWidth={visual.strokeWidth}
      strokeDasharray={visual.strokeDasharray} strokeLinecap="round" opacity={visual.opacity}
      className={visual.animationClassName} markerEnd="url(#wf-dag-arrow-context)" />
  );
}

export function describeConditionalDependency(
  edge: MissionWorkflowConditionalDependency,
  steps: MissionWorkflowStep[],
): string {
  const name = steps.find((candidate) => candidate.stepId === edge.stepId)?.name ?? edge.stepId;
  const labels: Record<string, string> = {
    condition_true: "IF true",
    condition_false: "IF false",
    failure: "on failure",
    always: "always after",
    qa_request_changes: "rework from",
  };
  return `${(edge.when && labels[edge.when]) || "after success"}: ${name}`;
}

export function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const updateWidth = () => {
      const nextWidth = Math.floor(element.clientWidth);
      setWidth((prev) => (prev === nextWidth ? prev : nextWidth));
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateWidth);
      return () => window.removeEventListener("resize", updateWidth);
    }
    const observer = new ResizeObserver(updateWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}
