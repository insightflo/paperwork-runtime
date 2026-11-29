// Stage 8C definition-step validation and warning functions are Rust SSOT adapters.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { badRequest, HttpError, unprocessable } from "../../errors.js";
import {
  findWorkflowDefinitionStepWarningsViaRust,
  summarizeDefinitionStepWarningsViaRust,
  validateWorkflowDefinitionStepsViaRust,
} from "./workflow-core-client-s8c.js";
import {
  findWorkflowToolReferenceErrors,
  type WorkflowArtifactReferenceStep,
} from "./step-artifact-references.js";


const DUPLICATE_PREFIX = "Duplicate workflow step ids:";
const TOOL_REFERENCE_PREFIX = "Invalid workflow toolArgs references:";

/** Rust validator 의 고정 semantic stderr 를 저장 경계의 기존 4xx 계약으로 번역한다. */
export function mapWorkflowDefinitionValidationError(
  error: unknown,
  steps: readonly WorkflowArtifactReferenceStep[] | undefined,
): unknown {
  if (error instanceof HttpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith(DUPLICATE_PREFIX)) {
    const duplicateStepIds = message.slice(DUPLICATE_PREFIX.length).split(",").map((id) => id.trim()).filter(Boolean);
    return unprocessable(message, { code: "workflow_step_duplicate_id", duplicateStepIds });
  }
  if (message === "Invalid workflow policy") return badRequest(message);
  if (message.startsWith(TOOL_REFERENCE_PREFIX)) {
    let errors: ReturnType<typeof findWorkflowToolReferenceErrors> = [];
    try {
      errors = steps ? findWorkflowToolReferenceErrors(steps) : [];
    } catch {
      // 상세 재구성 실패가 원래 422 계약 복원을 가로막아서는 안 된다.
    }
    return unprocessable(message, { code: "workflow_tool_reference_invalid", errors });
  }
  return error;
}

/** Definition writes only. Never run this against workflow_run_definitions snapshots. */
export function assertWorkflowToolStepReferences(steps: readonly WorkflowArtifactReferenceStep[]): void {
  const errors = findWorkflowToolReferenceErrors(steps);
  if (!errors.length) return;
  const summary = errors.map(error => `step "${error.stepId}" references "${error.referencedStepId}" (${error.reason})`).join("; ");
  throw unprocessable(`Invalid workflow toolArgs references: ${summary}. Only known forward ancestor steps may be referenced.`, {
    code: "workflow_tool_reference_invalid", errors,
  });
}

/** Shared native/plugin/direct-store write boundary; omitted steps leave existing definitions unchanged. */
export function validateWorkflowDefinitionSteps(steps: readonly WorkflowArtifactReferenceStep[] | undefined): void {
  try {
    validateWorkflowDefinitionStepsViaRust(steps);
  } catch (error) {
    throw mapWorkflowDefinitionValidationError(error, steps);
  }
}

export type WorkflowDefinitionStepWarning = {
  kind: "workproduct_selector_missing";
  stepId?: string;
  referencedStepId: string;
  message: string;
};

/** selector 규칙을 붙일 수 있는 정의 step — 저장 시점 구조 검사용 느슨한 모양. */
export type WorkflowSelectorAwareStep = WorkflowArtifactReferenceStep & { workProductSelectors?: unknown };

/** [산출물 소비 하드닝 1단계] 규칙(workProductSelectors) 없는 타-단계 산출물 참조 경고(warn-only). */
export function findWorkflowDefinitionStepWarnings(steps: readonly WorkflowSelectorAwareStep[]): WorkflowDefinitionStepWarning[] {
  return findWorkflowDefinitionStepWarningsViaRust(steps);
}

/** 감사(activity log) 요약 — 전체 문구는 logger.warn 구조화 로그로 남긴다. */
export function summarizeDefinitionStepWarnings(warnings: readonly WorkflowDefinitionStepWarning[]) {
  return summarizeDefinitionStepWarningsViaRust(warnings);
}
