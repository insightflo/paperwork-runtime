import { eq } from "drizzle-orm";
import { agents, heartbeatRuns, withTxTimeout } from "@paperclipai/db";
import { parseObject } from "../adapters/utils.js";
import type { TurnBudgetContinuationCheckpoint } from "@paperclipai/adapter-utils";
import {
  evaluateHeartbeatFailureAutoRetryPolicy,
  evaluateTurnBudgetContinuationRotation,
  retryContext,
  TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
} from "./heartbeat-retry-context.js";
import { enqueueProcessLossRetry, type HeartbeatRetryEnqueueDeps } from "./heartbeat-retry-enqueue.js";
import {
  lockContinuationAdmissionScope,
  lockParentContinuationDisposition,
  readTurnBudgetContinuationDisposition,
  writeBlockedContinuationDisposition,
} from "./heartbeat-turn-budget-replay.js";
import { readNonEmptyString } from "./heartbeat-run-context.js";

type RunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;

type RetryEvent = {
  eventType: string;
  stream?: "system" | "stdout" | "stderr";
  level?: "info" | "warn" | "error";
  message?: string;
  payload?: Record<string, unknown>;
};

export interface TurnBudgetFailureRetryHandling {
  continuationQueued: boolean;
  suppressFallback: boolean;
}

const TURN_BUDGET_ENQUEUE_REFUSAL_MESSAGES = new Set([
  "heartbeat_workflow_attempt_unproven",
  "heartbeat_workflow_identity_mismatch",
  "heartbeat_workflow_parent_identity_mismatch",
  "workproduct_producer_attempt_unproven",
  "mission_terminal_wakeup_rejected",
  "mission_scope_wakeup_conflict",
  "turn_budget_continuation_retry_exhausted",
  "turn_budget_continuation_missing_session_checkpoint",
]);

function isTurnBudgetEnqueueRefusal(error: unknown): boolean {
  return error instanceof Error && TURN_BUDGET_ENQUEUE_REFUSAL_MESSAGES.has(error.message);
}

function safeEnqueueError(error: unknown): { code: string | null; message: string; status: number | null } {
  const rec = error && typeof error === "object" ? error as Record<string, unknown> : null;
  const code = readNonEmptyString(rec?.code);
  const status = typeof rec?.status === "number" && Number.isInteger(rec.status) ? rec.status : null;
  const rawMessage = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const cleaned = rawMessage.replace(/[\r\n]+/g, " ").trim().slice(0, 240);
  return { code, message: cleaned.length > 0 ? cleaned : "turn_budget_continuation_enqueue_failed", status };
}

function isAdmissibleSessionCompactionRotation(
  rotation: Awaited<ReturnType<typeof evaluateTurnBudgetContinuationRotation>>,
  checkpoint: string,
): boolean {
  return rotation.rotate
    && rotation.kind === "session_compaction"
    && readNonEmptyString(rotation.reason) !== null
    && readNonEmptyString(rotation.handoffMarkdown) !== null
    && rotation.handoffArtifact?.version === 1
    && rotation.handoffArtifact.previousSessionId === checkpoint
    && rotation.handoffArtifact.rotationReason === rotation.reason;
}

async function recordContinuationAdmission(input: {
  deps: HeartbeatRetryEnqueueDeps;
  run: RunRow;
  missionId: string | null;
  issueId: string | null;
  cause: string;
  checkpoint: string | null;
  checkpointSnapshot?: TurnBudgetContinuationCheckpoint | null;
  rotationReason?: string | null;
}) {
  return withTxTimeout(input.deps.db, async (tx) => {
    await lockContinuationAdmissionScope(tx as unknown as typeof input.deps.db, {
      companyId: input.run.companyId,
      missionId: input.missionId,
      issueId: input.issueId,
    });
    const locked = await lockParentContinuationDisposition(tx as unknown as typeof input.deps.db, input.run.id);
    if (locked.disposition) return locked.disposition;
    return writeBlockedContinuationDisposition(tx as unknown as typeof input.deps.db, {
      parentRunId: input.run.id,
      parentContext: locked.lockedContext,
      cause: input.cause,
      checkpoint: input.checkpoint,
      checkpointSnapshot: input.checkpointSnapshot ?? null,
      rotationReason: input.rotationReason ?? null,
      now: new Date(),
    });
  });
}

export async function handleTurnBudgetFailureRetry(input: {
  deps: HeartbeatRetryEnqueueDeps;
  run: RunRow;
  agent: AgentRow;
  errorCode: string | null;
  errorMessage: string | null;
  exitCode: number | null;
  overload: boolean;
  checkpoint?: TurnBudgetContinuationCheckpoint | null;
  appendRunEvent: (event: RetryEvent) => Promise<unknown>;
}): Promise<TurnBudgetFailureRetryHandling> {
  const contextSnapshot = parseObject(input.run.contextSnapshot);
  const policy = evaluateHeartbeatFailureAutoRetryPolicy({
    errorCode: input.errorCode,
    sessionIdAfter: input.run.sessionIdAfter,
    contextSnapshot,
  });
  const suppressFallback = policy.action !== "not_applicable";
  if (input.overload || policy.action === "not_applicable") {
    return { continuationQueued: false, suppressFallback };
  }

  if (policy.action === "continue_once") {
    const freshParent = await input.deps.db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, input.run.id))
      .then((rows) => rows[0] ?? null);
    const priorDisposition = readTurnBudgetContinuationDisposition(parseObject(freshParent?.contextSnapshot));
    if (priorDisposition?.outcome === "admitted") {
      return { continuationQueued: true, suppressFallback };
    }
    if (priorDisposition?.outcome === "blocked") {
      return { continuationQueued: false, suppressFallback };
    }
    const issueId = input.run.issueId ?? readNonEmptyString(contextSnapshot.issueId);
    const { missionId } = await retryContext(input.deps.db, input.run.companyId, issueId, contextSnapshot);
    const checkpointSnapshot = input.checkpoint ?? null;
    const checkpoint = readNonEmptyString(checkpointSnapshot?.sessionId);
    let blockedCause: string | null = null;
    let rotationReason: string | null = null;
    if (!checkpoint) {
      blockedCause = TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE;
    } else {
      const rotation = await evaluateTurnBudgetContinuationRotation(input.deps.db, {
        agent: input.agent,
        issueId,
        missionId,
        sessionId: checkpoint,
        currentRunId: input.run.id,
      });
      if (rotation.rotate && !isAdmissibleSessionCompactionRotation(rotation, checkpoint)) {
        blockedCause = TURN_BUDGET_CONTINUATION_WOULD_ROTATE_ERROR_CODE;
        rotationReason = rotation.reason;
      }
    }

    if (blockedCause) {
      const admission = await recordContinuationAdmission({
        deps: input.deps,
        run: input.run,
        missionId,
        issueId,
        cause: blockedCause,
        checkpoint,
        checkpointSnapshot,
        rotationReason,
      });
      if (admission.outcome === "admitted") return { continuationQueued: true, suppressFallback };
      await input.appendRunEvent({
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message: "Run failed - turn budget continuation admission blocked",
        payload: {
          exitCode: input.exitCode,
          errorMessage: input.errorMessage,
          errorCode: input.errorCode,
          reason: blockedCause,
          admission,
        },
      }).catch(() => undefined);
      return { continuationQueued: false, suppressFallback };
    }

    let retryRun: RunRow | null;
    try {
      retryRun = await enqueueProcessLossRetry(input.deps, input.run, input.agent, new Date(), {
        kind: "turn_budget_continuation",
        checkpoint: checkpointSnapshot,
      });
    } catch (error) {
      if (!isTurnBudgetEnqueueRefusal(error)) throw error;
      await input.appendRunEvent({
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message: "Run failed - turn budget continuation enqueue failed",
        payload: {
          exitCode: input.exitCode,
          errorMessage: input.errorMessage,
          errorCode: input.errorCode,
          enqueueError: safeEnqueueError(error),
        },
      }).catch(() => undefined);
      return { continuationQueued: false, suppressFallback };
    }
    if (retryRun) {
      await input.appendRunEvent({
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message: `Run failed (turn budget exhausted) — queued session-resume continuation ${retryRun.id}`,
        payload: {
          exitCode: input.exitCode,
          errorMessage: input.errorMessage,
          retryRunId: retryRun.id,
          continuation: "resume_session",
        },
      }).catch(() => undefined);
    }
    return { continuationQueued: Boolean(retryRun), suppressFallback };
  }

  await input.appendRunEvent({
    eventType: "lifecycle",
    stream: "system",
    level: "warn",
    message: "Run failed - blind automatic retry blocked",
    payload: {
      exitCode: input.exitCode,
      errorMessage: input.errorMessage,
      errorCode: input.errorCode,
      reason: policy.reason,
    },
  }).catch(() => undefined);
  return { continuationQueued: false, suppressFallback };
}
