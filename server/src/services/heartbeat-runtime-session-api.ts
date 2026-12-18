import { and, desc, eq } from "drizzle-orm";
import { agentRuntimeState, agentTaskSessions, agents, missionSessions, type Db } from "@paperwork/db";
import { notFound } from "../errors.js";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import type { HeartbeatSecretsService } from "./heartbeat-runtime-deps.js";

type AgentRow = typeof agents.$inferSelect;
type RuntimeStateRow = typeof agentRuntimeState.$inferSelect;

export type HeartbeatRuntimeSessionApiDeps = {
  db: Db;
  getAgent: (agentId: string) => Promise<AgentRow | null>;
  readRuntimeState: (agentId: string) => Promise<RuntimeStateRow | null>;
  ensureRuntimeState: (agent: AgentRow) => Promise<RuntimeStateRow>;
  clearTaskSessions: (companyId: string, agentId: string,
    opts?: { taskKey?: string | null; adapterType?: string | null }) => Promise<number>;
  secretsSvc: Pick<HeartbeatSecretsService, "resolveSecretValue">;
};

export function createHeartbeatRuntimeSessionApi(deps: HeartbeatRuntimeSessionApiDeps) {
  const { db, getAgent, readRuntimeState, ensureRuntimeState, clearTaskSessions, secretsSvc } = deps;

  async function getRuntimeState(agentId: string) {
    const state = await readRuntimeState(agentId);
    const agent = await getAgent(agentId);
    if (!agent) return null;
    const ensured = state ?? (await ensureRuntimeState(agent));
    const latestTaskSession = await db
      .select()
      .from(agentTaskSessions)
      .where(and(eq(agentTaskSessions.companyId, agent.companyId), eq(agentTaskSessions.agentId, agent.id)))
      .orderBy(desc(agentTaskSessions.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    const activeMissionSessions = await db
      .select()
      .from(missionSessions)
      .where(
        and(
          eq(missionSessions.companyId, agent.companyId),
          eq(missionSessions.agentId, agent.id),
          eq(missionSessions.status, "active"),
        ),
      )
      .orderBy(desc(missionSessions.lastActiveAt), desc(missionSessions.createdAt));
    const latestMissionSession = activeMissionSessions[0] ?? null;
    const latestMissionSessionId = latestMissionSession
      ? await secretsSvc
          .resolveSecretValue(agent.companyId, latestMissionSession.sessionSecretId, "latest")
          .catch(() => null)
      : null;
    const sessionAuthority =
      activeMissionSessions.length > 0
        ? "mission_session"
        : latestTaskSession?.sessionDisplayId
          ? "task_session"
          : ensured.sessionId
            ? "runtime_state"
            : "none";

    return {
      ...ensured,
      sessionDisplayId: latestMissionSessionId ?? latestTaskSession?.sessionDisplayId ?? ensured.sessionId,
      sessionParamsJson: sessionAuthority === "task_session" ? (latestTaskSession?.sessionParamsJson ?? null) : null,
      sessionAuthority,
      activeMissionSessionCount: activeMissionSessions.length,
      latestMissionSession: latestMissionSession
        ? {
            missionId: latestMissionSession.missionId,
            sessionId: latestMissionSessionId,
            lastActiveAt: latestMissionSession.lastActiveAt,
            runCount: latestMissionSession.runCount,
          }
        : null,
    };
  }

  async function listTaskSessions(agentId: string) {
    const agent = await getAgent(agentId);
    if (!agent) throw notFound("Agent not found");

    return db
      .select()
      .from(agentTaskSessions)
      .where(and(eq(agentTaskSessions.companyId, agent.companyId), eq(agentTaskSessions.agentId, agentId)))
      .orderBy(desc(agentTaskSessions.updatedAt), desc(agentTaskSessions.createdAt));
  }

  async function resetRuntimeSession(agentId: string, opts?: { taskKey?: string | null }) {
    const agent = await getAgent(agentId);
    if (!agent) throw notFound("Agent not found");
    await ensureRuntimeState(agent);
    const taskKey = readNonEmptyString(opts?.taskKey);
    const clearedTaskSessions = await clearTaskSessions(
      agent.companyId,
      agent.id,
      taskKey ? { taskKey, adapterType: agent.adapterType } : undefined,
    );
    const runtimePatch: Partial<typeof agentRuntimeState.$inferInsert> = {
      sessionId: null,
      lastError: null,
      updatedAt: new Date(),
    };
    if (!taskKey) {
      runtimePatch.stateJson = {};
    }

    const updated = await db
      .update(agentRuntimeState)
      .set(runtimePatch)
      .where(eq(agentRuntimeState.agentId, agentId))
      .returning()
      .then((rows) => rows[0] ?? null);

    if (!updated) return null;
    return {
      ...updated,
      sessionDisplayId: null,
      sessionParamsJson: null,
      clearedTaskSessions,
    };
  }

  return { getRuntimeState, listTaskSessions, resetRuntimeSession };
}
