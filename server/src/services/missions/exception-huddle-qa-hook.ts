import { workflowTransitionEvents, type Db } from "@paperclipai/db";
import {
  classifyExceptionHuddleEligibility,
  type ExceptionHuddleEligibility,
} from "./exception-huddle-classifier.js";
import {
  conveneExceptionHuddle,
  type ConveneExceptionHuddleInput,
} from "./exception-huddle-service.js";

export interface QaFailureHuddleInput {
  companyId: string;
  missionId: string;
  workflowRunId: string;
  sourceStepId: string;
  sourceIssueId?: string | null;
  ownerAgentId?: string | null;
  producerAgentId?: string | null;
  validatorAgentId?: string | null;
  verdict?: string | null;
  errorCode?: string | null;
  errorSummary?: string | null;
  failureKind?: string | null;
  qaFailureCount?: number | null;
  workProductLinks: string[];
  failureSummary: string;
}

type ConveneExceptionHuddleResult = Awaited<ReturnType<typeof conveneExceptionHuddle>>;
type ConvenedExceptionHuddleResult = Extract<ConveneExceptionHuddleResult, { convened: true }>;

export type QaFailureHuddleFallback = {
  action: "fallback_standard_flow";
  eligibility: ExceptionHuddleEligibility;
  reason?: "missing_huddle_participants";
  skipUnblockIssue: false;
};

export type QaFailureHuddleConvened = {
  action: "huddle_convened";
  skipUnblockIssue: true;
  channelId: ConvenedExceptionHuddleResult["channelId"];
  threadId: ConvenedExceptionHuddleResult["threadId"];
  huddle: ConvenedExceptionHuddleResult["huddle"];
  eligibility: ExceptionHuddleEligibility;
};

export type MaybeConveneQaFailureHuddleResult = QaFailureHuddleFallback | QaFailureHuddleConvened;

export interface ExceptionHuddleQaHookDeps {
  db: Db;
  convene?: typeof conveneExceptionHuddle;
}

type ParticipantCompleteInput = QaFailureHuddleInput & {
  ownerAgentId: string;
  producerAgentId: string;
  validatorAgentId: string;
};

function hasRequiredParticipants(input: QaFailureHuddleInput): input is ParticipantCompleteInput {
  const participants = [input.ownerAgentId, input.producerAgentId, input.validatorAgentId];
  return participants.every((agentId) => typeof agentId === "string" && agentId.trim().length > 0)
    && new Set(participants).size === participants.length;
}

function toConveneInput(input: ParticipantCompleteInput): ConveneExceptionHuddleInput {
  return {
    companyId: input.companyId,
    missionId: input.missionId,
    workflowRunId: input.workflowRunId,
    sourceStepId: input.sourceStepId,
    sourceIssueId: input.sourceIssueId ?? null,
    ownerAgentId: input.ownerAgentId,
    producerAgentId: input.producerAgentId,
    validatorAgentId: input.validatorAgentId,
    verdict: input.verdict ?? null,
    errorCode: input.errorCode ?? null,
    errorSummary: input.errorSummary ?? null,
    failureKind: input.failureKind ?? null,
    qaFailureCount: input.qaFailureCount ?? null,
    workProductLinks: input.workProductLinks,
    failureSummary: input.failureSummary,
  };
}

function fallback(eligibility: ExceptionHuddleEligibility, reason?: "missing_huddle_participants"): QaFailureHuddleFallback {
  return { action: "fallback_standard_flow", eligibility, ...(reason ? { reason } : {}), skipUnblockIssue: false };
}

function outcomeReason(result: MaybeConveneQaFailureHuddleResult): string {
  return result.action === "huddle_convened" ? result.eligibility.reason : result.reason ?? result.eligibility.reason;
}

async function recordOutcomeEvidence(
  input: QaFailureHuddleInput,
  result: MaybeConveneQaFailureHuddleResult,
  db: Db,
): Promise<void> {
  const convened = result.action === "huddle_convened";
  const reason = outcomeReason(result);
  const eventType = convened ? "exception_huddle_convened" : "exception_huddle_qa_fallback";
  await db.insert(workflowTransitionEvents).values({
    companyId: input.companyId,
    missionId: input.missionId,
    workflowRunId: input.workflowRunId,
    issueId: input.sourceIssueId ?? null,
    eventType,
    layer: "workflow_validation",
    decision: result.action,
    verdict: input.verdict ?? null,
    reason,
    reasonCode: reason,
    idempotencyKey: `exception-huddle-qa:${input.companyId}:${input.workflowRunId}:${input.sourceStepId}:${input.qaFailureCount ?? 0}:${eventType}:${reason}`,
    payload: {
      kind: "exception_huddle_qa_outcome",
      action: result.action,
      reason,
      eligibility: result.eligibility,
      sourceStepId: input.sourceStepId,
      sourceIssueId: input.sourceIssueId ?? null,
      failureKind: input.failureKind ?? null,
      qaFailureCount: input.qaFailureCount ?? null,
      ...(convened ? { channelId: result.channelId, threadId: result.threadId } : {}),
    },
  }).onConflictDoNothing();
}

async function withOutcomeEvidence(
  input: QaFailureHuddleInput,
  result: MaybeConveneQaFailureHuddleResult,
  db: Db,
): Promise<MaybeConveneQaFailureHuddleResult> {
  await recordOutcomeEvidence(input, result, db);
  return result;
}

export async function maybeConveneQaFailureHuddle(
  input: QaFailureHuddleInput,
  deps: ExceptionHuddleQaHookDeps,
): Promise<MaybeConveneQaFailureHuddleResult> {
  const eligibility = classifyExceptionHuddleEligibility(input);
  if (!eligibility.eligible) return withOutcomeEvidence(input, fallback(eligibility), deps.db);
  if (!hasRequiredParticipants(input)) return withOutcomeEvidence(input, fallback(eligibility, "missing_huddle_participants"), deps.db);

  const convene = deps.convene ?? conveneExceptionHuddle;
  const convened = await convene(deps.db, toConveneInput(input));
  const result: MaybeConveneQaFailureHuddleResult = !convened.convened ? fallback(convened.eligibility) : {
    action: "huddle_convened",
    skipUnblockIssue: true,
    channelId: convened.channelId,
    threadId: convened.threadId,
    huddle: convened.huddle,
    eligibility,
  };
  return withOutcomeEvidence(input, result, deps.db);
}
