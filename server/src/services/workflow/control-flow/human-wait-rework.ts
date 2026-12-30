// server/src/services/workflow/control-flow/human-wait-rework.ts
//
// [S3-5 request changes] 사람("수정 요청") 반려 재작업의 공용 계약 모음.
//   결정 2: 재작업 권위는 해결된 카드 행의 구조화 option id(request_changes) 뿐이고,
//   코멘트 텍스트·에이전트 판정은 결코 권위가 아니다(규칙 8/9 — 자연어 파싱 금지).
//   이 모듈이 소유한다:
//   ① 라운드 상태: human_wait step_run metadata 의 구조화 기록(maxRounds/roundsUsed/refusedCode)을
//      읽어 "남은 라운드"를 계산한다. 실행자(hold or 한도 실패)와 sync 의 재작업 pass 가 같은
//      판독기를 쓴다.
//   ② 지역·거부 규칙(결정 4/8): producer 와 순방향 자손에서 이 human_wait 스텝과 그 자손을 뺀
//      지역을 계산하고, 저장(C1)과 엔진(A3)이 같은 규칙으로 거부한다.
// [외부 연결] consumer: human-wait-node-executor.ts(A2), workflow-run-sync-core.ts 의
//   request-changes pass(A3), create-definition.ts/engine.ts 저장 검증(C1).
//   의존: shared validators(workflow template), delivery-verification-gate(isDeliveryRelevantStep),
//   issue-less-tool-shape(tool step 판별). **dag-engine 을 import 하지 않는다(순환 회피).**

import type { WorkflowHumanWaitDecisionTemplate } from "@paperwork/shared/validators/workflow";
import { artifactContractSchema } from "@paperwork/shared";
import { isIssueLessToolStep } from "../issue-less-tool-shape.js";
import { isDeliveryRelevantStep } from "../delivery-verification-gate.js";
import { resolveEdges } from "./edge-condition.js";
import type { WorkflowStep } from "../dag-engine.js";

/** human_wait step_run.metadata 에 사람 라운드 기록을 저장할 때 쓰는 키. */
export const HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY = "humanWaitRequestChanges";

/** 결정 6/8 — 거부 사유 코드(구조 값). 표시·감사용이며 자연어가 아니다. */
export type HumanWaitRequestChangesRefusalCode =
  | "producer_missing"
  | "producer_not_upstream"
  | "producer_without_issue"
  | "human_wait_step_in_region"
  | "child_workflow_step_in_region"
  | "publication_step_in_region"
  | "tool_step_in_region"
  | "comment_missing";

/** [표시 전용] 거부 코드 → 사람이 읽는 한 줄. 실행 권한 없음(규칙 8). */
export const HUMAN_WAIT_REQUEST_CHANGES_REFUSAL_TEXT: Readonly<
  Record<HumanWaitRequestChangesRefusalCode, string>
> = {
  producer_missing: "the producer step does not exist in this workflow",
  producer_not_upstream: "the producer step is not upstream of this human_wait step",
  producer_without_issue: "the producer step has no issue to deliver the requested changes to",
  human_wait_step_in_region: "the rework region would contain another human_wait step",
  child_workflow_step_in_region: "the rework region would contain a child-workflow step",
  publication_step_in_region: "the rework region would contain a publication step",
  tool_step_in_region: "the rework region would contain a tool step that is not a qa or publication-verify gate",
  comment_missing: "the request changes selection arrived without the required comment",
};

/** 사람 라운드 기록(구조화). 이 모듈과 재작업 pass 가 유일한 작성자다. */
export interface HumanWaitRequestChangesMetadataRecord {
  schemaVersion: 1;
  maxRounds: number;
  roundsUsed: number;
  /** 엔진이 재작업을 거부한 마지막 사유(결정 8 "no round left" 취급). */
  refusedCode?: HumanWaitRequestChangesRefusalCode;
  /** 마지막으로 소비한 카드의 요청 키(중복 방지 감사용). */
  lastRequestKey?: string;
}

function readRecord(value: unknown): HumanWaitRequestChangesMetadataRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1) return null;
  const maxRounds = record.maxRounds;
  const roundsUsed = record.roundsUsed;
  if (typeof maxRounds !== "number" || !Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 5) return null;
  if (typeof roundsUsed !== "number" || !Number.isInteger(roundsUsed) || roundsUsed < 0 || roundsUsed > maxRounds) return null;
  const refusedCode = typeof record.refusedCode === "string" && record.refusedCode.length > 0
    ? record.refusedCode
    : undefined;
  return {
    schemaVersion: 1,
    maxRounds,
    roundsUsed,
    ...(refusedCode !== undefined ? { refusedCode: refusedCode as HumanWaitRequestChangesRefusalCode } : {}),
    ...(typeof record.lastRequestKey === "string" && record.lastRequestKey.length > 0
      ? { lastRequestKey: record.lastRequestKey }
      : {}),
  };
}

/** step_run.metadata 에서 라운드 기록을 안전하게 읽는다(무효 기록은 없음 취급). */
export function readHumanWaitRequestChangesRecord(
  stepRunMetadata: unknown,
): HumanWaitRequestChangesMetadataRecord | null {
  if (!stepRunMetadata || typeof stepRunMetadata !== "object" || Array.isArray(stepRunMetadata)) return null;
  return readRecord((stepRunMetadata as Record<string, unknown>)[HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY]);
}

/** 실행자·pass 공용의 라운드 판정 결과. roundsLeft 0 = 한도 소진 또는 거부. */
export interface HumanWaitRoundsState {
  maxRounds: number;
  roundsUsed: number;
  roundsLeft: number;
  refusedCode: string | null;
}

/**
 * [목적] 템플릿 opt-in + step_run metadata 기록으로 "남은 사람 라운드"를 계산한다.
 *   템플릿에 allowRequestChanges 가 없으면 null(오늘의 동작). 기록의 maxRounds 가
 *   라운드 회계의 기준을 유지한다(정의 편집으로 템플릿 값이 바뀌어도 소진 라운드가
 *   되살지 않는다). 거부 기록(refusedCode)은 roundsLeft 0 으로 수렴 — 결정 8 "no round left".
 */
export function resolveHumanWaitRequestChangesRounds(input: {
  template: WorkflowHumanWaitDecisionTemplate | null;
  stepRunMetadata: unknown;
}): HumanWaitRoundsState | null {
  const allow = input.template?.allowRequestChanges;
  if (!allow) return null;
  const record = readHumanWaitRequestChangesRecord(input.stepRunMetadata);
  const maxRounds = record?.maxRounds ?? allow.maxRounds;
  const roundsUsed = record?.roundsUsed ?? 0;
  const refusedCode = record?.refusedCode ?? null;
  return {
    maxRounds,
    roundsUsed,
    roundsLeft: refusedCode !== null ? 0 : Math.max(0, maxRounds - roundsUsed),
    refusedCode,
  };
}

// ---------------------------------------------------------------------------
// 지역·거부 규칙(결정 4/8) — 저장 검증(C1)과 엔진 패스(A3)가 같은 함수를 호출한다.
// ---------------------------------------------------------------------------

/** 지역 계산에 필요한 최소 스텝 모양(WorkflowStep 구조적 호환). */
export type RequestChangesRegionStep = WorkflowStep;

/** 회사 도구(이름 → adapterConfig.artifactContract.role 해석용). */
export interface RequestChangesRegionTool {
  name: string;
  adapterConfig: Record<string, unknown>;
}

export type RequestChangesRegionResult =
  | { kind: "ok"; regionStepIds: readonly string[] }
  | { kind: "refused"; reasonCode: HumanWaitRequestChangesRefusalCode; stepId: string | null };

function isControlNodeStep(step: RequestChangesRegionStep): boolean {
  return step.type === "if" || step.type === "complete";
}

function isHumanWaitNodeStep(step: RequestChangesRegionStep): boolean {
  return step.type === "human_wait";
}

function isChildWorkflowStep(step: RequestChangesRegionStep): boolean {
  return step.type === "workflow";
}

/** 이 스텝이 선언한 순방향 선행(legacy dependencies + 백엣지가 아닌 조건 엣지). */
function forwardPredecessorIds(step: RequestChangesRegionStep): readonly string[] {
  const conditional = resolveEdges(step)
    .filter((edge) => edge.isBackEdge !== true)
    .map((edge) => edge.stepId);
  return [...new Set([...(step.dependencies ?? []), ...conditional])];
}

/** stepId → 순방향 자손(자기 자신 포함) 집합. */
function forwardDescendants(
  steps: readonly RequestChangesRegionStep[],
  startStepIds: readonly string[],
): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const step of steps) {
    for (const predId of forwardPredecessorIds(step)) {
      const list = dependents.get(predId) ?? [];
      list.push(step.id);
      dependents.set(predId, list);
    }
  }
  const visited = new Set<string>(startStepIds);
  const queue = [...startStepIds];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const dependentId of dependents.get(current) ?? []) {
      if (visited.has(dependentId)) continue;
      visited.add(dependentId);
      queue.push(dependentId);
    }
  }
  return visited;
}

function toolNamesOf(step: RequestChangesRegionStep): readonly string[] {
  const fromToolNames = Array.isArray(step.toolNames)
    ? step.toolNames.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    : [];
  if (fromToolNames.length > 0) return fromToolNames;
  const fromTools = Array.isArray(step.tools)
    ? step.tools.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    : [];
  if (fromTools.length > 0) return fromTools;
  return typeof step.toolName === "string" && step.toolName.trim().length > 0 ? [step.toolName] : [];
}

/**
 * 결정 8 — 지역 안의 tool step 은 "도구가 1개 이상 선언되고, 그 전부가 회사 도구로
 * 해석되며 role 이 qa|publication-verify"일 때만 허용된다. hasSelectedArtifactRole 은
 * some()(=any) 판정이라 이 검사에 쓸 수 없다 — 전수 every 검사가 필요하다.
 */
export function toolStepAllowedInRegion(
  step: RequestChangesRegionStep,
  tools: readonly RequestChangesRegionTool[],
): boolean {
  const names = toolNamesOf(step);
  if (names.length === 0) return false;
  return names.every((name) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return false;
    const parsed = artifactContractSchema.safeParse(tool.adapterConfig?.artifactContract);
    return parsed.success
      && (parsed.data.role === "qa" || parsed.data.role === "publication-verify");
  });
}

/**
 * [목적] 결정 4/8 — producer 와 순방향 자손에서 이 human_wait 스텝과 그 자손을 뺀
 *   재작업 지역을 계산하고, 지역 위반을 거부한다.
 *   - producer 없음 → producer_missing; human_wait 의 상류가 아니면 producer_not_upstream.
 *   - producer 가 if/complete 제어 노드면 producer_without_issue(이슈를 받는 스텝이 아니다).
 *   - 지역 안(producer 포함)에 다른 human_wait 스텝, 자식 워크플로 스텝, 게시 스텝
 *     (isDeliveryRelevantStep — 회사 도구 전달), 또는 허용되지 않은 tool step 이 있으면 거부.
 *   - 런타임 issueId 검사(producer run 에 이슈가 있는가)는 이 함수 바깥(패스)에서 추가한다.
 * [입력] 정의 steps, human_wait 스텝 id, producerStepId, 회사 도구. [출력] 위 참조.
 */
export function computeHumanWaitRequestChangesRegion(input: {
  steps: readonly RequestChangesRegionStep[];
  humanWaitStepId: string;
  producerStepId: string;
  tools: readonly RequestChangesRegionTool[];
}): RequestChangesRegionResult {
  const producer = input.steps.find((step) => step.id === input.producerStepId);
  if (!producer) {
    return { kind: "refused", reasonCode: "producer_missing", stepId: input.producerStepId };
  }
  const humanWait = input.steps.find((step) => step.id === input.humanWaitStepId);
  if (!humanWait) {
    return { kind: "refused", reasonCode: "producer_missing", stepId: null };
  }
  // 결정 8 — producer 는 human_wait 스텝의 상류(순방향 경로 조상)여야 한다.
  const producerDescendants = forwardDescendants(input.steps, [producer.id]);
  if (!producerDescendants.has(input.humanWaitStepId)) {
    return { kind: "refused", reasonCode: "producer_not_upstream", stepId: producer.id };
  }
  // 결정 8 — producer 는 사람 지시를 받을 이슈가 있는 스텝이어야 한다. 저장 시점의 정적 근사:
  //   제어 노드(if/complete)와 이슈 없는 tool step 은 이슈를 절대 받지 않는다. 실행 시점에는
  //   실제 stepRun.issueId 검사가 이 규칙 위에 추가된다(패스).
  if (isControlNodeStep(producer) || isIssueLessToolStep(producer)) {
    return { kind: "refused", reasonCode: "producer_without_issue", stepId: producer.id };
  }
  // 지역 = producer 자손 − (이 human_wait 스텝 + 그 자손). 병렬 분기·완료·skip 스텝 모두 포함.
  const humanWaitDescendants = forwardDescendants(input.steps, [input.humanWaitStepId]);
  const regionStepIds = input.steps
    .filter((step) => producerDescendants.has(step.id) && !humanWaitDescendants.has(step.id))
    .map((step) => step.id);

  for (const stepId of regionStepIds) {
    const step = input.steps.find((candidate) => candidate.id === stepId)!;
    if (isHumanWaitNodeStep(step)) {
      return { kind: "refused", reasonCode: "human_wait_step_in_region", stepId: step.id };
    }
    if (isChildWorkflowStep(step)) {
      return { kind: "refused", reasonCode: "child_workflow_step_in_region", stepId: step.id };
    }
    if (isDeliveryRelevantStep(step, input.tools)) {
      return { kind: "refused", reasonCode: "publication_step_in_region", stepId: step.id };
    }
    if (isIssueLessToolStep(step) && !toolStepAllowedInRegion(step, input.tools)) {
      return { kind: "refused", reasonCode: "tool_step_in_region", stepId: step.id };
    }
  }
  return { kind: "ok", regionStepIds };
}
