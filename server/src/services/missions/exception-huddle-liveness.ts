import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { collabMessages, collabThreads, workflowTransitionEvents } from "@paperclipai/db";
import { exceptionHuddleMetadataSchema } from "@paperclipai/shared/validators/exception-huddle";
import type { TerminalBoundaryDb } from "../workflow/run-terminal-boundary-cause.js";

export const EXCEPTION_HUDDLE_DECISION_GRACE_MS = 10 * 60 * 1000;

export interface ActiveExceptionHuddleEvidence {
  threadId: string;
  status: "open" | "timed_out";
  sourceStepId: string;
  deadlineAt: string;
}

const threadPayloadSchema = z.object({ threadId: z.string().uuid() });
const TERMINATED_EXECUTION_EVENTS = [
  "exception_huddle_decision_executed",
  "exception_huddle_decision_execution_failed",
] as const;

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

function extractHuddleMetadataInput(value: unknown): unknown {
  if (!isRecord(value)) return undefined;
  const nested = value.exceptionHuddle;
  if (isRecord(nested)) return withoutSnapshotFields(nested);
  if (value.schemaVersion !== "workflow.exception-huddle.v1") return undefined;
  return withoutSnapshotFields(value);
}

export async function findActiveExceptionHuddlesForRun(
  db: TerminalBoundaryDb,
  input: { companyId: string; workflowRunId: string; now: Date },
): Promise<ActiveExceptionHuddleEvidence[]> {
  const convenedRows = await db
    .select({ payload: workflowTransitionEvents.payload })
    .from(workflowTransitionEvents)
    .where(and(
      eq(workflowTransitionEvents.companyId, input.companyId),
      eq(workflowTransitionEvents.workflowRunId, input.workflowRunId),
      eq(workflowTransitionEvents.eventType, "exception_huddle_convened"),
    ));

  const candidateThreadIds = new Set<string>();
  for (const row of convenedRows) {
    const parsed = threadPayloadSchema.safeParse(row.payload);
    if (parsed.success) candidateThreadIds.add(parsed.data.threadId);
  }
  if (candidateThreadIds.size === 0) return [];

  const terminatedRows = await db
    .select({ payload: workflowTransitionEvents.payload })
    .from(workflowTransitionEvents)
    .where(and(
      eq(workflowTransitionEvents.companyId, input.companyId),
      eq(workflowTransitionEvents.workflowRunId, input.workflowRunId),
      inArray(workflowTransitionEvents.eventType, [...TERMINATED_EXECUTION_EVENTS]),
    ));

  const terminatedThreadIds = new Set<string>();
  for (const row of terminatedRows) {
    const parsed = threadPayloadSchema.safeParse(row.payload);
    if (parsed.success) terminatedThreadIds.add(parsed.data.threadId);
  }

  const remainingThreadIds = [...candidateThreadIds].filter((id) => !terminatedThreadIds.has(id));
  if (remainingThreadIds.length === 0) return [];

  const nowMs = input.now.getTime();
  const active: ActiveExceptionHuddleEvidence[] = [];

  for (const threadId of remainingThreadIds) {
    const [thread] = await db
      .select({ id: collabThreads.id, status: collabThreads.status })
      .from(collabThreads)
      .where(and(eq(collabThreads.companyId, input.companyId), eq(collabThreads.id, threadId)))
      .limit(1);
    if (!thread || thread.status !== "open") continue;

    const messages = await db
      .select({ metadata: collabMessages.metadata })
      .from(collabMessages)
      .where(and(eq(collabMessages.companyId, input.companyId), eq(collabMessages.threadId, threadId)))
      .orderBy(desc(collabMessages.createdAt));

    let parsedHuddle: z.infer<typeof exceptionHuddleMetadataSchema> | null = null;
    for (const msg of messages) {
      const metadataInput = extractHuddleMetadataInput(msg.metadata);
      if (metadataInput === undefined) continue;
      const parsed = exceptionHuddleMetadataSchema.safeParse(metadataInput);
      if (parsed.success) {
        parsedHuddle = parsed.data;
        break;
      }
      // Malformed huddle envelope fails closed (skip rather than deferring forever).
      parsedHuddle = null;
      break;
    }

    if (!parsedHuddle || parsedHuddle.workflowRunId !== input.workflowRunId) continue;
    if (parsedHuddle.status !== "open" && parsedHuddle.status !== "timed_out") continue;

    const timeoutMs = Date.parse(parsedHuddle.timeoutAt);
    if (!Number.isFinite(timeoutMs)) continue;
    const deadlineMs = timeoutMs + EXCEPTION_HUDDLE_DECISION_GRACE_MS;
    if (nowMs >= deadlineMs) continue;

    active.push({
      threadId,
      status: parsedHuddle.status,
      sourceStepId: parsedHuddle.sourceStepId,
      deadlineAt: new Date(deadlineMs).toISOString(),
    });
  }

  return active;
}
