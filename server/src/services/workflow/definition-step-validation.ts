// Stage 8C definition-step validation and warning functions are Rust SSOT adapters.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { unprocessable } from "../../errors.js";
import {
  findWorkflowDefinitionStepWarningsViaRust,
  summarizeDefinitionStepWarningsViaRust,
  validateWorkflowDefinitionStepsViaRust,
} from "./workflow-core-client-s8c.js";
import {
  findWorkflowToolReferenceErrors,
  type WorkflowArtifactReferenceStep,
} from "./step-artifact-references.js";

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
  validateWorkflowDefinitionStepsViaRust(steps);
}

export type WorkflowDefinitionStepWarning = {
  kind: "workproduct_selector_missing";
  stepId: string;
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
