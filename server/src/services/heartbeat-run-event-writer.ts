// server/src/services/heartbeat-run-event-writer.ts
//
// [파일 목적] heartbeat.ts L677-L925(추출 시점)의 run-event/evidence writer 함수군 — 동작 무변경.
import { isDeepStrictEqual } from "node:util";
import { and, eq, not, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperwork/db";
import { redactCurrentUserText, redactCurrentUserValue, type CurrentUserRedactionOptions } from "../log-redaction.js";
import { publishLiveEvent } from "./live-events.js";
import { publishHeartbeatRunStatus } from "./heartbeat-agent-cancellation.js";
import { notifyHeartbeatRunTerminalObservability, recordHeartbeatQueueTransitionEvent, setHeartbeatRunStatus } from "./heartbeat-queue-lifecycle.js";
import { isTerminalHeartbeatRunStatus } from "./heartbeat-run-status.js";
import { DETACHED_PROCESS_ERROR_CODE } from "./heartbeat-process-liveness.js";

export function createHeartbeatRunEventWriter(deps: {
  db: Db;
  getCurrentUserRedactionOptions: () => Promise<CurrentUserRedactionOptions>;
}) {
  const { db, getCurrentUserRedactionOptions } = deps;

  async function setRunStatus(
    runId: string,
    status: string,
    patch?: Partial<typeof heartbeatRuns.$inferInsert>,
    opts?: { expectedStatuses?: string[]; expectedRun?: typeof heartbeatRuns.$inferSelect; deferLiveEvent?: boolean },
  ) {
    return setHeartbeatRunStatus(db, runId, status, patch, opts);
  }

  function deferRunStatusPublish(run: typeof heartbeatRuns.$inferSelect | null, getFlags: () => { autoRetryScheduled?: boolean; fallbackScheduled?: boolean }) {
    let published = false;
    return () => {
      if (published || !run) return;
      published = true;
      const { autoRetryScheduled = false, fallbackScheduled = false } = getFlags();
      publishHeartbeatRunStatus(publishLiveEvent, run, { willRetry: autoRetryScheduled || fallbackScheduled, autoRetryScheduled, fallbackScheduled });
    };
  }

  // Evidence-only backfill for runs that were terminalized externally
  // (finalizeLinkedRunsForIssueStatus / cancel / reap) while their adapter was
  // still executing. Writes only evidence columns; never touches status,
  // finishedAt, error, or errorCode, and emits no terminal events (the
  // external finalizer already recorded those). See the completion path in
  // runHeartbeat where this is used.
  async function backfillTerminalRunEvidence(
    runId: string,
    evidence: Partial<Pick<
      typeof heartbeatRuns.$inferInsert,
      | "exitCode" | "signal" | "usageJson" | "resultJson" | "sessionIdAfter"
      | "stdoutExcerpt" | "stderrExcerpt" | "logBytes" | "logSha256" | "logCompressed"
    >>,
    contextSnapshotPatch?: Record<string, unknown>,
  ) {
    const updated = await db.update(heartbeatRuns).set({ ...evidence, updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId)).returning().then((rows) => rows[0] ?? null);
    notifyHeartbeatRunTerminalObservability(updated, contextSnapshotPatch ? { contextSnapshotPatch } : undefined);
    return updated;
  }

  /** Fill only missing actual-result evidence on the same exact owner/attempt. */
  async function preserveActualRunEvidence(run: typeof heartbeatRuns.$inferSelect,
    evidence: Partial<Pick<typeof heartbeatRuns.$inferInsert,
      | "exitCode" | "signal" | "usageJson" | "resultJson" | "sessionIdAfter"
      | "stdoutExcerpt" | "stderrExcerpt" | "logBytes" | "logSha256" | "logCompressed">>): Promise<boolean> {
    const result = await db.transaction(async tx => {
      const [current] = await tx.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId))).for("no key update");
      if (!current || current.agentId !== run.agentId || current.issueId !== run.issueId
        || current.wakeupRequestId !== run.wakeupRequestId || current.workflowStepRunId !== run.workflowStepRunId
        || current.workflowExecutionGeneration !== run.workflowExecutionGeneration
        || current.executionScopeKind !== run.executionScopeKind || current.executionEpoch !== run.executionEpoch
        || current.executionToken !== run.executionToken || current.executorOwnerId !== run.executorOwnerId
        || current.executorOwnerLeaseEpoch !== run.executorOwnerLeaseEpoch
        || current.executorOwnerLeaseToken !== run.executorOwnerLeaseToken || current.retryOfRunId !== run.retryOfRunId
        || current.processLossRetryCount !== run.processLossRetryCount) return { preserved: false, updatedRun: null };
      const patch: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(evidence)) {
        if (value === undefined) continue;
        const existing = current[key as keyof typeof current];
        const unfinalizedCompression = key === "logCompressed" && existing === false && value === true && current.logBytes === null && current.logSha256 === null; // unfinalized default false -> compressed true
        if (existing === null || existing === undefined) {
          if (value !== null) patch[key] = value;
        } else if (unfinalizedCompression) patch[key] = value;
        else if (!isDeepStrictEqual(existing, value)) return { preserved: false, updatedRun: null };
      }
      if (Object.keys(patch).length === 0) return { preserved: true, updatedRun: null };
      const rows = await tx.update(heartbeatRuns).set({ ...patch, updatedAt: new Date() })
        .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId))).returning();
      return { preserved: rows.length === 1, updatedRun: rows[0] ?? null };
    });
    if (result.updatedRun && isTerminalHeartbeatRunStatus(result.updatedRun.status)) notifyHeartbeatRunTerminalObservability(result.updatedRun);
    return result.preserved;
  }

  async function setWakeupStatus(
    wakeupRequestId: string | null | undefined,
    status: string,
    patch?: Partial<typeof agentWakeupRequests.$inferInsert>,
  ) {
    if (!wakeupRequestId) return;
    await db
      .update(agentWakeupRequests)
      .set({ status, ...patch, updatedAt: new Date() })
      .where(and(eq(agentWakeupRequests.id, wakeupRequestId), status === "cancelled"
        ? undefined : not(eq(agentWakeupRequests.status, "cancelled"))));
  }

  // [Task 6C] queue/run 상태전이를 workflow_transition_events 에 mirror (append-only).
  // 기존 경로 제거/교체 없이 event 만 추가. unique index (company_id, idempotency_key) 로 중복 방지.
  async function recordQueueTransitionEvent(input: {
    companyId: string;
    missionId?: string | null;
    issueId?: string | null;
    wakeupRequestId?: string | null;
    heartbeatRunId?: string | null;
    workflowRunId?: string | null;
    workflowStepRunId?: string | null;
    eventType: string;
    layer: string;
    decision?: string | null;
    reason?: string | null;
    reasonCode?: string | null;
    idempotencyKey: string;
    payload?: Record<string, unknown>;
  }) {
    await recordHeartbeatQueueTransitionEvent(db, input);
  }

  async function appendRunEvent(
    run: typeof heartbeatRuns.$inferSelect,
    seq: number,
    event: {
      eventType: string;
      stream?: "system" | "stdout" | "stderr";
      level?: "info" | "warn" | "error";
      color?: string;
      message?: string;
      payload?: Record<string, unknown>;
    },
  ) {
    const currentUserRedactionOptions = await getCurrentUserRedactionOptions();
    const sanitizedMessage = event.message
      ? redactCurrentUserText(event.message, currentUserRedactionOptions)
      : event.message;
    const sanitizedPayload = event.payload
      ? redactCurrentUserValue(event.payload, currentUserRedactionOptions)
      : event.payload;

    await db.insert(heartbeatRunEvents).values({
      companyId: run.companyId,
      runId: run.id,
      agentId: run.agentId,
      seq,
      eventType: event.eventType,
      stream: event.stream,
      level: event.level,
      color: event.color,
      message: sanitizedMessage,
      payload: sanitizedPayload,
    });

    publishLiveEvent({
      companyId: run.companyId,
      type: "heartbeat.run.event",
      payload: {
        runId: run.id,
        agentId: run.agentId,
        seq,
        eventType: event.eventType,
        stream: event.stream ?? null,
        level: event.level ?? null,
        color: event.color ?? null,
        message: sanitizedMessage ?? null,
        payload: sanitizedPayload ?? null,
      },
    });
  }

  /**
   * Audit a broad-scan block or hook intercept as a redacted run event.
   * Preflight/runtime blocks throw; runtime_hook intercepts are audit-only
   * (the run continues — the synthetic output is for operator visibility,
   * not the agent LLM). F6: runtime_hook uses a distinct eventType so
   * "blocked" vs "intercepted" is observable. Payload is sanitized by
   * appendRunEvent. Non-fatal: a DB failure here must not mask the caller.
   */
  async function appendBroadScanBlockEvent(
    run: typeof heartbeatRuns.$inferSelect,
    seq: number,
    details: {
      reason: string;
      errorCode: string;
      phase: "preflight" | "runtime" | "runtime_flush" | "runtime_hook";
      stream?: "stdout" | "stderr";
      matchedCommand?: string | null;
      matchedPhrase?: string | null;
      line?: string;
    },
  ): Promise<void> {
    const eventType =
      details.phase === "runtime_hook"
        ? "guard.broad_scan_intercepted"
        : "guard.broad_scan_blocked";
    try {
      await appendRunEvent(run, seq, {
        eventType,
        stream: details.stream ?? "system",
        level: "warn",
        message: details.reason,
        payload: {
          errorCode: details.errorCode,
          phase: details.phase,
          matchedCommand: details.matchedCommand ?? null,
          matchedPhrase: details.matchedPhrase ?? null,
          line: details.line ?? null,
        },
      });
    } catch {
      // Non-fatal: the original broad-scan guard error must still surface.
    }
  }

  async function nextRunEventSeq(runId: string) {
    const [row] = await db
      .select({ maxSeq: sql<number | null>`max(${heartbeatRunEvents.seq})` })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    return Number(row?.maxSeq ?? 0) + 1;
  }

  async function persistRunProcessMetadata(
    runId: string,
    meta: { pid: number; startedAt: string },
  ) {
    const startedAt = new Date(meta.startedAt);
    return db
      .update(heartbeatRuns)
      .set({
        processPid: meta.pid,
        processStartedAt: Number.isNaN(startedAt.getTime()) ? new Date() : startedAt,
        updatedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, runId))
      .returning()
      .then((rows) => rows[0] ?? null);
  }

  async function clearDetachedRunWarning(runId: string) {
    const updated = await db
      .update(heartbeatRuns)
      .set({
        error: null,
        errorCode: null,
        updatedAt: new Date(),
      })
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.errorCode, DETACHED_PROCESS_ERROR_CODE)))
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!updated) return null;

    await appendRunEvent(updated, await nextRunEventSeq(updated.id), {
      eventType: "lifecycle",
      stream: "system",
      level: "info",
      message: "Detached child process reported activity; cleared detached warning",
    });
    return updated;
  }

  return {
    setRunStatus,
    deferRunStatusPublish,
    backfillTerminalRunEvidence,
    preserveActualRunEvidence,
    setWakeupStatus,
    recordQueueTransitionEvent,
    appendRunEvent,
    appendBroadScanBlockEvent,
    nextRunEventSeq,
    persistRunProcessMetadata,
    clearDetachedRunWarning,
  };
}
