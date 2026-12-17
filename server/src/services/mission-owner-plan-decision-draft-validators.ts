/** [Wave B-2B 추출] 리비전 드래프트 입력 검증기 묶음.
 *  mission-owner-plan-decisions.ts 에서 기계적 이동(행동 불변) — 상태 없음, 파서 모듈의 타입·가드만 참조(부모 import 금지). */
import {
  isPlainObject,
  isStringOrObject,
  type MissionOwnerPlanAssessment,
  type MissionOwnerPlanDecisionPayload,
} from "./mission-owner-plan-decision-parse.js";

export const MAX_ARRAY_LENGTH = 1000;

export type BuildMissionOwnerPlanRevisionDraftDiagnostic = {
  code: string;
  message: string;
};

export function validateArrayOfStringsOrObjects(
  value: unknown,
  fieldName: string,
  diagnostics: BuildMissionOwnerPlanRevisionDraftDiagnostic[],
): (string | Record<string, unknown>)[] {
  if (value === undefined || value === null) {
    return [];
  }

  if (!Array.isArray(value)) {
    diagnostics.push({ code: "invalid_field_shape", message: `${fieldName} must be an array` });
    return [];
  }
  if (value.length > MAX_ARRAY_LENGTH) {
    diagnostics.push({
      code: "array_too_large",
      message: `${fieldName} exceeds maximum length of ${MAX_ARRAY_LENGTH} (got ${value.length})`,
    });
    return [];
  }
  for (const entry of value) {
    if (!isStringOrObject(entry)) {
      diagnostics.push({
        code: "invalid_entry_type",
        message: `${fieldName} entries must be strings or objects, got ${typeof entry}`,
      });
      return [];
    }
  }
  return value as (string | Record<string, unknown>)[];
}

function validateAssessmentArray(value: unknown): unknown[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return undefined;
  if (value.length > MAX_ARRAY_LENGTH) return undefined;
  return value;
}

export function validateMissionOwnerPlanAssessment(value: unknown): MissionOwnerPlanAssessment | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) return undefined;

  const assessment: MissionOwnerPlanAssessment = {};
  if (typeof value.objectiveRestatement === "string" && value.objectiveRestatement.trim() !== "") {
    assessment.objectiveRestatement = value.objectiveRestatement;
  }

  const availableAssetsReviewed = validateAssessmentArray(value.availableAssetsReviewed);
  const assetEvaluation = validateAssessmentArray(value.assetEvaluation);
  const gaps = validateAssessmentArray(value.gaps);
  const researchPerformed = validateAssessmentArray(value.researchPerformed);
  if (availableAssetsReviewed !== undefined) assessment.availableAssetsReviewed = availableAssetsReviewed;
  if (assetEvaluation !== undefined) assessment.assetEvaluation = assetEvaluation;
  if (gaps !== undefined) assessment.gaps = gaps;
  if (researchPerformed !== undefined) assessment.researchPerformed = researchPerformed;

  return Object.keys(assessment).length > 0 ? assessment : undefined;
}

function validateDynamicMissionArray(value: unknown): (string | Record<string, unknown>)[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_ARRAY_LENGTH) return undefined;
  return value.every(isStringOrObject) ? (value as (string | Record<string, unknown>)[]) : undefined;
}

function validateDynamicMissionSection(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null || !isPlainObject(value)) return undefined;
  const section: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const normalized = validateDynamicMissionArray(entry);
    if (normalized !== undefined) {
      section[key] = normalized;
    } else if (typeof entry === "string" && entry.trim() !== "") {
      section[key] = entry.trim();
    }
  }
  return Object.keys(section).length > 0 ? section : undefined;
}

export function validateDynamicMissionPlanning(decision: MissionOwnerPlanDecisionPayload): Record<string, unknown> | undefined {
  const dynamicMissionPlanning: Record<string, unknown> = {};
  const missionInvariant = validateDynamicMissionArray(decision.missionInvariant);
  const evidenceRequired = validateDynamicMissionArray(decision.evidenceRequired);
  const executionSlice = validateDynamicMissionSection(decision.executionSlice);
  const gate = validateDynamicMissionSection(decision.gate);
  const promotion = validateDynamicMissionSection(decision.promotion);

  if (missionInvariant !== undefined) dynamicMissionPlanning.missionInvariant = missionInvariant;
  if (typeof decision.scopeHypothesis === "string" && decision.scopeHypothesis.trim() !== "") {
    dynamicMissionPlanning.scopeHypothesis = decision.scopeHypothesis.trim();
  }
  if (executionSlice !== undefined) dynamicMissionPlanning.executionSlice = executionSlice;
  if (evidenceRequired !== undefined) dynamicMissionPlanning.evidenceRequired = evidenceRequired;
  if (gate !== undefined) dynamicMissionPlanning.gate = gate;
  if (promotion !== undefined) dynamicMissionPlanning.promotion = promotion;

  return Object.keys(dynamicMissionPlanning).length > 0 ? dynamicMissionPlanning : undefined;
}

const SELF_IMPROVEMENT_ASSET_TYPES = new Set(["skill", "rule", "kb", "workflow", "role_harness", "tool"]);
const SELF_IMPROVEMENT_EDIT_OPERATIONS = new Set(["add", "delete", "replace"]);
const SELF_IMPROVEMENT_RESULTS = new Set(["accepted", "rejected", "queued_for_validation", "repair_needed"]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function validateSelfImprovementCandidateContract(
  candidate: Record<string, unknown>,
  index: number,
  diagnostics: BuildMissionOwnerPlanRevisionDraftDiagnostic[],
): void {
  const prefix = `selfImprovementCandidates[${index}]`;

  if (!isNonEmptyString(candidate.assetType) || !SELF_IMPROVEMENT_ASSET_TYPES.has(candidate.assetType)) {
    diagnostics.push({
      code: "invalid_candidate_contract",
      message: `${prefix}.assetType must be one of skill, rule, kb, workflow, role_harness, tool`,
    });
  }
  if (!isNonEmptyString(candidate.assetRef)) {
    diagnostics.push({ code: "invalid_candidate_contract", message: `${prefix}.assetRef is required` });
  }
  if (!Array.isArray(candidate.evidenceSource) || candidate.evidenceSource.length === 0) {
    diagnostics.push({
      code: "invalid_candidate_contract",
      message: `${prefix}.evidenceSource must be a non-empty array`,
    });
  } else if (!candidate.evidenceSource.every(isStringOrObject)) {
    diagnostics.push({
      code: "invalid_candidate_contract",
      message: `${prefix}.evidenceSource entries must be strings or objects`,
    });
  }
  if (!isNonEmptyString(candidate.pattern)) {
    diagnostics.push({ code: "invalid_candidate_contract", message: `${prefix}.pattern is required` });
  }
  if (!isPlainObject(candidate.proposedEdit)) {
    diagnostics.push({ code: "invalid_candidate_contract", message: `${prefix}.proposedEdit must be an object` });
  } else {
    const operation = candidate.proposedEdit.operation;
    if (!isNonEmptyString(operation) || !SELF_IMPROVEMENT_EDIT_OPERATIONS.has(operation)) {
      diagnostics.push({
        code: "invalid_candidate_contract",
        message: `${prefix}.proposedEdit.operation must be one of add, delete, replace`,
      });
    }
    if (!isNonEmptyString(candidate.proposedEdit.section)) {
      diagnostics.push({ code: "invalid_candidate_contract", message: `${prefix}.proposedEdit.section is required` });
    }
  }
  if (!isNonEmptyString(candidate.validationPlan)) {
    diagnostics.push({ code: "invalid_candidate_contract", message: `${prefix}.validationPlan is required` });
  }
  if (!isNonEmptyString(candidate.gateOwner)) {
    diagnostics.push({ code: "invalid_candidate_contract", message: `${prefix}.gateOwner is required` });
  }
  // [자동수선 근거] 선택 필드 — 값이 있으면 앞뒤 trim 기준 non-empty string이고 100자 이하.
  for (const field of ["producerAgentId", "sourceIssueId"] as const) {
    const value = candidate[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.trim() === "" || value.trim().length > 100) {
      diagnostics.push({
        code: "invalid_candidate_contract",
        message: `${prefix}.${field} must be a non-empty string (max 100 chars) when present`,
      });
    }
  }
  if (!isNonEmptyString(candidate.autoAdoptionResult) || !SELF_IMPROVEMENT_RESULTS.has(candidate.autoAdoptionResult)) {
    diagnostics.push({
      code: "invalid_candidate_contract",
      message: `${prefix}.autoAdoptionResult must be one of accepted, rejected, queued_for_validation, repair_needed`,
    });
  } else if (candidate.autoAdoptionResult === "rejected" && !isNonEmptyString(candidate.rejectedEditNote)) {
    diagnostics.push({
      code: "invalid_candidate_contract",
      message: `${prefix}.rejectedEditNote is required when autoAdoptionResult is rejected`,
    });
  }
  // [tool-gap candidate] 새 도구 제안 계약 — 유계 섹션 패치와 다른 세 가지 강제:
  //   1) toolGap{capability, existingToolsTried} 로 "무슨 능력이 빠졌고 무엇을 시도했는지" 구조화.
  //   2) operation 은 add 뿐(신규 도구 제안이므로 replace/delete 는 무의미).
  //   3) autoAdoptionResult=accepted 금지 — 신규 도구 생성은 유계 자동 채택 범위 밖(오너/게이트 검토 전용).
  if (candidate.assetType === "tool") {
    const toolGap = candidate.toolGap;
    if (!isPlainObject(toolGap)) {
      diagnostics.push({ code: "invalid_candidate_contract", message: `${prefix}.toolGap is required when assetType is tool` });
    } else {
      if (!isNonEmptyString(toolGap.capability)) {
        diagnostics.push({ code: "invalid_candidate_contract", message: `${prefix}.toolGap.capability must be a non-empty string` });
      }
      if (
        !Array.isArray(toolGap.existingToolsTried)
        || toolGap.existingToolsTried.length === 0
        || !toolGap.existingToolsTried.every((item: unknown) => isNonEmptyString(item))
      ) {
        diagnostics.push({
          code: "invalid_candidate_contract",
          message: `${prefix}.toolGap.existingToolsTried must be a non-empty array of non-empty strings`,
        });
      }
    }
    if (isPlainObject(candidate.proposedEdit) && candidate.proposedEdit.operation !== "add") {
      diagnostics.push({
        code: "invalid_candidate_contract",
        message: `${prefix}.proposedEdit.operation must be add for tool-gap candidates`,
      });
    }
    if (candidate.autoAdoptionResult === "accepted") {
      diagnostics.push({
        code: "invalid_candidate_contract",
        message: `${prefix}.autoAdoptionResult must not be accepted for tool-gap candidates; use queued_for_validation or rejected`,
      });
    }
  }
}

export function validateSelfImprovementCandidates(
  value: unknown,
  diagnostics: BuildMissionOwnerPlanRevisionDraftDiagnostic[],
): Record<string, unknown>[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    diagnostics.push({ code: "invalid_field_shape", message: "selfImprovementCandidates must be an array" });
    return undefined;
  }
  if (value.length > MAX_ARRAY_LENGTH) {
    diagnostics.push({
      code: "array_too_large",
      message: `selfImprovementCandidates exceeds maximum length of ${MAX_ARRAY_LENGTH} (got ${value.length})`,
    });
    return undefined;
  }
  const candidates: Record<string, unknown>[] = [];
  for (const [index, entry] of value.entries()) {
    if (!isPlainObject(entry)) {
      diagnostics.push({
        code: "invalid_entry_type",
        message: `selfImprovementCandidates entries must be objects, got ${typeof entry}`,
      });
      return undefined;
    }
    validateSelfImprovementCandidateContract(entry, index, diagnostics);
    candidates.push(entry);
  }
  return diagnostics.some((diagnostic) => diagnostic.message.includes("selfImprovementCandidates")) ? undefined : candidates;
}
