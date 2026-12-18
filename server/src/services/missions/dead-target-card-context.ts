// server/src/services/missions/dead-target-card-context.ts
//
// [목적] dead-target 에스컬레이션 카드 생성 시 실패 실행·스텝 원인을 구조적으로 조회하여
//   1) 도구 단계 실패(tool_recovery_target_missing, issueId=null 포함)에서도 실패 workflowRun 과
//      단계 오류 원문(lastDispatchErrorSummary)을 연결하고,
//   2) 영문 감시 로그 대신 한국어 완결 증상·권장 선택지(404 등 재시도 불가 시 취소 권장)를 구성하며,
//   3) anchor 이슈와 source 이슈가 같을 때 중복 링크를 제거한다.
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  workflowRuns,
  type Db,
} from "@paperwork/db";
import { interpretFailureCause } from "../failure-interpretation.js";
import { compactToolErrorOutput } from "../tool-error-compactor.js";
import { truncateToolOutput } from "../tool-output-truncator.js";
import { compactPromptFooter } from "../prompt-footer-compactor.js";
import { hasConcreteKoreanHumanReason, isForeignDominantLine } from "./mission-owner-human-input-card.js";
import {
  buildFailureContextCardOptions,
  classifyNonRestartableFailure,
} from "./human-card-options-contract.js";
import type { RecoveryCardStructuredOption } from "./terminal-recovery-card-options.js";
import { resolveDeadTargetWorkflowRunContext } from "./dead-target-run-lookup.js";
import { contextualizeEscalationFailure } from "./escalation-card-context.js";
import { resumePreviewEligibleForRun } from "./resume-signals.js";

export type DeadTargetCardContext = {
  workflowRunId: string | null;
  directRunBound: boolean;
  resumeEligible: boolean;
  structuredOptions: RecoveryCardStructuredOption[];
  recommendedOptionId: string | null;
  recommendationReason: string | null;
  prerequisiteNotice: string | null;
  cardReason: string;
  cardEvidence: string;
  cardNextAction: string;
  effectiveSourceIssueId: string | null;
};

const TARGET_URL_JSON_RE = /"url"\s*:\s*"(https?:\/\/[^"\\]+)"/;
const TARGET_URL_KO_RE = /\(대상:\s*(https?:\/\/[^\s)]+)\)/;
const GENERIC_URL_RE = /https?:\/\/[^\s"'<>()[\]{}]+/i;
const CARD_TEXT_COMPACTION_THRESHOLD = 2_000;
const ACTIVE_GRACE_PREREQUISITE_NOTICE = "대상 실행이 아직 진행 중(또는 유예 대기) 상태이며 장시간 진전이 없어, 아래 복구 방향 중 하나를 선택해 주세요.";
const ACTIVE_GRACE_CARD_REASON = "대상 실행이 아직 진행 중(또는 유예 대기) 상태이지만 장시간 진전이 없어 사람의 방향 확인이 필요합니다.\n아래 선택지에서 복구 방향을 선택해 주세요.";

export function compactDeadTargetCardText(value: string): string {
  if (value.length <= CARD_TEXT_COMPACTION_THRESHOLD) return value;
  const deduplicated = compactPromptFooter(value).text;
  if (deduplicated.length <= CARD_TEXT_COMPACTION_THRESHOLD) return deduplicated;
  return compactToolErrorOutput(deduplicated, {
    maxChars: CARD_TEXT_COMPACTION_THRESHOLD,
    maxStackFrames: 4,
  }).text;
}

function extractTargetUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  const fromJson = TARGET_URL_JSON_RE.exec(text)?.[1];
  if (fromJson) return fromJson;
  const fromKo = TARGET_URL_KO_RE.exec(text)?.[1];
  if (fromKo) return fromKo;
  return GENERIC_URL_RE.exec(text)?.[0] ?? null;
}

function summarizeTargetUrl(url: string | null): string | null {
  if (!url) return null;
  const compact = url.replace(/^https?:\/\/(?:github\.com\/)?/i, "").replace(/\/+$/, "");
  if (!compact || compact.length > 28) return null;
  return compact;
}

function buildKoreanCardReason(input: {
  loopKey: string;
  rawReason: string;
  causeSentence: string | null;
  reasonLine2: string;
  targetUrl: string | null;
  runStatus?: string | null;
}): string {
  if (input.causeSentence) {
    const firstSentence = input.causeSentence.split(/(?<=[.!?])\s+/)[0]?.trim() || input.causeSentence;
    const slug = summarizeTargetUrl(input.targetUrl);
    const withTarget = slug ? `실패 원인: ${firstSentence} (대상: ${slug})` : `실패 원인: ${firstSentence}`;
    const line1 = !isForeignDominantLine(withTarget) && withTarget.length <= 130
      ? withTarget
      : `실패 원인: ${firstSentence}`;
    return `${line1}\n${input.reasonLine2}`;
  }
  const nonEmptyLines = input.rawReason.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (nonEmptyLines.length === 0 || nonEmptyLines.every(isForeignDominantLine)) {
    if (input.loopKey === "tool_recovery_target_missing") {
      return "도구 단계 복구 대상이 지정되지 않아 무한 대기 루프를 중단하고 사람 결정을 요청했습니다.\n자동 복구가 진행되지 않으므로 아래 선택지에서 재계획·새 실행·취소 중 방향을 선택해 주세요.";
    }
    if (input.loopKey === "stale_native_run" || input.runStatus === "running" || input.runStatus === "pending") {
      return ACTIVE_GRACE_CARD_REASON;
    }
    return "종결되거나 재실행할 수 없는 원천을 향한 자동 재시도가 반복 거부되어 중단되었습니다.\n자동 재시도로는 진행되지 않으므로 아래 선택지에서 복구 방향을 선택해 주세요.";
  }
  return compactDeadTargetCardText(input.rawReason);
}

function buildKoreanCardNextAction(input: { loopKey: string; reasonLine2: string; failureClass: string | null }): string {
  if (input.loopKey === "stale_native_run") {
    return "멈춘 워크플로 실행의 원인을 확인한 뒤 미션 재계획, 담당자 재배정 또는 종료 중 하나를 선택해 주세요.";
  }
  if (input.loopKey === "tool_recovery_target_missing") {
    return "누락된 도구 실행 대상을 확인한 뒤 미션 재계획, 수정 입력 재시도 또는 종료 중 하나를 선택해 주세요.";
  }
  if (input.failureClass === "cms_publish_lock") {
    return "발행 의도 잠금 상태를 확인한 뒤 같은 의도 재적용, 정리 또는 미션 종료 중 하나를 선택해 주세요.";
  }
  if (input.failureClass) return input.reasonLine2;
  return "재시도할 수 없는 대상입니다. 미션 재계획, 다른 실행 경로 지정, 담당자 재배정 또는 종료 중 하나를 선택해 주세요.";
}

export async function resolveDeadTargetCardContext(db: Db, input: {
  companyId: string;
  missionId: string;
  loopKey: string;
  ownerActionIssueId: string;
  anchorId: string;
  sourceIssueId: string | null;
  workflowRunId?: string | null;
  reason: string;
  evidence: string;
}): Promise<DeadTargetCardContext> {
  const resolved = await resolveDeadTargetWorkflowRunContext(db, {
    companyId: input.companyId,
    missionId: input.missionId,
    loopKey: input.loopKey,
    ownerActionIssueId: input.ownerActionIssueId,
    sourceIssueId: input.sourceIssueId,
    workflowRunId: input.workflowRunId ?? null,
  });
  const source = resolved?.run ?? null;
  const isActiveGraceRun = input.loopKey !== "tool_recovery_target_missing"
    && (input.loopKey === "stale_native_run" || source?.status === "running" || source?.status === "pending");
  const stepError = resolved?.step?.lastDispatchErrorSummary ?? null;
  const combinedError = [stepError, input.reason, input.evidence].filter(Boolean).join("\n");
  const causeSentence = interpretFailureCause(combinedError);
  const failureClass = classifyNonRestartableFailure(combinedError);
  let resumeEligible = false;
  if (source && resolved?.hasFailedRun === true) {
    try {
      resumeEligible = await resumePreviewEligibleForRun(db, {
        companyId: input.companyId,
        missionId: input.missionId,
        workflowRunId: source.id,
      });
    } catch {
      resumeEligible = false;
    }
  }
  const optionPack = buildFailureContextCardOptions({
    failureClass,
    hasFailedRun: resolved?.hasFailedRun === true,
    failureContext: combinedError,
    resumeEligible,
  });
  const targetUrl = extractTargetUrl(stepError) ?? extractTargetUrl(input.evidence) ?? extractTargetUrl(input.reason);
  const escalationCtx = !causeSentence && !failureClass
    ? contextualizeEscalationFailure({ reason: combinedError })
    : null;
  const rawReason = input.reason.trim();
  const useEscalationSymptom = !rawReason || isForeignDominantLine(rawReason) || !hasConcreteKoreanHumanReason(rawReason);
  const cardReason = escalationCtx && input.loopKey !== "tool_recovery_target_missing" && useEscalationSymptom
    ? escalationCtx.symptomKo
    : buildKoreanCardReason({
      loopKey: input.loopKey,
      rawReason: input.reason,
      causeSentence,
      reasonLine2: optionPack.reasonLine2,
      targetUrl,
      runStatus: source?.status ?? null,
    });
  const cardNextAction = escalationCtx?.nextActionKo ?? buildKoreanCardNextAction({
    loopKey: input.loopKey,
    reasonLine2: optionPack.reasonLine2,
    failureClass,
  });
  const cardEvidence = truncateToolOutput(
    [targetUrl, stepError, input.evidence]
      .filter((item): item is string => Boolean(item && item.trim()))
      .map((item) => compactDeadTargetCardText(item))
      .join("\n"),
    { maxChars: CARD_TEXT_COMPACTION_THRESHOLD, headRatio: 0.5 },
  ).text;
  const effectiveSourceIssueId = input.sourceIssueId && input.sourceIssueId !== input.anchorId
    ? input.sourceIssueId
    : null;
  const directRunBound = Boolean(source && resolved?.directBound && failureClass !== "cms_publish_lock");
  const prerequisiteNotice = isActiveGraceRun && optionPack.prerequisiteNotice !== null && !failureClass
    ? ACTIVE_GRACE_PREREQUISITE_NOTICE
    : optionPack.prerequisiteNotice;

  if (source && resolved?.hasFailedRun) {
    const [activeReplacement] = await db
      .select({ id: workflowRuns.id })
      .from(workflowRuns)
      .where(and(
        eq(workflowRuns.companyId, input.companyId),
        eq(workflowRuns.missionId, input.missionId),
        eq(workflowRuns.workflowId, source.workflowId),
        isNull(workflowRuns.parentRunId),
        ne(workflowRuns.id, source.id),
        or(
          inArray(workflowRuns.status, ["pending", "running"]),
          sql`${workflowRuns.metadata}->'operatorDecisionRestart'->>'sourceWorkflowRunId' = ${source.id}`,
        ),
      ))
      .limit(1);
    if (activeReplacement) {
      return {
        workflowRunId: null,
        structuredOptions: [],
        recommendedOptionId: null,
        recommendationReason: null,
        prerequisiteNotice: null,
        cardReason,
        cardEvidence,
        cardNextAction,
        directRunBound,
        resumeEligible,
        effectiveSourceIssueId,
      };
    }
  }

  return {
    workflowRunId: source && failureClass !== "cms_publish_lock" ? source.id : null,
    structuredOptions: optionPack.structuredOptions,
    recommendedOptionId: optionPack.recommendedOptionId,
    recommendationReason: optionPack.recommendationReason,
    prerequisiteNotice,
    cardReason,
    cardEvidence,
    cardNextAction,
    directRunBound,
    resumeEligible,
    effectiveSourceIssueId,
  };
}
