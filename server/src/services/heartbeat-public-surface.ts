import { and, asc, desc, eq, gt } from "drizzle-orm";
import { agents, heartbeatRunEvents, heartbeatRuns, type Db } from "@paperwork/db";
import { notFound } from "../errors.js";
import { redactCurrentUserText, type CurrentUserRedactionOptions } from "../log-redaction.js";
import { clampRunListLimit, heartbeatRunListColumns } from "./heartbeat-bounded-reads.js";
import { parseHeartbeatPolicy } from "./heartbeat-concurrency-limit.js";
import { lifecycleActiveClause, lifecycleInFlightClause } from "./heartbeat-finalization/lifecycle-active.js";
import { summarizeHeartbeatRunResultJson } from "./heartbeat-run-summary.js";
import type { RunLogStore } from "./run-log-store.js";
import type { WakeupOptions } from "./heartbeat-wake-context.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;

export type HeartbeatPublicSurfaceDeps = {
  db: Db;
  getRun: (runId: string) => Promise<HeartbeatRun | null>;
  runLogStore: RunLogStore;
  getCurrentUserRedactionOptions: () => Promise<CurrentUserRedactionOptions>;
  enqueueWakeup: (agentId: string, opts?: WakeupOptions) => Promise<HeartbeatRun | null>;
};

export function createHeartbeatPublicSurface(deps: HeartbeatPublicSurfaceDeps) {
  const { db, getRun, runLogStore, getCurrentUserRedactionOptions, enqueueWakeup } = deps;

  return {
    list: async (companyId: string, agentId?: string, limit?: number) => {
      const effectiveLimit = clampRunListLimit(limit);
      const rows = await db
        .select(heartbeatRunListColumns)
        .from(heartbeatRuns)
        .where(
          agentId
            ? and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId))
            : eq(heartbeatRuns.companyId, companyId),
        )
        .orderBy(desc(heartbeatRuns.createdAt))
        .limit(effectiveLimit);

      return rows.map((row) => ({
        ...row,
        resultJson: summarizeHeartbeatRunResultJson(row.resultJson),
      }));
    },

    listEvents: (runId: string, afterSeq = 0, limit = 200) =>
      db
        .select()
        .from(heartbeatRunEvents)
        .where(and(eq(heartbeatRunEvents.runId, runId), gt(heartbeatRunEvents.seq, afterSeq)))
        .orderBy(asc(heartbeatRunEvents.seq))
        .limit(Math.max(1, Math.min(limit, 1000))),

    readLog: async (runId: string, opts?: { offset?: number; limitBytes?: number }) => {
      const run = await getRun(runId);
      if (!run) throw notFound("Heartbeat run not found");
      if (!run.logStore || !run.logRef) throw notFound("Run log not found");

      const result = await runLogStore.read(
        {
          store: run.logStore as "local_file",
          logRef: run.logRef,
        },
        opts,
      );

      return {
        runId,
        store: run.logStore,
        logRef: run.logRef,
        ...result,
        content: redactCurrentUserText(result.content, await getCurrentUserRedactionOptions()),
      };
    },

    invoke: async (
      agentId: string,
      source: "timer" | "assignment" | "on_demand" | "automation" | "scheduler" = "on_demand",
      contextSnapshot: Record<string, unknown> = {},
      triggerDetail: string = "manual",
      actor?: { actorType?: "user" | "agent" | "system"; actorId?: string | null },
    ) =>
      enqueueWakeup(agentId, {
        source,
        triggerDetail,
        contextSnapshot,
        requestedByActorType: actor?.actorType,
        requestedByActorId: actor?.actorId ?? null,
      }),

    tickTimers: async (now = new Date()) => {
      const allAgents = await db.select().from(agents);
      let checked = 0;
      let enqueued = 0;
      let skipped = 0;

      for (const agent of allAgents) {
        if (agent.status === "paused" || agent.status === "terminated" || agent.status === "pending_approval") continue;
        const policy = parseHeartbeatPolicy(agent);
        if (!policy.enabled || policy.intervalSec <= 0) continue;

        checked += 1;
        const baseline = new Date(agent.lastHeartbeatAt ?? agent.createdAt).getTime();
        const elapsedMs = now.getTime() - baseline;
        if (elapsedMs < policy.intervalSec * 1000) continue;

        // [수정시 영향] 이 에이전트가 이미 in-flight run 을 가지고 있으면
        // timer wake 를 skip 한다. run 이 finalize 되지 않아 lastHeartbeatAt 가
        // 갱신되지 않더라도, active run 이 존재하면 매 tick 새 wake 를 만들지
        // 않는다(매 tick 재발사 + queued run 적체 방지).
        const activeRun = await db
          .select({ id: heartbeatRuns.id })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.agentId, agent.id),
              await lifecycleInFlightClause(db),
            ),
          )
          .limit(1);
        if (activeRun.length > 0) {
          skipped += 1;
          continue;
        }

        const run = await enqueueWakeup(agent.id, {
          source: "timer",
          triggerDetail: "system",
          reason: "heartbeat_timer",
          requestedByActorType: "system",
          requestedByActorId: "heartbeat_scheduler",
          contextSnapshot: {
            source: "scheduler",
            reason: "interval_elapsed",
            now: now.toISOString(),
          },
        });
        if (run) enqueued += 1;
        else skipped += 1;
      }

      return { checked, enqueued, skipped };
    },

    getActiveRunForAgent: async (agentId: string) => {
      const activeClause = await lifecycleActiveClause(db);
      const [run] = await db
        .select()
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.agentId, agentId), activeClause))
        .orderBy(desc(heartbeatRuns.startedAt))
        .limit(1);
      return run ?? null;
    },
  };
}
