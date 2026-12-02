// server/src/services/missions/complexity-auto-split.ts
//
// [파일 목적] structured PLAN unit metadata만으로 복잡도 게이트와 depth-1 auto-split
//   DAG 확장을 결정한다. 자연어 본문/코멘트/로그는 절대 파싱하지 않는다.
// [계약] 분할 실행 권위는 생성된 workflow step dependencies 뿐이다. description 안의
//   paperworkAutoSplit JSON은 에이전트 지시·감사용 structured payload이며 런타임은 읽지 않는다.

import type { WorkflowStep } from "../workflow/dag-engine.js";
import { isPlainObject, shortStableHash, toNonEmptyString } from "./paqo-workflow-step-helpers.js";
import {
  COMPLEXITY_AUTO_SPLIT_FILE_THRESHOLD, COMPLEXITY_AUTO_SPLIT_MAX_PARALLELISM,
  COMPLEXITY_AUTO_SPLIT_MAX_SLICES, COMPLEXITY_AUTO_SPLIT_SUBTASK_THRESHOLD,
  buildComplexityAutoSplitDiagnostic, measureComplexityAutoSplitUnit, stampComplexityAutoSplitDiagnostic,
} from "./complexity-auto-split-diagnostics.js";

export const COMPLEXITY_AUTO_SPLIT_ENV = "PAPERWORK_COMPLEXITY_AUTO_SPLIT";
export {
  COMPLEXITY_AUTO_SPLIT_FILE_THRESHOLD, COMPLEXITY_AUTO_SPLIT_MAX_PARALLELISM,
  COMPLEXITY_AUTO_SPLIT_MAX_SLICES, COMPLEXITY_AUTO_SPLIT_SUBTASK_THRESHOLD,
};

type PlanUnit = Record<string, unknown>;

export type ComplexityAutoSplitSlice = {
  key: string;
  title: string;
  description?: string;
  assigneeAgentId?: string;
};

export type ComplexityAutoSplitDecision = {
  shouldSplit: boolean;
  reason: string;
  slices: ComplexityAutoSplitSlice[];
  maxParallelism: number;
};

function readPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : null;
}

function readCount(value: unknown): number {
  return readPositiveInteger(value) ?? 0;
}

function readEligibleConfig(unit: PlanUnit): { eligible: boolean | null; maxParallelism: number | null } {
  const raw = unit.autoSplitEligible ?? unit.autoSplit;
  if (raw === true) return { eligible: true, maxParallelism: null };
  if (raw === false) return { eligible: false, maxParallelism: null };
  if (!isPlainObject(raw)) return { eligible: null, maxParallelism: null };
  const enabled = raw.enabled === true || raw.eligible === true
    ? true
    : raw.enabled === false || raw.eligible === false
      ? false
      : null;
  return { eligible: enabled, maxParallelism: readPositiveInteger(raw.maxParallelism) };
}

function candidateArray(unit: PlanUnit): unknown[] {
  for (const key of ["splitCandidates", "slices", "subtasks", "deliverables"] as const) {
    if (Array.isArray(unit[key])) return unit[key] as unknown[];
  }
  return [];
}

function normalizeSlice(raw: unknown): ComplexityAutoSplitSlice | null {
  if (typeof raw === "string") {
    const title = raw.trim();
    return title ? { key: title, title } : null;
  }
  if (!isPlainObject(raw)) return null;
  const key = toNonEmptyString(raw.sliceKey) ?? toNonEmptyString(raw.key) ?? toNonEmptyString(raw.id) ?? toNonEmptyString(raw.title) ?? toNonEmptyString(raw.name);
  const title = toNonEmptyString(raw.title) ?? toNonEmptyString(raw.name) ?? key;
  if (!key || !title) return null;
  const description = toNonEmptyString(raw.description) ?? toNonEmptyString(raw.instructions);
  const assigneeAgentId = toNonEmptyString(raw.assigneeAgentId) ?? toNonEmptyString(raw.agentId);
  return {
    key,
    title,
    ...(description ? { description } : {}),
    ...(assigneeAgentId ? { assigneeAgentId } : {}),
  };
}

function normalizeSlices(unit: PlanUnit): { slices: ComplexityAutoSplitSlice[]; duplicateKeys: boolean; invalidEntries: boolean } {
  const seen = new Set<string>();
  let duplicateKeys = false;
  let invalidEntries = false;
  const slices: ComplexityAutoSplitSlice[] = [];
  candidateArray(unit).forEach((raw) => {
    const slice = normalizeSlice(raw);
    if (!slice) {
      invalidEntries = true;
      return;
    }
    const dedupeKey = slice.key.trim().toLowerCase();
    if (seen.has(dedupeKey)) {
      duplicateKeys = true;
      return;
    }
    seen.add(dedupeKey);
    slices.push(slice);
  });
  return { slices, duplicateKeys, invalidEntries };
}

function depthOf(unit: PlanUnit): number {
  if (readCount(unit.autoSplitDepth) > 0 || readCount(unit.splitDepth) > 0) return 1;
  return toNonEmptyString(unit.parentSplitKey) || toNonEmptyString(unit.splitParentKey) || toNonEmptyString(unit.parentSliceKey) ? 1 : 0;
}

function alreadyExpanded(unit: PlanUnit): boolean {
  const node = isPlainObject(unit.autoSplitNode) ? unit.autoSplitNode : null;
  return unit.autoSplitExpanded === true || node?.role === "slice" || node?.role === "synthesis";
}

function hasPriorBoundedFailure(unit: PlanUnit): boolean {
  if (readCount(unit.turnBudgetExhaustedCount) > 0 || readCount(unit.noProgressLoopCount) > 0) return true;
  const histories = [unit.failureHistory, unit.priorFailureHistory].filter(Array.isArray) as unknown[][];
  return histories.some((history) => history.some((entry) => {
    const kind = typeof entry === "string"
      ? entry
      : isPlainObject(entry)
        ? entry.kind ?? entry.type ?? entry.code
        : null;
    return kind === "turn_budget_exhausted" || kind === "no_progress_loop";
  }));
}

function estimatedFileCount(unit: PlanUnit): number {
  const scope = isPlainObject(unit.estimatedScope) ? unit.estimatedScope : {};
  return Math.max(readCount(unit.estimatedFileCount), readCount(unit.estimatedScopeFileCount), readCount(unit.fileCount), readCount(scope.fileCount));
}

function structuredUnitCount(unit: PlanUnit): number {
  return Math.max(Array.isArray(unit.deliverables) ? unit.deliverables.length : 0, Array.isArray(unit.subtasks) ? unit.subtasks.length : 0, Array.isArray(unit.splitCandidates) ? unit.splitCandidates.length : 0);
}

function complexityTrigger(unit: PlanUnit, explicitEligible: boolean | null): string | null {
  if (explicitEligible === false) return null;
  if (explicitEligible === true) return "explicit_auto_split_eligible";
  if (hasPriorBoundedFailure(unit)) return "prior_turn_or_progress_failure";
  if (estimatedFileCount(unit) >= COMPLEXITY_AUTO_SPLIT_FILE_THRESHOLD) return "estimated_scope_file_count";
  if (structuredUnitCount(unit) >= COMPLEXITY_AUTO_SPLIT_SUBTASK_THRESHOLD) return "structured_unit_count";
  return null;
}

export function isComplexityAutoSplitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[COMPLEXITY_AUTO_SPLIT_ENV];
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

/** Pure deterministic gate. Structured candidates are required even when complexity is high. */
export function evaluateComplexityAutoSplit(
  unit: PlanUnit,
  options: { enabled?: boolean } = {},
): ComplexityAutoSplitDecision {
  const enabled = options.enabled ?? isComplexityAutoSplitEnabled();
  const empty = { slices: [], maxParallelism: 1 };
  if (!enabled) return { shouldSplit: false, reason: "disabled_by_env", ...empty };
  if (alreadyExpanded(unit)) return { shouldSplit: false, reason: "already_expanded", ...empty };
  if (depthOf(unit) >= 1) return { shouldSplit: false, reason: "depth_cap", ...empty };

  const eligibility = readEligibleConfig(unit);
  if (eligibility.eligible === false) return { shouldSplit: false, reason: "disabled_by_unit", ...empty };
  const { slices, duplicateKeys, invalidEntries } = normalizeSlices(unit);
  if (invalidEntries) return { shouldSplit: false, reason: "invalid_slice_candidate", ...empty };
  if (duplicateKeys) return { shouldSplit: false, reason: "duplicate_slice_keys", ...empty };
  if (slices.length < 2) return { shouldSplit: false, reason: "insufficient_structured_slices", ...empty };
  if (slices.length > COMPLEXITY_AUTO_SPLIT_MAX_SLICES) return { shouldSplit: false, reason: "too_many_slices", ...empty };

  const trigger = complexityTrigger(unit, eligibility.eligible);
  if (!trigger) return { shouldSplit: false, reason: "below_complexity_threshold", ...empty };
  const requestedParallelism = eligibility.maxParallelism ?? COMPLEXITY_AUTO_SPLIT_MAX_PARALLELISM;
  const maxParallelism = Math.max(1, Math.min(COMPLEXITY_AUTO_SPLIT_MAX_PARALLELISM, slices.length, requestedParallelism));
  return { shouldSplit: true, reason: trigger, slices, maxParallelism };
}

function canSplitStep(step: WorkflowStep): boolean {
  return (step.type === "action" || step.type === "agent" || step.type === undefined) && typeof step.agentId === "string" && step.agentId.trim().length > 0;
}

function stepDependencies(step: WorkflowStep): string[] {
  return Array.isArray(step.dependencies) ? step.dependencies : [];
}

function stepDisplayName(step: WorkflowStep): string {
  return typeof step.name === "string" && step.name.trim() ? step.name : step.id;
}

function withoutSplitInputs(step: WorkflowStep): WorkflowStep & Record<string, unknown> {
  const runtimeStep = { ...step } as WorkflowStep & Record<string, unknown>;
  for (const key of ["splitCandidates", "slices", "subtasks", "deliverables", "autoSplitEligible", "autoSplit"] as const) {
    delete runtimeStep[key];
  }
  return runtimeStep;
}

function sliceContract(step: WorkflowStep): WorkflowStep["contract"] {
  if (!step.contract) return step.contract;
  const { machineChecks: _machineChecks, ...rest } = step.contract;
  return [rest.preconditions, rest.postconditions, rest.undefinedBehaviors].some((section) => (section?.length ?? 0) > 0) ? rest : undefined;
}

/**
 * Expand one depth-0 parent action step into bounded slice waves plus the original
 * step as the synthesis barrier. Slice wave N+1 depends on wave N, so at most
 * maxParallelism child issues are runnable at once; downstream steps keep depending
 * on the original parent step id and therefore wait for every slice.
 */
export function applyComplexityAutoSplitExpansion(input: {
  units: PlanUnit[];
  steps: WorkflowStep[];
  copiedStepIds?: ReadonlySet<string>;
  env?: NodeJS.ProcessEnv;
}): { steps: WorkflowStep[]; decisions: Array<{ stepId: string; decision: ComplexityAutoSplitDecision }> } {
  const enabled = isComplexityAutoSplitEnabled(input.env ?? process.env);
  const expanded: WorkflowStep[] = [];
  const decisions: Array<{ stepId: string; decision: ComplexityAutoSplitDecision }> = [];

  for (const [index, step] of input.steps.entries()) {
    // [수정 재사용] A 는 원문 스냅샷이다 — 어떤 진단 필드도 덧씌우지 않고 그대로 통과시킨다(구성 드리프트 금지).
    if (input.copiedStepIds?.has(step.id)) {
      expanded.push(step);
      continue;
    }
    const unit = input.units[index] ?? {};
    const decision = !canSplitStep(step)
      ? { shouldSplit: false, reason: "not_split_eligible_step", slices: [], maxParallelism: 1 }
      : evaluateComplexityAutoSplit(unit, { enabled });
    const diagnostic = buildComplexityAutoSplitDiagnostic({ decision, measured: measureComplexityAutoSplitUnit(unit) });
    if (!decision.shouldSplit) { expanded.push(stampComplexityAutoSplitDiagnostic(step, diagnostic)); continue; }
    decisions.push({ stepId: step.id, decision });

    const baseDependencies = stepDependencies(step);
    const runtimeStep = withoutSplitInputs(step);
    const name = stepDisplayName(step);
    const sliceStepIds = decision.slices.map((slice) =>
      `${step.id}-slice-${shortStableHash({ parentStepId: step.id, sliceKey: slice.key })}`,
    );
    const sliceSteps = decision.slices.map((slice, sliceIndex) => {
      const waveIndex = Math.floor(sliceIndex / decision.maxParallelism);
      const waveStart = waveIndex * decision.maxParallelism;
      const previousWaveIds = waveIndex === 0
        ? []
        : sliceStepIds.slice(waveStart - decision.maxParallelism, waveStart);
      const node = {
        version: 1, role: "slice", parentStepId: step.id, sliceKey: slice.key,
        sliceIndex: sliceIndex + 1, sliceCount: decision.slices.length, depth: 1, reason: decision.reason,
      };
      const payload = `paperworkAutoSplit=${JSON.stringify(node)}`;
      const childStep: WorkflowStep & Record<string, unknown> = {
        ...runtimeStep,
        id: sliceStepIds[sliceIndex]!,
        name: `${name} — slice ${sliceIndex + 1}: ${slice.title}`,
        agentId: slice.assigneeAgentId ?? step.agentId,
        dependencies: [...baseDependencies, ...previousWaveIds],
        contract: sliceContract(step),
        autoSplitExpanded: true,
        autoSplitDepth: 1,
        parentSplitKey: slice.key,
        autoSplitNode: node,
        description: [
          "Structured auto-split child slice. Complete only this bounded slice and register its own workProduct.",
          payload,
          `Slice title: ${slice.title}`,
          slice.description ? `Slice instructions: ${slice.description}` : null,
          step.description?.trim() ? `Parent context, not a request to re-execute other slices:\n${step.description.trim()}` : null,
        ].filter((line): line is string => typeof line === "string").join("\n"),
      };
      delete childStep.sourceStepId;
      return childStep;
    });

    const synthesisNode = {
      version: 1, role: "synthesis", parentStepId: step.id,
      sliceKeys: decision.slices.map((slice) => slice.key), sliceStepIds,
      maxParallelism: decision.maxParallelism, depth: 0, reason: decision.reason,
    };
    const synthesisPayload = `paperworkAutoSplit=${JSON.stringify(synthesisNode)}`;
    const synthesisStep: WorkflowStep & Record<string, unknown> = {
      ...runtimeStep,
      dependencies: sliceStepIds,
      autoSplitExpanded: true,
      autoSplitDepth: 0,
      autoSplitNode: synthesisNode,
      description: [
        "Structured auto-split synthesis barrier. The DAG dependencies above are the execution authority: synthesize only after all child slice issues reach terminal successful state and use their registered workProducts as the authoritative inputs.",
        synthesisPayload,
        step.description?.trim() ? `Original parent instructions as synthesis context, not as a request to redo completed slices:\n${step.description.trim()}` : null,
      ].filter((line): line is string => typeof line === "string").join("\n"),
    };
    expanded.push(...sliceSteps, stampComplexityAutoSplitDiagnostic(synthesisStep, diagnostic));
  }

  return { steps: expanded, decisions };
}
