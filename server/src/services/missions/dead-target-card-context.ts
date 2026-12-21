// server/src/services/missions/dead-target-card-context.ts
//
// [목적] dead-target 에스컬레이션 카드 생성 시 실패 실행·스텝 원인을 구조적으로 조회하여
//   1) 도구 단계 실패(tool_recovery_target_missing, issueId=null 포함)에서도 실패 workflowRun 과
//      단계 오류 원문(lastDispatchErrorSummary)을 연결하고,
//   2) 영문 감시 로그 대신 한국어 완결 증상·권장 선택지(404 등 재시도 불가 시 취소 권장)를 구성하며,
//   3) anchor 이슈와 source 이슈가 같을 때 중복 링크를 제거한다.
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { agents, heartbeatRuns, operatorDecisions, workflowRuns, workflowTransitionEvents, type Db } from "@paperwork/db";
import type { CreateOperatorDecisionInput } from "@paperwork/shared/types/operator-decision";
import { interpretFailureCause } from "../failure-interpretation.js";
import { globalProviderPacingTracker, providerPacingKeyToString, resolveProviderPacingTarget, type ProviderQuotaCircuitSnapshot } from "../heartbeat-provider-pacing-tracker.js";
import { compactToolErrorOutput } from "../tool-error-compactor.js";
import { truncateToolOutput } from "../tool-output-truncator.js";
import { compactPromptFooter } from "../prompt-footer-compactor.js";
import { hasConcreteKoreanHumanReason, isForeignDominantLine } from "./mission-owner-human-input-card.js";
import { buildFailureContextCardOptions, classifyNonRestartableFailure } from "./human-card-options-contract.js";
import type { RecoveryCardStructuredOption } from "./terminal-recovery-card-options.js";
import { resolveDeadTargetWorkflowRunContext } from "./dead-target-run-lookup.js";
import { contextualizeEscalationFailure } from "./escalation-card-context.js";
import { resumePreviewEligibleForRun } from "./resume-signals.js";
import { operatorDecisionWriteService } from "../operator-decisions-write.js";

export type DeadTargetCardContext = {
  workflowRunId: string | null; directRunBound: boolean; resumeEligible: boolean;
  structuredOptions: RecoveryCardStructuredOption[]; recommendedOptionId: string | null;
  recommendationReason: string | null; prerequisiteNotice: string | null;
  cardReason: string; cardEvidence: string; cardNextAction: string;
  effectiveSourceIssueId: string | null; providerQuotaCircuit: ProviderQuotaCircuitSnapshot | null;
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
  return compactToolErrorOutput(deduplicated, { maxChars: CARD_TEXT_COMPACTION_THRESHOLD, maxStackFrames: 4 }).text;
}

function extractTargetUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  return TARGET_URL_JSON_RE.exec(text)?.[1] ?? TARGET_URL_KO_RE.exec(text)?.[1] ?? GENERIC_URL_RE.exec(text)?.[0] ?? null;
}

function summarizeTargetUrl(url: string | null): string | null {
  if (!url) return null;
  const compact = url.replace(/^https?:\/\/(?:github\.com\/)?/i, "").replace(/\/+$/, "");
  if (!compact || compact.length > 28) return null;
  return compact;
}

export function providerQuotaOutageRequestKey(providerKey: string, resetAtMs: number): string {
  const providerHash = createHash("sha256").update(providerKey).digest("hex").slice(0, 16);
  return `pquota:${providerHash}:${Math.floor(resetAtMs)}`;
}

function providerQuotaLabel(providerKey: string): string {
  try {
    const [, provider, model] = JSON.parse(providerKey) as [string | null, string | null, string | null];
    return [provider, model].filter(Boolean).join("/") || "provider";
  } catch { return providerKey.slice(0, 80) || "provider"; }
}

/** Company×provider outage 카드 입력. requestKey 는 reset 시각까지만 안정적이며 미션 수는 표시 메타데이터다. */
export function buildProviderQuotaOutageDecisionInput(input: {
  providerKey: string; resetAtMs: number; affectedMissionCount: number; anchorIssueId: string;
}): CreateOperatorDecisionInput {
  const resetIso = new Date(input.resetAtMs).toISOString();
  const provider = providerQuotaLabel(input.providerKey);
  const requestKey = providerQuotaOutageRequestKey(input.providerKey, input.resetAtMs);
  const count = Math.max(1, Math.floor(input.affectedMissionCount));
  const fact = (value: string) => [{ label: "선택 시 결과", value, status: "known" as const }];
  return {
    schemaVersion: 1, requestKey, priority: "critical", interactionType: "single_select",
    title: `${provider} quota outage — reset ${resetIso}`,
    description: `${provider} quota is exhausted until ${resetIso}. Automatic dispatch is blocked; affected missions observed: ${count}.`,
    sourceType: "provider_quota_outage", sourceId: requestKey,
    sourceContext: { missionId: null, workflowId: null, workflowRunId: null, artifactRefs: [], rootCause: "provider_quota_exhausted", failureKey: `${requestKey}:missions:${count}` },
    definition: {
      options: [
        { id: "hold", label: "리셋까지 대기", description: `${resetIso} 이후 자동 디스패치가 다시 열릴 때까지 실행을 보류합니다.`, facts: fact("추가 재시도를 중단하고 쿼터 리셋 후 재개합니다"), evidenceRefs: [], recommended: true, recommendationReason: "명시된 리셋 시각 전 재시도는 같은 실패만 반복합니다." },
        { id: "replan-mission", label: "다른 모델/실행 경로로 전환", description: "소진된 provider/model 대신 사용 가능한 실행 모델로 미션을 재구성합니다.", facts: fact("오너가 대체 모델 경로로 미션을 재계획합니다"), evidenceRefs: [] },
        { id: "cancel-mission", label: "영향 미션 취소", description: "복구를 중단하고 영향받은 미션을 종료합니다.", facts: fact("추가 실행을 중단하고 미션을 종결합니다"), evidenceRefs: [] },
      ],
      actions: [{ id: "submit", label: "선택 제출", outcome: "submit", tone: "primary", requiresSelection: true }],
      selection: { min: 1, max: 1 },
      comment: { mode: "optional", label: "결정 사유", placeholder: "대기·전환·취소 판단 근거를 남겨 주세요", maxLength: 2_000 },
      approvedScope: ["operator_decision.resolve"], forbiddenScope: ["agent_substitute_submission", "auto_execution"],
      humanReview: {
        schemaVersion: "human-review-v1", symptom: `${provider} 쿼터가 소진되어 ${resetIso}까지 자동 디스패치가 차단되어 있습니다.`,
        decisionSubject: `${provider} 쿼터 리셋까지 대기할지 다른 모델로 전환할지 결정`,
        evidence: [{ label: "프로바이더 쿼터 회로", href: `/issues/${input.anchorIssueId}`, location: "provider outage circuit", description: `resetAt=${resetIso}; affectedMissions=${count}` }],
        interpretation: "명시적 쿼터 리셋 시각이 있는 provider/model 회로가 열려 있어 같은 실행 경로의 자동 재시도는 중단되었습니다.",
        impact: { ifApproved: "선택한 대기·전환·취소 방향이 운영 결정으로 기록됩니다.", ifRejected: "자동 디스패치 차단은 유지되고 후속 판단을 다시 요청할 수 있습니다.", ifWrong: "잘못된 전환·취소는 미션 진행을 지연시키거나 종료할 수 있습니다." },
        unresolvedFacts: [`영향 미션 수(관측값): ${count}`, `provider key: ${input.providerKey}`], questions: ["쿼터 리셋까지 대기할까요, 다른 모델로 전환할까요?"],
        recommendedNextStep: "리셋 시각이 확인되었으므로 기본은 대기입니다. 긴급 미션은 다른 모델로 전환하세요.", requiredReviewer: "human-operator",
      },
    },
    issueId: null,
    continuationMode: "none",
  };
}

function buildKoreanCardReason(input: {
  loopKey: string; rawReason: string; causeSentence: string | null; reasonLine2: string; targetUrl: string | null; runStatus?: string | null;
}): string {
  if (input.causeSentence) {
    const firstSentence = input.causeSentence.split(/(?<=[.!?])\s+/)[0]?.trim() || input.causeSentence;
    const slug = summarizeTargetUrl(input.targetUrl);
    const withTarget = slug ? `실패 원인: ${firstSentence} (대상: ${slug})` : `실패 원인: ${firstSentence}`;
    const line1 = !isForeignDominantLine(withTarget) && withTarget.length <= 130 ? withTarget : `실패 원인: ${firstSentence}`;
    return `${line1}\n${input.reasonLine2}`;
  }
  const nonEmptyLines = input.rawReason.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (nonEmptyLines.length === 0 || nonEmptyLines.every(isForeignDominantLine)) {
    if (input.loopKey === "tool_recovery_target_missing") return "도구 단계 복구 대상이 지정되지 않아 무한 대기 루프를 중단하고 사람 결정을 요청했습니다.\n자동 복구가 진행되지 않으므로 아래 선택지에서 재계획·새 실행·취소 중 방향을 선택해 주세요.";
    if (input.loopKey === "stale_native_run" || input.runStatus === "running" || input.runStatus === "pending") return ACTIVE_GRACE_CARD_REASON;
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

export const PROVIDER_QUOTA_OUTAGE_OBSERVED_EVENT = "provider_quota_outage_observed";

async function observeProviderQuotaOutage(db: Db, input: {
  companyId: string; missionId: string; ownerActionIssueId: string; providerKey: string; resetAtMs: number;
}): Promise<number> {
  const outageKey = providerQuotaOutageRequestKey(input.providerKey, input.resetAtMs);
  await db.insert(workflowTransitionEvents).values({
    companyId: input.companyId, missionId: input.missionId, issueId: input.ownerActionIssueId,
    eventType: PROVIDER_QUOTA_OUTAGE_OBSERVED_EVENT, layer: "provider_quota_circuit", toStatus: "open",
    reasonCode: "provider_quota_exhausted", correlationId: outageKey, idempotencyKey: `${outageKey}:${input.missionId}`,
    payload: { kind: PROVIDER_QUOTA_OUTAGE_OBSERVED_EVENT, providerKey: input.providerKey, resetAtMs: input.resetAtMs, missionId: input.missionId },
  }).onConflictDoNothing();
  const [row] = await db.select({ count: sql<number>`count(distinct ${workflowTransitionEvents.missionId})::int` })
    .from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, input.companyId), eq(workflowTransitionEvents.eventType, PROVIDER_QUOTA_OUTAGE_OBSERVED_EVENT), eq(workflowTransitionEvents.correlationId, outageKey)));
  return Math.max(1, row?.count ?? 1);
}

export async function ensureProviderQuotaOutageCard(db: Db, input: {
  companyId: string; missionId: string; ownerActionIssueId: string; ownerAgentId: string;
  circuit: { providerKey: string; resetAtMs: number };
}): Promise<{ ensured: boolean; reason: string }> {
  const requestKey = providerQuotaOutageRequestKey(input.circuit.providerKey, input.circuit.resetAtMs);
  const affectedMissionCount = await observeProviderQuotaOutage(db, { ...input, providerKey: input.circuit.providerKey, resetAtMs: input.circuit.resetAtMs });
  const existing = await db.select({ id: operatorDecisions.id }).from(operatorDecisions)
    .where(and(eq(operatorDecisions.companyId, input.companyId), eq(operatorDecisions.requestKey, requestKey))).limit(1).then((rows) => rows[0] ?? null);
  if (existing) return { ensured: true, reason: "provider-outage-card-exists" };
  try {
    await operatorDecisionWriteService(db).create(input.companyId, buildProviderQuotaOutageDecisionInput({
      providerKey: input.circuit.providerKey, resetAtMs: input.circuit.resetAtMs, affectedMissionCount, anchorIssueId: input.ownerActionIssueId,
    }), { type: "agent", id: input.ownerAgentId });
    return { ensured: true, reason: "provider-outage-card-created" };
  } catch (error) {
    const raced = await db.select({ id: operatorDecisions.id }).from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, input.companyId), eq(operatorDecisions.requestKey, requestKey))).limit(1);
    if (raced.length > 0) return { ensured: true, reason: "provider-outage-card-exists" };
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { ensured: false, reason: `provider-outage-card-create-failed: ${message.slice(0, 160)}` };
  }
}

async function findFailingProviderKey(db: Db, companyId: string, stepRunId: string | null): Promise<string | null> {
  if (!stepRunId) return null;
  const [row] = await db.select({ run: heartbeatRuns, agent: agents }).from(heartbeatRuns)
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, companyId)))
    .where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.workflowStepRunId, stepRunId),
      inArray(heartbeatRuns.status, ["failed", "timed_out", "cancelled"]),
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  if (!row) return null;
  return providerPacingKeyToString(resolveProviderPacingTarget(
    { agentId: row.run.agentId, contextSnapshot: row.run.contextSnapshot }, row.agent,
  ).key);
}

export async function resolveDeadTargetCardContext(db: Db, input: {
  companyId: string; missionId: string; loopKey: string; ownerActionIssueId: string; anchorId: string;
  sourceIssueId: string | null; workflowRunId?: string | null; now?: Date; reason: string; evidence: string;
}): Promise<DeadTargetCardContext> {
  const resolved = await resolveDeadTargetWorkflowRunContext(db, {
    companyId: input.companyId, missionId: input.missionId, loopKey: input.loopKey,
    ownerActionIssueId: input.ownerActionIssueId, sourceIssueId: input.sourceIssueId, workflowRunId: input.workflowRunId ?? null,
  });
  const source = resolved?.run ?? null;
  const isActiveGraceRun = input.loopKey !== "tool_recovery_target_missing"
    && (input.loopKey === "stale_native_run" || source?.status === "running" || source?.status === "pending");
  const stepError = resolved?.step?.lastDispatchErrorSummary ?? null;
  const combinedError = [stepError, input.reason, input.evidence].filter(Boolean).join("\n");
  const nowMs = input.now?.getTime() ?? Date.now();
  const failingProviderKey = await findFailingProviderKey(db, input.companyId, resolved?.step?.id ?? null);
  const providerQuotaCircuit = (failingProviderKey ? globalProviderPacingTracker.getQuotaCircuit(failingProviderKey, nowMs) : null)
    ?? globalProviderPacingTracker.findQuotaCircuitForError(combinedError, nowMs);
  const causeSentence = interpretFailureCause(combinedError);
  const failureClass = classifyNonRestartableFailure(combinedError);
  let resumeEligible = false;
  if (source && resolved?.hasFailedRun === true) {
    try {
      resumeEligible = await resumePreviewEligibleForRun(db, { companyId: input.companyId, missionId: input.missionId, workflowRunId: source.id });
    } catch {
      resumeEligible = false;
    }
  }
  const optionPack = buildFailureContextCardOptions({
    failureClass, hasFailedRun: resolved?.hasFailedRun === true, failureContext: combinedError, resumeEligible,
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
      loopKey: input.loopKey, rawReason: input.reason, causeSentence, reasonLine2: optionPack.reasonLine2,
      targetUrl, runStatus: source?.status ?? null,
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
  const effectiveSourceIssueId = input.sourceIssueId && input.sourceIssueId !== input.anchorId ? input.sourceIssueId : null;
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
        workflowRunId: null, structuredOptions: [], recommendedOptionId: null, recommendationReason: null,
        prerequisiteNotice: null, cardReason, cardEvidence, cardNextAction, directRunBound, resumeEligible,
        effectiveSourceIssueId, providerQuotaCircuit,
      };
    }
  }

  return {
    workflowRunId: source && failureClass !== "cms_publish_lock" ? source.id : null,
    structuredOptions: optionPack.structuredOptions, recommendedOptionId: optionPack.recommendedOptionId,
    recommendationReason: optionPack.recommendationReason, prerequisiteNotice, cardReason, cardEvidence,
    cardNextAction, directRunBound, resumeEligible, effectiveSourceIssueId, providerQuotaCircuit,
  };
}
