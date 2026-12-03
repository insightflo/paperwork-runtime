import { and, eq, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  collabMessages,
  collabThreads,
  type Db,
} from "@paperclipai/db";
import {
  exceptionHuddleMetadataSchema,
  type ExceptionHuddleMetadata,
} from "@paperclipai/shared/validators/exception-huddle";
import {
  sweepTimedOutExceptionHuddles,
  type ExceptionHuddleTimeoutChairWakeup,
} from "./exception-huddle-timeout.js";
import { assertExecutableWakeMissionAdmission } from "../heartbeat-workflow-wake.js";
import { logger } from "../../middleware/logger.js";
import { sweepPendingExceptionHuddleDecisions } from "./exception-huddle-decision-executor.js";

interface HuddleMessageRecord {
  companyId: string;
  channelId: string;
  threadId: string;
  messageId: string;
  metadata: Record<string, unknown>;
  huddle: ExceptionHuddleMetadata;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function huddleFingerprint(huddle: ExceptionHuddleMetadata): string {
  const { status: _status, ...identity } = huddle;
  return stableStringify(identity);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutSnapshotFields(record: Record<string, unknown>): Record<string, unknown> {
  const input = { ...record };
  delete input.roundTurns;
  delete input.failureSummary;
  delete input.exceptionHuddle;
  return input;
}

function huddleMetadataInput(value: unknown): unknown {
  if (!isRecord(value)) return undefined;
  const nested = value.exceptionHuddle;
  if (isRecord(nested)) return withoutSnapshotFields(nested);
  if (value.schemaVersion !== "workflow.exception-huddle.v1") return undefined;
  if (!("roundTurns" in value) && !("failureSummary" in value)) return undefined;
  return withoutSnapshotFields(value);
}

function openHuddleSelection(companyId?: string) {
  return and(
    eq(collabThreads.status, "open"),
    sql`coalesce(${collabMessages.metadata}->'exceptionHuddle'->>'schemaVersion', ${collabMessages.metadata}->>'schemaVersion') = ${'workflow.exception-huddle.v1'}`,
    sql`coalesce(${collabMessages.metadata}->'exceptionHuddle'->>'status', ${collabMessages.metadata}->>'status') = ${'open'}`,
    ...(companyId ? [eq(collabThreads.companyId, companyId)] : []),
  );
}

export async function runExceptionHuddleTimeoutSweep(
  db: Db,
  scope: { companyId?: string; now?: Date },
) {
  const now = scope.now ?? new Date();
  const records = new Map<string, HuddleMessageRecord>();
  const transitionedRecords: HuddleMessageRecord[] = [];

  async function listOpenHuddles(): Promise<ExceptionHuddleMetadata[]> {
    const rows = await db.select({
      companyId: collabThreads.companyId,
      channelId: collabThreads.channelId,
      threadId: collabThreads.id,
      messageId: collabMessages.id,
      metadata: collabMessages.metadata,
    }).from(collabThreads)
      .innerJoin(collabMessages, and(
        eq(collabMessages.threadId, collabThreads.id),
        eq(collabMessages.companyId, collabThreads.companyId),
      ))
      .where(openHuddleSelection(scope.companyId));

    const huddles: ExceptionHuddleMetadata[] = [];
    for (const row of rows) {
      const metadata = (row.metadata ?? {}) as Record<string, unknown>;
      const huddle = exceptionHuddleMetadataSchema.parse(huddleMetadataInput(metadata));
      const record: HuddleMessageRecord = {
        companyId: row.companyId,
        channelId: row.channelId,
        threadId: row.threadId,
        messageId: row.messageId,
        metadata,
        huddle,
      };
      records.set(huddleFingerprint(huddle), record);
      huddles.push(huddle);
    }
    return huddles;
  }

  async function markTimedOut(nextState: ExceptionHuddleMetadata): Promise<boolean> {
    const record = records.get(huddleFingerprint(nextState));
    if (!record) return false;
    const metadata = record.metadata.schemaVersion === "workflow.exception-huddle.v1"
      ? { ...record.metadata, ...nextState, exceptionHuddle: nextState }
      : { ...record.metadata, exceptionHuddle: nextState };
    const transitioned = await db.transaction(async (tx) => {
      const updated = await tx.update(collabMessages)
        .set({ metadata })
        .where(and(
          eq(collabMessages.id, record.messageId),
          eq(collabMessages.companyId, record.companyId),
          sql`coalesce(${collabMessages.metadata}->'exceptionHuddle'->>'status', ${collabMessages.metadata}->>'status') = ${'open'}`,
        ))
        .returning({ id: collabMessages.id });
      if (updated.length === 0) return false;
      await tx.insert(collabMessages).values({
        companyId: record.companyId,
        channelId: record.channelId,
        threadId: record.threadId,
        authorType: "system",
        authorId: null,
        actionKind: "message",
        body: `Exception huddle timed out for ${record.huddle.sourceStepId}. Owner chair must submit a structured decision.`,
        expectsReply: false,
      });
      return true;
    });
    if (transitioned) transitionedRecords.push(record);
    return transitioned;
  }

  async function enqueueChairWakeup(wakeup: ExceptionHuddleTimeoutChairWakeup): Promise<void> {
    const record = transitionedRecords.shift();
    if (!record) throw new Error("exception huddle timeout wakeup without a transitioned huddle");
    await db.transaction(async (tx) => {
      await assertExecutableWakeMissionAdmission(tx as unknown as Db, { companyId: record.companyId,
        missionId: record.huddle.missionId, issueId: record.huddle.sourceIssueId, workflowRunId: record.huddle.workflowRunId });
      await tx.insert(agentWakeupRequests).values({
      companyId: record.companyId,
      agentId: wakeup.agentId,
      source: "on_demand",
      triggerDetail: "exception_huddle_timeout",
      reason: wakeup.reason,
      requestedByActorType: "system",
      requestedByActorId: null,
      idempotencyKey: wakeup.idempotencyKey,
      missionId: record.huddle.missionId,
      issueId: record.huddle.sourceIssueId,
      workflowRunId: record.huddle.workflowRunId,
      payload: {
        channelId: record.channelId,
        threadId: record.threadId,
        messageId: record.messageId,
        missionId: record.huddle.missionId,
        workflowRunId: record.huddle.workflowRunId,
        sourceStepId: record.huddle.sourceStepId,
        sourceIssueId: record.huddle.sourceIssueId,
        timeoutAt: record.huddle.timeoutAt,
        },
      }).onConflictDoNothing();
    });
  }

  const timeoutResult = await sweepTimedOutExceptionHuddles({
    listOpenHuddles,
    markTimedOut,
    enqueueChairWakeup,
  }, now);
  let executedDecisions = 0;
  try {
    executedDecisions = await sweepPendingExceptionHuddleDecisions(db, scope, now);
  } catch (err) {
    logger.warn({ err, companyId: scope.companyId }, "exception huddle pending decision sweep failed");
  }
  return executedDecisions > 0 ? { ...timeoutResult, executedDecisions } : timeoutResult;
}
