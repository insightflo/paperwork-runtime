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
import { workflowHumanWaitDecisionTemplateSchema } from "@paperwork/shared/validators/workflow";
import { artifactContractSchema } from "@paperwork/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { issueComments, operatorDecisions, workflowStepRuns } from "@paperwork/db";
import { isIssueLessToolStep } from "../issue-less-tool-shape.js";
import { isDeliveryRelevantStep } from "../delivery-verification-gate.js";
import { redactTextFingerprinted } from "../../line-redactor.js";
import { listCompanyPlanningArtifactTools } from "../../missions/mission-plan-publication-contract.js";
import { normalizeSystemLanguage } from "../../missions/system-language.js";
import { logActivity } from "../../activity-log.js";
import { buildHumanWaitRequestKey, isHumanWaitEngineCard } from "../human-wait-engine-card.js";
import { resolveEdges } from "./edge-condition.js";
import { classifyHumanWaitDecisionRow } from "./human-wait-gate.js";
import { resetStepRunForRework } from "./step-reset.js";
import { buildWorkflowReworkContract, renderWorkflowReworkComment } from "./rework-contract.js";
import { loadProducerDependencyArtifacts, loadProducerOwnReworkContext } from "./rework-producer-context.js";
import { QA_REWORK_CAP_BASE_KEY, QA_REWORK_CAP_BOOST_KEY, type StepIterationAttempt } from "./types.js";
import { lockProducerSelection } from "../../work-products/producer-selection-lock.js";
import type { WorkflowStep } from "../dag-engine.js";

type StepRun = typeof workflowStepRuns.$inferSelect;
type OperatorDecisionRow = typeof operatorDecisions.$inferSelect;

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

// ---------------------------------------------------------------------------
// [A3] 사람 반려 재작업 pass — workflow-run-sync-core 가 applyBackEdgeReworkPass 블록
// 직전, if (hasConditionalEdges) 게이트 바깥에서 호출한다. 결정 3/5 참조.
// ---------------------------------------------------------------------------

/** 기계 QA 재큐(loop-driver MECHANICAL_QA_REQUEUE_CLEAR_KEYS)와 같은 tool step 클리어 키. */
const TOOL_STEP_REQUEUE_CLEAR_KEYS = [
  "toolInvocation", "toolResult", "toolQueue", "cacheHit", "concurrencyBlocked",
  "controlFlowSkipped", "retentionDeleted",
  "artifactExecution", "toolArtifactRequest", "toolArtifactReceipt",
] as const;

/** 재작업 pass 의 run 관점(잠긴 run 행과 구조 호환). */
export interface HumanWaitReworkRunShape {
  id: string;
  companyId: string;
  status: string;
  missionId?: string | null;
}

export interface ApplyHumanWaitRequestChangesInput {
  db: Db;
  run: HumanWaitReworkRunShape;
  steps: ReadonlyArray<WorkflowStep>;
  stepRuns: StepRun[];
}

export interface ApplyHumanWaitRequestChangesResult {
  stepRuns: StepRun[];
  reworkedCount: number;
}

function normalizeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

function readTemplate(step: WorkflowStep): WorkflowHumanWaitDecisionTemplate | null {
  const parsed = workflowHumanWaitDecisionTemplateSchema.safeParse(
    (step as WorkflowStep & { decisionTemplate?: unknown }).decisionTemplate,
  );
  return parsed.success ? parsed.data : null;
}

/** 사람 코멘트는 신뢰되지 않는다 — 저장 전에 기존 redaction(비밀 지문화)과 제어문자 정리를 적용한다. */
function redactRequestChangesComment(comment: string): string {
  const sanitized = comment.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return redactTextFingerprinted(sanitized);
}

/** 거부 기록을 CAS(세대 N·pending)로 남긴다 — 실행자가 이를 읽고 스텝을 실패로 마감한다. */
async function writeRefusedRecord(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], input: {
  humanWaitRun: StepRun;
  maxRounds: number;
  roundsUsed: number;
  refusedCode: HumanWaitRequestChangesRefusalCode;
  requestKey: string;
}): Promise<void> {
  const metadata = normalizeRecord(input.humanWaitRun.metadata);
  metadata[HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY] = {
    schemaVersion: 1,
    maxRounds: input.maxRounds,
    roundsUsed: input.roundsUsed,
    refusedCode: input.refusedCode,
    lastRequestKey: input.requestKey,
  };
  await tx.update(workflowStepRuns).set({ metadata }).where(and(
    eq(workflowStepRuns.id, input.humanWaitRun.id),
    eq(workflowStepRuns.executionGeneration, input.humanWaitRun.executionGeneration),
    eq(workflowStepRuns.status, "pending"),
  ));
}

/** 결정 3/5 — 해결된 카드(구조화 request_changes 선택)를 읽어 지역을 리셋하고 세대를 진행한다. */
async function reworkOneHumanWaitStep(input: {
  db: Db;
  run: HumanWaitReworkRunShape;
  steps: ReadonlyArray<WorkflowStep>;
  stepRuns: StepRun[];
  humanWaitStep: WorkflowStep;
  allow: NonNullable<WorkflowHumanWaitDecisionTemplate["allowRequestChanges"]>;
}): Promise<"reworked" | "no-op"> {
  const { db, run, steps } = input;
  return db.transaction(async (tx) => {
    // 결정 5 — 잠금 순서는 resetStepRunForRework(seeded runs) 와 같다: mission → run → 정렬된
    //   steps. 스텝 전부(human_wait 포함)를 한 번에 잡아 정렬 순서를 유지한다(A3 지침).
    const locked = await lockProducerSelection(tx, {
      companyId: run.companyId,
      workflowRunId: run.id,
      stepRunIds: input.stepRuns.map((stepRun) => stepRun.id),
    }, "update");
    // 결정 4(spec 4) — 로딩과 트랜잭션 사이에 취소된 run 은 리셋하지 않는다.
    if (!locked.run || locked.run.status !== "running") return "no-op";
    const lockedByStepId = new Map(locked.steps.map((stepRun) => [stepRun.stepId, stepRun]));
    const humanWaitRun = lockedByStepId.get(input.humanWaitStep.id);
    if (!humanWaitRun || humanWaitRun.status !== "pending") return "no-op";

    // 결정 2 — 권위는 현재 세대 N 의 요청 키로 읽은 해결된 카드 행(구조화 option id)뿐이다.
    const generation = humanWaitRun.executionGeneration;
    const requestKey = buildHumanWaitRequestKey({
      companyId: run.companyId,
      workflowRunId: run.id,
      stepKey: humanWaitRun.stepId,
      generation,
    });
    const [card] = await tx.select().from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, run.companyId),
      eq(operatorDecisions.requestKey, requestKey),
    )).limit(1);
    if (!card || !isHumanWaitEngineCard(card)) return "no-op";
    if (classifyHumanWaitDecisionRow(card).action !== "rework") return "no-op";

    const record = readHumanWaitRequestChangesRecord(humanWaitRun.metadata);
    const maxRounds = record?.maxRounds ?? input.allow.maxRounds;
    const roundsUsed = record?.roundsUsed ?? 0;
    // 거부 기록이 이미 있으면 실행자가 실패를 소유한다 — 여기서는 아무 것도 쓰지 않는다.
    if (record?.refusedCode != null) return "no-op";
    // 한도 소진 — 결정 7: 실행자가 한도를 이유로 실패시킨다. 패스는 미기록.
    if (roundsUsed >= maxRounds) return "no-op";

    // 코멘트는 이 선택지에만 필수다(C2 resolve 검증). 우회 저장으로 없으면 거부로 수렴.
    const rawComment = card.result?.comment;
    const comment = typeof rawComment === "string" ? redactRequestChangesComment(rawComment) : "";
    if (comment.length === 0) {
      await writeRefusedRecord(tx, {
        humanWaitRun, maxRounds, roundsUsed,
        refusedCode: "comment_missing", requestKey: card.requestKey,
      });
      return "no-op";
    }

    // 결정 8 — 지역·거부 규칙(저장 검증 C1 과 같은 함수)을 실행 시점에도 적용한다.
    const tools = await listCompanyPlanningArtifactTools(tx as unknown as Db, run.companyId);
    const region = computeHumanWaitRequestChangesRegion({
      steps,
      humanWaitStepId: input.humanWaitStep.id,
      producerStepId: input.allow.producerStepId,
      tools,
    });
    if (region.kind === "refused") {
      await writeRefusedRecord(tx, {
        humanWaitRun, maxRounds, roundsUsed,
        refusedCode: region.reasonCode, requestKey: card.requestKey,
      });
      return "no-op";
    }
    const producerRun = lockedByStepId.get(input.allow.producerStepId);
    if (!producerRun || !producerRun.issueId) {
      await writeRefusedRecord(tx, {
        humanWaitRun, maxRounds, roundsUsed,
        refusedCode: "producer_without_issue", requestKey: card.requestKey,
      });
      return "no-op";
    }
    const regionRuns = region.regionStepIds
      .map((stepId) => lockedByStepId.get(stepId))
      .filter((stepRun): stepRun is StepRun => stepRun !== undefined);
    // 결정 5 — 지역에 running 스텝이 있으면 이번 sync 는 기다린다. 카드는 resolved 로 남아
    //   텍스트가 유실되지 않고(reconcileHumanWaitResumableRuns) 다음 sync 가 재시도한다.
    if (regionRuns.some((stepRun) => stepRun.status === "running")) return "no-op";

    // 결정 5 — human_wait 세대를 먼저 정확히 1회 진행한다(CAS). v1 플래그와 무관하게 항상 진행.
    const roundsMetadata = normalizeRecord(humanWaitRun.metadata);
    roundsMetadata[HUMAN_WAIT_REQUEST_CHANGES_METADATA_KEY] = {
      schemaVersion: 1,
      maxRounds,
      roundsUsed: roundsUsed + 1,
      lastRequestKey: card.requestKey,
    };
    const bumped = await tx.update(workflowStepRuns).set({
      executionGeneration: generation + 1,
      metadata: roundsMetadata,
    }).where(and(
      eq(workflowStepRuns.id, humanWaitRun.id),
      eq(workflowStepRuns.executionGeneration, generation),
      eq(workflowStepRuns.status, "pending"),
    )).returning({ id: workflowStepRuns.id });
    if (bumped.length === 0) return "no-op";

    // 생산자 재작업 계약 — 사람 코멘트를 피드백으로 싣는다(B 단계에서 '사람 지시' 표식 추가).
    const producerStep = steps.find((step) => step.id === input.allow.producerStepId)!;
    const dependencyArtifacts = await loadProducerDependencyArtifacts({
      db: tx as unknown as Db,
      companyId: run.companyId,
      stepRunMap: lockedByStepId,
      producerStep,
    });
    const producerOwnContext = await loadProducerOwnReworkContext({
      db: tx as unknown as Db,
      companyId: run.companyId,
      missionId: run.missionId ?? null,
      workflowRunId: run.id,
      producerStepId: producerStep.id,
      producerIssueId: producerRun.issueId,
    });
    const backEdgeMax = Math.max(0, ...resolveEdges(producerStep)
      .filter((edge) => edge.isBackEdge === true && typeof edge.maxIterations === "number")
      .map((edge) => edge.maxIterations!));
    const reworkContract = buildWorkflowReworkContract({
      producerStepId: producerStep.id,
      qaFeedbacks: [{ qaStepId: input.humanWaitStep.id, qaIssueId: null, feedback: comment }],
      currentIteration: producerRun.iterationIndex ?? 0,
      // back-edge 없는 opt-in 워크플로에서는 사람 라운드 상한이 유일한 루프 경계다(표시용).
      maxIterations: backEdgeMax > 0 ? backEdgeMax : maxRounds,
      dependencyArtifacts,
      producerIssueInstruction: producerOwnContext.instruction,
      producerWorkProducts: producerOwnContext.workProducts,
    });

    // 결정 4 — 지역의 모든 스텝을 리셋한다(completed/skipped/pending 포함, running 제외는 위에서 대기).
    for (const stepId of region.regionStepIds) {
      const regionStep = steps.find((step) => step.id === stepId)!;
      const regionRun = lockedByStepId.get(stepId);
      if (!regionRun) continue;
      const isProducer = stepId === producerStep.id;
      const attempt: StepIterationAttempt = {
        iteration: regionRun.iterationIndex ?? 0,
        verdict: null,
        completedAt: regionRun.completedAt?.toISOString() ?? null,
      };
      const reset = await resetStepRunForRework({
        db: tx as unknown as Db,
        stepRun: regionRun,
        companyId: run.companyId,
        attempt,
        ...(isProducer ? { reworkContract: reworkContract as unknown as Record<string, unknown> } : {}),
        reason: `human_wait_request_changes(card ${card.requestKey}, round ${roundsUsed + 1}/${maxRounds}, region reset)`,
      });
      // 결정 6 + advisor N5 — 리셋은 잠긴 DB 행을 다시 쓴다. base 저장/부스트 삭제는 같은
      //   트랜잭션의 별도 쓰기여야 한다(사전 metadata 변형은 withSeedProducerRework 가 버린다).
      const [afterReset] = await tx.select().from(workflowStepRuns)
        .where(eq(workflowStepRuns.id, regionRun.id)).limit(1);
      const metadata = normalizeRecord(afterReset?.metadata);
      delete metadata[QA_REWORK_CAP_BOOST_KEY];
      metadata[QA_REWORK_CAP_BASE_KEY] = reset.iterationIndex;
      if (!isProducer) delete metadata.workflowReworkContract;
      if (isControlNodeStep(regionStep)) delete metadata.controlNodeResult;
      const patch: Record<string, unknown> = { metadata };
      if (isIssueLessToolStep(regionStep)) {
        for (const key of TOOL_STEP_REQUEUE_CLEAR_KEYS) delete metadata[key];
        patch.lastDispatchAttemptAt = null;
        patch.lastDispatchAcceptedAt = null;
        patch.lastDispatchErrorAt = null;
        patch.lastDispatchErrorSummary = null;
        patch.lastDispatchRequestId = null;
      }
      const fixed = await tx.update(workflowStepRuns).set(patch).where(and(
        eq(workflowStepRuns.id, regionRun.id),
        eq(workflowStepRuns.status, "pending"),
        eq(workflowStepRuns.iterationIndex, reset.iterationIndex),
      )).returning({ id: workflowStepRuns.id });
      if (fixed.length === 0) throw new Error(`human_wait_request_changes fixup CAS lost: ${regionRun.id}`);
    }

    // 사람 텍스트를 생산자 이슈에 게시한다(loop-driver 패턴 — 표시·지시용, 실행 권위 아님).
    if (producerRun.issueId) {
      await tx.insert(issueComments).values({
        companyId: run.companyId,
        issueId: producerRun.issueId,
        body: renderWorkflowReworkContractComment(reworkContract, producerOwnContext.defaultLanguage),
      });
    }
    await logActivity(tx as unknown as Db, {
      companyId: run.companyId,
      actorType: "system",
      actorId: "workflow:human-wait-request-changes",
      action: "workflow.human_wait_request_changes_rework",
      entityType: "workflow_step_run",
      entityId: humanWaitRun.id,
      details: {
        workflowRunId: run.id,
        stepId: humanWaitRun.stepId,
        producerStepId: producerStep.id,
        regionStepIds: region.regionStepIds,
        roundsUsed: roundsUsed + 1,
        maxRounds,
        operatorDecisionId: card.id,
        requestKey: card.requestKey,
      },
    });
    return "reworked";
  });
}

function renderWorkflowReworkContractComment(
  contract: ReturnType<typeof buildWorkflowReworkContract>,
  defaultLanguage: string | null | undefined,
): string {
  return renderWorkflowReworkComment(contract, normalizeSystemLanguage(defaultLanguage));
}

/**
 * [목적] sync 의 사람 반려 재작업 pass. opt-in human_wait 스텝마다: 현재 세대 카드가 구조화
 *   request_changes 로 해결됐고 라운드가 남았으면(결정 5의 순서대로) 지역을 리셋하고
 *   세대를 진행해 새 카드가 다음 도달 때 발급되게 한다. 거부는 실행자가 실패로 마감한다.
 * [주의] 이 pass 는 hasConditionalEdges 게이트 바깥에서 실행된다(조건 엣지 없는 opt-in 도 재작업).
 */
export async function applyHumanWaitRequestChanges(
  input: ApplyHumanWaitRequestChangesInput,
): Promise<ApplyHumanWaitRequestChangesResult> {
  if (input.run.status === "cancelled" || input.stepRuns.length === 0) {
    return { stepRuns: input.stepRuns, reworkedCount: 0 };
  }
  let stepRuns = input.stepRuns;
  let reworkedCount = 0;
  for (const step of input.steps) {
    if (step.type !== "human_wait") continue;
    const allow = readTemplate(step)?.allowRequestChanges;
    if (!allow) continue;
    const outcome = await reworkOneHumanWaitStep({
      db: input.db,
      run: input.run,
      steps: input.steps,
      stepRuns,
      humanWaitStep: step,
      allow,
    });
    if (outcome === "reworked") {
      reworkedCount += 1;
      stepRuns = await input.db.select().from(workflowStepRuns)
        .where(eq(workflowStepRuns.workflowRunId, input.run.id));
    }
  }
  return { stepRuns, reworkedCount };
}
