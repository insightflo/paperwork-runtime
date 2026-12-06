import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { activityLog } from "@paperwork/db";
import {
  redactAuditSecrets,
  type EndpointAuditEvent,
  type EndpointAuditListOpts,
  type EndpointAuditOutcome,
  type EndpointAuditStats,
  type EndpointAuditStore,
} from "./endpoint-task-audit.js";

export interface AsyncEndpointAuditStore {
  record(event: EndpointAuditEvent): Promise<EndpointAuditEvent>;
  list(companyId: string, opts?: EndpointAuditListOpts): Promise<EndpointAuditEvent[]>;
  stats(companyId: string): Promise<EndpointAuditStats>;
}
export type EndpointAuditStoreLike = EndpointAuditStore | AsyncEndpointAuditStore;

const ENTITY_TYPE = "personal_endpoint_task";
const ACTION_PREFIX = "endpoint_task.";
const zeroStats = (): EndpointAuditStats => ({ total: 0, enqueued: 0, completed: 0, failed: 0, denied: 0 });
function isOutcome(value: unknown): value is EndpointAuditOutcome {
  return typeof value === "string" && ["enqueued", "completed", "failed", "denied"].includes(value);
}
function outcomeFromAction(action: string): EndpointAuditOutcome | undefined {
  const outcome = action.startsWith(ACTION_PREFIX) ? action.slice(ACTION_PREFIX.length) : undefined;
  return isOutcome(outcome) ? outcome : undefined;
}
function eventFromDetails(details: unknown): EndpointAuditEvent | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const row = details as Record<string, unknown>;
  if (typeof row.id !== "string" || typeof row.companyId !== "string" || typeof row.deviceId !== "string"
    || typeof row.botName !== "string" || typeof row.taskId !== "string" || typeof row.kind !== "string"
    || typeof row.targetPath !== "string" || typeof row.summary !== "string" || !isOutcome(row.outcome)
    || typeof row.createdAtMs !== "number" || !Number.isFinite(row.createdAtMs)) return null;
  if (row.actorId !== undefined && typeof row.actorId !== "string") return null;
  return {
    id: row.id, companyId: row.companyId, deviceId: row.deviceId, botName: row.botName,
    taskId: row.taskId, kind: row.kind, targetPath: row.targetPath, outcome: row.outcome,
    ...(row.actorId === undefined ? {} : { actorId: row.actorId }),
    summary: row.summary, createdAtMs: row.createdAtMs,
  };
}

export function createEndpointAuditDbStore(db: Db): AsyncEndpointAuditStore {
  return {
    async record(event) {
      const stored: EndpointAuditEvent = Object.freeze({ ...event, summary: redactAuditSecrets(event.summary) });
      const details: Record<string, unknown> = { ...stored };
      await db.insert(activityLog).values({
        companyId: stored.companyId,
        actorType: stored.actorId ? "user" : "system",
        actorId: stored.actorId ?? "local_implicit",
        action: `${ACTION_PREFIX}${stored.outcome}`,
        entityType: ENTITY_TYPE,
        entityId: stored.deviceId,
        details,
      });
      return stored;
    },
    async list(companyId, opts) {
      const rows = await db.select({ details: activityLog.details }).from(activityLog)
        .where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, ENTITY_TYPE),
          opts?.deviceId === undefined ? undefined : eq(activityLog.entityId, opts.deviceId),
        ))
        .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
        .limit(opts?.limit ?? 50);
      return rows.map((row) => eventFromDetails(row.details))
        .filter((event): event is EndpointAuditEvent => event !== null);
    },
    async stats(companyId) {
      const rows = await db.select({ action: activityLog.action, count: sql<number>`count(*)::int` })
        .from(activityLog)
        .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, ENTITY_TYPE)))
        .groupBy(activityLog.action);
      const stats = zeroStats();
      for (const row of rows) {
        const outcome = outcomeFromAction(row.action);
        if (!outcome) continue;
        const count = Number(row.count);
        stats.total += count;
        stats[outcome] += count;
      }
      return stats;
    },
  };
}

export async function recordEndpointAdminActivity(db: Db, input: {
  companyId: string; deviceId: string; action: string; actorId?: string; details?: Record<string, unknown>;
}): Promise<void> {
  await db.insert(activityLog).values({
    companyId: input.companyId,
    actorType: input.actorId ? "user" : "system",
    actorId: input.actorId ?? "local_implicit",
    action: input.action,
    entityType: "personal_endpoint_bot",
    entityId: input.deviceId,
    details: input.details ?? null,
  });
}
