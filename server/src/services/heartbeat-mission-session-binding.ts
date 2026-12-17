import { logger } from "../middleware/logger.js";
import { missionSessionStore } from "./sessions/mission-session-store.js";
import {
  buildMissionSessionSecretName,
  isRecoverableMissionSessionSecretReadError,
  resolveMissionSessionAuthorityDecision,
  type MissionSessionAuthorityDecision,
} from "./heartbeat-session-state.js";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import { agents } from "@paperwork/db";
import type { HeartbeatRuntimeDeps } from "./heartbeat-runtime-deps.js";

export function createHeartbeatMissionSessionBinding(
  deps: Pick<HeartbeatRuntimeDeps, "db" | "secretsSvc">,
) {
  const { db, secretsSvc } = deps;

  async function ensureMissionSessionBinding(input: {
    agent: typeof agents.$inferSelect;
    missionId: string;
    adapterType: string;
    seedSessionId?: string | null;
  }) {
    const seedSessionId = readNonEmptyString(input.seedSessionId);
    const secretName = buildMissionSessionSecretName({
      missionId: input.missionId,
      agentId: input.agent.id,
      adapterType: input.adapterType,
    });
    let secret = await secretsSvc.getByName(input.agent.companyId, secretName);

    if (!secret) {
      secret = await secretsSvc.create(
        input.agent.companyId,
        {
          name: secretName,
          provider: "local_encrypted",
          value: seedSessionId ?? "",
          description: `Mission session binding for mission ${input.missionId}`,
        },
        { agentId: input.agent.id },
      );
    }

    const store = missionSessionStore(db);
    const { session } = await store.getOrCreate({
      missionId: input.missionId,
      agentId: input.agent.id,
      companyId: input.agent.companyId,
      sessionSecretId: secret.id,
      adapterType: input.adapterType,
    });

    let sessionId: string | null;
    try {
      sessionId = readNonEmptyString(
        await secretsSvc.resolveSecretValue(input.agent.companyId, session.sessionSecretId, "latest"),
      );
    } catch (err) {
      if (!isRecoverableMissionSessionSecretReadError(err)) throw err;
      const resetValue = seedSessionId ?? "";
      logger.warn(
        { err, missionId: input.missionId, agentId: input.agent.id, sessionSecretId: session.sessionSecretId },
        "mission session secret could not be read; resetting session binding",
      );
      await secretsSvc.rotate(
        session.sessionSecretId,
        { value: resetValue },
        { agentId: input.agent.id },
      );
      sessionId = readNonEmptyString(resetValue);
    }

    if (!sessionId && seedSessionId) {
      await secretsSvc.rotate(
        session.sessionSecretId,
        { value: seedSessionId },
        { agentId: input.agent.id },
      );
      sessionId = seedSessionId;
    }

    return { session, sessionId };
  }

  async function resolveMissionSessionAuthority(input: {
    agent: typeof agents.$inferSelect;
    missionId: string | null;
    adapterType: string;
    taskSessionDisplayId?: string | null;
    taskSessionLegacySessionId?: string | null;
    runtimeSessionId?: string | null;
    resetTaskSession?: boolean;
  }): Promise<{
    decision: MissionSessionAuthorityDecision;
    missionSessionBinding: Awaited<ReturnType<typeof ensureMissionSessionBinding>> | null;
  }> {
    const baseDecision = resolveMissionSessionAuthorityDecision({
      missionId: input.missionId,
      taskSessionDisplayId: input.taskSessionDisplayId,
      taskSessionLegacySessionId: input.taskSessionLegacySessionId,
      runtimeSessionId: input.runtimeSessionId,
      resetTaskSession: input.resetTaskSession,
    });

    if (!baseDecision.missionKnown || !input.missionId) {
      return {
        decision: baseDecision,
        missionSessionBinding: null,
      };
    }

    const missionSessionBinding = await ensureMissionSessionBinding({
      agent: input.agent,
      missionId: input.missionId,
      adapterType: input.adapterType,
      seedSessionId: baseDecision.compatibilitySeedSessionId,
    });

    return {
      decision: {
        ...baseDecision,
        preferredSessionId: missionSessionBinding.sessionId,
      },
      missionSessionBinding,
    };
  }

  async function persistMissionSessionBinding(input: {
    agent: typeof agents.$inferSelect;
    sessionSecretId: string;
    sessionId: string | null;
  }) {
    const nextValue = input.sessionId ?? "";
    let currentValue: string | null;
    try {
      currentValue = await secretsSvc.resolveSecretValue(
        input.agent.companyId,
        input.sessionSecretId,
        "latest",
      );
    } catch (err) {
      if (!isRecoverableMissionSessionSecretReadError(err)) throw err;
      logger.warn(
        { err, agentId: input.agent.id, sessionSecretId: input.sessionSecretId },
        "mission session secret could not be read before persist; rotating replacement value",
      );
      currentValue = null;
    }
    if (currentValue === nextValue) return;
    await secretsSvc.rotate(
      input.sessionSecretId,
      { value: nextValue },
      { agentId: input.agent.id },
    );
  }

  return {
    resolveMissionSessionAuthority,
    persistMissionSessionBinding,
  };
}
