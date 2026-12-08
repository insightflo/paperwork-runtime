import type { CreateOperatorDecisionInput, OperatorDecisionDefinition } from "@paperwork/shared/types/operator-decision";
import type { HumanReviewPacketInput } from "@paperwork/shared/validators/human-review";
import { z } from "zod";
import {
  buildFailureContextCardOptions,
  buildStructuredCardDefinition,
  classifyNonRestartableFailure,
  toOneLine,
  type ServerExecutableCardAction,
} from "../missions/human-card-options-contract.js";
import { formatEvidenceSummaryLines, redactEvidenceString, type CheckpointEvidenceEnvelope } from "./checkpoint-evidence.js";
import type { StepCheckpointAttempt } from "./step-checkpoint-identity.js";

/** Domain-agnostic universal subset of server-executable operator decision card actions. */
export const UNIVERSAL_GATE_A_CARD_ACTIONS = [
  "resume_run", "restart_from_start", "revise_input_retry", "replan_mission", "reassign_owner", "cancel_mission",
] as const satisfies readonly ServerExecutableCardAction[];

export type UniversalGateACardAction = (typeof UNIVERSAL_GATE_A_CARD_ACTIONS)[number];
const UNIVERSAL_ACTION_SET = new Set<string>(UNIVERSAL_GATE_A_CARD_ACTIONS);

export interface DecisionGateProposedOption {
  action: UniversalGateACardAction;
  label: string;
  description?: string;
  outcomeSummary: string;
  recommended: boolean;
  recommendationReason?: string;
}

const proposedOptionSchema = z.object({
  action: z.enum(UNIVERSAL_GATE_A_CARD_ACTIONS),
  label: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1_000).nullable().optional(),
  outcomeSummary: z.string().trim().min(1).max(400),
  recommended: z.boolean(),
  recommendationReason: z.string().trim().max(1_000).nullable().optional(),
}).strict();

export const PROPOSED_OPTIONS_JSON_SCHEMA = {
  type: ["array", "null"],
  items: {
    type: "object",
    additionalProperties: false,
    required: ["action", "label", "description", "outcomeSummary", "recommended", "recommendationReason"],
    properties: {
      action: { type: "string", enum: [...UNIVERSAL_GATE_A_CARD_ACTIONS] },
      label: { type: "string" },
      description: { type: ["string", "null"] },
      outcomeSummary: { type: "string" },
      recommended: { type: "boolean" },
      recommendationReason: { type: ["string", "null"] },
    },
  },
} as const;

/** Filters unknown/non-universal options and redacts secrets from Tier-2 proposed card choices. */
export function normalizeProposedOptions(raw: unknown): DecisionGateProposedOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: DecisionGateProposedOption[] = [];
  for (const item of raw.slice(0, 10)) {
    const parsed = proposedOptionSchema.safeParse(item);
    if (!parsed.success) continue;
    const label = redactEvidenceString(parsed.data.label).trim();
    const outcomeSummary = redactEvidenceString(parsed.data.outcomeSummary).trim();
    if (!label || !outcomeSummary) continue;
    const description = parsed.data.description ? redactEvidenceString(parsed.data.description).trim() : "";
    const recReason = parsed.data.recommended && parsed.data.recommendationReason ? redactEvidenceString(parsed.data.recommendationReason).trim() : "";
    out.push({ action: parsed.data.action, label, outcomeSummary, recommended: parsed.data.recommended,
      ...(description ? { description } : {}), ...(recReason ? { recommendationReason: recReason } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

export interface BuildGateAEscalationCardInputArgs {
  attempt: StepCheckpointAttempt;
  workflowId: string | null;
  issueId: string | null;
  evidence: CheckpointEvidenceEnvelope;
  verdictReason: string;
  proposedOptions?: readonly DecisionGateProposedOption[];
  capped?: boolean;
}

const isAllowedHref = (uri: string | undefined): uri is string =>
  typeof uri === "string" && (uri.startsWith("/") || /^https?:\/\//i.test(uri));
const isAllowedArtifactUri = (uri: string | undefined): uri is string =>
  typeof uri === "string" && (uri.startsWith("/") || /^(?:https?|artifact):/i.test(uri));

function buildEscalationDefinition(
  args: BuildGateAEscalationCardInputArgs,
  failureContext: string | null,
): { definition: OperatorDecisionDefinition; recommendedLabel: string | null } {
  const workflowRunId = args.evidence.state.workflowRunId;
  const ctx = { actorType: "system" as const, workflowRunId, failureContext };
  const tryBuild = (opts: unknown[]) => {
    const universal = opts.filter((o) => { const a = (o as { action?: string }).action; return typeof a === "string" && UNIVERSAL_ACTION_SET.has(a); });
    if (universal.length < 2) return null;
    try {
      const built = buildStructuredCardDefinition(universal, ctx);
      return { definition: built.definition, recommendedLabel: built.definition.options.find((o) => o.recommended)?.label ?? null };
    } catch { return null; }
  };
  if (args.proposedOptions && args.proposedOptions.length >= 2) {
    const fromTier2 = tryBuild([...args.proposedOptions]);
    if (fromTier2) return fromTier2;
  }
  const hasFailedRun = args.evidence.state.runStatus === "failed" || args.evidence.state.stepStatus === "failed";
  const primary = buildFailureContextCardOptions({ failureClass: classifyNonRestartableFailure(failureContext), hasFailedRun, failureContext });
  const fromPrimary = tryBuild(primary.structuredOptions);
  if (fromPrimary) return fromPrimary;
  const safe = buildFailureContextCardOptions({ failureClass: null, hasFailedRun: false }).structuredOptions
    .filter((o) => o.action && UNIVERSAL_ACTION_SET.has(o.action));
  const built = buildStructuredCardDefinition(safe, { actorType: "system", workflowRunId, failureContext: null });
  return { definition: built.definition, recommendedLabel: null };
}

function buildHumanReviewPacket(args: BuildGateAEscalationCardInputArgs, recommendedLabel: string | null): HumanReviewPacketInput {
  const { evidence } = args;
  const errorCode = evidence.error.code ?? "none";
  const reasonText = redactEvidenceString(args.verdictReason).trim() || "escalated by Gate A";
  return {
    schemaVersion: "human-review-v1",
    symptom: toOneLine(`단계 '${evidence.state.stepId}' 실행이 정지/실패하여 자동 복구 대신 운영자 판단이 필요합니다 (code=${errorCode}, retries=${evidence.attempts.retryCount}).`, 240),
    decisionSubject: toOneLine(`Gate A escalation: step '${evidence.state.stepId}' (${evidence.state.stepStatus})`, 300),
    evidence: [
      {
        label: toOneLine(`Workflow run ${evidence.state.workflowRunId}`, 160),
        href: `/api/workflow-runs/${encodeURIComponent(evidence.state.workflowRunId)}`,
        location: toOneLine(`workflow_runs/${evidence.state.workflowRunId}#${evidence.state.workflowStepRunId}`, 300),
        description: toOneLine(`runStatus=${evidence.state.runStatus}, stepStatus=${evidence.state.stepStatus}, error=${errorCode}`, 1_000),
      },
      ...evidence.artifacts.filter((a) => isAllowedHref(a.uri)).slice(0, 19).map((a) => ({
        label: toOneLine(a.title || a.stepId, 160), href: a.uri!, location: toOneLine(`step=${a.stepId}`, 300),
        description: a.sha256 ? toOneLine(`type=${a.type ?? "artifact"} sha256=${a.sha256}`, 1_000) : null,
      })),
    ],
    interpretation: toOneLine(`${formatEvidenceSummaryLines(evidence).join(" | ")} | verdictReason=${reasonText}`, 4_000),
    impact: {
      ifApproved: "선택한 복구 방향(재개·새 실행·입력 수정·재계획·재배정·취소)을 즉시 반영합니다.",
      ifRejected: "추가 자동 복구를 진행하지 않고 현재 대기 상태를 유지하거나 미션을 종결합니다.",
      ifWrong: "불필요한 재실행이나 미션 중단이 발생할 수 있으므로 근거와 오류 코드를 먼저 확인하세요.",
    },
    unresolvedFacts: [
      toOneLine(`errorCode=${errorCode}, stepStatus=${evidence.state.stepStatus}, retryCount=${evidence.attempts.retryCount}`, 1_000),
      ...evidence.qaChecks.filter((c) => !c.ok).map((c) => toOneLine(`failingCheck=${c.id}`, 1_000)).slice(0, 8),
    ],
    questions: ["위 구조화 근거를 확인한 뒤 아래 선택지 중 진행할 복구 방향을 선택해 주세요."],
    recommendedNextStep: toOneLine(recommendedLabel ? `권장 선택지 '${recommendedLabel}' 또는 대안 선택 후 제출` : "복구 방향 선택 후 제출", 2_000),
    requiredReviewer: "operator",
  };
}

/** Builds a strict P0-61 operator decision create payload for Gate A escalations. */
export function buildGateAEscalationCardInput(args: BuildGateAEscalationCardInputArgs): CreateOperatorDecisionInput {
  const { attempt, evidence } = args;
  const structuredErrorCode = evidence.error.code;
  const built = buildEscalationDefinition(args, structuredErrorCode);
  const rootCause = structuredErrorCode ? toOneLine(structuredErrorCode, 500) : null;
  const failureKey = toOneLine(`gate_a:${evidence.state.stepId}:${structuredErrorCode ?? evidence.state.stepStatus}`, 500);
  return {
    schemaVersion: 1,
    requestKey: `gate-a-escalate:${attempt.stepRunId}:${attempt.executionGeneration}:${attempt.iterationIndex}:${attempt.retryCount}`,
    priority: args.capped ? "critical" : "high",
    interactionType: "single_select",
    title: toOneLine(`[Gate A] '${evidence.state.stepId}' 단계 복구 판단 필요`, 200),
    description: toOneLine(redactEvidenceString(args.verdictReason) || "Gate A decision escalated to operator.", 4_000),
    sourceType: "workflow_gate_a_escalation",
    sourceId: attempt.stepRunId,
    sourceContext: {
      missionId: attempt.missionId, workflowId: args.workflowId, workflowRunId: attempt.workflowRunId,
      artifactRefs: evidence.artifacts.filter((a) => isAllowedArtifactUri(a.uri)).slice(0, 20)
        .map((a) => ({ label: toOneLine(a.title || a.stepId, 120), uri: a.uri! })),
      rootCause: rootCause && rootCause.length > 0 ? rootCause : null,
      failureKey: failureKey.length > 0 ? failureKey : null,
      targetSnapshot: {
        workflowRunId: evidence.state.workflowRunId, workflowRunStatus: evidence.state.runStatus,
        stepRunId: evidence.state.workflowStepRunId, stepRunStatus: evidence.state.stepStatus,
        issueId: args.issueId, executionGeneration: attempt.executionGeneration,
      },
    },
    definition: { ...built.definition, humanReview: buildHumanReviewPacket(args, built.recommendedLabel) },
    issueId: args.issueId,
    continuationMode: args.issueId ? "issue_current_assignee" : "none",
  };
}
