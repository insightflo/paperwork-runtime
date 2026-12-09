import type { MissionWorkflowStep } from "../../api/missions";

export const DAG_ZOOM_MIN = 0.5;
export const DAG_ZOOM_MAX = 1.75;
export const DAG_ZOOM_STEP = 0.15;
export const DAG_ZOOM_DEFAULT = 1.0;

export interface DagPanOffset {
  x: number;
  y: number;
}

export const DAG_PAN_DEFAULT: DagPanOffset = { x: 0, y: 0 };

export interface DagUrlSelection {
  runId: string | null;
  stepId: string | null;
}

export interface DagAttentionCounts {
  failed: number;
  running: number;
  total: number;
}

export interface DagStepLinks {
  agentId: string | null;
  agentHref: string | null;
  issueTarget: string | null;
  issueHref: string | null;
}

export function clampDagZoom(value: number): number {
  if (!Number.isFinite(value)) return DAG_ZOOM_DEFAULT;
  return Math.round(Math.min(DAG_ZOOM_MAX, Math.max(DAG_ZOOM_MIN, value)) * 100) / 100;
}

export const zoomInDag = (current: number): number => clampDagZoom(current + DAG_ZOOM_STEP);
export const zoomOutDag = (current: number): number => clampDagZoom(current - DAG_ZOOM_STEP);
export const resetDagZoom = (): number => DAG_ZOOM_DEFAULT;
export const canZoomInDag = (zoom: number): boolean => clampDagZoom(zoom) < DAG_ZOOM_MAX;
export const canZoomOutDag = (zoom: number): boolean => clampDagZoom(zoom) > DAG_ZOOM_MIN;
export const formatDagZoomPercent = (zoom: number): string => `${Math.round(clampDagZoom(zoom) * 100)}%`;

export function panDagBy(current: DagPanOffset, deltaX: number, deltaY: number): DagPanOffset {
  return {
    x: Math.round(current.x + (Number.isFinite(deltaX) ? deltaX : 0)),
    y: Math.round(current.y + (Number.isFinite(deltaY) ? deltaY : 0)),
  };
}

export const resetDagPan = (): DagPanOffset => ({ x: 0, y: 0 });

export function countAttentionSteps(
  steps: ReadonlyArray<Pick<MissionWorkflowStep, "status">>,
): DagAttentionCounts {
  let failed = 0;
  let running = 0;
  for (const step of steps) {
    if (step.status === "failed") failed += 1;
    else if (step.status === "running") running += 1;
  }
  return { failed, running, total: failed + running };
}

/** Picks the next attention step index cyclically (`failed` before `running`), or `-1`. */
export function findNextAttentionStepIndex(
  steps: ReadonlyArray<Pick<MissionWorkflowStep, "stepId" | "status">>,
  currentStepId: string | null | undefined,
): number {
  const failedIndices: number[] = [];
  const runningIndices: number[] = [];
  steps.forEach((step, index) => {
    if (step.status === "failed") failedIndices.push(index);
    else if (step.status === "running") runningIndices.push(index);
  });
  const ordered = [...failedIndices, ...runningIndices];
  if (ordered.length === 0) return -1;
  if (currentStepId) {
    const pos = ordered.findIndex((idx) => steps[idx]?.stepId === currentStepId);
    if (pos >= 0) return ordered[(pos + 1) % ordered.length]!;
  }
  return ordered[0]!;
}

function normalizeQueryValue(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

export function parseDagUrlParams(search: string): DagUrlSelection {
  const params = new URLSearchParams(search);
  return {
    runId: normalizeQueryValue(params.get("run")),
    stepId: normalizeQueryValue(params.get("step")),
  };
}

export function buildDagUrlSearch(
  currentSearch: string,
  selection: Partial<DagUrlSelection>,
): string {
  const params = new URLSearchParams(currentSearch);
  if (selection.runId !== undefined) {
    const nextRun = normalizeQueryValue(selection.runId);
    if (nextRun) params.set("run", nextRun);
    else params.delete("run");
  }
  if (selection.stepId !== undefined) {
    const nextStep = normalizeQueryValue(selection.stepId);
    if (nextStep) params.set("step", nextStep);
    else params.delete("step");
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

export function readDagUrlParams(): DagUrlSelection {
  return typeof window === "undefined"
    ? { runId: null, stepId: null }
    : parseDagUrlParams(window.location.search);
}

export function syncDagUrlParams(selection: Partial<DagUrlSelection>): void {
  if (typeof window === "undefined" || typeof window.history?.replaceState !== "function") return;
  const nextSearch = buildDagUrlSearch(window.location.search, selection);
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
  if (nextUrl !== currentUrl) window.history.replaceState(window.history.state, "", nextUrl);
}

export function getStepAssignee(
  step: MissionWorkflowStep,
  agentMap: Record<string, string>,
): { kind: "agent" | "tool" | "unassigned"; label: string; title: string } {
  if (step.type === "tool") {
    return {
      kind: "tool",
      label: "tool",
      title: step.toolNames.length > 0 ? `Tool step: ${step.toolNames.join(", ")}` : "Tool step",
    };
  }
  const resolvedAgentId = normalizeQueryValue(step.agentId) ?? normalizeQueryValue(step.issue?.assigneeAgentId);
  if (resolvedAgentId) {
    return { kind: "agent", label: agentMap[resolvedAgentId] ?? resolvedAgentId, title: resolvedAgentId };
  }
  return { kind: "unassigned", label: "Unassigned", title: "No agent or tool is assigned to this step yet." };
}

export function resolveStepLinks(step: MissionWorkflowStep | null | undefined): DagStepLinks {
  if (!step) return { agentId: null, agentHref: null, issueTarget: null, issueHref: null };
  const agentId =
    step.type === "tool"
      ? null
      : normalizeQueryValue(step.agentId) ?? normalizeQueryValue(step.issue?.assigneeAgentId);
  const issueTarget =
    normalizeQueryValue(step.issue?.identifier) ??
    normalizeQueryValue(step.issue?.id) ??
    normalizeQueryValue(step.issueId);
  return {
    agentId,
    agentHref: agentId ? `/agents/${agentId}` : null,
    issueTarget,
    issueHref: issueTarget ? `/issues/${issueTarget}` : null,
  };
}
