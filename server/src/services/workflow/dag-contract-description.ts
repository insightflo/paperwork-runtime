import type { workflowRuns } from "@paperwork/db";
import type { WorkflowStep } from "./dag-engine.js";
import { normalizeWorkflowStepContract } from "./step-contract.js";
import { renderWorkflowRunTextTemplate } from "./dag-run-text-template.js";

export function buildWorkflowApiCloseoutLines(input: {
  requiresWorkProduct: boolean;
  requiresVerdict: boolean;
}): string[] {
  const lines = [
    "Workflow API closeout:",
    "- Use `paperclip` skill for API examples/env vars.",
  ];
  if (input.requiresWorkProduct) {
    lines.push("- Register artifacts via the WorkProduct registration contract below.");
  }
  if (input.requiresVerdict) {
    lines.push("- `POST /api/issues/{issueId}/workflow/verdict` before completion; `verdict`: `pass`/`request_changes`/`insufficient_evidence` (`PASS`/`REQUEST_CHANGES`/`INSUFFICIENT_EVIDENCE`).");
    // [S6-2a] 전체 주소를 함께 제공한다 — $PAPERCLIP_API_BASE_URL 은 항상 /api 로 정확히
    //   끝난다(paperclip-env apiBaseUrl). PAPERCLIP_API_URL 은 설정에 따라 /api 유무가
    //   달라 /api/api/... 404 의 원인이므로 권장하지 않는다.
    lines.push("- Full address: `$PAPERCLIP_API_BASE_URL/issues/{issueId}/workflow/verdict` — the base already ends in `/api`; do not add another.");
    lines.push("- `REQUEST_CHANGES` requires `findings`: one entry per blocking defect with `id`, `summary`, `layer` (`artifact`=deliverable, `source_data`=upstream data). Keep `reason` concise.");
    lines.push("- Re-review: same finding id for persistent defects; recurrence promotes to source_data routing with no producer rework budget cost.");
    lines.push("- `REQUEST_CHANGES` may attach `remediations` only when every defect is a purely mechanical string replacement in registered work-product files: `items` `{op:\"string_replace\", file, find, replace}` (max 20; `find` must occur exactly once in the file). Control plane patches/revalidates; no producer rework; non-mechanical defects: omit `remediations`.");
    lines.push("- `INSUFFICIENT_EVIDENCE` only for missing required evidence; `reason` must list it. Abstention: no gate satisfaction or producer rework.");
  }
  lines.push("- `POST /api/issues/{issueId}/workflow/complete` after required records exist.");
  lines.push("- Normal status/comment updates only if Workflow API unavailable or issue blocked.");
  return lines;
}

/**
 * [B안 스텝 계약] 발주 이슈 지침에 들어갈 계약 섹션 렌더.
 * 사전조건=시작 전 확인(불충족 시 blocked 보고), 사후조건=완료 전 성립 확인,
 * 미정의동작=결과 보장 없음(추측 금지·정지 보고). 계약은 지침·검증 기준일 뿐
 * 실행 통제 권위가 아니다(규칙 8) — 완료 판정은 기존 workProduct/verdict 게이트가 한다.
 */
export function buildStepContractDescriptionLines(input: {
  contract: unknown;
  run: typeof workflowRuns.$inferSelect;
}): string[] {
  const contract = normalizeWorkflowStepContract(input.contract);
  if (!contract) return [];
  const render = (item: string) => renderWorkflowRunTextTemplate(item, input.run);
  const lines: string[] = [
    "Step contract:",
    "- The workflow owner recorded the contract below for this step. Verify it yourself; do not treat it as already checked.",
  ];
  if (contract.preconditions?.length) {
    lines.push("Preconditions (verify before starting; report blocked if unmet):");
    for (const item of contract.preconditions) lines.push(`- ${render(item)}`);
  }
  if (contract.postconditions?.length) {
    lines.push("Postconditions (must hold when you mark this step complete):");
    for (const item of contract.postconditions) lines.push(`- ${render(item)}`);
  }
  if (contract.undefinedBehaviors?.length) {
    lines.push("Undefined behaviors (outcome is NOT guaranteed; stop and report instead of guessing):");
    for (const item of contract.undefinedBehaviors) lines.push(`- ${render(item)}`);
  }
  lines.push("");
  return lines;
}

/**
 * [B안 스텝 계약] QA 루브릭의 의존 스텝 계약 섹션 라인.
 * QA는 의존 workProduct를 생산자가 기록한 계약 기준으로 평가한다(사후조건 우선, 미정의동작 병기).
 */
export function buildDependencyStepContractLines(input: {
  dependencyRows: Array<{ stepId: string }>;
  workflowStepsById: Map<string, WorkflowStep>;
}): string[] {
  const lines: string[] = [];
  for (const row of input.dependencyRows) {
    const step = input.workflowStepsById.get(row.stepId);
    if (!step) continue;
    const contract = normalizeWorkflowStepContract(step.contract);
    if (!contract) continue;
    lines.push(`- ${row.stepId}:`);
    if (contract.postconditions?.length) {
      lines.push(`  postconditions: ${contract.postconditions.join("; ")}`);
    }
    if (contract.undefinedBehaviors?.length) {
      lines.push(`  undefined behaviors: ${contract.undefinedBehaviors.join("; ")}`);
    }
    if (!contract.postconditions?.length && !contract.undefinedBehaviors?.length && contract.preconditions?.length) {
      lines.push(`  preconditions: ${contract.preconditions.join("; ")}`);
    }
  }
  return lines;
}

export function workflowStepIdFromIssueDescription(description: string | null | undefined): string | null {
  if (!description) return null;
  return description.match(/(?:^|\n)-?\s*stepId:\s*([a-z0-9_-]+)/i)?.[1] ?? null;
}

export function firstDependencyIssueFromDescription(description: string | null | undefined): {
  targetStepId: string;
  targetIssueIdentifier: string;
  targetIssueTitle: string;
} | null {
  if (!description) return null;
  const match = description.match(/\n-\s*([a-z0-9_-]+):\s*([A-Z][A-Z0-9]{1,9}-\d+)\s*\([^)]*\)\s*—\s*([^\n]+)/i);
  if (!match) return null;
  return {
    targetStepId: match[1],
    targetIssueIdentifier: match[2],
    targetIssueTitle: match[3].trim(),
  };
}
