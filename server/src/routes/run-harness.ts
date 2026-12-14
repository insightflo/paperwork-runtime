import { Router, type Request, type Response } from "express";
import { and, desc, eq, inArray } from "drizzle-orm";
import { agents, heartbeatRuns, workflowRuns, workflowStepRuns, type Db } from "@paperwork/db";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import {
  executeRunHarnessFanout,
  getActiveHarnessSliceCountForAgent,
  getParentFanoutGroupCount,
  harnessFanoutRequestSchema,
  isActiveHarnessSliceRun,
} from "../services/run-harness-executor.js";
import {
  evaluateRunHarnessRoute,
  harnessRouteRequestSchema,
  isRunHarnessEnabled,
} from "../services/run-harness-policy.js";
import { loadAgentHarnessOutcomes, recordRunHarnessRoute } from "../services/run-harness-store.js";
import { computeConsecutiveSameFailureStreak, extractRetryFailureDetails } from "../services/workflow/retry-metadata.js";
import { runtimeExecutionLifecycle } from "../services/runtime-execution-lifecycle.js";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendStructuredRejection(res: Response, status: number, error: string, code: string, extra?: Record<string, unknown>) {
  res.status(status).json({ error, code, ...extra });
}

function sendHttpError(res: Response, err: HttpError) {
  const extra = isPlainRecord(err.details) ? err.details : err.details !== undefined ? { details: err.details } : {};
  res.status(err.status).json({ error: err.message, ...extra });
}

/**
 * Server-authoritative consecutive failure streak — never the client-reported
 * `consecutiveErrors`. Step-scoped first (tenant-fenced by the owning workflow
 * run's company), then recent terminal heartbeat runs for the same issue; a
 * standalone run with neither anchor resolves to 0 with zero extra queries.
 */
async function resolveAuthoritativeConsecutiveErrors(
  db: Db,
  run: Pick<typeof heartbeatRuns.$inferSelect, "companyId" | "agentId" | "issueId">,
  stepRunId: string | null,
): Promise<number> {
  if (stepRunId) {
    const rows = await db
      .select({ metadata: workflowStepRuns.metadata })
      .from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
      .where(and(eq(workflowStepRuns.id, stepRunId), eq(workflowRuns.companyId, run.companyId)))
      .limit(1);
    return computeConsecutiveSameFailureStreak(rows[0]?.metadata?.workflowRetryAttempts);
  }
  if (!run.issueId) return 0;
  const rows = await db
    .select({ status: heartbeatRuns.status, error: heartbeatRuns.error, errorCode: heartbeatRuns.errorCode })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, run.companyId),
      eq(heartbeatRuns.agentId, run.agentId),
      eq(heartbeatRuns.issueId, run.issueId),
      inArray(heartbeatRuns.status, ["failed", "timed_out", "succeeded"]),
    ))
    .orderBy(desc(heartbeatRuns.createdAt))
    .limit(10);
  const attempts: unknown[] = [];
  for (const row of rows) { // newest-first; the first success ends the window
    if (row.status === "succeeded") break;
    attempts.push(extractRetryFailureDetails(null, row.error, row.errorCode));
  }
  return computeConsecutiveSameFailureStreak(attempts.reverse());
}

async function authorizeHarnessRunRequest(db: Db, req: Request, res: Response, runId: string) {
  // 1. Agent actor required
  if (req.actor.type === "none") {
    sendStructuredRejection(res, 401, "Agent authentication required", "agent_auth_required");
    return null;
  }
  if (req.actor.type !== "agent" || !req.actor.agentId || !req.actor.companyId) {
    sendStructuredRejection(res, 403, "Only running agents can invoke the run harness", "agent_actor_required");
    return null;
  }

  // 2. Actor runId must strictly equal :runId
  if (!req.actor.runId || req.actor.runId !== runId) {
    sendStructuredRejection(res, 403, "Actor runId does not match route runId", "run_id_mismatch");
    return null;
  }

  // 3. Reject active depth-1 slice run IDs
  if (isActiveHarnessSliceRun(runId)) {
    sendStructuredRejection(res, 403, "Depth-1 slice runs cannot invoke the run harness", "harness_depth_exceeded");
    return null;
  }

  // 4. Reject non-zero harness depth header
  const depthHeader = req.header("x-paperwork-harness-depth")?.trim();
  if (depthHeader !== undefined && depthHeader !== "" && depthHeader !== "0") {
    sendStructuredRejection(res, 403, "Harness depth exceeded", "harness_depth_exceeded");
    return null;
  }

  // 5. Load authoritative heartbeat_runs & agents rows and verify running + ownership + depth !== 1
  const run = await db
    .select()
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, runId))
    .then((rows) => rows[0] ?? null);

  if (!run) {
    sendStructuredRejection(res, 403, "Heartbeat run not found", "run_not_found");
    return null;
  }
  if (run.agentId !== req.actor.agentId || run.companyId !== req.actor.companyId) {
    sendStructuredRejection(res, 403, "Run ownership mismatch", "run_ownership_mismatch");
    return null;
  }
  const snap = isPlainRecord(run.contextSnapshot) ? run.contextSnapshot : null;
  if (snap?.paperworkRunHarnessDepth === 1) {
    sendStructuredRejection(res, 403, "Depth-1 run context cannot invoke the run harness", "harness_depth_exceeded");
    return null;
  }
  if (run.status !== "running") {
    sendStructuredRejection(res, 409, "Heartbeat run is not running", "run_not_running", { status: run.status });
    return null;
  }

  // 6. Harness enabled & server not shutting down
  if (!isRunHarnessEnabled()) {
    sendStructuredRejection(res, 503, "Per-run execution harness is disabled", "harness_disabled");
    return null;
  }
  if (runtimeExecutionLifecycle.shutdownState() !== null) {
    sendStructuredRejection(res, 503, "Server runtime is shutting down", "runtime_shutting_down");
    return null;
  }

  const agent = await db
    .select()
    .from(agents)
    .where(eq(agents.id, run.agentId))
    .then((rows) => rows[0] ?? null);

  if (!agent || agent.companyId !== run.companyId) {
    sendStructuredRejection(res, 403, "Agent ownership mismatch", "agent_not_found");
    return null;
  }

  return { run, agent };
}

export function runHarnessRoutes(db: Db) {
  const router = Router();

  router.post("/heartbeat-runs/:runId/harness/route", async (req, res) => {
    const auth = await authorizeHarnessRunRequest(db, req, res, req.params.runId as string);
    if (!auth) return;

    const parsed = harnessRouteRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendStructuredRejection(res, 400, "Invalid harness route request", "invalid_request", {
        issues: parsed.error.issues,
      });
      return;
    }

    // HARNESS-S1a: the client-reported consecutiveErrors is advisory only; the
    // server recomputes the streak from durable records before policy evaluation.
    const snapshot = isPlainRecord(auth.run.contextSnapshot) ? auth.run.contextSnapshot : null;
    const stepRunId = auth.run.workflowStepRunId
      ?? (typeof snapshot?.workflowStepRunId === "string" && snapshot.workflowStepRunId.trim() !== "" ? snapshot.workflowStepRunId : null);
    const consecutiveErrors = await resolveAuthoritativeConsecutiveErrors(db, auth.run, stepRunId);

    const outcomes = await loadAgentHarnessOutcomes(db, {
      companyId: auth.run.companyId,
      agentId: auth.agent.id,
    });
    const decision = evaluateRunHarnessRoute({
      request: { ...parsed.data, consecutiveErrors },
      outcomes,
      run: auth.run,
      agent: auth.agent,
      activeHarnessSliceCountForAgent: getActiveHarnessSliceCountForAgent(auth.agent.id),
      parentFanoutGroupCount: getParentFanoutGroupCount(auth.run.id),
    });

    void recordRunHarnessRoute(db, {
      companyId: auth.run.companyId,
      agentId: auth.agent.id,
      runId: auth.run.id,
      decision,
      subtaskCount: parsed.data.subtaskCount,
      targetCount: parsed.data.independentTargets.length,
    }).catch((err) => logger.warn({ err, runId: auth.run.id }, "Failed to record run harness route"));

    res.json(decision);
  });

  router.post("/heartbeat-runs/:runId/harness/fanout", async (req, res) => {
    const auth = await authorizeHarnessRunRequest(db, req, res, req.params.runId as string);
    if (!auth) return;

    const parsed = harnessFanoutRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      sendStructuredRejection(res, 400, "Invalid harness fanout request", "invalid_request", {
        issues: parsed.error.issues,
      });
      return;
    }

    const requestAbortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) requestAbortController.abort("client_disconnected");
    };
    res.on("close", onClose);

    try {
      const response = await executeRunHarnessFanout(
        db,
        { run: auth.run, agent: auth.agent, request: parsed.data },
        { signal: requestAbortController.signal },
      );
      res.json(response);
    } catch (err) {
      if (err instanceof HttpError) {
        sendHttpError(res, err);
        return;
      }
      throw err;
    } finally {
      res.off("close", onClose);
    }
  });

  return router;
}
