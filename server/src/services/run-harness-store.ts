import { and, desc, eq, gte } from "drizzle-orm";
import { activityLog, heartbeatRuns, type Db } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import { isTerminalHeartbeatRunStatus } from "./heartbeat-run-status.js";
import { ISOLATED_ERROR_CODES, type HarnessOutcomeObservation, type HarnessRouteResponse } from "./run-harness-policy.js";

export const RUN_HARNESS_SCHEMA_VERSION = "run_harness.v1" as const;

export const RUN_HARNESS_ACTIONS = {
  route: "run_harness.route",
  fanout: "run_harness.fanout",
  outcome: "run_harness.outcome",
} as const;

export const DEFAULT_OUTCOME_WINDOW_DAYS = 14;
export const DEFAULT_OUTCOME_HISTORY_LIMIT = 50;

export interface RunHarness24hSummary {
  windowHours: number;
  routes: { sharp: number; split: number; forcedSplit: number; degradeToSharp: number; total: number };
  fanouts: {
    groups: number;
    slicesTotal: number;
    slicesSucceeded: number;
    slicesFailed: number;
    slicesIsolated: number;
    sliceSuccessRatePct: number | null;
  };
}

export interface HarnessFanoutSummaryRecord {
  groupId: string;
  route: "split" | "forced_split" | "degrade_to_sharp";
  degradedReason?: string;
  slices: Array<{ id: string; status: "succeeded" | "failed" | "isolated" | "aborted"; errorCode: string | null; durationMs: number }>;
}

export type TerminalRunOutcomeInput = Pick<
  typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "status" | "errorCode" | "resultJson" | "contextSnapshot"
>;

export function runHarnessActorId(agentId: string): string {
  return `run_harness:${agentId}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function isVerifierRejectedRun(run: Pick<typeof heartbeatRuns.$inferSelect, "errorCode" | "resultJson" | "contextSnapshot">): boolean {
  if (run.errorCode === "qa_verdict_rejected") return true;
  if (isPlainRecord(run.resultJson) && run.resultJson.qaVerdict === "rejected") return true;
  if (isPlainRecord(run.contextSnapshot) && run.contextSnapshot.qaVerdict === "rejected") return true;
  return false;
}

export async function loadAgentHarnessOutcomes(
  db: Db,
  input: { companyId: string; agentId: string; windowDays?: number; limit?: number; now?: Date },
): Promise<HarnessOutcomeObservation[]> {
  const windowDays = input.windowDays ?? DEFAULT_OUTCOME_WINDOW_DAYS;
  const limit = input.limit ?? DEFAULT_OUTCOME_HISTORY_LIMIT;
  const since = new Date((input.now ?? new Date()).getTime() - windowDays * 24 * 60 * 60 * 1000);

  const rows = await db
    .select({ details: activityLog.details, createdAt: activityLog.createdAt })
    .from(activityLog)
    .where(and(
      eq(activityLog.actorType, "system"),
      eq(activityLog.actorId, runHarnessActorId(input.agentId)),
      eq(activityLog.companyId, input.companyId),
      eq(activityLog.action, RUN_HARNESS_ACTIONS.outcome),
      gte(activityLog.createdAt, since),
    ))
    .orderBy(desc(activityLog.createdAt))
    .limit(limit);

  // Query returns newest-first for LIMIT 50; EWMA folds oldest -> newest.
  const observations: HarnessOutcomeObservation[] = [];
  for (const row of [...rows].reverse()) {
    const details = isPlainRecord(row.details) ? row.details : null;
    if (!details) continue;
    if (details.outcomeClass === "isolated") observations.push({ success: false, isolated: true });
    else if (details.outcomeClass === "success") observations.push({ success: true, verifierRejected: false });
    else if (details.outcomeClass === "failure") {
      observations.push({ success: false, verifierRejected: details.verifierRejected === true });
    }
  }
  return observations;
}

async function insertHarnessActivity(
  db: Db,
  input: { companyId: string; agentId: string; runId: string; action: string; details: Record<string, unknown> },
): Promise<void> {
  await db.insert(activityLog).values({
    companyId: input.companyId,
    actorType: "system",
    actorId: runHarnessActorId(input.agentId),
    action: input.action,
    entityType: "heartbeat_run",
    entityId: input.runId,
    agentId: input.agentId,
    runId: input.runId,
    details: input.details,
  });
}

export async function recordRunHarnessRoute(
  db: Db,
  input: { companyId: string; agentId: string; runId: string; decision: HarnessRouteResponse; subtaskCount: number; targetCount: number },
): Promise<void> {
  await insertHarnessActivity(db, {
    companyId: input.companyId,
    agentId: input.agentId,
    runId: input.runId,
    action: RUN_HARNESS_ACTIONS.route,
    details: {
      schemaVersion: RUN_HARNESS_SCHEMA_VERSION,
      decisionId: input.decision.decisionId,
      route: input.decision.route,
      reason: input.decision.reason,
      ...(input.decision.degradedReason ? { degradedReason: input.decision.degradedReason } : {}),
      recommendedConcurrency: input.decision.recommendedConcurrency,
      maxSlices: input.decision.maxSlices,
      subtaskCount: input.subtaskCount,
      targetCount: input.targetCount,
      metrics: input.decision.metrics,
    },
  });
}

export async function recordRunHarnessFanout(
  db: Db,
  input: { companyId: string; agentId: string; runId: string; summary: HarnessFanoutSummaryRecord },
): Promise<void> {
  let slicesSucceeded = 0;
  let slicesFailed = 0;
  let slicesIsolated = 0;
  for (const slice of input.summary.slices) {
    if (slice.status === "succeeded") slicesSucceeded += 1;
    else if (slice.status === "isolated") slicesIsolated += 1;
    else slicesFailed += 1;
  }

  await insertHarnessActivity(db, {
    companyId: input.companyId,
    agentId: input.agentId,
    runId: input.runId,
    action: RUN_HARNESS_ACTIONS.fanout,
    details: {
      schemaVersion: RUN_HARNESS_SCHEMA_VERSION,
      groupId: input.summary.groupId,
      route: input.summary.route,
      ...(input.summary.degradedReason ? { degradedReason: input.summary.degradedReason } : {}),
      slicesTotal: input.summary.slices.length,
      slicesSucceeded,
      slicesFailed,
      slicesIsolated,
      slices: input.summary.slices.map((s) => ({ id: s.id, status: s.status, errorCode: s.errorCode, durationMs: s.durationMs })),
    },
  });
}

export async function recordRunHarnessTerminalOutcome(
  db: Db,
  run: TerminalRunOutcomeInput,
): Promise<{ recorded: boolean; duplicate: boolean; outcomeClass?: "success" | "failure" | "isolated" }> {
  if (!isTerminalHeartbeatRunStatus(run.status)) return { recorded: false, duplicate: false };

  const existing = await db
    .select({ id: activityLog.id })
    .from(activityLog)
    .where(and(eq(activityLog.runId, run.id), eq(activityLog.action, RUN_HARNESS_ACTIONS.outcome)))
    .limit(1);

  if (existing.length > 0) return { recorded: false, duplicate: true };

  let outcomeClass: "success" | "failure" | "isolated";
  let isolatedReason: string | null = null;
  let verifierRejected = false;

  if (run.status === "succeeded") {
    outcomeClass = "success";
  } else if (run.status === "cancelled" || (run.errorCode && ISOLATED_ERROR_CODES.has(run.errorCode))) {
    outcomeClass = "isolated";
    isolatedReason = run.errorCode ?? "cancelled";
  } else {
    outcomeClass = "failure";
    verifierRejected = isVerifierRejectedRun(run);
  }

  await insertHarnessActivity(db, {
    companyId: run.companyId,
    agentId: run.agentId,
    runId: run.id,
    action: RUN_HARNESS_ACTIONS.outcome,
    details: {
      schemaVersion: RUN_HARNESS_SCHEMA_VERSION,
      outcomeClass,
      runStatus: run.status,
      errorCode: run.errorCode ?? null,
      verifierRejected,
      ...(isolatedReason ? { isolatedReason } : {}),
    },
  });

  return { recorded: true, duplicate: false, outcomeClass };
}

export function fireAndForgetRunHarnessTerminalOutcome(
  db: Db,
  run: TerminalRunOutcomeInput | null | undefined,
): void {
  if (!run || !isTerminalHeartbeatRunStatus(run.status)) return;
  void recordRunHarnessTerminalOutcome(db, run).catch((err) => {
    logger.warn({ err, runId: run.id, agentId: run.agentId }, "Failed to record run harness terminal outcome");
  });
}

export function aggregateRunHarness24hSummary(
  rows: ReadonlyArray<{ action: string; details: Record<string, unknown> | null }>,
  windowHours = 24,
): RunHarness24hSummary {
  let sharp = 0;
  let split = 0;
  let forcedSplit = 0;
  let degradeToSharp = 0;
  let groups = 0;
  let slicesTotal = 0;
  let slicesSucceeded = 0;
  let slicesFailed = 0;
  let slicesIsolated = 0;

  for (const row of rows) {
    const details = isPlainRecord(row.details) ? row.details : null;
    if (!details) continue;
    if (row.action === RUN_HARNESS_ACTIONS.route) {
      if (details.route === "sharp") sharp += 1;
      else if (details.route === "split") split += 1;
      else if (details.route === "forced_split") forcedSplit += 1;
      else if (details.route === "degrade_to_sharp") degradeToSharp += 1;
    } else if (row.action === RUN_HARNESS_ACTIONS.fanout) {
      groups += 1;
      slicesTotal += readInt(details.slicesTotal);
      slicesSucceeded += readInt(details.slicesSucceeded);
      slicesFailed += readInt(details.slicesFailed);
      slicesIsolated += readInt(details.slicesIsolated);
    }
  }

  const nonIsolated = slicesSucceeded + slicesFailed;
  return {
    windowHours,
    routes: { sharp, split, forcedSplit, degradeToSharp, total: sharp + split + forcedSplit + degradeToSharp },
    fanouts: {
      groups,
      slicesTotal,
      slicesSucceeded,
      slicesFailed,
      slicesIsolated,
      sliceSuccessRatePct: nonIsolated > 0 ? Math.round((slicesSucceeded / nonIsolated) * 1000) / 10 : null,
    },
  };
}
