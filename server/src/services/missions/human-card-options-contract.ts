import { z } from "zod";
import type { OperatorDecisionDefinition, OperatorDecisionOption } from "@paperwork/shared/types/operator-decision";
import { unprocessable } from "../../errors.js";
import { interpretFailureCause, interpretTargetFailureStatusSentence } from "../failure-interpretation.js";
import { isCmsPublishIntentFailure, REPLAY_PUBLISH_INTENT_OPTION_ID, RESET_PUBLISH_INTENT_OPTION_ID } from "./cms-publish-owner-actions.js";
import { DEAD_TARGET_RECOVERY_ACTION_OPTIONS, isPrerequisiteNoticeOption, type RecoveryCardStructuredOption } from "./terminal-recovery-card-options.js";
import { buildContextualFallbackOptions } from "./escalation-card-context.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_DESCRIPTION, WORKFLOW_RESTART_FROM_START_OPTION_ID, WORKFLOW_RESTART_FROM_START_OPTION_LABEL, WORKFLOW_RESTART_FROM_START_SCOPE } from "./workflow-restart-option.js";

export const MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED = "mission_owner_human_input_card_mapping_failed";
export const MISSION_OWNER_HUMAN_INPUT_INSUFFICIENT_OPTIONS = "mission_owner_human_input_insufficient_options";

export type NonRestartableFailureClass = "cms_publish_lock" | "dead_target_404" | "invalid_url" | "auth_missing" | "missing_grant";

export type CardActionRegistryEntry = {
  readonly optionId: string;
  readonly requiresWorkflowRunId: boolean;
  readonly allowWhenArtifactExists: boolean;
  readonly disallowedFailures: readonly NonRestartableFailureClass[];
};

const ALL_NON_RESTARTABLE: readonly NonRestartableFailureClass[] = ["cms_publish_lock", "dead_target_404", "invalid_url", "auth_missing", "missing_grant"];

/** Closed server-executable allowlist for human card options. */
export const SERVER_EXECUTABLE_CARD_ACTIONS = {
  cancel_mission: { optionId: "cancel-mission", requiresWorkflowRunId: false, allowWhenArtifactExists: true, disallowedFailures: [] },
  revise_input_retry: { optionId: "retry-revised-input", requiresWorkflowRunId: false, allowWhenArtifactExists: true, disallowedFailures: [] },
  replan_mission: { optionId: "replan-mission", requiresWorkflowRunId: false, allowWhenArtifactExists: true, disallowedFailures: [] },
  reassign_owner: { optionId: "reassign-owner", requiresWorkflowRunId: false, allowWhenArtifactExists: true, disallowedFailures: [] },
  resume_run: { optionId: "resume-this-run", requiresWorkflowRunId: true, allowWhenArtifactExists: true, disallowedFailures: ["dead_target_404", "invalid_url"] },
  restart_from_start: { optionId: WORKFLOW_RESTART_FROM_START_OPTION_ID, requiresWorkflowRunId: true, allowWhenArtifactExists: false, disallowedFailures: ALL_NON_RESTARTABLE },
  replay_publish_intent: { optionId: REPLAY_PUBLISH_INTENT_OPTION_ID, requiresWorkflowRunId: false, allowWhenArtifactExists: true, disallowedFailures: [] },
  reset_publish_intent: { optionId: RESET_PUBLISH_INTENT_OPTION_ID, requiresWorkflowRunId: false, allowWhenArtifactExists: true, disallowedFailures: [] },
  approve_owner_step: { optionId: "approve", requiresWorkflowRunId: false, allowWhenArtifactExists: true, disallowedFailures: [] },
  hold_decision: { optionId: "hold", requiresWorkflowRunId: false, allowWhenArtifactExists: true, disallowedFailures: [] },
  reject_request: { optionId: "reject", requiresWorkflowRunId: false, allowWhenArtifactExists: true, disallowedFailures: [] },
} as const satisfies Record<string, CardActionRegistryEntry>;

export type ServerExecutableCardAction = keyof typeof SERVER_EXECUTABLE_CARD_ACTIONS;

const DEAD_TARGET_404_RE = /"targetStatus"\s*:\s*4(?:04|10)\b|\b(?:COLLECT_HTTP_404|collect_target_not_found|HTTP\s*4(?:04|10)|404\s+not\s+found|410\s+gone|repository\s+not\s+found|repo(?:sitory)?\s+(?:deleted|vanished|does\s+not\s+exist))\b|삭제된\s*(?:저장소|리포지토리|페이지)|없는\s*페이지/i;
const INVALID_URL_RE = /\b(?:invalid_url|ERR_INVALID_URL|ssrf_(?:scheme|userinfo|localhost|private_ip|private_resolved_ip)_blocked|dns_resolution_failed|ENOTFOUND|malformed[_ ]url)\b|잘못된\s*(?:URL|주소)/i;
const AUTH_MISSING_RE = /"targetStatus"\s*:\s*401\b|\b(?:HTTP\s*401|status\s*401|unauthorized|authentication\s+required|missing_credentials|missing[_ ]?(?:api[_ ]?key|token|auth)|invalid[_ ]?api[_ ]?key)\b|인증\s*(?:정보|토큰|키)\s*(?:누락|만료|필요|오류)/i;
const MISSING_GRANT_RE = /"targetStatus"\s*:\s*403\b|\b(?:HTTP\s*403|status\s*403|forbidden|insufficient_scope|permission\s+denied|missing_grant|access\s+denied)\b|권한\s*(?:부족|없음|필요)|접근\s*거부/i;

export function clipAtBoundary(value: string, max: number): string {
  if (value.length <= max) return value;
  const window = value.slice(0, max);
  const floor = Math.floor(max / 2);
  const lastBoundary = (pattern: RegExp): number => {
    for (let i = window.length - 1; i >= floor; i -= 1) if (pattern.test(window[i]!)) return i + 1;
    return -1;
  };
  const cut = Math.max(lastBoundary(/[.!?]/), lastBoundary(/[,;:·—]/));
  return (cut > 0 ? window.slice(0, cut) : window).trim() || value.slice(0, max);
}

/** Normalize multiline input into a single bounded line. */
export const toOneLine = (value: string, max: number): string =>
  clipAtBoundary(value.replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim(), max);

/** Pure deterministic classifier for failures where blind workflow restart cannot succeed. */
export function classifyNonRestartableFailure(text: string | null | undefined): NonRestartableFailureClass | null {
  if (!text || !text.trim()) return null;
  if (isCmsPublishIntentFailure(text)) return "cms_publish_lock";
  const interpreted404 = interpretTargetFailureStatusSentence(404);
  if ((interpreted404 && interpretFailureCause(text) === interpreted404) || DEAD_TARGET_404_RE.test(text)) return "dead_target_404";
  if (INVALID_URL_RE.test(text)) return "invalid_url";
  if (AUTH_MISSING_RE.test(text)) return "auth_missing";
  if (MISSING_GRANT_RE.test(text)) return "missing_grant";
  return null;
}

export type FailureContextCardOptionsResult = {
  structuredOptions: RecoveryCardStructuredOption[];
  recommendedOptionId: string | null;
  recommendationReason: string | null;
  prerequisiteNotice: string | null;
  reasonLine2: string;
};

type FailurePreset = {
  recommendedOptionId: string;
  recommendationReason: string;
  prerequisiteNotice: string | ((hasFailedRun: boolean) => string);
  reasonLine2: string;
  options: readonly [ServerExecutableCardAction, string, string, string][];
};

const NON_RESTARTABLE_PRESETS: Record<NonRestartableFailureClass, FailurePreset> = {
  dead_target_404: {
    recommendedOptionId: "cancel-mission",
    recommendationReason: "수집 대상이 404(없는 페이지)로 확인되어 동일 조건 재시작으로는 해결되지 않으므로 취소를 권장합니다.",
    prerequisiteNotice: "입력 주소가 없는 페이지(404)여서 처음부터 새 실행을 시작해도 동일하게 실패합니다 — 취소를 권장합니다.",
    reasonLine2: "입력 주소가 없는 페이지(404)로 확인되어 동일 조건 재시작으로는 해결되지 않습니다. 아래 선택지에서 미션 취소(권장) 또는 대상 URL 수정을 선택해 주세요.",
    options: [
      ["cancel_mission", "미션 취소", "추가 복구를 중단하고 미션을 종결합니다.", "미션을 종결하고 추가 실행·재시도를 모두 중단합니다."],
      ["revise_input_retry", "대상 URL 수정 후 재실행", "새 대상 URL을 입력받아 수집 단계부터 다시 시도합니다.", "새 대상 URL을 입력받아 수집 단계부터 다시 시작하도록 오너에게 지시합니다."],
      ["replan_mission", "대체 대상으로 재계획", "삭제된 대상 대신 다른 출처·계획으로 미션을 재구성합니다.", "삭제된 대상 대신 다른 출처·계획으로 미션을 재구성하도록 오너에게 지시합니다."],
    ],
  },
  invalid_url: {
    recommendedOptionId: "retry-revised-input",
    recommendationReason: "대상 URL 형식·접근성 오류는 입력 URL을 수정하면 재실행으로 해결될 수 있습니다.",
    prerequisiteNotice: "대상 URL 형식이 유효하지 않아 동일 입력 재시작으로는 해결되지 않습니다 — URL 수정 후 재실행을 권장합니다.",
    reasonLine2: "대상 URL 오류로 확인되어 동일 조건 재시작으로는 해결되지 않습니다. 아래 선택지에서 대상 URL 수정(권장) 또는 미션 취소를 선택해 주세요.",
    options: [
      ["revise_input_retry", "대상 URL 수정 후 재실행", "유효한 HTTP(S) 대상 URL로 입력을 고친 뒤 다시 실행합니다.", "올바른 HTTP(S) 대상 URL로 입력을 고친 뒤 수집 단계부터 재실행합니다."],
      ["cancel_mission", "미션 취소", "잘못된 URL 미션을 종결하고 추가 실행을 중단합니다.", "잘못된 URL 미션을 종결하고 추가 실행을 중단합니다."],
      ["replan_mission", "대체 대상으로 재계획", "유효한 대체 출처로 미션 계획을 다시 수립합니다.", "유효한 대체 출처로 미션 계획을 다시 수립합니다."],
    ],
  },
  auth_missing: {
    recommendedOptionId: "retry-revised-input",
    recommendationReason: "자격증명 누락·만료 오류는 인증 정보를 설정한 뒤 재시도하면 복구될 수 있습니다.",
    prerequisiteNotice: "인증 정보(토큰·API 키)가 없거나 만료되어 동일 조건 재시작으로는 해결되지 않습니다 — 인증 보완 후 재시도를 권장합니다.",
    reasonLine2: "인증 정보 누락·만료로 실패해 동일 조건 재시작으로는 해결되지 않습니다. 아래 선택지에서 인증 설정 후 재시도(권장) 또는 담당 재배정을 선택해 주세요.",
    options: [
      ["revise_input_retry", "인증 정보 설정 후 재시도", "누락·만료된 토큰·API 키를 보완해 실패 단계부터 다시 실행합니다.", "누락·만료된 인증 정보(토큰·API 키)를 보완한 뒤 실패 단계부터 다시 실행합니다."],
      ["reassign_owner", "인증 권한 보유 담당으로 재배정", "필요한 자격증명이 구성된 담당 에이전트·실행 구성으로 변경합니다.", "필요한 자격증명이 구성된 담당 에이전트·실행 구성으로 변경합니다."],
      ["cancel_mission", "미션 취소", "인증 보완 없이 미션을 종결하고 추가 실행을 중단합니다.", "인증 보완 없이 미션을 종결하고 추가 실행을 중단합니다."],
    ],
  },
  missing_grant: {
    recommendedOptionId: "retry-revised-input",
    recommendationReason: "접근 권한 부족(403) 오류는 권한·스코프를 부여한 뒤 재시도하면 복구될 수 있습니다.",
    prerequisiteNotice: "접근 권한이 부족해(403) 동일 조건 재시작으로는 해결되지 않습니다 — 권한 부여 후 재시도를 권장합니다.",
    reasonLine2: "대상 접근 권한 부족(403)으로 실패해 동일 조건 재시작으로는 해결되지 않습니다. 아래 선택지에서 권한 부여 후 재시도(권장) 또는 담당 재배정을 선택해 주세요.",
    options: [
      ["revise_input_retry", "권한 부여 후 재시도", "대상 리소스 접근 권한·스코프를 부여한 뒤 다시 실행합니다.", "대상 리소스 접근 권한·스코프를 부여한 뒤 실패 단계부터 다시 실행합니다."],
      ["reassign_owner", "권한 보유 담당으로 재배정", "접근 권한이 있는 담당 에이전트로 변경해 재진행합니다.", "접근 권한이 있는 담당 에이전트로 변경해 재진행합니다."],
      ["cancel_mission", "미션 취소", "권한 부여 없이 미션을 종결하고 추가 실행을 중단합니다.", "권한 부여 없이 미션을 종결하고 추가 실행을 중단합니다."],
    ],
  },
  cms_publish_lock: {
    recommendedOptionId: REPLAY_PUBLISH_INTENT_OPTION_ID,
    recommendationReason: "기록된 CMS 발행 의도가 적용되지 않은 채 멈췄으므로 새 실행이 아니라 같은 의도의 멱등 재적용을 권장합니다.",
    prerequisiteNotice: (hasFailedRun) => hasFailedRun
      ? "CMS 발행 의도 잠금/미적용 상태입니다 — 처음부터 새 실행은 추천하지 않습니다. stuck이면 reset 후 새 실행을 진행하세요."
      : "CMS 발행 의도 잠금/미적용 상태입니다 — 처음부터 새 실행은 중복 발행 위험이 있으므로 replay/reset intent를 선택해 주세요.",
    reasonLine2: "CMS 발행 의도 잠금 상태라 동일 조건 재시작으로는 해결되지 않습니다. 아래 선택지에서 같은 의도 재적용(권장) 또는 정리를 선택해 주세요.",
    options: [
      ["replay_publish_intent", "같은 발행 의도 다시 적용", "기록된 CMS 발행 의도와 동일 payload만 멱등 재적용합니다.", "기록된 CMS 발행 의도와 동일 payload만 멱등 재적용해 중복 발행을 막습니다."],
      ["reset_publish_intent", "막힌 발행 의도 정리", "새 실행이 진행할 수 있게 stuck 의도를 사유와 함께 reset으로 정산합니다.", "stuck 발행 의도를 사유와 함께 reset 정산해 새 실행 경로를 엽니다."],
      ["cancel_mission", "미션 취소", "추가 복구를 중단하고 미션을 종결합니다.", "발행을 중단하고 미션을 종결합니다."],
    ],
  },
};

export function buildFailureContextCardOptions(input: { failureClass: NonRestartableFailureClass | null; hasFailedRun: boolean; failureContext?: string | null; resumeEligible?: boolean }): FailureContextCardOptionsResult {
  if (input.failureClass) {
    const preset = NON_RESTARTABLE_PRESETS[input.failureClass];
    return {
      structuredOptions: preset.options.map(([action, label, description, outcomeSummary]) => {
        const id = SERVER_EXECUTABLE_CARD_ACTIONS[action].optionId;
        return { id, action, label, description, outcomeSummary, ...(id === preset.recommendedOptionId ? { recommended: true, recommendationReason: preset.recommendationReason } : {}) };
      }),
      recommendedOptionId: preset.recommendedOptionId,
      recommendationReason: preset.recommendationReason,
      prerequisiteNotice: typeof preset.prerequisiteNotice === "function" ? preset.prerequisiteNotice(input.hasFailedRun) : preset.prerequisiteNotice,
      reasonLine2: preset.reasonLine2,
    };
  }
  const contextual = input.failureContext ? buildContextualFallbackOptions({
    failureContext: input.failureContext,
    hasFailedRun: input.hasFailedRun,
    resumeEligible: input.resumeEligible,
  }) : null;
  if (contextual) return contextual;
  const deadTargetCopy = DEAD_TARGET_RECOVERY_ACTION_OPTIONS.map((option) => ({ ...option }));
  if (!input.hasFailedRun) {
    return { structuredOptions: deadTargetCopy, recommendedOptionId: null, recommendationReason: null,
      prerequisiteNotice: "종결된 원천은 재실행할 수 없어 아래 복구 방법 중 하나를 선택해야 합니다.",
      reasonLine2: "자동 복구가 중단되었으므로 아래 선택지에서 복구 방향을 선택해 주세요." };
  }
  const recommendationReason = "종결된 원천을 다시 열지 않고 같은 미션의 새 최상위 실행을 시작합니다.";
  return {
    structuredOptions: [{ id: WORKFLOW_RESTART_FROM_START_OPTION_ID, action: "restart_from_start", label: WORKFLOW_RESTART_FROM_START_OPTION_LABEL, description: WORKFLOW_RESTART_FROM_START_OPTION_DESCRIPTION, outcomeSummary: "실패한 실행을 대체해 같은 미션의 새 최상위 실행을 처음부터 시작합니다.", recommended: true, recommendationReason }, ...deadTargetCopy],
    recommendedOptionId: WORKFLOW_RESTART_FROM_START_OPTION_ID, recommendationReason, prerequisiteNotice: null,
    reasonLine2: "자동 복구가 중단되었으므로 아래 선택지에서 복구 방향을 선택해 주세요.",
  };
}

const evidenceRefInputSchema = z.object({
  label: z.string().trim().min(1).max(120),
  href: z.string().trim().min(1).max(2_000).refine((v) => v.startsWith("/") || /^https?:\/\//i.test(v), "Expected app path or HTTP(S) URL"),
}).strict();

const structuredOptionInputSchema = z.object({
  id: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).optional(),
  label: z.string().trim().min(1).max(160),
  action: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(1_000).nullable().optional(),
  outcomeSummary: z.string().trim().max(400).nullable().optional(),
  consequence: z.string().trim().max(400).nullable().optional(),
  recommended: z.boolean().optional(),
  recommendationReason: z.string().trim().max(1_000).nullable().optional(),
  evidenceRefs: z.array(evidenceRefInputSchema).max(10).optional(),
}).strict();

export type StructuredCardBuildContext = { readonly actorType?: "agent" | "system"; readonly workflowRunId?: string | null; readonly failureContext?: string | null };

function mappingFailure(detail: string): never {
  throw unprocessable(
    `사람 결정 카드의 판단 근거를 해석할 수 없어 카드를 만들 수 없습니다(${detail}). 결정 이벤트·owner-action 이슈·미션 식별자를 갖춰 다시 제출해 주세요.`,
    { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED },
  );
}

/** Fail-closed builder converting structured/agent-authored choices into OperatorDecisionDefinition. */
export function buildStructuredCardDefinition(
  optionsInput: unknown,
  context: StructuredCardBuildContext = {},
): { definition: OperatorDecisionDefinition; prerequisiteNotices: string[] } {
  const parsed = z.array(structuredOptionInputSchema).min(1).max(50).safeParse(optionsInput);
  if (!parsed.success) mappingFailure("payload 구조화 options 형식 위반");
  const failureClass = classifyNonRestartableFailure(context.failureContext);
  const extractedNotices: string[] = [];
  const options: OperatorDecisionOption[] = [];
  const seenIds = new Set<string>();
  let recommendedCount = 0;

  for (const raw of parsed.data) {
    let resolvedId = raw.id;
    let actionSpec: CardActionRegistryEntry | null = null;
    if (raw.action !== undefined) {
      if (!Object.hasOwn(SERVER_EXECUTABLE_CARD_ACTIONS, raw.action)) mappingFailure(`허용되지 않은 action(${raw.action})`);
      actionSpec = SERVER_EXECUTABLE_CARD_ACTIONS[raw.action as ServerExecutableCardAction];
      if (resolvedId !== undefined && resolvedId !== actionSpec.optionId) mappingFailure(`action(${raw.action})과 id(${resolvedId}) 불일치`);
      resolvedId = actionSpec.optionId;
    } else if (!resolvedId) mappingFailure("선택지 id 또는 action 필수");
    if (isPrerequisiteNoticeOption({ id: resolvedId, label: raw.label })) {
      extractedNotices.push(raw.description ? toOneLine(raw.description, 300) : toOneLine(raw.label, 300));
      continue;
    }
    const rawOutcome = (raw.outcomeSummary ?? raw.consequence ?? "").trim();
    const outcome = rawOutcome ? toOneLine(rawOutcome, 200) : "";
    if (actionSpec && !outcome) mappingFailure(`선택지(${resolvedId})의 선택 시 결과(outcomeSummary) 누락`);
    if (!actionSpec && (raw.outcomeSummary !== undefined || raw.consequence !== undefined) && !outcome) mappingFailure(`선택지(${resolvedId})의 선택 시 결과(outcomeSummary)가 비어 있습니다`);
    if (actionSpec?.requiresWorkflowRunId && !context.workflowRunId) mappingFailure(`workflowRunId 없이 ${raw.action} 선택지 불가`);
    if (actionSpec && failureClass && actionSpec.disallowedFailures.includes(failureClass)) mappingFailure(`복구 불가 실패(${failureClass})에서 ${raw.action} 선택지 불가`);
    if (seenIds.has(resolvedId)) mappingFailure(`중복된 선택지 id(${resolvedId})`);
    seenIds.add(resolvedId);
    if (raw.recommended === true) recommendedCount += 1;
    if (recommendedCount > 1) mappingFailure("추천 선택지는 최대 1개만 허용됩니다");
    const recReason = typeof raw.recommendationReason === "string" && raw.recommendationReason.trim() ? toOneLine(raw.recommendationReason, 1_000) : undefined;
    if (recReason && raw.recommended !== true) mappingFailure("recommendationReason 은 recommended=true 선택지에만 허용됩니다");
    options.push({
      id: resolvedId, label: raw.label,
      description: raw.description != null ? (toOneLine(raw.description, 1_000) || null) : null,
      facts: outcome ? [{ label: "선택 시 결과", value: outcome, status: "known" }] : [],
      evidenceRefs: (raw.evidenceRefs ?? []).map((ref) => ({ label: toOneLine(ref.label, 120), href: ref.href.trim() })),
      ...(raw.recommended === true ? { recommended: true, ...(recReason ? { recommendationReason: recReason } : {}) } : {}),
    });
  }

  if (options.length === 0 || ((extractedNotices.length > 0 || context.actorType === "system") && options.length < 2)) {
    throw unprocessable("실제 실행 가능한 행동 선택지가 2개 미만이어서 사람 결정 카드를 발행하지 않습니다(시스템 처리 또는 대기 대상).", { code: MISSION_OWNER_HUMAN_INPUT_INSUFFICIENT_OPTIONS });
  }
  const hasRestart = options.some((option) => option.id === WORKFLOW_RESTART_FROM_START_OPTION_ID);
  return {
    definition: {
      options,
      actions: [{ id: "submit", label: "선택 제출", outcome: "submit", tone: "primary", requiresSelection: true }],
      selection: { min: 1, max: 1 },
      comment: { mode: "optional", label: "결정 사유", placeholder: "선택 이유나 오너에게 전달할 지시를 남겨 주세요", maxLength: 2_000 },
      approvedScope: ["operator_decision.resolve", ...(hasRestart ? [WORKFLOW_RESTART_FROM_START_SCOPE] : [])],
      forbiddenScope: ["agent_substitute_submission", "auto_execution"],
    },
    prerequisiteNotices: extractedNotices,
  };
}

const RESTART_OPTION_RE = /(?:^|[-_:.])restart(?:[-_:.]|$)/i;

/** Chokepoint guard enforcing P0-41 produced-artifact filter and P0-61 non-restartable failure filter. */
export function guardCreateDecisionOptions(
  definition: OperatorDecisionDefinition,
  guard: { artifactExists: boolean; nonRestartableFailure: NonRestartableFailureClass | null },
): OperatorDecisionDefinition {
  if (!guard.artifactExists && guard.nonRestartableFailure === null) return definition;
  let options = definition.options;
  if (guard.artifactExists) {
    const filtered = options.filter((o) => !RESTART_OPTION_RE.test(o.id));
    if (filtered.length > 0) options = filtered;
  }
  if (guard.nonRestartableFailure !== null) {
    const withoutRestart = options.filter((o) => o.id !== WORKFLOW_RESTART_FROM_START_OPTION_ID);
    if (withoutRestart.length > 0) options = withoutRestart;
  }
  if (options.length === definition.options.length) return definition;
  const hasRestart = options.some((o) => o.id === WORKFLOW_RESTART_FROM_START_OPTION_ID);
  const approvedScope = hasRestart ? definition.approvedScope : definition.approvedScope.filter((s) => s !== WORKFLOW_RESTART_FROM_START_SCOPE);
  const max = definition.selection ? Math.min(definition.selection.max, options.length) : 0;
  return { ...definition, options, optionGroups: null, approvedScope, selection: definition.selection ? { min: Math.min(definition.selection.min, max), max } : definition.selection };
}
