// server/src/services/missions/complexity-auto-split-diagnostics.ts
//
// [파일 목적] applyComplexityAutoSplitExpansion 의 모든 판정(양성·음성)을 step 의 구조화 필드로
//   남겨 definition steps_json(jsonb)에 영속시킨다. 표시/감사 전용 — 실행 권위 아님.
// [계약] 런타임은 이 필드를 읽어 분기하지 않는다. 실행 권위는 계속 생성된 dependencies 뿐이다.
import { isPlainObject } from "./paqo-workflow-step-helpers.js";
import type { ComplexityAutoSplitDecision } from "./complexity-auto-split.js";

export const COMPLEXITY_AUTO_SPLIT_MAX_SLICES = 6;
export const COMPLEXITY_AUTO_SPLIT_MAX_PARALLELISM = 3;
export const COMPLEXITY_AUTO_SPLIT_SUBTASK_THRESHOLD = 4;
export const COMPLEXITY_AUTO_SPLIT_FILE_THRESHOLD = 8;
export const COMPLEXITY_AUTO_SPLIT_DIAGNOSTIC_KEY = "autoSplitEvaluation";

export type ComplexityAutoSplitMeasurement = {
  estimatedFileCount: number;
  structuredUnitCount: number;
  candidateSliceCount: number;
};

function readPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : null;
}

function readCount(value: unknown): number {
  return readPositiveInteger(value) ?? 0;
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function candidateSliceCount(unit: Record<string, unknown>): number {
  for (const key of ["splitCandidates", "slices", "subtasks", "deliverables"] as const) {
    if (Array.isArray(unit[key])) return unit[key].length;
  }
  return 0;
}

/** 게이트와 동일한 structured 입력만 측정한다. 자연어/acceptanceCriteria 추론은 금지다. */
export function measureComplexityAutoSplitUnit(unit: Record<string, unknown>): ComplexityAutoSplitMeasurement {
  const scope = isPlainObject(unit.estimatedScope) ? unit.estimatedScope : {};
  return {
    estimatedFileCount: Math.max(
      readCount(unit.estimatedFileCount),
      readCount(unit.estimatedScopeFileCount),
      readCount(unit.fileCount),
      readCount(scope.fileCount),
    ),
    structuredUnitCount: Math.max(
      arrayLength(unit.deliverables),
      arrayLength(unit.subtasks),
      arrayLength(unit.splitCandidates),
    ),
    candidateSliceCount: candidateSliceCount(unit),
  };
}

export function buildComplexityAutoSplitDiagnostic(input: {
  decision: ComplexityAutoSplitDecision;
  measured: ComplexityAutoSplitMeasurement;
}): Record<string, unknown> {
  const { decision, measured } = input;
  return {
    version: 1,
    shouldSplit: decision.shouldSplit,
    reason: decision.reason,
    sliceCount: decision.slices.length,
    maxParallelism: decision.maxParallelism,
    measured,
    policy: {
      fileThreshold: COMPLEXITY_AUTO_SPLIT_FILE_THRESHOLD,
      subtaskThreshold: COMPLEXITY_AUTO_SPLIT_SUBTASK_THRESHOLD,
      maxSlices: COMPLEXITY_AUTO_SPLIT_MAX_SLICES,
      maxParallelism: COMPLEXITY_AUTO_SPLIT_MAX_PARALLELISM,
    },
  };
}

/** 순수 함수 — 입력 step 을 변형하지 않고 진단 필드만 덧붙인 사본을 돌려준다. */
export function stampComplexityAutoSplitDiagnostic<T extends object>(
  step: T,
  diagnostic: Record<string, unknown>,
): T & { autoSplitEvaluation: Record<string, unknown> } {
  return { ...step, [COMPLEXITY_AUTO_SPLIT_DIAGNOSTIC_KEY]: diagnostic };
}
