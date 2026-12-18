// server/src/services/missions/mission-owner-human-input-card.ts
// Bridges structured mission-owner requests into operator cards. moi1 binds an event and moi2 a saved lifetime.
// Only callers that verified a workflowRuns row may set workflowRunId; unresolved anchors fail with 422.
// Keyed owner submissions materialize cards in the same locked root transaction as the request ledger.
import type { Db } from "@paperwork/db";
import { activityLog, operatorDecisions } from "@paperwork/db";
import type {
  CreateOperatorDecisionInput,
  OperatorDecisionDefinition,
} from "@paperwork/shared/types/operator-decision";
import type { OperatorDecisionSourceContextJson } from "@paperwork/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { unprocessable } from "../../errors.js";
import { operatorDecisionWriteService } from "../operator-decisions-write.js";
import { operatorDecisionReadService } from "../operator-decisions-read.js";
import { buildDefaultOwnerHumanDefinition, buildHistoricalDefaultOwnerHumanInputVariant } from "./mission-owner-human-default-definition.js";
import { validateAndHashOperatorDecisionCreate } from "../operator-decision-result.js";
import { stripOperatorDecisionServerContext } from "../operator-decision-server-context.js";
import { sameOwnerHumanValue } from "./owner-human-request-contract.js";
import {
  buildStructuredCardDefinition,
  clipAtBoundary,
  MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED,
  MISSION_OWNER_HUMAN_INPUT_INSUFFICIENT_OPTIONS,
  toOneLine,
} from "./human-card-options-contract.js";
import { extractMissionOwnerDecisionFromText } from "./mission-owner-recovery-events.js";
import { withFailureCauseInterpretation } from "../failure-interpretation.js";
import { applyContextualRecommendation, contextualizeEscalationFailure } from "./escalation-card-context.js";
import { runWithRecoveryPostCommitScope } from "../recovery/recovery-post-commit.js";
import { evaluatePendingMissionHumanCardsForOwnerSubmission, hasConcreteOwnerDecisionContent, shouldSupersedePendingSystemBackstopCard, withdrawPendingSystemBackstopCards } from "./system-backstop-card-supersede.js";

export const MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE = "mission_owner_human_input";
export {
  MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED,
  MISSION_OWNER_HUMAN_INPUT_INSUFFICIENT_OPTIONS,
};
export const PENDING_MISSION_HUMAN_INPUT_UQ = "operator_decisions_pending_mission_human_input_uq";

/** [C1 2026-11-08] 미션당 pending 카드 1장 부분 고유 인덱스 위반(23505) 판정 — 충돌 시 사유 누적 분기. */
export function isPendingMissionHumanCardUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; constraint?: unknown; constraint_name?: unknown; message?: unknown };
  return (candidate.code === "23505" || candidate.code === 23505)
    && (candidate.constraint === PENDING_MISSION_HUMAN_INPUT_UQ
      || candidate.constraint_name === PENDING_MISSION_HUMAN_INPUT_UQ
      || (typeof candidate.message === "string" && candidate.message.includes(PENDING_MISSION_HUMAN_INPUT_UQ)));
}

export function buildHumanInputDecisionCardRequestKey(decisionEventId: string): string {
  return `moi1:${decisionEventId}`;
}

export type MissionOwnerHumanInputCardSpec = {
  readonly companyId: string;
  readonly missionId: string;
  readonly decisionEventId: string;
  /** C08 persisted lifetime; omitted by existing moi1 callers. Creation rechecks its authority. */
  readonly lifetimeId?: string;
  readonly decision: "request_input" | "escalate";
  readonly ownerActionIssueId: string;
  readonly ownerActionIssueStatus: string;
  /** 미션 오너 에이전트 — 카드 requestedByAgentId(resolve 웨이크 수신자). */
  readonly requestedByAgentId: string;
  /** 발신 주체 — 시스템 경로(terminal supervise 등)는 "system". 실행 선택지는
   *  structuredOptions로만 전달하며 nextAction 자연어에서 파생하지 않는다. */
  readonly actorType?: "agent" | "system";
  readonly reason?: string;
  readonly nextAction?: string;
  readonly evidence?: string;
  readonly issueTitle?: string | null;
  readonly issueIdentifier?: string | null;
  readonly sourceIssueId?: string | null;
  /** [D5] 실제 workflowRuns 행 존재가 호출부에서 확인된 id 만. heartbeatRuns.id 는 절대 아니다. */
  readonly workflowRunId?: string | null;
  readonly resumeEligible?: boolean;
  /** [D3] payload 구조화 options(선택적 — 없으면 기본 approve/hold/reject). */
  readonly structuredOptions?: unknown;
  /** [요청자 추천] 카드 선택지 중 추천할 옵션 id(선택). 대응 옵션이 없으면 무시된다(fail-open). */
  readonly recommendedOptionId?: string | null;
  /** 추천 사유 — recommended 옵션에만 붙는다(스키마 최대 1,000자로 잘린다). */
  readonly recommendationReason?: string | null;
  /** [C4a] 전제·안내 문구 — 선택지로 노출하지 않고 카드 안내줄(unresolvedFacts)로만 표시한다.
   *  structuredOptions 안에 전제 문구가 섞여 들어와도 같은 안내줄로 이동한다. */
  readonly prerequisiteNotice?: string | null;
  /** 제출 경로에서 기존 폴백(blank moi1) 카드를 후속 카드 생성 트랜잭션 안에서 원자 교체할지 여부. */
  readonly allowSupersedeFallback?: boolean;
};

const clip = (value: string, max: number) => value.length > max ? value.slice(0, max) : value;
const present = (value: string | null | undefined) => value?.trim() || undefined;

// Symptoms stay complete Korean sentences; foreign/mid-token clipped lines fall back to pointer.
export const SYMPTOM_EVIDENCE_POINTER = "요청 원문(영어 포함)은 아래 '상세 근거'의 이슈 링크 본문에서 확인해 주세요.";
export const SYMPTOM_STATUS_FALLBACK = "미션 진행이 멈춰 오너가 사람의 방향 결정을 요청했습니다.";
export const HUMAN_INPUT_INTERPRETATION_FALLBACK =
  "자동 진행이 멈춰 사람의 방향 선택이 필요합니다 — 아래 선택지에서 방향을 고르면 미션 오너가 그 지시대로 진행합니다.";

export function isForeignDominantLine(line: string): boolean {
  const hangul = (line.match(/[가-힯]/g) ?? []).length;
  const latin = (line.match(/[A-Za-z]/g) ?? []).length;
  return latin > 0 && hangul * 3 < latin;
}

function formatSymptom(reason: string | undefined): string | undefined {
  const unpacked = reason ? extractMissionOwnerDecisionFromText(reason) : null;
  const raw = unpacked?.decision ? (unpacked.reason ?? reason) : reason;
  const sourceLines = (raw ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^#{1,6}\s*Mission owner decision$/i.test(line))
    .slice(0, 2);
  if (sourceLines.length === 0) return undefined;
  const joined = sourceLines.join("\n");
  const clipped = clipAtBoundary(joined, 220);
  if (!clipped) return undefined;
  const clippedLines = clipped.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 2);
  // 단어 중간 잘림 판정: 경계 부호 없는 하드 클립(마지막 표시 글자와 원문 다음 글자가 같은 단어 조각).
  const clippedMidToken = clipped.length < joined.length
    && /[A-Za-z0-9_가-힯-]$/.test(clipped)
    && /^[A-Za-z0-9_가-힯-]/.test(joined.slice(clipped.length));
  const kept = clippedLines.filter((line, index) => {
    if (isForeignDominantLine(line)) return false;
    if (clippedMidToken && index === clippedLines.length - 1) return false;
    return true;
  });
  if (kept.length === clippedLines.length) return clippedLines.join("\n") || undefined;
  const lines = kept.length > 0 ? [...kept.slice(0, 1), SYMPTOM_EVIDENCE_POINTER]
    : [SYMPTOM_STATUS_FALLBACK, SYMPTOM_EVIDENCE_POINTER];
  return lines.slice(0, 2).join("\n");
}

function extractEvidenceUrl(evidence: string | undefined): string | null {
  const text = present(evidence);
  if (!text) return null;
  const match = /https?:\/\/[^\s"'<>()[\]{}]+/i.exec(text);
  return match ? clip(match[0], 2_000) : null;
}

function mappingFailure(detail: string): never {
  throw unprocessable(
    `사람 결정 카드의 판단 근거를 해석할 수 없어 카드를 만들 수 없습니다(${detail}). 결정 이벤트·owner-action 이슈·미션 식별자를 갖춰 다시 제출해 주세요.`,
    { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED },
  );
}

function buildOptionDerivedInterpretation(
  decision: "request_input" | "escalate",
  options: ReadonlyArray<{ readonly id: string }>,
): string {
  const ids = new Set(options.map((option) => option.id));
  if (ids.has("resume-this-run")) {
    return "자동 진행이 중단된 실행이라, 아래 선택지에서 실패 단계 재개 또는 다른 복구 방법을 고르면 미션 오너가 그 경로로 진행합니다.";
  }
  if (ids.has("replan-mission") || ids.has("retry-revised-input")) {
    return "자동 복구 경로가 더 이상 남아 있지 않아 멈췄으며, 아래 선택지에서 복구 방법을 고르면 미션 오너가 해당 절차를 실행합니다.";
  }
  if (ids.has("restart-workflow-from-start")) {
    return decision === "escalate"
      ? "자동 복구가 멈춘 상태라, 아래 선택지에서 진행 방향을 고르면 미션 오너가 선택한 경로로 복구를 이어갑니다."
      : "자동으로 결정할 수 없는 진행 사항이 생겨 멈췄으며, 아래 선택지에서 방향을 고르면 미션 오너가 그 지시대로 다음 단계를 실행합니다.";
  }
  return decision === "escalate"
    ? "자동 진행이 막혀 멈춘 상태이며, 아래 선택지에서 대응 방향을 고르면 미션 오너가 그 결과에 따라 후속 조치를 실행합니다."
    : "운영자 확인 없이는 다음 단계로 넘어갈 수 없어 대기 중이며, 아래 선택지에서 방향을 고르면 미션 오너가 그에 맞춰 진행합니다.";
}

export function buildMissionOwnerHumanInputDecisionCard(input: MissionOwnerHumanInputCardSpec): CreateOperatorDecisionInput {
  return buildCard(input, { failureCause: true, contextual: true });
}

/** Pre-CARD-1a moi2 hash compatibility candidate (failureCause on, contextual off). */
export function buildPreContextualMissionOwnerHumanInputDecisionCard(
  input: MissionOwnerHumanInputCardSpec,
): CreateOperatorDecisionInput {
  return buildCard(input, { failureCause: true, contextual: false });
}

/** Pre-failure-cause legacy hash compatibility candidate. */
export function buildPreFailureCauseMissionOwnerHumanInputDecisionCard(
  input: MissionOwnerHumanInputCardSpec,
): CreateOperatorDecisionInput {
  return buildCard(input, { failureCause: false, contextual: false });
}

function buildCard(input: MissionOwnerHumanInputCardSpec, format: { failureCause: boolean; contextual: boolean }): CreateOperatorDecisionInput {
  if (!present(input.decisionEventId)) mappingFailure("결정 이벤트 식별자 없음");
  if (!present(input.missionId)) mappingFailure("미션 식별자 없음");
  if (!present(input.ownerActionIssueId)) mappingFailure("owner-action 이슈 식별자 없음");
  if (!present(input.ownerActionIssueStatus)) mappingFailure("owner-action 이슈 상태 없음");
  const decisionEventId = input.decisionEventId.trim();
  const decisionLabel = input.decision === "escalate" ? "에스컬레이션(escalate)" : "입력·승인 요청(request_input)";
  const issueLocation = clip([
    input.issueIdentifier ?? null,
    input.issueTitle ?? "owner-action 이슈",
  ].filter(Boolean).join(" · "), 300);
  const evidenceUrl = extractEvidenceUrl(input.evidence);
  const evidence: { label: string; href: string; location: string; description: string | null }[] = [
    {
      label: "오너 결정 요청(owner-action 이슈)",
      href: `/issues/${input.ownerActionIssueId}`,
      location: issueLocation,
      // [사람 카드 축소 Stage 1] 근거 원문 전체를 덤프하지 않고 1줄 참조 안내만 남긴다.
      description: "상세 진단·근거 원문은 이 이슈 본문에서 확인해 주세요",
    },
  ];
  if (input.sourceIssueId) {
    evidence.push({
      label: "원천(source) 이슈",
      href: `/issues/${input.sourceIssueId}`,
      location: "원천 이슈 상세",
      description: "오너가 회수·재시도를 요청한 원천 작업 이슈",
    });
  }
  if (input.workflowRunId) {
    evidence.push({
      label: "작업 흐름 실행(workflow run)",
      href: `/issues/${input.sourceIssueId ?? input.ownerActionIssueId}`,
      location: clip(`workflow run ${input.workflowRunId}`, 300),
      description: "실제 행 존재가 확인된 workflowRuns 실행 기록",
    });
  }
  if (evidenceUrl) {
    evidence.push({
      label: "오너 제출 근거 링크",
      href: evidenceUrl,
      location: "결정 제출 evidence 본문",
      // [사람 카드 축소 Stage 1] 제출 evidence 전문 대신 1줄 링크 참조 안내.
      description: "오너가 제출한 외부 근거 원문 링크입니다",
    });
  }
  const evidenceOptionRefs = evidence.map((ref) => ({ label: ref.label, href: ref.href }));
  // 실행 선택지는 생산자가 구조화해 전달한 options만 사용한다. nextAction은 표시·검토 문구이며
  // operation/target 권한으로 파싱하지 않는다.
  const structuredBuild = input.structuredOptions !== undefined
    ? buildStructuredCardDefinition(input.structuredOptions, {
      actorType: input.actorType,
      workflowRunId: input.workflowRunId ?? null,
      failureContext: [input.reason, input.evidence].filter(Boolean).join("\n"),
    })
    : null;
  const definition = structuredBuild?.definition
    ?? buildDefaultOwnerHumanDefinition(evidenceOptionRefs, input.workflowRunId);
  // [C4a] 전제·안내 문구 수신 — 스펙 필드 전달분 + structuredOptions 에서 분리한 문구를
  //   합쳐 중복 제거하고 카드 안내줄(unresolvedFacts)로만 표시한다.
  const prerequisiteNotices = [...new Set([
    ...(present(input.prerequisiteNotice) ? [toOneLine(input.prerequisiteNotice!, 300)] : []),
    ...(structuredBuild?.prerequisiteNotices ?? []),
  ])];
  const escalationCtx = format.contextual && input.decision === "escalate"
    ? contextualizeEscalationFailure({
      decision: input.decision, reason: input.reason, evidence: input.evidence,
      issueTitle: input.issueTitle, nextAction: input.nextAction,
    })
    : null;
  const recommendedId = present(input.recommendedOptionId);
  const recommendationReason = present(input.recommendationReason);
  const requestedRecommendationExists = recommendedId
    ? definition.options.some((option) => option.id === recommendedId)
    : false;
  const baseOptions = recommendedId && requestedRecommendationExists
    ? definition.options.map((option) => option.id === recommendedId
      ? {
        ...option,
        recommended: true,
        ...(recommendationReason
          ? { recommendationReason: clip(recommendationReason, 1_000) }
          : option.recommendationReason ? { recommendationReason: option.recommendationReason } : {}),
      }
      : { ...option, recommended: undefined, recommendationReason: undefined })
    : definition.options;
  const options = escalationCtx || input.resumeEligible === false
    ? applyContextualRecommendation(baseOptions, escalationCtx, input.resumeEligible)
    : baseOptions;
  const recommendedDefinition = { ...definition, options };
  const rawSymptom = formatSymptom(present(input.reason)) ?? formatSymptom(present(input.nextAction));
  const symptom = escalationCtx && (!rawSymptom || rawSymptom.includes(SYMPTOM_EVIDENCE_POINTER))
    ? escalationCtx.symptomKo
    : rawSymptom;
  const interpretation = toOneLine(
    format.failureCause
      ? withFailureCauseInterpretation(input, buildOptionDerivedInterpretation(input.decision, recommendedDefinition.options))
      : buildOptionDerivedInterpretation(input.decision, recommendedDefinition.options),
    200) || HUMAN_INPUT_INTERPRETATION_FALLBACK;
  const rawNextAction = present(input.nextAction);
  const recommendedNextStep = escalationCtx && (!rawNextAction || isForeignDominantLine(rawNextAction))
    ? escalationCtx.nextActionKo
    : clip(rawNextAction ?? "이슈 본문의 요청 근거를 확인한 뒤 승인·보류·반려 중 하나를 선택해 주세요.", 2_000);
  const titleText = escalationCtx
    ? `사람 결정 승인 요청 — ${decisionLabel} · ${escalationCtx.titleSuffix}`
    : `사람 결정 승인 요청 — ${decisionLabel}`;
  return {
    schemaVersion: 1,
    requestKey: input.lifetimeId !== undefined
      ? `moi2:${input.lifetimeId}`
      : buildHumanInputDecisionCardRequestKey(decisionEventId),
    priority: "high",
    interactionType: "single_select",
    title: clip(titleText, 200),
    description: clip([
      `## 미션 오너의 사람 결정 요청(${decisionLabel})`,
      "",
      "증상·선택지·쉬운 해석은 카드 패킷을 그대로 표시하며, 상세 진단과 근거 원문은 연결된 이슈·근거 링크에서 확인해 주세요.",
      "",
      "선택은 운영자의 방향 지시입니다(boardSubmission: agent_required). 사람이 오너의 결정 레코드를 대신 제출하지 않으며,",
      "resolve 결과가 웨이크로 미션 오너 에이전트에게 전달되고 오너가 자기 권한 경로(기존 실행 API)로 실행합니다.",
    ].join("\n"), 4_000),
    sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE,
    sourceId: decisionEventId,
    sourceContext: {
      missionId: input.missionId,
      workflowId: null,
      workflowRunId: input.workflowRunId ?? null,
      artifactRefs: [],
      targetSnapshot: {
        issueId: input.ownerActionIssueId,
        issueStatus: input.ownerActionIssueStatus,
        ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
      },
    },
    definition: {
      ...recommendedDefinition,
      humanReview: {
        schemaVersion: "human-review-v1",
        ...(symptom ? { symptom } : {}),
        decisionSubject: clip(`미션 오너의 사람 결정 요청 — ${decisionLabel} 승인 여부`, 300),
        evidence,
        interpretation,
        impact: {
          ifApproved: "선택한 방향이 미션 오너 에이전트에 전달되고, 오너가 자기 권한 경로(기존 실행 API)로 다음 단계를 진행합니다.",
          ifRejected: "요청이 반려됩니다. 반려 사유가 오너에게 전달되고 오너는 대기·보고 상태를 유지하거나 다시 에스컬레이션합니다.",
          ifWrong: "잘못된 방향이 전달되면 오너가 잘못된 다음 단계를 진행할 수 있습니다. 반려·보류로 실행을 막고 사유를 남길 수 있습니다.",
        },
        unresolvedFacts: [
          ...prerequisiteNotices,
          ...(present(input.evidence)
            ? []
            : ["오너가 제출 근거 텍스트를 남기지 않았습니다 — 이슈 본문에서 직접 확인이 필요합니다."]),
        ],
        questions: ["이 사람 결정 요청을 승인할까요?"],
        recommendedNextStep,
        requiredReviewer: "human-operator",
      },
    },
    issueId: input.ownerActionIssueId,
    continuationMode: "issue_current_assignee",
  };
}

/** concrete 한국어 증상이 있는 요청인지 판정한다(시스템 일반 폴백 문구·영문만 있는 사유 제외). */
export function hasConcreteKoreanHumanReason(reason: string | null | undefined): boolean {
  const formatted = formatSymptom(present(reason));
  return Boolean(formatted && !formatted.startsWith(SYMPTOM_STATUS_FALLBACK));
}

export function hasConcreteHumanCardReason(spec: { reason?: string; nextAction?: string }): boolean {
  const formatted = formatSymptom(present(spec.reason)) ?? formatSymptom(present(spec.nextAction));
  return Boolean(formatted && !formatted.startsWith(SYMPTOM_STATUS_FALLBACK));
}

/** 시스템이 concrete 증상 없이 선점 발행한 기본 moi1 대기 카드인지 판정한다. */
export function isGenericFallbackMissionHumanCard(card: { requestKey: string; definition?: unknown }): boolean {
  if (!card.requestKey.startsWith("moi1:")) return false;
  const def = card.definition as { humanReview?: { symptom?: unknown } } | null | undefined;
  const symptom = typeof def?.humanReview?.symptom === "string" ? def.humanReview.symptom.trim() : "";
  return !symptom || symptom.startsWith(SYMPTOM_STATUS_FALLBACK);
}

function canSupersedePendingBackstop(spec: MissionOwnerHumanInputCardSpec, incomingRequestKey: string): boolean {
  const concrete = hasConcreteOwnerDecisionContent({ reason: spec.reason, structuredOptions: Array.isArray(spec.structuredOptions) ? spec.structuredOptions : null });
  return Boolean(spec.allowSupersedeFallback) || (!incomingRequestKey.startsWith("moi2:") && spec.actorType !== "system" && concrete);
}

export const SUPERSEDE_FALLBACK_REASON = "superseded_by_concrete_owner_diagnosis";

/** Merge an equivalent pending request, supersede a blank fallback card with concrete diagnosis, or create normally. */
export async function createMissionOwnerHumanInputDecisionCard(db: Db, spec: MissionOwnerHumanInputCardSpec) {
  const cardInput = buildMissionOwnerHumanInputDecisionCard(spec);
  const actor = { type: "agent" as const, id: spec.requestedByAgentId };
  const canSupersede = canSupersedePendingBackstop(spec, cardInput.requestKey);
  const createCard = () => operatorDecisionWriteService(db).create(spec.companyId, cardInput, actor);
  const supersedeAndCreate = () => runWithRecoveryPostCommitScope(db, () =>
    db.transaction(async (tx) => {
      if (canSupersede) {
        const evaluation = await evaluatePendingMissionHumanCardsForOwnerSubmission(tx as unknown as Db, {
          companyId: spec.companyId, missionId: spec.missionId,
          submission: { reason: spec.reason, structuredOptions: Array.isArray(spec.structuredOptions) ? spec.structuredOptions : null },
        });
        if (evaluation.action === "supersede") {
          await withdrawPendingSystemBackstopCards(tx, {
            companyId: spec.companyId, cards: evaluation.cardsToSupersede,
            actorId: spec.requestedByAgentId, actorType: spec.actorType ?? "agent",
          });
        }
      }
      return operatorDecisionWriteService(tx as unknown as Db).create(spec.companyId, cardInput, actor);
    }));
  try {
    const merged = await tryMergePendingHumanInputCard(db, spec, cardInput);
    if (merged) return merged;
    const historicalReplay = await replayHistoricalDefaultHumanInputCard(db, spec, cardInput);
    if (historicalReplay) return historicalReplay;
    return await (canSupersede ? supersedeAndCreate() : createCard());
  } catch (error) {
    if (!isPendingMissionHumanCardUniqueViolation(error)) throw error;
    if (cardInput.requestKey.startsWith("moi2:") && !spec.allowSupersedeFallback) throw error;
    if (canSupersede) {
      try {
        return await supersedeAndCreate();
      } catch (retryError) {
        if (!isPendingMissionHumanCardUniqueViolation(retryError)) throw retryError;
      }
    }
    const bumped = await bumpPendingMissionHumanCard(db, spec.companyId, spec.missionId);
    const existing = bumped ? await findPendingMissionHumanCard(db, spec.companyId, spec.missionId) : null;
    if (!existing) throw error;
    return { decision: await operatorDecisionReadService(db).getRequired(existing.id), replayed: true };
  }
}

export async function findPendingMissionHumanCard(
  db: Pick<Db, "select">, companyId: string, missionId: string,
): Promise<{
  id: string; requestKey: string; sourceContext: OperatorDecisionSourceContextJson;
  definition: typeof operatorDecisions.$inferSelect["definition"];
} | null> {
  const [existing] = await db.select({
    id: operatorDecisions.id,
    requestKey: operatorDecisions.requestKey,
    sourceContext: operatorDecisions.sourceContext,
    definition: operatorDecisions.definition,
  }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, companyId),
    eq(operatorDecisions.status, "pending"),
    eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
    sql`${operatorDecisions.sourceContext}->>'missionId' = ${missionId}`,
  )).orderBy(desc(operatorDecisions.createdAt)).limit(1);
  return existing ?? null;
}

/** [R2 2026-11-08] 기존 pending 카드에 반복 사유 누적 — repeatCount 만 증가(카드 행 불변). */
export async function bumpPendingMissionHumanCard(
  db: Db,
  companyId: string,
  missionId: string,
): Promise<boolean> {
  const existing = await findPendingMissionHumanCard(db, companyId, missionId);
  if (!existing) return false;
  const previous = existing.sourceContext?.missionOwnerHumanInput?.repeatCount;
  const repeatCount = (typeof previous === "number" && Number.isFinite(previous) && previous >= 0 ? previous : 0) + 1;
  const [updated] = await db.update(operatorDecisions).set({
    updatedAt: new Date(),
    sourceContext: {
      ...existing.sourceContext,
      missionOwnerHumanInput: { ...existing.sourceContext?.missionOwnerHumanInput, repeatCount },
    },
  }).where(and(
    eq(operatorDecisions.id, existing.id),
    eq(operatorDecisions.status, "pending"),
  )).returning({ id: operatorDecisions.id });
  return Boolean(updated);
}

/** [C1 2026-11-08] 미션의 남은 pending 사람 카드 1장을 회수(cancelled)한다 — 미션당 pending 1장
 * 부분 고유 인덱스 계약의 표면 교체. 현재 수명·갱신 카드 발행 경로가 같은 트랜잭션에서 호출한다. */
export async function withdrawPendingMissionHumanCard(
  db: Pick<Db, "select" | "update" | "insert">,
  companyId: string,
  missionId: string,
  audit: { actorId: string; reason: string; details?: Record<string, unknown> },
): Promise<{ id: string; requestKey: string } | null> {
  const existing = await findPendingMissionHumanCard(db, companyId, missionId);
  if (!existing) return null;
  const now = new Date();
  const [updated] = await db.update(operatorDecisions).set({
    status: "cancelled", cancelledAt: now, updatedAt: now,
  }).where(and(
    eq(operatorDecisions.companyId, companyId),
    eq(operatorDecisions.id, existing.id),
    eq(operatorDecisions.status, "pending"),
  )).returning({ id: operatorDecisions.id });
  if (!updated) return null;
  await db.insert(activityLog).values({
    companyId, actorType: "system" as const, actorId: audit.actorId,
    action: "operator_decision.cancelled", entityType: "operator_decision", entityId: existing.id,
    details: { schemaVersion: 1, operatorDecisionId: existing.id, requestKey: existing.requestKey,
      missionId, reason: audit.reason, ...(audit.details ?? {}) },
  });
  return { id: existing.id, requestKey: existing.requestKey };
}

async function replayHistoricalDefaultHumanInputCard(db: Db, spec: MissionOwnerHumanInputCardSpec,
  cardInput: CreateOperatorDecisionInput) {
  const historical = buildHistoricalDefaultOwnerHumanInputVariant(cardInput);
  if (!historical || !historical.requestKey.startsWith("moi1:")) return null;
  const expected = validateAndHashOperatorDecisionCreate(historical);
  const [card] = await db.select().from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, spec.companyId), eq(operatorDecisions.requestKey, historical.requestKey),
  )).limit(1);
  if (!card || card.status === "cancelled") return null;
  let stored: CreateOperatorDecisionInput;
  try {
    stored = validateAndHashOperatorDecisionCreate({
      schemaVersion: card.schemaVersion, requestKey: card.requestKey, priority: card.priority,
      interactionType: card.interactionType, title: card.title, description: card.description,
      sourceType: card.sourceType, sourceId: card.sourceId,
      sourceContext: stripOperatorDecisionServerContext(card.sourceContext), definition: card.definition,
      issueId: card.issueId, continuationMode: card.continuationMode,
    }).input;
  } catch {
    return null;
  }
  if (card.requestHash !== expected.requestHash || !sameOwnerHumanValue(stored, expected.input)
    || card.requestedByAgentId !== spec.requestedByAgentId || card.requestedByUserId !== null
    || card.qualityActionId !== null || card.qualityBinding !== null) return null;
  return operatorDecisionWriteService(db).create(spec.companyId, historical, {
    type: "agent", id: spec.requestedByAgentId,
  });
}

async function tryMergePendingHumanInputCard(
  db: Db,
  spec: MissionOwnerHumanInputCardSpec,
  cardInput: CreateOperatorDecisionInput,
) {
  if (cardInput.requestKey.startsWith("moi2:")) return null;
  try {
    const [existing] = await db.select({
      id: operatorDecisions.id,
      requestKey: operatorDecisions.requestKey,
      sourceType: operatorDecisions.sourceType,
      sourceId: operatorDecisions.sourceId,
      sourceContext: operatorDecisions.sourceContext,
      definition: operatorDecisions.definition,
    }).from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, spec.companyId),
      eq(operatorDecisions.status, "pending"),
      eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
      eq(operatorDecisions.issueId, spec.ownerActionIssueId),
      sql`${operatorDecisions.definition}->'humanReview'->>'decisionSubject' = ${cardInput.definition.humanReview!.decisionSubject}`,
      sql`${operatorDecisions.sourceContext}->>'missionId' = ${spec.missionId}`,
    )).orderBy(desc(operatorDecisions.createdAt)).limit(1);
    if (!existing) return null;
    if (existing.requestKey === cardInput.requestKey) {
      return { decision: await operatorDecisionReadService(db).getRequired(existing.id), replayed: true };
    }
    if (await shouldSupersedePendingSystemBackstopCard(db, spec.companyId, {
      spec, existing, incomingRequestKey: cardInput.requestKey,
    })) {
      return null;
    }
    const previous = existing.sourceContext?.missionOwnerHumanInput?.repeatCount;
    const repeatCount = (typeof previous === "number" && Number.isFinite(previous) && previous >= 0 ? previous : 0) + 1;
    const now = new Date();
    const [updated] = await db.update(operatorDecisions).set({
      updatedAt: now,
      sourceContext: {
        ...existing.sourceContext,
        missionOwnerHumanInput: {
          ...existing.sourceContext?.missionOwnerHumanInput,
          repeatCount,
          lastSeenDecisionEventId: spec.decisionEventId,
        },
      },
    }).where(and(
      eq(operatorDecisions.id, existing.id),
      eq(operatorDecisions.status, "pending"),
    )).returning({ id: operatorDecisions.id });
    if (!updated) return null;
    return { decision: await operatorDecisionReadService(db).getRequired(existing.id), replayed: true };
  } catch {
    return null;
  }
}
