import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authUsers, companyMemberships, instanceUserRoles } from "@paperclipai/db";
import { PLUGIN_EVENT_TYPES, type PluginEventType } from "@paperclipai/shared";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { publishLiveEvent } from "./live-events.js";
import { logger } from "../middleware/logger.js";
import type { PluginEventBus } from "./plugin-event-bus.js";
import { insertActivityRecord, redactActivityDetails } from "./activity-log-records.js";

const PLUGIN_EVENT_SET: ReadonlySet<string> = new Set(PLUGIN_EVENT_TYPES);
const LOCAL_BOARD_ACTOR_IDS = new Set(["local-board", "board"]);

export function isLocalBoardActorId(userId: string | null | undefined): boolean {
  return Boolean(userId && LOCAL_BOARD_ACTOR_IDS.has(userId));
}

/**
 * Resolve display names for user actorIds scoped strictly to `companyId`
 * (company members + `instance_admin`). Local-implicit `"local-board"` / `"board"`
 * map directly to `"Board"` with zero DB lookups; cross-company users are never leaked.
 */
export async function resolveCompanyUserDisplayNames(
  db: Db,
  companyId: string,
  userIds: Iterable<string | null | undefined>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const lookupIds = new Set<string>();
  for (const raw of userIds) {
    if (!raw || !raw.trim()) continue;
    if (LOCAL_BOARD_ACTOR_IDS.has(raw)) {
      result.set(raw, "Board");
      continue;
    }
    lookupIds.add(raw);
  }
  if (lookupIds.size === 0 || typeof (db as { select?: unknown })?.select !== "function") {
    return result;
  }

  const memberRows = await db
    .select({ id: authUsers.id, name: authUsers.name })
    .from(authUsers)
    .innerJoin(
      companyMemberships,
      and(
        eq(companyMemberships.principalId, authUsers.id),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.companyId, companyId),
      ),
    )
    .where(inArray(authUsers.id, Array.from(lookupIds)));
  for (const row of memberRows) {
    const trimmed = row.name?.trim();
    if (trimmed) result.set(row.id, trimmed);
  }

  const remainingIds = Array.from(lookupIds).filter((id) => !result.has(id));
  if (remainingIds.length > 0) {
    const adminRows = await db
      .select({ id: authUsers.id, name: authUsers.name })
      .from(authUsers)
      .innerJoin(
        instanceUserRoles,
        and(eq(instanceUserRoles.userId, authUsers.id), eq(instanceUserRoles.role, "instance_admin")),
      )
      .where(inArray(authUsers.id, remainingIds));
    for (const row of adminRows) {
      const trimmed = row.name?.trim();
      if (trimmed) result.set(row.id, trimmed);
    }
  }

  return result;
}

export async function resolveCompanyUserDisplayName(
  db: Db,
  companyId: string,
  userId: string | null | undefined,
): Promise<string | null> {
  if (!userId || !userId.trim()) return null;
  const names = await resolveCompanyUserDisplayNames(db, companyId, [userId]);
  return names.get(userId) ?? null;
}

let _pluginEventBus: PluginEventBus | null = null;

/** Wire the plugin event bus so domain events are forwarded to plugins. */
export function setPluginEventBus(bus: PluginEventBus): void {
  if (_pluginEventBus) {
    logger.warn("setPluginEventBus called more than once, replacing existing bus");
  }
  _pluginEventBus = bus;
}

export interface LogActivityInput {
  companyId: string;
  actorType: "agent" | "user" | "system";
  actorId: string;
  actorName?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  agentId?: string | null;
  runId?: string | null;
  details?: Record<string, unknown> | null;
}

export async function logActivity(db: Db, input: LogActivityInput) {
  const redactedDetails = await redactActivityDetails(db, input.details);
  // [T3 추출] insert 는 DB 전용 insertActivityRecord(트랜잭션 안에서도 안전)가 담당한다.
  await insertActivityRecord(db, input, { redactedDetails });

  const explicitActorName = input.actorName?.trim() || null;
  const actorName = explicitActorName ?? (
    input.actorType === "user"
      ? await resolveCompanyUserDisplayName(db, input.companyId, input.actorId).catch(() => null)
      : null
  );

  publishLiveEvent({
    companyId: input.companyId,
    type: "activity.logged",
    payload: {
      actorType: input.actorType,
      actorId: input.actorId,
      ...(actorName ? { actorName } : {}),
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      agentId: input.agentId ?? null,
      runId: input.runId ?? null,
      details: redactedDetails,
    },
  });

  if (_pluginEventBus && PLUGIN_EVENT_SET.has(input.action)) {
    const event: PluginEvent = {
      eventId: randomUUID(),
      eventType: input.action as PluginEventType,
      occurredAt: new Date().toISOString(),
      actorId: input.actorId,
      actorType: input.actorType,
      entityId: input.entityId,
      entityType: input.entityType,
      companyId: input.companyId,
      payload: {
        ...redactedDetails,
        agentId: input.agentId ?? null,
        runId: input.runId ?? null,
      },
    };
    void _pluginEventBus.emit(event).then(({ errors }) => {
      for (const { pluginId, error } of errors) {
        logger.warn({ pluginId, eventType: event.eventType, err: error }, "plugin event handler failed");
      }
    }).catch(() => {});
  }
}
