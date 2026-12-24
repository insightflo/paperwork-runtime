import { parseObject } from "../adapters/utils.js";
import { stripPrivateMemoryFromContextSnapshot } from "./heartbeat-agent-memory-context.js";
import { deriveTaskKey, readNonEmptyString } from "./heartbeat-run-context.js";
import { compactPromptFooter } from "./prompt-footer-compactor.js";
import { truncateToolOutput } from "./tool-output-truncator.js";

export const WAKE_FREE_TEXT_MAX_CHARS = 12_000;

const WAKE_FREE_TEXT_KEYS = new Set(["note", "prompt"]);

export interface WakeFreeTextCompactionResult {
  text: string;
  compacted: boolean;
  originalChars: number;
  compactedChars: number;
  charsSaved: number;
  duplicateLinesRemoved: number;
  truncated: boolean;
  omittedChars: number;
}

export function compactWakeFreeText(
  value: string,
  maxChars = WAKE_FREE_TEXT_MAX_CHARS,
): WakeFreeTextCompactionResult {
  const originalChars = value.length;
  if (originalChars <= maxChars) {
    return {
      text: value,
      compacted: false,
      originalChars,
      compactedChars: originalChars,
      charsSaved: 0,
      duplicateLinesRemoved: 0,
      truncated: false,
      omittedChars: 0,
    };
  }

  const footerCompaction = compactPromptFooter(value, {
    stripDuplicateBlankLines: true,
    collapseRepeatedLines: true,
  });
  const truncation = truncateToolOutput(footerCompaction.text, {
    maxChars,
    headRatio: 0.5,
  });

  return {
    text: truncation.text,
    compacted: truncation.text !== value,
    originalChars,
    compactedChars: truncation.text.length,
    charsSaved: Math.max(0, originalChars - truncation.text.length),
    duplicateLinesRemoved: footerCompaction.duplicateLinesRemoved,
    truncated: truncation.truncated,
    omittedChars: truncation.omittedChars,
  };
}

export interface WakeupOptions {
  source?: "timer" | "assignment" | "on_demand" | "automation" | "scheduler";
  triggerDetail?: string | null;
  reason?: string | null;
  payload?: Record<string, unknown> | null;
  idempotencyKey?: string | null;
  requestedByActorType?: "user" | "agent" | "system";
  requestedByActorId?: string | null;
  contextSnapshot?: Record<string, unknown>;
}

function deriveCommentId(
  contextSnapshot: Record<string, unknown> | null | undefined,
  payload: Record<string, unknown> | null | undefined,
) {
  return (
    readNonEmptyString(contextSnapshot?.wakeCommentId) ??
    readNonEmptyString(contextSnapshot?.commentId) ??
    readNonEmptyString(payload?.commentId) ??
    null
  );
}

export function enrichWakeContextSnapshot(input: {
  contextSnapshot: Record<string, unknown>;
  reason: string | null;
  source: WakeupOptions["source"];
  triggerDetail: WakeupOptions["triggerDetail"] | null;
  payload: Record<string, unknown> | null;
}) {
  const { reason, source, triggerDetail, payload } = input;
  const contextSnapshot = stripPrivateMemoryFromContextSnapshot(input.contextSnapshot);
  for (const key of WAKE_FREE_TEXT_KEYS) {
    const value = contextSnapshot[key];
    if (typeof value === "string") {
      contextSnapshot[key] = compactWakeFreeText(value).text;
    }
  }
  const issueIdFromPayload = readNonEmptyString(payload?.["issueId"]);
  const commentIdFromPayload = readNonEmptyString(payload?.["commentId"]);
  const missionIdFromPayload = readNonEmptyString(payload?.["missionId"]);
  const taskKey = deriveTaskKey(contextSnapshot, payload);
  const wakeCommentId = deriveCommentId(contextSnapshot, payload);

  if (!readNonEmptyString(contextSnapshot["wakeReason"]) && reason) {
    contextSnapshot.wakeReason = reason;
  }
  if (!readNonEmptyString(contextSnapshot["issueId"]) && issueIdFromPayload) {
    contextSnapshot.issueId = issueIdFromPayload;
  }
  if (!readNonEmptyString(contextSnapshot["missionId"]) && missionIdFromPayload) {
    contextSnapshot.missionId = missionIdFromPayload;
  }
  if (!readNonEmptyString(contextSnapshot["taskId"]) && issueIdFromPayload) {
    contextSnapshot.taskId = issueIdFromPayload;
  }
  if (!readNonEmptyString(contextSnapshot["taskKey"]) && taskKey) {
    contextSnapshot.taskKey = taskKey;
  }
  if (!readNonEmptyString(contextSnapshot["commentId"]) && commentIdFromPayload) {
    contextSnapshot.commentId = commentIdFromPayload;
  }
  if (!readNonEmptyString(contextSnapshot["wakeCommentId"]) && wakeCommentId) {
    contextSnapshot.wakeCommentId = wakeCommentId;
  }
  if (!readNonEmptyString(contextSnapshot["wakeSource"]) && source) {
    contextSnapshot.wakeSource = source;
  }
  if (!readNonEmptyString(contextSnapshot["wakeTriggerDetail"]) && triggerDetail) {
    contextSnapshot.wakeTriggerDetail = triggerDetail;
  }
  for (const key of ["channelId", "threadId", "messageId", "workflowRunId", "sourceStepId", "sourceIssueId"] as const) {
    const value = readNonEmptyString(payload?.[key]);
    if (!readNonEmptyString(contextSnapshot[key]) && value) {
      contextSnapshot[key] = value;
    }
  }

  return {
    contextSnapshot,
    issueIdFromPayload,
    commentIdFromPayload,
    taskKey,
    wakeCommentId,
  };
}

const COALESCED_IMMUTABLE_IDENTITY_KEYS = [
  "workflowRunId",
  "workflowStepRunId",
  "workflowExecutionGeneration",
  "issueId",
  "missionId",
] as const;

/** [S1-16] 병합 대기 측의 불변 identity 키 복원 — context 와 payload 가 같은 규칙을 공유한다.
 *   대기 측에 키가 있으면 그 값, 없으면 없음(외래 값이 병합 결과에 남지 않게). */
function restoreCoalescedImmutableIdentity(
  merged: Record<string, unknown>,
  existing: Record<string, unknown>,
): void {
  for (const key of COALESCED_IMMUTABLE_IDENTITY_KEYS) {
    if (Object.hasOwn(existing, key)) merged[key] = existing[key];
    else delete merged[key];
  }
}

const COALESCED_WAKE_ORIGIN_KEYS = [
  "source",
  "wakeReason",
  "wakeSource",
  "wakeTriggerDetail",
] as const;

export function mergeCoalescedContextSnapshot(
  existingRaw: unknown,
  incoming: Record<string, unknown>,
) {
  const existing = parseObject(existingRaw);
  const merged: Record<string, unknown> = {
    ...existing,
    ...incoming,
  };
  restoreCoalescedImmutableIdentity(merged, existing);
  for (const key of COALESCED_WAKE_ORIGIN_KEYS) {
    const prev = existing[key];
    if (typeof prev === "string" && prev.trim().length > 0) merged[key] = prev;
  }
  const commentId = deriveCommentId(incoming, null);
  if (commentId) {
    merged.commentId = commentId;
    merged.wakeCommentId = commentId;
  }
  return stripPrivateMemoryFromContextSnapshot(merged);
}

/** [S1-16] 병합 대기 wake 의 payload 병합. COALESCED_IMMUTABLE_IDENTITY_KEYS 키만 대기 측
 *   identity 를 유지(값이 없으면 없음 유지)하고 나머지 키는 기존 동작대로 incoming 값이
 *   이긴다(sourceStepId/sourceIssueId 포함). enrichWakeContextSnapshot 가 payload 의
 *   workflowRunId 를 비어 있는 context 에 채우는 경로(승격 시)에서 foreign 실행 identity 가
 *   context 로 새어들어 claim 분류기가 run 을 홀드하는 일을 막는다. */
export function mergeCoalescedPayloadSnapshot(
  existingRaw: unknown,
  incoming: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const existing = parseObject(existingRaw);
  const merged: Record<string, unknown> = {
    ...existing,
    ...(incoming ?? {}),
  };
  restoreCoalescedImmutableIdentity(merged, existing);
  return merged;
}
