import { jsonToSteps, type StepDraft } from "./step-draft.js";
import { formatJsonArrayForForm } from "./workflow-form-utils.js";
import { readWorkflowGraphFlowEnvVariablesRaw } from "./workflow-graph-flow-interface.js";
import type { StepEditorMode, WorkflowOverviewData } from "./workflow-page-types.js";
import { normalizeCreateParentIssuePolicy, type CreateParentIssuePolicy } from "./workflow-parent-policy.js";

type WorkflowDefinition = WorkflowOverviewData["workflows"][number];

export type WorkflowDefinitionEditDraft = {
  name: string;
  description: string;
  status: string;
  triggerLabels: string;
  labelIds: string[];
  showNewLabelForm: boolean;
  newLabelName: string;
  newLabelColor: string;
  schedule: string;
  maxDailyRuns: string;
  timezone: string;
  projectId: string;
  createParentIssuePolicy: CreateParentIssuePolicy;
  steps: StepDraft[];
  stepMode: StepEditorMode;
  jsonText: string;
  flowInputsText: string;
  flowEnvVariablesText: string;
  testInputPresetsText: string;
};

export function buildWorkflowDefinitionEditDraft(workflow: WorkflowDefinition): WorkflowDefinitionEditDraft {
  const rawWorkflow = workflow as Record<string, unknown>;
  const rawSchedule = rawWorkflow.schedule;
  const rawProjectId = rawWorkflow.projectId;
  const rawTimezone = rawWorkflow.timezone;
  const rawMaxDailyRuns = rawWorkflow.maxDailyRuns;
  const rawCreateParentIssuePolicy = rawWorkflow.createParentIssuePolicy;

  return {
    name: workflow.name,
    description: workflow.description,
    status: workflow.status,
    triggerLabels: (workflow.triggerLabels ?? []).join(", "),
    labelIds: workflow.labelIds ?? [],
    showNewLabelForm: false,
    newLabelName: "",
    newLabelColor: "#6366f1",
    schedule: typeof rawSchedule === "string" ? rawSchedule : "",
    maxDailyRuns: typeof rawMaxDailyRuns === "number" && Number.isFinite(rawMaxDailyRuns)
      ? String(Math.trunc(rawMaxDailyRuns))
      : "",
    timezone: typeof rawTimezone === "string" && rawTimezone.trim() ? rawTimezone : "Asia/Seoul",
    projectId: typeof rawProjectId === "string" ? rawProjectId : "",
    createParentIssuePolicy: normalizeCreateParentIssuePolicy(rawCreateParentIssuePolicy),
    steps: jsonToSteps(workflow.steps),
    stepMode: "graph",
    jsonText: JSON.stringify(workflow.steps, null, 2),
    flowInputsText: formatJsonArrayForForm(workflow.legacyMetadata?.graphFlowInputs),
    flowEnvVariablesText: formatFlowEnvVariablesText(readWorkflowGraphFlowEnvVariablesRaw(rawWorkflow)),
    testInputPresetsText: formatJsonArrayForForm(workflow.legacyMetadata?.graphTestInputPresets),
  };
}

/**
 * [S7-1 U1] 흐름 변수 편집 텍스트 — 원시 컨테이너(공유 우선순위 체인)를 그대로 표시한다.
 *   배열, 또는 배열을 담은 JSON 문자열은 정렬된 JSON 로 보여 저장이 같은 배열을 다시 쓴다.
 *   그 외 값(읽을 수 없는 문자열·객체 등)은 그 자체 텍스트로 표시된다 — 저장 시
 *   parseJsonArrayField 가 거부하므로 빈 목록이 저장된 값을 덮어쓰지 않는다(fail-closed).
 *   컨테이너가 아예 없으면 빈 목록 "[]" 이다(없는 것은 지울 것도 없다).
 */
function formatFlowEnvVariablesText(raw: unknown): string {
  if (raw === undefined || raw === null) return "[]";
  if (Array.isArray(raw)) return JSON.stringify(raw, null, 2);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "[]";
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) return JSON.stringify(parsed, null, 2);
    } catch {
      // 배열로 파싱되지 않는 문자열은 아래에서 그 자체 텍스트로 표시한다.
    }
    return raw;
  }
  // 배열도 문자열도 아닌 원시 값(예: 객체 하나) — 고유 텍스트로 보여 저장을 거절하게 한다.
  try {
    return JSON.stringify(raw) ?? String(raw);
  } catch {
    return String(raw);
  }
}

export function emptyWorkflowDefinitionEditDraft(): WorkflowDefinitionEditDraft {
  return {
    name: "",
    description: "",
    status: "active",
    triggerLabels: "",
    labelIds: [],
    showNewLabelForm: false,
    newLabelName: "",
    newLabelColor: "#6366f1",
    schedule: "",
    maxDailyRuns: "",
    timezone: "Asia/Seoul",
    projectId: "",
    createParentIssuePolicy: "when_multiple_steps",
    steps: [],
    stepMode: "graph",
    jsonText: "",
    flowInputsText: "[]",
    flowEnvVariablesText: "[]",
    testInputPresetsText: "[]",
  };
}
