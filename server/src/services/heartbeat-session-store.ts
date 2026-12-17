import { and, eq } from "drizzle-orm";
import { agentRuntimeState, agentTaskSessions, agents } from "@paperwork/db";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import {
  getAdapterSessionCodec,
  normalizeSessionParams,
  truncateDisplayId,
} from "./heartbeat-session-state.js";
import {
  resolveSessionUsageDelta,
  usageAdapterReportsSessionCumulativeTotals,
  type UsageTotals,
} from "./heartbeat-usage-totals.js";
import { getLatestRawUsageForSession } from "./heartbeat-retry-context.js";
import type { HeartbeatSessionDeps } from "./heartbeat-runtime-deps.js";

export function createHeartbeatSessionStore(deps: HeartbeatSessionDeps) {
  const { db, resolveMissionSessionAuthority } = deps;

  async function getRuntimeState(agentId: string) {
    return db
      .select()
      .from(agentRuntimeState)
      .where(eq(agentRuntimeState.agentId, agentId))
      .then((rows) => rows[0] ?? null);
  }

  async function getTaskSession(
    companyId: string,
    agentId: string,
    adapterType: string,
    taskKey: string,
  ) {
    return db
      .select()
      .from(agentTaskSessions)
      .where(
        and(
          eq(agentTaskSessions.companyId, companyId),
          eq(agentTaskSessions.agentId, agentId),
          eq(agentTaskSessions.adapterType, adapterType),
          eq(agentTaskSessions.taskKey, taskKey),
        ),
      )
      .then((rows) => rows[0] ?? null);
  }

  async function resolveNormalizedUsageForSession(input: {
    companyId: string;
    agentId: string;
    runId: string;
    sessionId: string | null;
    rawUsage: UsageTotals | null;
    adapterType: string | null;
  }) {
    const { companyId, agentId, runId, sessionId, rawUsage, adapterType } = input;
    if (!sessionId || !rawUsage || !usageAdapterReportsSessionCumulativeTotals(adapterType)) {
      return {
        normalizedUsage: rawUsage,
        previousRawUsage: null as UsageTotals | null,
        derivedFromSessionTotals: false,
      };
    }

    const previousRawUsage = await getLatestRawUsageForSession(db, companyId, agentId, sessionId, {
      excludeRunId: runId,
    });
    return resolveSessionUsageDelta(rawUsage, previousRawUsage, adapterType);
  }

  async function resolveSessionBeforeForWakeup(
    agent: typeof agents.$inferSelect,
    taskKey: string | null,
    opts?: { missionId?: string | null },
  ) {
    const codec = getAdapterSessionCodec(agent.adapterType);
    if (taskKey) {
      const existingTaskSession = await getTaskSession(
        agent.companyId,
        agent.id,
        agent.adapterType,
        taskKey,
      );
      const parsedParams = normalizeSessionParams(
        codec.deserialize(existingTaskSession?.sessionParamsJson ?? null),
      );
      const taskSessionId = truncateDisplayId(
        existingTaskSession?.sessionDisplayId ??
          (codec.getDisplayId ? codec.getDisplayId(parsedParams) : null) ??
          readNonEmptyString(parsedParams?.sessionId),
      );

      if (opts?.missionId) {
        const authority = await resolveMissionSessionAuthority({
          agent,
          missionId: opts.missionId,
          adapterType: agent.adapterType,
          taskSessionDisplayId: taskSessionId,
          taskSessionLegacySessionId: readNonEmptyString(parsedParams?.sessionId),
        });
        return truncateDisplayId(authority.decision.preferredSessionId);
      }

      return taskSessionId;
    }

    if (opts?.missionId) {
      const authority = await resolveMissionSessionAuthority({
        agent,
        missionId: opts.missionId,
        adapterType: agent.adapterType,
      });
      return truncateDisplayId(authority.decision.preferredSessionId);
    }

    const runtimeForRun = await getRuntimeState(agent.id);
    return runtimeForRun?.sessionId ?? null;
  }

  async function upsertTaskSession(input: {
    companyId: string;
    agentId: string;
    adapterType: string;
    taskKey: string;
    sessionParamsJson: Record<string, unknown> | null;
    sessionDisplayId: string | null;
    lastRunId: string | null;
    lastError: string | null;
  }) {
    const existing = await getTaskSession(
      input.companyId,
      input.agentId,
      input.adapterType,
      input.taskKey,
    );
    if (existing) {
      return db
        .update(agentTaskSessions)
        .set({
          sessionParamsJson: input.sessionParamsJson,
          sessionDisplayId: input.sessionDisplayId,
          lastRunId: input.lastRunId,
          lastError: input.lastError,
          updatedAt: new Date(),
        })
        .where(eq(agentTaskSessions.id, existing.id))
        .returning()
        .then((rows) => rows[0] ?? null);
    }

    return db
      .insert(agentTaskSessions)
      .values({
        companyId: input.companyId,
        agentId: input.agentId,
        adapterType: input.adapterType,
        taskKey: input.taskKey,
        sessionParamsJson: input.sessionParamsJson,
        sessionDisplayId: input.sessionDisplayId,
        lastRunId: input.lastRunId,
        lastError: input.lastError,
      })
      .returning()
      .then((rows) => rows[0] ?? null);
  }

  async function clearTaskSessions(
    companyId: string,
    agentId: string,
    opts?: { taskKey?: string | null; adapterType?: string | null },
  ) {
    const conditions = [
      eq(agentTaskSessions.companyId, companyId),
      eq(agentTaskSessions.agentId, agentId),
    ];
    if (opts?.taskKey) {
      conditions.push(eq(agentTaskSessions.taskKey, opts.taskKey));
    }
    if (opts?.adapterType) {
      conditions.push(eq(agentTaskSessions.adapterType, opts.adapterType));
    }

    return db
      .delete(agentTaskSessions)
      .where(and(...conditions))
      .returning()
      .then((rows) => rows.length);
  }

  async function ensureRuntimeState(agent: typeof agents.$inferSelect) {
    const existing = await getRuntimeState(agent.id);
    if (existing) return existing;

    return db
      .insert(agentRuntimeState)
      .values({
        agentId: agent.id,
        companyId: agent.companyId,
        adapterType: agent.adapterType,
        stateJson: {},
      })
      .returning()
      .then((rows) => rows[0]);
  }

  return {
    getRuntimeState,
    getTaskSession,
    ensureRuntimeState,
    upsertTaskSession,
    clearTaskSessions,
    resolveNormalizedUsageForSession,
    resolveSessionBeforeForWakeup,
  };
}
