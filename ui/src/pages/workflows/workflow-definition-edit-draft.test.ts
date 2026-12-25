// ui/src/pages/workflows/workflow-definition-edit-draft.test.ts
//
// [S7-1 U1] 편집 초안의 흐름 변수 읽기 계약(승인 항목 5a). 초안은
//   graphFlowEnvVariables / graphFlowEnv / flowEnvVariables 를 workflow-graph-flow-interface 의
//   우선순위 체인 그대로 원시 컨테이너로 읽는다: 배열(또는 배열을 담은 JSON 문자열)은 정렬된
//   JSON 텍스트로, 그 외 값은 그 자체 텍스트로 표시한다 — 저장은 parseJsonArrayField 가
//   거부하므로 빈 목록이 값을 덮어쓰지 않는다. 이름 없는 항목·중복·알 수 없는 필드도 삭제되지
//   않고, 다른 이름 아래의 값도 legacyMetadata 에 그대로 남는다("삭제되지 않는다"가 기준).

// @vitest-environment node

import { describe, expect, it } from "vitest";
import { buildWorkflowDefinitionEditDraft, type WorkflowDefinitionEditDraft } from "./workflow-definition-edit-draft.js";
import { buildWorkflowDefinitionEditPatch } from "./workflow-definition-edit-patch.js";
import type { WorkflowOverviewData } from "./workflow-page-types.js";

type WorkflowDefinition = WorkflowOverviewData["workflows"][number];

function workflowWithFlowEnvVariables(
  key: "graphFlowEnvVariables" | "graphFlowEnv" | "flowEnvVariables",
  value: unknown,
  extraLegacyMetadata: Record<string, unknown> = {},
): WorkflowDefinition {
  return {
    id: "wf-flow-env",
    name: "Flow env target",
    description: "",
    status: "active",
    steps: [],
    legacyMetadata: { [key]: value, ...extraLegacyMetadata },
  } as unknown as WorkflowDefinition;
}

function patchFromDraft(
  draft: WorkflowDefinitionEditDraft,
  workflow: WorkflowDefinition,
): ReturnType<typeof buildWorkflowDefinitionEditPatch> {
  return buildWorkflowDefinitionEditPatch({
    name: draft.name,
    description: draft.description,
    status: draft.status,
    triggerLabels: draft.triggerLabels,
    labelIds: draft.labelIds,
    schedule: draft.schedule,
    maxDailyRuns: draft.maxDailyRuns,
    timezone: draft.timezone,
    projectId: draft.projectId,
    createParentIssuePolicy: draft.createParentIssuePolicy,
    editStepMode: draft.stepMode,
    editJsonText: draft.jsonText,
    editingSteps: draft.steps,
    currentLegacyMetadata: (workflow as Record<string, unknown>).legacyMetadata as Record<string, unknown> | undefined,
    flowInputsText: draft.flowInputsText,
    flowEnvVariablesText: draft.flowEnvVariablesText,
    testInputPresetsText: draft.testInputPresetsText,
  });
}

const FULL_VARIABLES = [
  { name: "VAR_A", type: "string", value: "value-a", secret: true },
  { value: "no-name-entry" },
  { name: "VAR_A", type: "string", value: "duplicate-name" },
  { name: "VAR_B", type: "string", value: "value-b", unknownField: { nested: [1, 2] } },
];

describe("workflow definition edit draft — flow env variables raw container", () => {
  it("shows an array under graphFlowEnvVariables formatted with every entry, and a save round trip deletes nothing", () => {
    const workflow = workflowWithFlowEnvVariables("graphFlowEnvVariables", FULL_VARIABLES, {
      graphFlowEnv: [{ name: "OTHER_NAME", value: "kept-env" }],
      flowEnvVariables: JSON.stringify([{ name: "OTHER_JSON", value: "kept-json" }]),
      unrelatedKey: "kept",
    });
    const draft = buildWorkflowDefinitionEditDraft(workflow);

    expect(draft.flowEnvVariablesText).toBe(JSON.stringify(FULL_VARIABLES, null, 2));

    const result = patchFromDraft(draft, workflow);
    expect("error" in result ? result.error : "").toBe("");
    if ("error" in result) throw new Error(result.error);
    const legacyMetadata = result.patch.legacyMetadata;
    expect(legacyMetadata.graphFlowEnvVariables).toEqual(FULL_VARIABLES);
    // 다른 이름 아래의 값과 무관 키는 삭제되지 않는다.
    expect(legacyMetadata.graphFlowEnv).toEqual([{ name: "OTHER_NAME", value: "kept-env" }]);
    expect(legacyMetadata.flowEnvVariables).toBe(JSON.stringify([{ name: "OTHER_JSON", value: "kept-json" }]));
    expect(legacyMetadata.unrelatedKey).toBe("kept");
  });

  it("shows a JSON string under flowEnvVariables as the formatted array it holds, and a save writes the parsed array", () => {
    const workflow = workflowWithFlowEnvVariables("flowEnvVariables", JSON.stringify(FULL_VARIABLES));
    const draft = buildWorkflowDefinitionEditDraft(workflow);

    expect(draft.flowEnvVariablesText).toBe(JSON.stringify(FULL_VARIABLES, null, 2));

    const result = patchFromDraft(draft, workflow);
    if ("error" in result) throw new Error(result.error);
    expect(result.patch.legacyMetadata.graphFlowEnvVariables).toEqual(FULL_VARIABLES);
    // 원래 JSON 문자열도 삭제되지 않는다.
    expect(result.patch.legacyMetadata.flowEnvVariables).toBe(JSON.stringify(FULL_VARIABLES));
  });

  it("shows an array under graphFlowEnv formatted", () => {
    const workflow = workflowWithFlowEnvVariables("graphFlowEnv", FULL_VARIABLES);
    const draft = buildWorkflowDefinitionEditDraft(workflow);

    expect(draft.flowEnvVariablesText).toBe(JSON.stringify(FULL_VARIABLES, null, 2));
  });

  it("follows the shared precedence: graphFlowEnvVariables beats graphFlowEnv beats flowEnvVariables", () => {
    const workflow = workflowWithFlowEnvVariables(
      "graphFlowEnv",
      [{ name: "SECOND", value: "second" }],
      {
        graphFlowEnvVariables: [{ name: "FIRST", value: "first" }],
        flowEnvVariables: JSON.stringify([{ name: "THIRD", value: "third" }]),
      },
    );
    const draft = buildWorkflowDefinitionEditDraft(workflow);
    expect(draft.flowEnvVariablesText).toBe(JSON.stringify([{ name: "FIRST", value: "first" }], null, 2));

    const workflowWithoutFirst = workflowWithFlowEnvVariables(
      "flowEnvVariables",
      JSON.stringify([{ name: "THIRD", value: "third" }]),
      { graphFlowEnv: [{ name: "SECOND", value: "second" }] },
    );
    const draftWithoutFirst = buildWorkflowDefinitionEditDraft(workflowWithoutFirst);
    expect(draftWithoutFirst.flowEnvVariablesText).toBe(JSON.stringify([{ name: "SECOND", value: "second" }], null, 2));
  });

  it("shows an unreadable string as its own text so the save is refused instead of writing an empty list", () => {
    const workflow = workflowWithFlowEnvVariables("flowEnvVariables", "{not json");
    const draft = buildWorkflowDefinitionEditDraft(workflow);

    expect(draft.flowEnvVariablesText).toBe("{not json");

    const result = patchFromDraft(draft, workflow);
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toContain("JSON");
  });

  it("shows a non-array, non-string container as its own text so the save is refused", () => {
    const workflow = workflowWithFlowEnvVariables("graphFlowEnvVariables", { name: "X", value: "object" });
    const draft = buildWorkflowDefinitionEditDraft(workflow);

    expect(draft.flowEnvVariablesText).not.toBe("[]");
    expect(draft.flowEnvVariablesText).toContain("X");

    const result = patchFromDraft(draft, workflow);
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toContain("JSON 배열");
  });

  it("shows the empty list when no flow variable container exists at all", () => {
    const workflow = {
      id: "wf-none",
      name: "No flow env",
      description: "",
      status: "active",
      steps: [],
      legacyMetadata: {},
    } as unknown as WorkflowDefinition;
    const draft = buildWorkflowDefinitionEditDraft(workflow);
    expect(draft.flowEnvVariablesText).toBe("[]");

    const result = patchFromDraft(draft, workflow);
    if ("error" in result) throw new Error(result.error);
    expect(result.patch.legacyMetadata.graphFlowEnvVariables).toEqual([]);
  });
});
